const crypto = require('node:crypto');
const { sourceFingerprint, parseRaw, canonical } = require('./source');

const CLASSIFIER_VERSION = 'ig-hs-2026-10-31.4';
const INDEXES = new WeakMap();
const NOTES_WARNING = '适用 GRI、类注/章注及排除条款尚需人工核对';
const CODE_VALUE_PATTERN = String.raw`\d+(?:\s*[.-]\s*\d+)*`;
const STOP = new Set(('a an the of for or and to in on by with without from under over other others thereof including include not than whether having have has being are is as such used use type kinds kind article articles product products goods cargo shipment shipments container containers carton cartons ctn ctns pcs pieces piece package packages packing packed pallet pallets set sets total gross net weight kg kgs kgsn said contain contains containing shipper shippers load count seal sealed slac stc freight prepaid made hs hts code codes no number nos harmonized system tariff schedule us usa description unspecified nesoi nes').split(' '));
const GENERIC = new Set(['part', 'accessory', 'hardware', 'material', 'item', 'equipment', 'metal', 'plastic', 'glass', 'wood', 'steel', 'iron', 'aluminum', 'brass', 'zinc', 'rubber', 'textile', 'cotton', 'chemical', 'machine', 'general', 'assort', 'miscellaneous', 'spare']);
const ALIASES = new Map(Object.entries({ aluminium: 'aluminum', metallic: 'metal', wooden: 'wood', plastics: 'plastic', stainless: 'steel', pvc: 'plastic', polyethylene: 'plastic', polypropylene: 'plastic', wardrobe: 'furniture', cabinetry: 'cabinet', cabinets: 'cabinet', sofas: 'sofa', couches: 'sofa', couch: 'sofa', hinges: 'hinge', hinged: 'hinge', fittings: 'fitting', mounting: 'mounting', brackets: 'bracket', panelled: 'panel', paneled: 'panel', tempered: 'toughened', toughened: 'toughened', fiberglass: 'glassfiber', fibreglass: 'glassfiber', auto: 'vehicle', automotive: 'vehicle', automobile: 'vehicle', automobiles: 'vehicle', motorcar: 'vehicle', electric: 'electrical', electronics: 'electronic', television: 'tv', televisions: 'tv', t: 't' }));

function sha(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function unique(values) { return [...new Set(values.filter(Boolean))]; }
function normalizeCode(value) { return String(value ?? '').trim().replace(/[.\s-]/g, ''); }
function text(value) { return typeof value === 'string' || typeof value === 'number' ? String(value).replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g, '').trim() : ''; }
function stem(word) {
  if (ALIASES.has(word)) return ALIASES.get(word);
  if (word.endsWith('ies') && word.length > 5) return `${word.slice(0, -3)}y`;
  if (word.endsWith('es') && /(?:sses|ches|shes|xes|zes)$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('s') && !/(?:ss|us|is)$/.test(word) && word.length > 3) return word.slice(0, -1);
  return word;
}
function tokens(value) {
  return unique((String(value || '').toLowerCase().normalize('NFKD').match(/[a-z][a-z-]{1,}/g) || [])
    .flatMap(word => word.split('-')).map(stem).filter(word => word.length > 1 && !STOP.has(word)));
}
function positiveTokens(value) {
  return tokens(String(value).replace(/\b(?:not|non|without|excluding)\s+(?:made\s+of\s+)?(?:plastic|wood|steel|iron|alumini?um|brass|zinc|rubber|cotton|glass|electri(?:c|cal))\b/ig, ' '));
}
function sourceCountry(value) {
  const raw = text(value).toLowerCase();
  if (/^(?:us|usa|u\.s\.?|united states(?: of america)?)$/.test(raw)) return 'US';
  return text(value) || null;
}
function referenceUrl(code) { return `https://hts.usitc.gov/search?query=${encodeURIComponent(code)}`; }

