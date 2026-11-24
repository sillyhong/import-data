const axios = require('axios');
const cheerio = require('cheerio');
const { getPool } = require('../database/db');
const { cleanText, parseDate, parseNumber } = require('../crawler/parser');
const { parseRobots, isAllowedByRobots } = require('../crawler/robots');
const { parseImportInfoProfileUrl } = require('./profileUrl');

const BASE_URL = 'https://www.importinfo.com';
const USER_AGENT = 'import-data-local/1.0';

function normalizeLabel(value) {
  return cleanText(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function tablePairs($, table) {
  const pairs = {};
  $(table).find('tr').each((_, row) => {
    const cells = $(row).find('th,td').toArray().map(cell => cleanText($(cell).text()));
    if (cells.length < 2 || !cells[0]) return;
    const label = normalizeLabel(cells[0]);
    const value = cleanText(cells.slice(1).join(' '));
    if (label) pairs[label] = value;
  });
  return pairs;
}

function firstValue(pairs, ...labels) {
  for (const label of labels) {
    const value = pairs[normalizeLabel(label)];
    if (value) return value;
  }
  return null;
}

function parseUnit(value, unitPattern) {
  const match = cleanText(value).match(unitPattern);
  return match ? match[1].toLowerCase() : null;
}

function countryNameFromCode(value) {
  const code = cleanText(value).toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return null;
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'region' }).of(code);
    return name && name !== code ? name : null;
  } catch (_) {
    return null;
  }
}

function parseTariffCodes($, root) {
  const codes = new Set();
  $(root).find('table').each((_, table) => {
    const rows = $(table).find('tr').toArray();
    if (rows.length < 2) return;
    const headerIndex = rows.findIndex(row => $(row).find('th').length > 0);
    const index = headerIndex < 0 ? 0 : headerIndex;
    const headers = $(rows[index]).find('th,td').toArray().map(cell => normalizeLabel($(cell).text()));
    const codeIndex = headers.findIndex(header => header === 'harmonized number' || header === 'hs code' || header === 'hts code');
    if (codeIndex < 0) return;

    for (const row of rows.slice(index + 1)) {
      const values = $(row).find('th,td').toArray().map(cell => cleanText($(cell).text()));
      const code = (values[codeIndex] || '').replace(/\D/g, '');
      if (/^\d{4,10}$/.test(code) && !/^0+$/.test(code)) codes.add(code);
    }
  });
  return [...codes];
}

function parseManifestBlock($, root, sourceUrl) {
  const tables = $(root).find('table').toArray();
  const maps = tables.map(table => tablePairs($, table));
  const overview = maps.find(map => firstValue(map, 'Master BOL #') || firstValue(map, 'House BOL #'));
  if (!overview) return null;
  const dates = maps.find(map => firstValue(map, 'Actual Arrival Date', 'Estimated Arrival Date')) || {};
  const houseBolNumber = firstValue(overview, 'House BOL #', 'BOL #');
  const masterBolNumber = firstValue(overview, 'Master BOL #');
  if (![houseBolNumber, masterBolNumber].some(value => value && /^[A-Z0-9]{6,64}$/i.test(value))) return null;

  const weightText = firstValue(overview, 'Weight in KG', 'Weight');
  const quantityText = firstValue(overview, 'Quantity');
  const countryCode = firstValue(maps.find(map => firstValue(map, 'Shipper Name')) || {}, 'Country Code');
  const foreignPort = firstValue(overview, 'Foreign Port of Lading');

  return {
    bolNumber: houseBolNumber,
    masterBolNumber,
    arrivalDate: parseDate(firstValue(dates, 'Actual Arrival Date', 'Estimated Arrival Date', 'Run Date')),
    supplierCountry: countryNameFromCode(countryCode),
    entryPort: firstValue(overview, 'Port of Unlading', 'US Port'),
    exitPort: foreignPort || firstValue(overview, 'Place of Receipt', 'Foreign Port'),
    weightValue: parseNumber(weightText),
    weightUnit: parseUnit(weightText, /\b(kg|kgs|lb|lbs)\b/i),
    quantityValue: parseNumber(quantityText),
    quantityUnit: parseUnit(quantityText, /\b([a-z]{2,8})\b/i),
    productDescription: firstValue(overview, 'Commodity Description', 'Cargo Description 1'),
    hsCodes: parseTariffCodes($, root),
    sourceUrl,
  };
}

