const fs = require('node:fs/promises');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const cheerio = require('cheerio');

const ARCHIVE_URL = 'https://www.usitc.gov/harmonized_tariff_information/hts/archive/list';
const CURRENT_RELEASE_URL = 'https://hts.usitc.gov/reststop/currentRelease';
const EXPORT_URL = 'https://hts.usitc.gov/reststop/exportList?format=JSON&from=0101&to=9999&styles=false';
const DEFAULT_CACHE_DIR = path.join(__dirname, 'data');
const MAX_BYTES = 50 * 1024 * 1024;
const CACHE_SCHEMA_VERSION = 1;
const ALLOWED_HOSTS = new Set(['www.usitc.gov', 'usitc.gov', 'hts.usitc.gov']);

function officialUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname) || url.username || url.password || (url.port && url.port !== '443')) {
    throw new Error('HS 参考资料仅允许 USITC 官方 HTTPS 地址。');
  }
  return url.href;
}

function download(url, { maxBytes = MAX_BYTES, timeoutMs = 60000 } = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    const request = https.get(officialUrl(url), {
      headers: { 'User-Agent': 'ImportData-HSReference/1.0', Accept: 'application/json,text/html;q=0.9' },
    }, response => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        response.resume();
        if (redirects >= 4 || !response.headers.location) return reject(new Error('USITC 重定向次数或地址异常。'));
        let destination;
        try { destination = officialUrl(new URL(response.headers.location, url).href); } catch (error) { reject(error); return; }
        download(destination, { maxBytes, timeoutMs }, redirects + 1).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`USITC 下载失败（HTTP ${response.statusCode}）：${url}`));
        return;
      }
      if (Number(response.headers['content-length']) > maxBytes) {
        response.destroy(); reject(new Error('USITC 文件超过大小上限。')); return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) { response.destroy(new Error('USITC 文件超过大小上限。')); return; }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve(Buffer.concat(chunks)));
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('USITC 下载超时。')));
    request.on('error', reject);
  });
}

function plainText(value) {
  const text = String(value == null ? '' : value);
  if (!/[<>&]/.test(text)) return text.replace(/\s+/g, ' ').trim();
  return cheerio.load(`<div>${text}</div>`)('div').first().text().replace(/\s+/g, ' ').trim();
}

function discoverRelease(html) {
  const $ = cheerio.load(String(html));
  const releases = [];
  $('a[href]').each((_, element) => {
    const href = $(element).attr('href');
    const match = href && href.match(/hts_(\d{4})_(?:revision_(\d+)|basic(?:_edition)?)_json\.json(?:$|\?)/i);
    if (!match) return;
    const year = Number(match[1]);
    const revision = Number(match[2] || 0);
    releases.push({ year, revision, releaseId: `${year}HTS${revision ? `Rev${revision}` : 'Basic'}`, sourceUrl: officialUrl(new URL(href, ARCHIVE_URL).href) });
  });
  releases.sort((a, b) => b.year - a.year || b.revision - a.revision);
  if (!releases.length) throw new Error('USITC 官方目录未找到可识别的全量 JSON 版本；旧参考库保持不变。');
  return releases[0];
}

function normalizeCurrentRelease(value) {
  const item = Array.isArray(value) ? value[0] : value;
  const name = typeof item === 'string' ? item : item?.name || item?.release || item?.releaseName || item?.id;
  const text = String(name || item?.description || '');
  const match = text.match(/(\d{4})\s*HTS\s*(?:Rev(?:ision)?\s*(\d+)|Basic(?:\s*Edition)?)/i);
  if (!match) throw new Error('USITC 当前版本元数据格式无法识别，拒绝给未核实的导出文件标记版本。');
  return { releaseId: `${match[1]}HTS${match[2] ? `Rev${Number(match[2])}` : 'Basic'}`, raw: item };
}