function buildIndex(reference) {
  if (!reference || !Array.isArray(reference.nodes) || !reference.nodes.length || !reference.releaseId) throw new Error('归类前须加载有效的官方 HS 参考版本。');
  if (INDEXES.has(reference)) return INDEXES.get(reference);
  const byCode = new Map();
  const nodeById = new Map(reference.nodes.map(node => [node.id, node]));
  for (const node of reference.nodes) {
    const code = normalizeCode(node.code);
    if (/^(?:\d{4}|\d{6}|\d{8}|\d{10})$/.test(code) && !byCode.has(code)) byCode.set(code, { ...node, code });
  }
  // US exports sometimes omit the HS6 row (0101.21.00 directly follows "Horses:").
  // Derive only the shared context of its shortest national children, never copy a random leaf's "Other".
  for (const length of [6, 8]) {
    const groups = new Map();
    for (const node of reference.nodes) {
      const code = normalizeCode(node.code);
      if (code.length <= length || !/^[0-9]+$/.test(code)) continue;
      const prefix = code.slice(0, length);
      if (byCode.has(prefix)) continue;
      if (!groups.has(prefix)) groups.set(prefix, []);
      groups.get(prefix).push(node);
    }
    for (const [code, children] of groups) {
      const minLength = Math.min(...children.map(node => node.code.length));
      const shortest = children.filter(node => node.code.length === minLength);
      const paths = shortest.map(node => node.path || [{ id: node.id, code: node.code, description: node.fullDescription || node.description }]);
      let common = [...paths[0]];
      for (const candidate of paths.slice(1)) common = common.filter((part, i) => candidate[i]?.id === part.id);
      const description = common.map(part => part.description).join(' > ') || `${code.slice(0, 4)} heading context unavailable`;
      byCode.set(code, { id: `derived-${code}`, code, description: common[common.length - 1]?.description || description,
        fullDescription: description, path: common, parentId: common[common.length - 1]?.id || null,
        derivedFromNationalChildren: true, sourceCodes: shortest.map(node => node.code), sourceNodeIds: shortest.map(node => node.id),
      });
    }
  }
  const documents = [];
  const postings = new Map();
  for (const node of byCode.values()) {
    if (![4, 6].includes(node.code.length) || /^(?:98|99)/.test(node.code)) continue;
    const allTokens = new Set(tokens(node.fullDescription || node.description));
    const ownTokens = new Set(tokens(node.description));
    const doc = { node, allTokens, ownTokens };
    documents.push(doc);
    for (const token of allTokens) {
      if (!postings.has(token)) postings.set(token, []);
      postings.get(token).push(doc);
    }
  }
  const index = { byCode, nodeById, documents, postings, memo: new Map(), releaseId: reference.releaseId };
  INDEXES.set(reference, index);
  return index;
}

function dateText(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' || /^\d{10,13}$/.test(String(value))) {
    const number = Number(value); const date = new Date(number < 1e12 ? number * 1000 : number);
    return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
  }
  const string = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(string)) return string.slice(0, 10);
  const date = new Date(string);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

function descriptionFields(shipment, basePath) {
  const fields = [];
  const wanted = new Set(['productdescription', 'goodsdescription', 'cargodescription', 'commoditydescription', 'descriptionofgoods', 'merchandisedescription']);
  function collect(value, location) {
    if (Array.isArray(value)) value.forEach((item, i) => collect(item, `${location}[${i}]`));
    else if (typeof value === 'string' || typeof value === 'number') { const description = text(value); if (description) fields.push({ text: description, sourcePath: location }); }
    else if (value && typeof value === 'object') {
      for (const [key, entry] of Object.entries(value)) if (/^(?:description|text|value)$/i.test(key)) collect(entry, `${location}.${key}`);
    }
  }
  for (const [key, value] of Object.entries(shipment || {})) {
    if (wanted.has(key.replace(/[^a-z]/gi, '').toLowerCase())) collect(value, `${basePath}.${key}`);
  }
  return fields;
}

