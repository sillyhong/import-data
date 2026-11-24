'use strict';
const crypto = require('node:crypto');
const database = require('../database/db');

function parseRaw(value) {
  if (typeof value === 'string') {
    try { return JSON.parse(value); }
    catch (_) { return { _invalidJson: value }; }
  }
  return value && typeof value === 'object' ? value : {};
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return typeof value === 'bigint' ? String(value) : value;
}
function sourceFingerprint(row) {
  const input = { id: String(row.id), raw: parseRaw(row.raw), company: row.company ?? '', url: row.url ?? '', country: row.country ?? '', totalShipments: String(row.totalShipments ?? 0), mostRecentDate: row.mostRecentDate ?? null };
  return crypto.createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');
}
function normalizeRow(row) { return row ? { ...row, id: String(row.id), raw: parseRaw(row.raw) } : null; }
function companyId(value) {
  const text = String(value ?? '');
  if (!/^\d{1,20}$/.test(text) || BigInt(text) > 18446744073709551615n || (typeof value === 'number' && !Number.isSafeInteger(value))) throw Object.assign(new Error('公司主键须为有效的 MySQL 无符号整数。'), { status: 400 });
  return text;
}
async function highWaterId(connection = database.getPool()) {
  const [[row]] = await connection.query('SELECT CAST(COALESCE(MAX(id), 0) AS CHAR) AS id FROM importgenius');
  return String(row.id);
}
async function readCompanies({ afterId = '0', highWaterId: high = '18446744073709551615', limit = 200 } = {}, connection = database.getPool()) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('单批公司数量必须为 1 到 1000。');
  // Qualify the numeric source column: ORDER BY the string output alias would skip IDs.
  const [rows] = await connection.execute(`SELECT CAST(i.id AS CHAR) AS id, i.raw, i.company, i.url, i.country, i.totalShipments, i.mostRecentDate FROM importgenius i WHERE i.id > CAST(? AS UNSIGNED) AND i.id <= CAST(? AS UNSIGNED) ORDER BY i.id LIMIT ${limit}`, [companyId(afterId), companyId(high)]);
  return rows.map(normalizeRow);
}
async function readCompany(id, connection = database.getPool()) {
  const [rows] = await connection.execute('SELECT CAST(id AS CHAR) AS id, raw, company, url, country, totalShipments, mostRecentDate FROM importgenius WHERE id = CAST(? AS UNSIGNED)', [companyId(id)]);
  return normalizeRow(rows[0]);
}
module.exports = { parseRaw, canonical, sourceFingerprint, normalizeRow, companyId, highWaterId, readCompanies, readCompany };