function parseOfficialRows(bytes) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  if (bytes.length > MAX_BYTES || bytes.length < 100000) throw new Error('USITC 全量 JSON 文件大小异常。');
  let rows;
  try { rows = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); } catch (_) { throw new Error('USITC 返回内容不是有效 JSON。'); }
  if (!Array.isArray(rows) || rows.length < 15000 || rows.length > 150000) throw new Error('USITC 全量 JSON 条目数量异常，拒绝启用。');
  const nodes = [];
  const stack = [];
  const chapters = new Set();
  let codedCount = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row || typeof row !== 'object' || typeof row.description !== 'string' || row.htsno == null) {
      throw new Error(`USITC 第 ${index + 1} 条结构异常，拒绝启用。`);
    }
    const formattedCode = String(row.htsno).trim();
    const code = formattedCode ? formattedCode.replace(/[.\s]/g, '') : null;
    if (code && !/^(?:\d{4}|\d{6}|\d{8}|\d{10})$/.test(code)) throw new Error(`USITC 第 ${index + 1} 条编码格式异常。`);
    const level = Number(row.indent);
    if (!Number.isInteger(level) || level < 0 || level > 40) throw new Error(`USITC 第 ${index + 1} 条缩进层级异常。`);
    const description = plainText(row.description);
    if (!description) throw new Error(`USITC 第 ${index + 1} 条描述为空。`);
    if (code?.length === 4) stack.length = 0;
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    const parent = stack[stack.length - 1] || null;
    // The indent stack deliberately includes unnumbered "Horses:", "Of iron or steel:" etc.
    const nodePath = [...(parent?.path || []), { id: `node-${index}`, code, description }];
    const node = {
      id: `node-${index}`, code, formattedCode: formattedCode || null, level,
      parentId: parent?.id || null, parent: parent?.id || null,
      parentCode: [...stack].reverse().find(item => item.code)?.code || null,
      description, fullDescription: nodePath.map(item => item.description).join(' > '),
      path: nodePath, sourceIndex: index, units: Array.isArray(row.units) ? row.units : [],
      footnotes: row.footnotes || [],
      // Rates are kept as reference text, never interpreted as payable duty or historical validity.
      rates: { general: row.general || '', special: row.special || '', other: row.other || '' },
    };
    nodes.push(node);
    stack.push(node);
    if (code) { codedCount += 1; chapters.add(code.slice(0, 2)); }
  }
  if (codedCount < 10000 || chapters.size < 95 || !chapters.has('01') || !chapters.has('97') || !chapters.has('99')) {
    throw new Error('USITC 导出缺少足够的编码或章节，不是完整 01—99 章参考库。');
  }
  return { nodes, rowCount: rows.length, codedCount, chapterCount: chapters.size };
}

function referenceNotes(releaseId) {
  return [
    { kind: 'coverage', releaseId, status: 'not_imported', sourceUrl: 'https://www.usitc.gov/documents/hts_external_guide.pdf', text: '官方 JSON 导出不含完整类注、章注及归类说明。本模块只提供研究候选；适用 GRI、类注和章注需人工核对。' },
    { kind: 'gri_and_notes', releaseId, status: 'source_link_only', sourceUrl: `https://hts.usitc.gov/download?release=${encodeURIComponent(releaseId)}`, text: '在对应版本的官方 HTS 下载页核对 General Rules of Interpretation、Section Notes 与 Chapter Notes；发布日期不等于每条规定生效日。' },
    { kind: 'cross', releaseId, status: 'not_checked', sourceUrl: 'https://rulings.cbp.gov/', text: '未自动调用 CROSS 或验证裁定适用性；同类裁定可能被修改或撤销，不构成当前商品的约束性裁定。' },
  ];
}