function extractReported(shipment, fields, basePath, country) {
  const found = [];
  function add(raw, label, sourcePath, explicitUS = false, ownCountry = country, numericInput = false, inheritedLabel = false) {
    const code = normalizeCode(raw);
    const issues = [];
    if (!/^(?:\d{4}|\d{6}|\d{8}|\d{10})$/.test(code)) issues.push('原文编码位数或格式异常，未补零');
    if (numericInput) issues.push('来源以数值保存编码，可能已丢失前导零');
    if (inheritedLabel) issues.push('仅由分隔符继承前面的编码标签，可能是数量或其他编号，须核对');
    found.push({ raw: String(raw), code, label, country: ownCountry, sourcePath, length: code.length, explicitUS, inheritedLabel,
      validInCurrentReference: null, issues });
  }
  const countryInShipment = sourceCountry(shipment?.HSCodeCountry || shipment?.TariffCountry || shipment?.ClassificationCountry || country);
  function visit(value, location, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 6) return;
    if (Array.isArray(value)) { value.forEach((item, i) => visit(item, `${location}[${i}]`, depth + 1)); return; }
    for (const [key, entry] of Object.entries(value)) {
      const compact = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
      if (/^(?:hs|hscode|hscodes|hsnumber|hsnumbers|hscodeus|hts|htscode|htscodes|htsnumber|ushts|ushtscode|htsus|htsuscode|harmonizedcode|harmonizedsystemcode|harmonizedtariffcode)$/.test(compact)) {
        const values = Array.isArray(entry) ? entry : [entry];
        for (const part of values) {
          if (!['string', 'number'].includes(typeof part)) continue;
          const parts = String(part).split(/[,;\/|]+/).map(s => s.trim()).filter(Boolean);
          for (const raw of parts) add(raw, key, `${location}.${key}`, compact === 'hscodeus' || /^(?:ushts|htsus)/.test(compact) || (compact.startsWith('hts') && countryInShipment === 'US'), countryInShipment, typeof part === 'number');
        }
      } else if (entry && typeof entry === 'object') visit(entry, `${location}.${key}`, depth + 1);
    }
  }
  visit(shipment, basePath);
  // Consume the entire dotted numeric token, including malformed lengths. A 4.2.4
  // format is common; stopping at 8302.42 or 8302.42.30 would invent a shorter code.
  const labelPattern = String.raw`\b((?:(?:U\.?S\.?A?\.?|US)\s*)?(?:H\.?\s*T\.?\s*S\.?\s*(?:US)?|H\.?\s*S\.?(?:\s*\/\s*HTS)?|harmoni[sz]ed\s+(?:system|tariff(?:\s+schedule)?)(?:\s+of\s+the\s+united\s+states)?)(?:\s*(?:code|codes|number|no\.?|#))?)\s*[:=#.-]?\s*`;
  const labelled = new RegExp(`${labelPattern}(${CODE_VALUE_PATTERN})`, 'ig');
  const nextListedCode = new RegExp(String.raw`^\s*[,;/|&]\s*(${CODE_VALUE_PATTERN})`);
  for (const field of fields) {
    let match;
    while ((match = labelled.exec(field.text))) {
      const label = match[1];
      const explicitUS = /(?:\bU\.?S\.?\s*HTS|HTS\s*US\b|united\s+states)/i.test(label) || (/HTS/i.test(label.replace(/[.\s]/g, '')) && country === 'US');
      add(match[2], label, field.sourcePath, explicitUS, country);
      // Additional explicitly listed values share the same label. Do not consume unlabelled nearby quantities.
      let remainder = field.text.slice(labelled.lastIndex);
      let offset = labelled.lastIndex;
      let next;
      while ((next = remainder.match(nextListedCode))) {
        add(next[1], label, field.sourcePath, explicitUS, country, false, true);
        offset += next[0].length; remainder = field.text.slice(offset);
      }
    }
  }
  return [...new Map(found.map(item => [`${item.code}|${item.label}|${item.sourcePath}`, item])).values()];
}

