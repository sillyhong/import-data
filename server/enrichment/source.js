const fs = require('fs/promises');
const crypto = require('crypto');

function normalizeSource(value) {
  const id = String(value.importgenius_id ?? value.id ?? '').trim();
  const company = String(value.company_raw ?? value.company ?? '').trim();
  if (!/^\d+$/.test(id) || !company || company.length > 512) throw new Error('Source must contain a numeric id and company name');
  const products = value.product_samples || [];
  return {
    id, company_raw: company,
    address_raw: String(value.address_raw ?? value.contactInfo ?? '').slice(0, 4000),
    source_country: String(value.source_country ?? value.country ?? ''),
    source_profile: String(value.source_profile ?? value.url ?? ''),
    source_most_recent_date: value.source_most_recent_date ?? value.mostRecentDate ?? null,
    source_total_shipments: value.source_total_shipments ?? value.totalShipments ?? null,
    product_samples: products.slice(0, 10).map(p => ({ product_description: p.product_description ?? p.ProductDescription ?? '' })),
  };
}
function sourceHash(source) { return crypto.createHash('sha256').update(JSON.stringify(normalizeSource(source))).digest('hex'); }
function parseIds(value) {
  const ids = Array.isArray(value) ? value.map(String) : String(value || '').split(',').map(s => s.trim()).filter(Boolean);
  if (ids.some(id => !/^\d+$/.test(id)) || ids.length > 100) throw new Error('Source IDs must be at most 100 numeric IDs');
  return [...new Set(ids)];
}
async function loadSources(config, settings, dependencies = {}) {
  const ids = parseIds(config.sourceIds);
  if (config.sourceFile) {
    const data = JSON.parse(await fs.readFile(config.sourceFile, 'utf8'));
    const rows = Array.isArray(data) ? data : data.samples;
    if (!Array.isArray(rows)) throw new Error('Source file must be an array or contain samples[]');
    const normalized = rows.map(normalizeSource).filter(s => !ids.length || ids.includes(s.id));
    if (ids.some(id => !normalized.some(s => s.id === id))) throw new Error('Requested source ID is missing from source file');
    return normalized.slice(0, config.maxCompanies);
  }
  if (!ids.length) throw new Error('Provide --source-file or explicit --ids; automatic whole-database scans are not enabled');
  const mysql = dependencies.mysql || require('mysql2/promise');
  const connection = await mysql.createConnection(settings);
  try {
    await connection.query('START TRANSACTION READ ONLY');
    const [rows] = await connection.execute(`SELECT id, company, country, mostRecentDate, totalShipments, url, contactInfo, raw FROM importgenius WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    const normalized = rows.map(row => {
      let raw = row.raw;
      if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch (_) { raw = {}; } }
      return normalizeSource({ ...row, product_samples: (raw?.shipments || []).slice(0, 10).map(s => ({ product_description: s.ProductDescription })) });
    });
    if (ids.some(id => !normalized.some(s => s.id === id))) throw new Error('Requested source ID was not found');
    return normalized.slice(0, config.maxCompanies);
  } finally { await connection.rollback().catch(() => {}); await connection.end(); }
}
module.exports = { normalizeSource, sourceHash, parseIds, loadSources };