async function atomicWrite(filename, data) {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const temporary = `${filename}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, filename);
  } finally { await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

async function syncReference(options = {}) {
  const cacheDir = options.cacheDir || DEFAULT_CACHE_DIR;
  const fetchBytes = options.fetchBytes || download;
  let release;
  let archiveError;
  try { release = discoverRelease((await fetchBytes(ARCHIVE_URL, { maxBytes: 5 * 1024 * 1024 })).toString('utf8')); }
  catch (error) { archiveError = error; }
  let bytes;
  let metadata;
  let sourceUrl;
  let downloadMethod = 'versioned_json';
  if (options.sourceFile) {
    if (!options.sourceUrl || !options.releaseId) throw new Error('导入本地官方文件必须提供 sourceUrl 和 releaseId。');
    sourceUrl = officialUrl(options.sourceUrl);
    if (!/^\d{4}HTS(?:Rev\d+|Basic)$/.test(options.releaseId)) throw new Error('官方版本标识无效。');
    if (release && release.releaseId !== options.releaseId) throw new Error('本地文件版本不是官方目录当前版本，拒绝自动启用。');
    const stat = await fs.stat(options.sourceFile);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('本地官方文件大小或类型异常。');
    bytes = await fs.readFile(options.sourceFile);
    release = { ...release, releaseId: options.releaseId };
    metadata = { importedFromFile: true };
    downloadMethod = 'official_file_import';
  } else {
    if (release) {
      try { bytes = await fetchBytes(release.sourceUrl); sourceUrl = release.sourceUrl; } catch (error) { metadata = { staticDownloadError: error.message }; }
    }
    if (!bytes) {
      // The documented current export endpoint is only used when its version is known before AND after download.
      const before = normalizeCurrentRelease(JSON.parse((await fetchBytes(CURRENT_RELEASE_URL, { maxBytes: 1024 * 1024 })).toString('utf8')));
      if (release && release.releaseId !== before.releaseId) throw new Error('USITC 目录与当前导出版本不一致，保留旧参考库并稍后重试。');
      bytes = await fetchBytes(EXPORT_URL);
      const after = normalizeCurrentRelease(JSON.parse((await fetchBytes(CURRENT_RELEASE_URL, { maxBytes: 1024 * 1024 })).toString('utf8')));
      if (before.releaseId !== after.releaseId) throw new Error('USITC 下载期间版本发生变化，拒绝启用此导出。');
      release = { ...release, releaseId: before.releaseId };
      sourceUrl = EXPORT_URL;
      downloadMethod = 'version_checked_current_export';
      metadata = { ...metadata, currentReleaseBefore: before.raw, currentReleaseAfter: after.raw, archiveError: archiveError?.message || null };
    }
  }
  const parsed = parseOfficialRows(bytes);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const downloadedAt = new Date().toISOString();
  const reference = {
    cacheSchemaVersion: CACHE_SCHEMA_VERSION, releaseId: release.releaseId, sourceUrl, sha256, downloadedAt,
    nodes: parsed.nodes, notes: referenceNotes(release.releaseId),
    metadata: { ...metadata, archiveUrl: ARCHIVE_URL, versionedSourceUrl: release.sourceUrl || null, downloadMethod, bytes: bytes.length, rowCount: parsed.rowCount, codedCount: parsed.codedCount, chapterCount: parsed.chapterCount, notesCoverage: 'not_in_export' },
  };
  // One immutable content file followed by one atomic pointer; failure never overwrites the last valid pointer.
  const filename = `${release.releaseId}-${sha256}.json`;
  await atomicWrite(path.join(cacheDir, filename), bytes);
  if (!options.deferActivation) await activateCachedReference(reference, { cacheDir });
  return reference;
}

async function activateCachedReference(reference, options = {}) {
  const cacheDir = options.cacheDir || DEFAULT_CACHE_DIR;
  if (!/^\d{4}HTS(?:Rev\d+|Basic)$/.test(reference.releaseId || '') || !/^[a-f0-9]{64}$/.test(reference.sha256 || '')) throw new Error('HS 缓存版本或哈希无效。');
  const filename = `${reference.releaseId}-${reference.sha256}.json`;
  const { nodes, ...manifest } = reference;
  await atomicWrite(path.join(cacheDir, 'active.json'), JSON.stringify({ ...manifest, filename }, null, 2));
}

async function loadCachedReference(options = {}) {
  const cacheDir = typeof options === 'string' ? options : options.cacheDir || DEFAULT_CACHE_DIR;
  let manifest;
  try { manifest = JSON.parse(await fs.readFile(path.join(cacheDir, 'active.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw new Error(`HS 参考库缓存清单读取失败：${error.message}`); }
  if (manifest.cacheSchemaVersion !== CACHE_SCHEMA_VERSION || !/^\d{4}HTS(?:Rev\d+|Basic)-[a-f0-9]{64}\.json$/.test(manifest.filename || '')) throw new Error('HS 缓存清单版本或文件名异常。');
  officialUrl(manifest.sourceUrl);
  const stat = await fs.stat(path.join(cacheDir, manifest.filename));
  if (stat.size > MAX_BYTES) throw new Error('HS 缓存文件超过大小上限。');
  const bytes = await fs.readFile(path.join(cacheDir, manifest.filename));
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== manifest.sha256) throw new Error('HS 缓存内容哈希不匹配，拒绝读取。');
  const parsed = parseOfficialRows(bytes);
  const { filename, ...reference } = manifest;
  return { ...reference, nodes: parsed.nodes };
}

module.exports = { syncReference, loadCachedReference, activateCachedReference, discoverRelease, parseOfficialRows, normalizeCurrentRelease, ARCHIVE_URL, CURRENT_RELEASE_URL, EXPORT_URL };