function attributeChecks(node, description, queryTokens) {
  const full = String(node.fullDescription || node.description).toLowerCase();
  const own = String(node.description).toLowerCase();
  const raw = String(description).toLowerCase();
  const set = new Set(queryTokens);
  const missing = [NOTES_WARNING];
  const conflicts = [];
  const materials = [
    { condition: /\bof (?:iron|steel)|\biron or steel\b/, values: ['iron', 'steel'], label: '铁或钢材质' },
    { condition: /\bof (?:plastics?|plastic materials)\b/, values: ['plastic'], label: '塑料材质' },
    { condition: /\bof (?:wood|wooden)\b/, values: ['wood'], label: '木质材料' },
    { condition: /\bof (?:aluminum|aluminium)\b/, values: ['aluminum'], label: '铝材质' },
    { condition: /\bof (?:copper|brass)\b/, values: ['copper', 'brass'], label: '铜/黄铜材质' },
    { condition: /\bbase metal\b/, values: ['metal', 'steel', 'iron', 'aluminum', 'brass', 'zinc', 'copper'], label: '贱金属材质' },
    { condition: /\bof cotton\b/, values: ['cotton'], label: '棉纤维成分比例' },
  ];
  for (const material of materials) if (material.condition.test(full) && !material.values.some(value => set.has(value))) missing.push(material.label);
  if (/\b(?:parts|accessories)\b/.test(own) && !/\b(?:and|including)\s+(?:parts|accessories)\b/.test(own) && !set.has('part') && !set.has('accessory')) missing.push('整件商品还是零件/附件');
  if (/^(?:other|others|nesoi)\b/i.test(own.trim())) missing.push('同级具体子目与排除条件');
  if (/\b(?:motor vehicles|motor cars|automobiles)\b/.test(full) && !set.has('vehicle')) missing.push('是否专用于机动车');
  if (/\b(?:knitted|crocheted)\b/.test(full) && !set.has('knitted') && !set.has('crocheted')) missing.push('针织/钩编或非针织工艺');
  if (/\b(?:women|girls|men|boys|babies)\b/.test(full) && !/\b(?:women|girls|men|boys|babies|infant)\b/.test(raw)) missing.push('适用人群');
  if (/\b(?:capacity|voltage|power|weighing|weight|width|thickness|diameter|exceeding|less than|more than)\b/.test(full)) missing.push('税则区分所需的规格/尺寸/功率或比例');
  const negations = [...raw.matchAll(/\b(?:not|non|without|excluding)\s+(?:made\s+of\s+)?(plastic|wood|steel|iron|alumini?um|brass|zinc|rubber|cotton|glass|electri(?:c|cal))\b/g)].map(match => stem(match[1]));
  for (const negated of negations) if (tokens(own).includes(negated) || materials.some(material => material.condition.test(full) && material.values.includes(negated))) conflicts.push(`原文明确否定属性：${negated}`);
  if (/\bnot (?:electrical|electric)\b/.test(full) && set.has('electrical')) conflicts.push('税则定义排除电气产品');
  if (/\bexcluding\s+(?:motor\s+)?vehicles\b/.test(full) && set.has('vehicle')) conflicts.push('税则定义排除机动车用途');
  return { missing: unique(missing), conflicts };
}

function candidate(node, status, score, reasons, missingAttributes, extras = {}) {
  return {
    hs4: node.code.slice(0, 4), hs6: node.code.length >= 6 ? node.code.slice(0, 6) : null,
    hts10: null, codeLevel: node.code.length >= 6 ? 'HS6' : 'HS4',
    description: node.fullDescription || node.description, status, score: Math.max(0, Math.min(100, Math.round(score))),
    reasons: unique(reasons), missingAttributes: unique(missingAttributes), referenceUrl: referenceUrl(node.code),
    ...extras,
  };
}