function parseImportInfoProfile(html, sourceUrl) {
  const $ = cheerio.load(html);
  assertPublicPage($);

  const records = [];
  $('.manifest').each((_, root) => {
    const record = parseManifestBlock($, root, sourceUrl);
    if (record) records.push(record);
  });
  return records;
}

function assertPublicPage($) {
  const title = cleanText($('title').first().text()).toLowerCase();
  const body = cleanText($('body').text()).toLowerCase();
  if (/just a moment|access denied|attention required/.test(title) || /verify you are human|checking your browser|complete the security check/.test(body) || $('form[action*="challenge"], #challenge-form, .g-recaptcha, .h-captcha').length) {
    const error = new Error('ImportInfo returned an anti-bot challenge. The fetch stopped without attempting to bypass it.');
    error.blocked = true;
    error.statusCode = 403;
    throw error;
  }
}

function normalizedBol(value) {
  return cleanText(value).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function matchesRecord(row, record) {
  const rowBol = normalizedBol(row.bol_number);
  const rowMaster = isMissing(row.master_bol_number) ? '' : normalizedBol(row.master_bol_number);
  const publicHouse = normalizedBol(record.bolNumber);
  const publicMaster = normalizedBol(record.masterBolNumber);
  if (rowMaster && publicMaster && rowMaster !== publicMaster) return false;
  if (publicHouse) {
    if (rowBol === publicHouse || rowMaster === publicHouse) return true;
    // Some older parser results joined house and master identifiers in one cell.
    return Boolean(publicMaster && (rowBol === publicHouse + publicMaster || rowBol === publicMaster + publicHouse));
  }
  return Boolean(publicMaster && (rowMaster === publicMaster || rowBol === publicMaster));
}

function toObject(rawJson) {
  if (!rawJson) return {};
  if (typeof rawJson === 'object') return rawJson;
  try {
    return JSON.parse(rawJson);
  } catch (_) {
    return { originalRawJson: String(rawJson) };
  }
}

function isMissing(value) {
  const text = cleanText(value).toLowerCase();
  return !text || ['-', '—', 'n/a', 'null'].includes(text);
}

async function saveMatchedRecord(connection, row, record) {
  const changes = {};
  const rowBol = normalizedBol(row.bol_number);
  const houseBol = normalizedBol(record.bolNumber);
  const masterBol = normalizedBol(record.masterBolNumber);
  if (houseBol && (rowBol === houseBol || (masterBol && (rowBol === houseBol + masterBol || rowBol === masterBol + houseBol)))) {
    changes.bol_number = record.bolNumber;
  }
  if (record.masterBolNumber && isMissing(row.master_bol_number)) changes.master_bol_number = record.masterBolNumber;
  for (const field of ['arrival_date', 'supplier_country', 'entry_port', 'exit_port', 'weight_value', 'weight_unit', 'quantity_value', 'quantity_unit', 'product_description']) {
    const sourceKey = {
      arrival_date: 'arrivalDate', supplier_country: 'supplierCountry', entry_port: 'entryPort', exit_port: 'exitPort',
      weight_value: 'weightValue', weight_unit: 'weightUnit', quantity_value: 'quantityValue', quantity_unit: 'quantityUnit',
      product_description: 'productDescription',
    }[field];
    const current = row[field];
    const missing = current === null || current === undefined ||
      (typeof current === 'string' && isMissing(current)) ||
      (field === 'product_description' && isMissing(current));
    if (missing && record[sourceKey] !== null && record[sourceKey] !== undefined && !isMissing(record[sourceKey])) {
      changes[field] = record[sourceKey];
    }
  }

  const raw = toObject(row.raw_json);
  if (row.source_url && row.source_url !== record.sourceUrl && !raw.original_source_url) {
    raw.original_source_url = row.source_url;
  }
  const sources = Array.isArray(raw.supplemental_sources) ? raw.supplemental_sources : [];
  raw.importinfo_hs_code_status = record.hsCodes.length ? 'reported' : 'not_reported_in_public_manifest';
  raw.supplemental_sources = [
    ...sources.filter(item => item?.source_url !== record.sourceUrl),
    {
      source: 'ImportInfo public manifest',
      source_url: record.sourceUrl,
      fetched_at: new Date().toISOString(),
      bol_number: record.bolNumber,
      master_bol_number: record.masterBolNumber,
      hs_codes: record.hsCodes,
      hs_code_status: raw.importinfo_hs_code_status,
    },
  ];

  const assignments = Object.keys(changes).map(field => `\`${field}\` = ?`);
  const params = Object.values(changes);
  assignments.push('source_url = ?');
  params.push(record.sourceUrl);
  assignments.push('raw_json = ?');
  params.push(JSON.stringify(raw), row.id);
  await connection.execute(`UPDATE iy_shipments SET ${assignments.join(', ')}, last_seen_at = UTC_TIMESTAMP() WHERE id = ?`, params);
  if (record.hsCodes.length) {
    await connection.execute(
      `INSERT IGNORE INTO iy_shipment_hs_codes (shipment_id, hs_code)
       VALUES ${record.hsCodes.map(() => '(?, ?)').join(',')}`,
      record.hsCodes.flatMap(code => [row.id, code])
    );
  }
}

function requestUrl(value) {
  const url = new URL(value, BASE_URL);
  if (url.protocol !== 'https:' || !['www.importinfo.com', 'importinfo.com'].includes(url.hostname) || url.username || url.password || url.port || url.hash) {
    throw Object.assign(new Error('ImportInfo redirected outside the approved public pages.'), { blocked: true });
  }
  if (url.pathname === '/companies' && [...url.searchParams.keys()].every(key => key === 's')) {
    url.hostname = 'www.importinfo.com';
    return url.href;
  }
  return parseImportInfoProfileUrl(url.href);
}

function createImportInfoClient({ delayMs = 3000 } = {}) {
  if (!Number.isSafeInteger(delayMs) || delayMs < 2000 || delayMs > 60000) throw new Error('ImportInfo delayMs must be between 2000 and 60000.');
  let rulesPromise;
  let lastRequestAt = 0;
  const waitForInterval = async () => {
    const waitMs = Math.max(0, delayMs - (Date.now() - lastRequestAt));
    if (waitMs) await new Promise(resolve => setTimeout(resolve, waitMs));
    lastRequestAt = Date.now();
  };
  const readRobots = async () => {
    let url = `${BASE_URL}/robots.txt`;
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      await waitForInterval();
      console.log(`[ImportInfo][规则] 请求地址：${url}`);
      const response = await axios.get(url, {
        timeout: 15000, maxRedirects: 0, maxContentLength: 1024 * 1024, responseType: 'text',
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/plain,*/*;q=0.8' }, validateStatus: () => true,
      }).catch(cause => { throw Object.assign(new Error(`Could not read ImportInfo robots.txt: ${cause.message}`), { url }); });
      if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
        const next = new URL(response.headers.location, url);
        if (next.protocol !== 'https:' || !['www.importinfo.com', 'importinfo.com'].includes(next.hostname) || next.pathname !== '/robots.txt' || next.search || next.hash || next.port || next.username || next.password) {
          throw Object.assign(new Error('ImportInfo robots.txt redirected outside the approved host/path; stopped.'), { url });
        }
        url = next.href;
        continue;
      }
      if (response.status === 404) return [];
      if (response.status !== 200 || typeof response.data !== 'string' || /<(?:!doctype|html|form|script)[\s>]/i.test(response.data)) {
        throw Object.assign(new Error(`ImportInfo robots.txt unavailable (HTTP ${response.status}); stopped.`), { statusCode: response.status, url });
      }
      return parseRobots(response.data, USER_AGENT);
    }
    throw new Error('ImportInfo robots.txt redirected too many times; stopped.');
  };
  const getRules = () => {
    if (!rulesPromise) {
      rulesPromise = readRobots().catch(error => {
        error.blocked = true;
        throw error;
      });
    }
    return rulesPromise;
  };
  return {
    async get(value) {
      let url = requestUrl(value);
      const rules = await getRules();
      for (let redirects = 0; redirects <= 3; redirects += 1) {
        if (!isAllowedByRobots(url, rules)) throw Object.assign(new Error(`ImportInfo robots.txt disallows ${url}; stopped.`), { blocked: true, statusCode: 403, url });
        await waitForInterval();
        console.log(`[ImportInfo][请求] ${url}`);
        let response;
        try {
          response = await axios.get(url, {
            timeout: 25000,
            maxRedirects: 0,
            maxContentLength: 8 * 1024 * 1024,
            responseType: 'text',
            headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.8' },
            validateStatus: () => true,
          });
        } catch (cause) {
          throw Object.assign(new Error(`ImportInfo request failed: ${cause.message}`), { networkFailure: true, url });
        }
        if ([401, 402, 403, 407, 423, 429, 430, 451, 456, 567].includes(response.status)) {
          const retryAfter = response.headers['retry-after'];
          const seconds = Number(retryAfter);
          const retryAfterMs = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : Math.max(0, Date.parse(retryAfter) - Date.now()) || 0;
          throw Object.assign(new Error(`ImportInfo returned HTTP ${response.status}; 本轮停止并保留检查点。`), { blocked: true, statusCode: response.status, retryAfterMs, url });
        }
        if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
          try { url = requestUrl(new URL(response.headers.location, url).href); } catch (error) {
            error.blocked = true;
            error.url = url;
            throw error;
          }
          continue;
        }
        const isHtml = /text\/html|application\/xhtml\+xml/.test(String(response.headers['content-type'] || ''));
        if (typeof response.data === 'string' && isHtml) {
          try { assertPublicPage(cheerio.load(response.data)); } catch (error) { error.url = url; throw error; }
        }
        if (response.status !== 200 || typeof response.data !== 'string' || !isHtml) {
          throw Object.assign(new Error(`Unexpected ImportInfo response: HTTP ${response.status}`), { statusCode: response.status, url });
        }
        return { url, html: response.data };
      }
      throw new Error('ImportInfo redirected too many times.');
    },
  };
}

async function fetchImportInfoProfile(profileUrl, client = createImportInfoClient()) {
  const { url, html } = await client.get(parseImportInfoProfileUrl(profileUrl));
  // A profile redirecting to a directory is not a company match.
  parseImportInfoProfileUrl(url);
  const $ = cheerio.load(html);
  return { url, name: cleanText($('h1').first().text()), records: parseImportInfoProfile(html, url) };
}

function normalizeCompanyName(value) {
  const aliases = { CO: 'COMPANY', LTD: 'LIMITED', CORP: 'CORPORATION', INC: 'INCORPORATED' };
  return cleanText(value).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' AND ')
    .toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim().split(/\s+/).map(word => aliases[word] || word).join(' ');
}

async function findImportInfoProfile(client, entity, knownProfileUrl) {
  const name = cleanText(entity.name) || cleanText(entity.slug).replace(/-/g, ' ');
  const expectedName = normalizeCompanyName(name);
  if (expectedName.length < 3) return null;
  const tried = new Set();
  const tryProfile = async value => {
    let url;
    try { url = parseImportInfoProfileUrl(value); } catch (_) { return null; }
    if (tried.has(url)) return null;
    tried.add(url);
    try {
      const profile = await fetchImportInfoProfile(url, client);
      tried.add(profile.url);
      if (normalizeCompanyName(profile.name) === expectedName) return profile;
      console.log(`[ImportInfo][查找] 名称不一致，跳过 ${profile.url}（${profile.name}）。`);
      return null;
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) return null;
      throw error;
    }
  };
  if (knownProfileUrl) {
    const known = await tryProfile(knownProfileUrl);
    if (known) return known;
  }
  const directoryUrl = new URL('/companies', BASE_URL);
  directoryUrl.searchParams.set('s', name.slice(0, 512));
  const { html } = await client.get(directoryUrl.href);
  const $ = cheerio.load(html);
  const matches = new Set();
  $('table tbody tr td:first-child a[href]').each((_, element) => {
    if (normalizeCompanyName($(element).text()) !== expectedName) return;
    try { matches.add(parseImportInfoProfileUrl(new URL($(element).attr('href'), BASE_URL).href)); } catch (_) { /* Other directory links are ignored. */ }
  });
  if (matches.size > 1) {
    console.log(`[ImportInfo][查找] ${name} 有多个同名档案，跳过自动匹配，可填写链接手动补充。`);
    return null;
  }
  if (matches.size === 1) return tryProfile([...matches][0]);
  // Bounded fallback for profiles not included in the public directory results.
  const nameSlug = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const fallbackMatches = new Map();
  for (const slug of [...new Set([nameSlug, entity.slug])].filter(value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]*$/i.test(value)).slice(0, 2)) {
    const profile = await tryProfile(`${BASE_URL}/${slug}`);
    if (profile) fallbackMatches.set(profile.url, profile);
  }
  if (fallbackMatches.size === 1) return [...fallbackMatches.values()][0];
  if (fallbackMatches.size > 1) console.log(`[ImportInfo][查找] ${name} 的候选地址对应多个同名档案，跳过自动匹配，可填写链接手动补充。`);
  return null;
}