function reportedCandidates(reportedCodes, description, index) {
  const candidates = [];
  const query = positiveTokens(description);
  for (const reported of reportedCodes) {
    const code = reported.code;
    if (!/^(?:\d{4}|\d{6}|\d{8}|\d{10})$/.test(code)) continue;
    const foreignNational = code.length > 6 && !reported.explicitUS;
    const exact = index.byCode.get(code);
    const base = index.byCode.get(code.slice(0, Math.min(6, code.length)));
    reported.validInCurrentReference = foreignNational ? null : !!exact;
    reported.hs6ValidInCurrentReference = code.length >= 6 ? !!base : null;
    if (foreignNational) reported.issues.push('原文为未明确美国制度的国家细分码，仅校验 HS6 前缀，未当作美国 HTS10');
    if (!base || (!foreignNational && !exact)) { reported.issues.push('原码在当前官方版本中不存在；未验证原始历史版本'); continue; }
    if (/^(?:98|99)/.test(code)) { reported.issues.push('98/99 属补充或特殊编码，不作为主要商品画像'); continue; }
    const validationNode = reported.explicitUS && exact ? exact : base;
    const checks = attributeChecks(validationNode, description, query);
    const definitionTokens = new Set(tokens(base.fullDescription || base.description));
    const substantiveQuery = query.filter(token => !GENERIC.has(token));
    const overlap = substantiveQuery.filter(token => definitionTokens.has(token));
    const obviousConflict = substantiveQuery.length >= 2 && overlap.length === 0;
    const issues = [...checks.conflicts];
    if (reported.inheritedLabel) issues.push('分隔符后的数字没有独立编码标签，仅保留待核对线索');
    if (reported.issues.some(issue => issue.includes('数值保存编码'))) issues.push('来源数值类型可能丢失前导零，不能确认为完整原码');
    if (obviousConflict) issues.push('原文商品与当前编码定义缺少共同商品词，可能存在描述冲突，须人工复核');
    reported.issues.push(...issues);
    const reportedStatus = issues.length ? 'candidate' : 'reported';
    const reasons = ['原文有明确 HS/HTS 标签或结构字段', `HS${base.code.length} 前缀存在于当前 ${index.releaseId} 参考库`, '原文申报码证据不等于已验证商品归类或历史申报有效性'];
    if (foreignNational) reasons.push('保留原始国别细分码，仅映射国际 HS6');
    if (base.derivedFromNationalChildren) reasons.push('HS6 在官方导出未单列，定义取其国家子目共享层级；未随机使用某个 Other');
    reasons.push(...issues);
    const hts10Supported = reported.explicitUS && code.length === 10 && exact && !issues.length
      && substantiveQuery.length > 0 && overlap.length > 0
      && checks.missing.every(missing => missing === NOTES_WARNING);
    if (reported.explicitUS && code.length === 10 && !hts10Supported) reasons.push('原文十位码已保留；商品描述或关键区分属性不足，未作为已支持 HTS10 输出');
    candidates.push(candidate(base, reportedStatus, reportedStatus === 'reported' ? 98 : 50, reasons,
      [...checks.missing, ...(!description ? ['商品描述缺失'] : []), ...issues], {
        reportedCode: code, reportedCountry: reported.country,
        hts10: hts10Supported ? code : null,
        codeLevel: hts10Supported ? 'HTS10' : base.code.length === 4 ? 'HS4' : 'HS6',
      }));
  }
  return candidates;
}

function lexicalCandidates(description, index) {
  const query = positiveTokens(description);
  const commodity = query.filter(word => !GENERIC.has(word));
  if (!commodity.length) return [];
  const weights = new Map(query.map(token => [token, Math.log(1 + index.documents.length / (1 + (index.postings.get(token)?.length || index.documents.length))) ]));
  const totalWeight = [...weights.values()].reduce((sum, value) => sum + value, 0) || 1;
  const possible = new Set();
  for (const token of commodity) for (const doc of index.postings.get(token) || []) possible.add(doc);
  const ranked = [];
  for (const doc of possible) {
    const matched = query.filter(token => doc.allTokens.has(token));
    const own = commodity.filter(token => doc.ownTokens.has(token));
    const coverage = matched.reduce((sum, token) => sum + weights.get(token), 0) / totalWeight;
    if (!own.length || coverage < 0.32) continue;
    const checks = attributeChecks(doc.node, description, query);
    if (checks.conflicts.length) continue;
    const ownText = String(doc.node.description).toLowerCase().replace(/\s+/g, ' ').replace(/[:;,]$/g, '');
    const phrase = ownText.length > 5 && ownText.length < 90 && String(description).toLowerCase().includes(ownText);
    let score = 48 * coverage + 12 * Math.min(own.length, 3) + (phrase ? 8 : 0) - 3 * Math.max(0, checks.missing.length - 1);
    if (/^(?:other|parts|accessories)\b/i.test(doc.node.description) && own.length < 2) score -= 15;
    if (doc.node.derivedFromNationalChildren) score -= 5;
    if (doc.node.code.length === 6 && (coverage < 0.52 || (matched.length < 2 && !own.length))) continue;
    ranked.push({ doc, score, matched, checks });
  }
  ranked.sort((a, b) => b.score - a.score || a.doc.node.code.localeCompare(b.doc.node.code));
  const output = [];
  const used = new Set();
  for (const entry of ranked) {
    const { node } = entry.doc;
    if (entry.score < 30 || used.has(node.code) || (output.length && entry.score < ranked[0].score - 14)) continue;
    // A single generic word cannot choose an arbitrary six-digit "Other". HS4 remains useful evidence.
    if (node.code.length === 6 && /^(?:other|others|nesoi)\b/i.test(node.description) && commodity.length < 2) continue;
    const reasons = [`完整层级定义检索匹配：${entry.matched.join(', ')}`, '词汇排序候选，分值不是正确率；未验证报关归类'];
    const missing = [...entry.checks.missing];
    if (node.code.length === 4) missing.push('用于区分六位子目的材质、用途、结构或工艺');
    if (node.derivedFromNationalChildren) { missing.push('HS6 未在导出单列，需要复核国家子目共享定义'); reasons.push('使用国家子目共享上下文，未选任意细分 Other'); }
    // One narrow rule uses explicit article + base-metal material, rather than keyword similarity alone.
    const hingeRule = node.code === '830210' && query.includes('hinge') && query.some(token => ['steel', 'iron', 'aluminum', 'brass', 'zinc', 'copper', 'metal'].includes(token));
    const status = hingeRule ? 'inferred' : 'candidate';
    if (hingeRule) reasons.push('规则支持：原文明确铰链和贱金属材质；仅推断 HS6，未推断用途细分 HTS10');
    output.push(candidate(node, status, entry.score, reasons, missing));
    used.add(node.code);
    if (output.length >= 3) break;
  }
  return output;
}

function assessDescription(description, reportedCodes, index, mixedGoods) {
  const memoKey = sha(JSON.stringify({ description, reportedCodes: reportedCodes.map(item => [item.code, item.label, item.country, item.explicitUS]), mixedGoods }));
  let result = index.memo.get(memoKey);
  if (result) {
    // Reported extraction objects retain their own source paths, so only memoize lexical search.
    result = result.map(item => ({ ...item, reasons: [...item.reasons], missingAttributes: [...item.missingAttributes] }));
  } else {
    result = lexicalCandidates(description, index);
    if (index.memo.size >= 5000) index.memo.delete(index.memo.keys().next().value);
    index.memo.set(memoKey, result);
  }
  const original = reportedCandidates(reportedCodes, description, index);
  const combined = [...original, ...result];
  const uniqueCandidates = new Map();
  for (const item of combined) {
    if (mixedGoods) { item.missingAttributes = unique([...item.missingAttributes, '混合商品缺少可靠商品行号，无法把编码分摊到具体货品']); if (item.status === 'inferred') item.status = 'candidate'; }
    const key = item.hts10 || item.hs6 || item.hs4;
    const previous = uniqueCandidates.get(key);
    const priority = value => value.status === 'reported' ? 3 : value.status === 'inferred' ? 2 : 1;
    if (!previous || priority(item) > priority(previous) || (priority(item) === priority(previous) && item.score > previous.score)) uniqueCandidates.set(key, item);
  }
  return [...uniqueCandidates.values()].sort((a, b) => ({ reported: 3, inferred: 2, candidate: 1 }[b.status] - { reported: 3, inferred: 2, candidate: 1 }[a.status]) || b.score - a.score).slice(0, Math.max(original.length, 3));
}