async function applyImportInfoProfile({ url, records }, { entityId } = {}) {
  if (!records.length) {
    console.log(`No public bill-of-lading detail blocks were available at ${url}.`);
    return { records: 0, matched: 0 };
  }

  const pool = getPool();
  const connection = await pool.getConnection();
  let matched = 0;
  const updatedRows = new Set();
  if (entityId !== undefined && !/^[1-9]\d*$/.test(String(entityId))) {
    connection.release();
    throw new Error('Invalid entityId for ImportInfo enrichment.');
  }
  try {
    const recordsWithIdentifiers = records.map(record => {
      const identifiers = [record.bolNumber, record.masterBolNumber]
        .map(value => String(value || '').trim())
        .filter(value => /^[A-Z0-9]{6,64}$/i.test(value));
      return { record, identifiers: [...new Set(identifiers)] };
    }).filter(item => item.identifiers.length);
    for (let start = 0; start < recordsWithIdentifiers.length; start += 20) {
      const chunk = recordsWithIdentifiers.slice(start, start + 20);
      const identifiers = [...new Set(chunk.flatMap(item => item.identifiers))];
      const slots = identifiers.map(() => '?').join(',');
      const params = [...identifiers, ...identifiers, ...identifiers.map(value => `${value}%`), ...identifiers.map(value => `${value}%`)];
      const entityClause = entityId === undefined ? '' : ' AND (company_entity_id = ? OR supplier_entity_id = ?)';
      if (entityId !== undefined) params.push(entityId, entityId);
      const [rows] = await connection.execute(
        `SELECT id, bol_number, master_bol_number, arrival_date, supplier_country, entry_port, exit_port,
          weight_value, weight_unit, quantity_value, quantity_unit, product_description, source_url, raw_json
         FROM iy_shipments
         WHERE (bol_number IN (${slots}) OR master_bol_number IN (${slots})
           OR bol_number LIKE ?${identifiers.length > 1 ? ' OR bol_number LIKE ?'.repeat(identifiers.length - 1) : ''}
           OR master_bol_number LIKE ?${identifiers.length > 1 ? ' OR master_bol_number LIKE ?'.repeat(identifiers.length - 1) : ''})${entityClause}`,
        params
      );
      for (const item of chunk) {
        for (const row of rows) {
          if (updatedRows.has(row.id) || !matchesRecord(row, item.record)) continue;
          await connection.beginTransaction();
          try {
            await saveMatchedRecord(connection, row, item.record);
            await connection.commit();
            updatedRows.add(row.id);
            matched += 1;
          } catch (error) {
            await connection.rollback();
            throw error;
          }
        }
      }
    }
  } finally {
    connection.release();
  }
  console.log(`ImportInfo public profiles: ${records.length} manifest(s), ${matched} matched shipment row(s) updated.`);
  return { records: records.length, matched };
}

async function enrichFromImportInfo(profileUrl) {
  return applyImportInfoProfile(await fetchImportInfoProfile(profileUrl));
}

module.exports = { parseImportInfoProfileUrl, parseImportInfoProfile, enrichFromImportInfo, createImportInfoClient, findImportInfoProfile, applyImportInfoProfile };