function gatherShipments(raw) {
  const shipments = Array.isArray(raw.shipments) ? raw.shipments : [];
  const distinct = new Map();
  for (let i = 0; i < shipments.length; i += 1) {
    const shipment = shipments[i];
    if (!shipment || typeof shipment !== 'object' || Array.isArray(shipment)) continue;
    const billOfLading = text(shipment.BillOfLading || shipment.billOfLading || shipment.bill_of_lading || shipment.BOL);
    const entryId = text(shipment.EntryId || shipment.EntryID || shipment.entryId || shipment.entry_id);
    const dateLikeBill = /^\d{4}-\d{2}-\d{2}(?:[ T].*)?$/.test(billOfLading)
      || (!!billOfLading && billOfLading === text(shipment.ArrivalDate || shipment.arrivalDate || shipment.arrival_date));
    const usableBill = billOfLading && !dateLikeBill && !/^(?:n\/?a|null|none|unknown|-|0)$/i.test(billOfLading);
    const identityMethod = usableBill ? 'bill_of_lading' : entryId ? (dateLikeBill ? 'date_entry_id' : 'entry_id') : 'full_record_hash';
    const key = usableBill ? `bol:${billOfLading.toUpperCase()}` : entryId ? (dateLikeBill ? `date-entry:${billOfLading}:${entryId}` : `entry:${entryId}`) : `raw:${sha(JSON.stringify(canonical(shipment)))}`;
    if (!distinct.has(key)) distinct.set(key, { key, billOfLading: billOfLading || null, entryId: entryId || null, identityMethod, records: [], arrivalDate: null });
    const grouped = distinct.get(key);
    grouped.records.push({ shipment, basePath: `raw.shipments[${i}]` });
    const arrivalDate = dateText(shipment.ArrivalDate || shipment.arrivalDate || shipment.arrival_date || shipment.mostRecentDate);
    if (arrivalDate && (!grouped.arrivalDate || arrivalDate > grouped.arrivalDate)) grouped.arrivalDate = arrivalDate;
  }
  return [...distinct.values()];
}

function maybeMixed(fields) {
  const descriptions = unique(fields.map(field => field.text));
  if (descriptions.some(value => /\b(?:mixed (?:goods|products|merchandise)|assorted (?:goods|products|merchandise))\b/i.test(value))) return true;
  const lines = descriptions.map(value => positiveTokens(value).filter(token => !GENERIC.has(token))).filter(value => value.length >= 2);
  return lines.length > 1 && lines.some((a, i) => lines.slice(i + 1).some(b => a.filter(token => b.includes(token)).length === 0));
}

function classifyCompany(row, reference) {
  const index = buildIndex(reference);
  const raw = parseRaw(row.raw);
  if (raw._invalidJson || Array.isArray(raw)) throw Object.assign(new Error('公司 raw 不是有效的原始 JSON 对象，不能归类。'), { code: 'HS_SOURCE_RAW_INVALID' });
  const shipments = gatherShipments(raw);
  const assessments = [];
  const country = sourceCountry(row.country || raw.country);
  for (const shipment of shipments) {
    const fields = shipment.records.flatMap(record => descriptionFields(record.shipment, record.basePath));
    const description = unique(fields.map(field => field.text)).join('\n');
    const reportedCodes = shipment.records.flatMap(record => extractReported(record.shipment, descriptionFields(record.shipment, record.basePath), record.basePath, country));
    const mixedGoods = maybeMixed(fields);
    const candidates = assessDescription(description, reportedCodes, index, mixedGoods);
    const hs6s = candidates.filter(item => item.hs6);
    const supported = hs6s.some(item => item.status === 'reported' || item.status === 'inferred');
    const status = supported ? 'supported' : candidates.length ? 'candidate' : 'unknown';
    const reason = !description && !reportedCodes.length ? '原始提单没有商品描述或明确 HS/HTS 编码字段' : !candidates.length ? '商品描述过于宽泛、编码无效或缺少可靠定义匹配，未强填编码' : mixedGoods ? '整组描述可能包含多种商品，缺少可靠商品行号；候选不能分配到单件货品' : supported ? '保留原文编码或规则推断证据；尚非人工或海关验证结论' : '仅生成待核对候选，关键属性或适用注释不足';
    assessments.push({
      evidenceId: sha(`${String(row.id)}\0${shipment.key}\0${description}`), shipmentKey: shipment.key,
      billOfLading: shipment.billOfLading, entryId: shipment.entryId, arrivalDate: shipment.arrivalDate,
      description, sourcePaths: unique([...fields.map(field => field.sourcePath), ...reportedCodes.map(item => item.sourcePath)]),
      reportedCodes, candidates, status, reason, identityMethod: shipment.identityMethod, mixedGoods,
      missingAttributes: unique(candidates.flatMap(item => item.missingAttributes)),
    });
  }
  const summaries = new Map();
  const rank = { reported: 3, inferred: 2, candidate: 1 };
  for (const assessment of assessments) {
    for (const item of assessment.candidates) {
      if (!/^\d{6}$/.test(item.hs6 || '') || /^(?:98|99)/.test(item.hs6)) continue;
      if (!summaries.has(item.hs6)) summaries.set(item.hs6, { hs6: item.hs6, description: index.byCode.get(item.hs6)?.fullDescription || item.description, status: item.status, shipmentKeys: new Set(), supportedKeys: new Set(), candidateKeys: new Set(), lastSeen: null, reasons: [], missingAttributes: [], referenceUrl: referenceUrl(item.hs6), hts10s: new Set(), evidenceIds: new Set(), maxScore: 0 });
      const summary = summaries.get(item.hs6);
      summary.shipmentKeys.add(assessment.shipmentKey);
      if (item.status === 'reported' || item.status === 'inferred') summary.supportedKeys.add(assessment.shipmentKey);
      else summary.candidateKeys.add(assessment.shipmentKey);
      summary.evidenceIds.add(assessment.evidenceId);
      if (assessment.arrivalDate && (!summary.lastSeen || assessment.arrivalDate > summary.lastSeen)) summary.lastSeen = assessment.arrivalDate;
      if (rank[item.status] > rank[summary.status]) summary.status = item.status;
      if (item.hts10) summary.hts10s.add(item.hts10);
      summary.maxScore = Math.max(summary.maxScore, item.score);
      summary.reasons.push(...item.reasons); summary.missingAttributes.push(...item.missingAttributes);
    }
  }
  const codes = [...summaries.values()].map(({ shipmentKeys, supportedKeys, candidateKeys, evidenceIds, hts10s, reasons, missingAttributes, ...summary }) => ({ ...summary, shipmentCount: shipmentKeys.size, supportedShipmentCount: supportedKeys.size, candidateOnlyShipmentCount: [...candidateKeys].filter(key => !supportedKeys.has(key)).length, evidenceIds: [...evidenceIds], hts10s: [...hts10s], reasons: unique(reasons), missingAttributes: unique(missingAttributes) }))
    .sort((a, b) => b.shipmentCount - a.shipmentCount || rank[b.status] - rank[a.status] || b.maxScore - a.maxScore || a.hs6.localeCompare(b.hs6));
  const storedShipments = shipments.length;
  const describedShipments = assessments.filter(item => !!item.description).length;
  const unknownShipments = assessments.filter(item => !item.candidates.some(candidate => candidate.hs6)).length;
  const supportedShipments = assessments.filter(item => item.status === 'supported').length;
  const candidateOnlyShipments = assessments.filter(item => item.status !== 'supported' && item.candidates.some(candidate => candidate.hs6)).length;
  const fullySupported = assessments.filter(item => item.status === 'supported' && !item.mixedGoods && item.description).length;
  const status = !storedShipments ? 'no_data' : !codes.length ? 'unknown' : fullySupported === storedShipments ? 'classified' : 'partial';
  const reasons = unique([
    !storedShipments ? '当前 raw.shipments 没有可用提单，未使用公司名称或搜索侧表猜测商品' : null,
    storedShipments && describedShipments < storedShipments ? `${storedShipments - describedShipments} 票缺少商品描述` : null,
    unknownShipments ? `${unknownShipments} 票没有六位编码证据或可用候选（四位线索不计为 HS6）` : null,
    assessments.some(item => item.identityMethod === 'full_record_hash') ? '部分提单无提单号/EntryId，按完整记录哈希去重；修订版本可能无法识别为同一票' : null,
    '编码表示原文证据或研究候选，未做海关申报有效性/完整类章注/约束性裁定验证',
  ]);
  const profile = {
    primaryHs6: codes[0]?.hs6 || null, codes, status, storedShipments, describedShipments, unknownShipments, supportedShipments, candidateOnlyShipments,
    declaredTotalShipments: Number.isFinite(Number(row.totalShipments)) ? Number(row.totalShipments) : null,
    descriptionCoverage: storedShipments ? describedShipments / storedShipments : 0,
    releaseId: reference.releaseId, classifierVersion: CLASSIFIER_VERSION, updatedAt: new Date().toISOString(), reasons,
  };
  return { inputHash: sourceFingerprint(row), storedShipments, describedShipments, assessments, codes, profile };
}

module.exports = { classifyCompany, CLASSIFIER_VERSION, buildIndex, extractReported, gatherShipments };
