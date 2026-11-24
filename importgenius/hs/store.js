'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const database = require('../database/db');
const source = require('./source');

const TABLES = ['ig_hs_releases', 'ig_hs_tariff_nodes', 'ig_hs_scan_state', 'ig_hs_dirty', 'ig_hs_jobs', 'ig_hs_assessments', 'ig_hs_company_profiles', 'ig_hs_company_codes'];
const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const fail = (message, code = 'HS_NOT_INITIALIZED', status = 503) => Object.assign(new Error(message), { code, status });
const q = async (connection, sql, params = []) => (await connection.execute(sql, params))[0];
const iso = value => value ? (value instanceof Date ? value : new Date(`${String(value).replace(' ', 'T').replace(/Z$/, '')}Z`)).toISOString() : null;
const sqlDate = value => new Date(value).toISOString().slice(0, 23).replace('T', ' ');
async function transaction(connection, work) {
  await connection.beginTransaction();
  try { const result = await work(connection); await connection.commit(); return result; }
  catch (error) { await connection.rollback().catch(() => {}); throw error; }
}
async function connectionWork(provided, work) {
  if (provided) return work(provided);
  const connection = await database.getPool().getConnection();
  try { return await work(connection); } finally { connection.release(); }
}
async function existingTables(connection = database.getPool(), names = TABLES) {
  const rows = await q(connection, `SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${names.map(() => '?').join(',')})`, names);
  return new Set(rows.map(row => row.name));
}
async function isInitialized(connection) { return (await existingTables(connection)).size === TABLES.length; }
async function requireReady(connection) { if (!await isInitialized(connection)) throw fail('HS 侧表尚未初始化，请先执行“同步美国官方税则”。'); }
async function initialize() {
  return connectionWork(null, async connection => {
    const [column] = await q(connection, "SELECT COLUMN_TYPE AS id_type FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'importgenius' AND COLUMN_NAME = 'id'");
    if (!/^(tinyint|smallint|mediumint|int|integer|bigint)(\(\d+\))?( unsigned)?$/i.test(column?.id_type || '')) throw fail('ImportGenius 主表 id 类型缺失或不受支持。', 'HS_SOURCE_SCHEMA_INVALID');
    const ddl = (await fs.readFile(path.join(__dirname, 'database/schema.sql'), 'utf8')).replace(/\{\{COMPANY_ID_TYPE\}\}/g, column.id_type).replace(/^--.*$/gm, '');
    for (const statement of ddl.split(';').map(text => text.trim()).filter(Boolean)) await connection.query(statement);
    return { initialized: true, companyIdType: column.id_type, tables: TABLES };
  });
}
async function acquireWorker() {
  const connection = await database.getPool().getConnection();
  try {
    const [[{ dbName }]] = await connection.query('SELECT DATABASE() AS dbName');
    const name = `ig-hs:${digest(dbName).slice(0, 45)}`;
    const [lock] = await q(connection, 'SELECT GET_LOCK(?, 0) AS acquired', [name]);
    if (Number(lock.acquired) !== 1) throw fail('已有 HS 同步或归类任务正在执行，请稍后继续。', 'HS_WORKER_LOCKED', 409);
    let released = false;
    return { connection, release: async () => { if (released) return; released = true; try { await q(connection, 'SELECT RELEASE_LOCK(?) AS released', [name]); } finally { connection.release(); } } };
  } catch (error) { connection.release(); throw error; }
}
async function enqueueDirty(connection, companyIds, { reason = 'source_update', markStale = true } = {}) {
  const ids = [...new Set(companyIds.map(source.companyId))];
  if (!ids.length) return { queued: 0, available: true };
  const tables = await existingTables(connection, ['ig_hs_dirty', 'ig_hs_company_profiles']);
  if (!tables.has('ig_hs_dirty')) return { queued: 0, available: false };
  for (let start = 0; start < ids.length; start += 200) {
    const chunk = ids.slice(start, start + 200);
    await q(connection, `INSERT INTO ig_hs_dirty (company_id, reason, queued_at, updated_at) VALUES ${chunk.map(() => '(?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))').join(',')} ON DUPLICATE KEY UPDATE generation = generation + 1, reason = VALUES(reason), updated_at = UTC_TIMESTAMP(3), not_before = NULL, last_error = NULL`, chunk.flatMap(id => [id, reason]));
    if (tables.has('ig_hs_company_profiles')) {
      await q(connection, `INSERT IGNORE INTO ig_hs_company_profiles (company_id, status, profile_json, updated_at) VALUES ${chunk.map(() => "(?, 'pending', '{}', UTC_TIMESTAMP(3))").join(',')}`, chunk);
      if (markStale) await q(connection, `UPDATE ig_hs_company_profiles SET status = CASE WHEN current_job_key IS NULL THEN 'pending' ELSE 'stale' END, updated_at = UTC_TIMESTAMP(3) WHERE company_id IN (${chunk.map(() => '?').join(',')})`, chunk);
    }
  }
  return { queued: ids.length, available: true };
}
function releaseInfo(row) {
  return row ? { ...(parse(row.metadata_json) || {}), releaseId: row.release_id, sourceUrl: row.source_url, sha256: row.sha256, downloadedAt: iso(row.downloaded_at), nodeCount: Number(row.node_count) } : null;
}
async function saveReference(reference, provided) {
  if (!reference || !/^[\x20-\x7e]{1,96}$/.test(reference.releaseId || '') || !/^[a-f0-9]{64}$/i.test(reference.sha256 || '') || !Array.isArray(reference.nodes) || reference.nodes.length < 1000 || reference.nodes.length > 100000) throw fail('官方税则结构、版本或条目数量无效，未切换活动版。', 'HS_REFERENCE_INVALID');
  const official = new URL(reference.sourceUrl);
  if (official.protocol !== 'https:' || !/(^|\.)usitc\.gov$/.test(official.hostname) || official.username || official.password) throw fail('税则来源必须是 USITC 官方 HTTPS 地址。', 'HS_REFERENCE_INVALID');
  return connectionWork(provided, connection => transaction(connection, async () => {
    const [old] = await q(connection, 'SELECT * FROM ig_hs_releases WHERE release_id = ? FOR UPDATE', [reference.releaseId]);
    if (old && old.sha256 !== reference.sha256) throw fail('同一官方版本标识对应不同内容，请保留旧版并核实下载版本。', 'HS_REFERENCE_CHANGED');
    if (!old) {
      const { nodes, releaseId, sourceUrl, sha256, downloadedAt, ...metadata } = reference;
      await q(connection, 'INSERT INTO ig_hs_releases (release_id, source_url, sha256, downloaded_at, node_count, metadata_json) VALUES (?, ?, ?, ?, ?, ?)', [releaseId, sourceUrl, sha256, sqlDate(downloadedAt || new Date()), nodes.length, JSON.stringify(metadata)]);
      for (let start = 0; start < nodes.length; start += 100) {
        const chunk = nodes.slice(start, start + 100);
        await q(connection, `INSERT INTO ig_hs_tariff_nodes (release_id, node_index, code, node_json) VALUES ${chunk.map(() => '(?, ?, ?, ?)').join(',')}`, chunk.flatMap((node, index) => [releaseId, start + index, node.code ? String(node.code).slice(0, 16) : null, JSON.stringify(node)]));
      }
    }
    await q(connection, 'UPDATE ig_hs_releases SET active = 0 WHERE active = 1 AND release_id <> ?', [reference.releaseId]);
    await q(connection, 'UPDATE ig_hs_releases SET active = 1 WHERE release_id = ?', [reference.releaseId]);
    await q(connection, "UPDATE ig_hs_company_profiles SET status = 'stale', updated_at = UTC_TIMESTAMP(3) WHERE current_job_key IS NOT NULL AND (release_id <> ? OR release_id IS NULL)", [reference.releaseId]);
    return { releaseId: reference.releaseId, nodeCount: reference.nodes.length, sha256: reference.sha256, activated: true, reused: Boolean(old) };
  }));
}
async function getActiveReference({ includeNodes = true } = {}, provided) {
  const connection = provided || database.getPool();
  if (!await isInitialized(connection)) return null;
  const [row] = await q(connection, 'SELECT r.*, CAST(downloaded_at AS CHAR) AS downloaded_at FROM ig_hs_releases r WHERE active = 1 ORDER BY r.downloaded_at DESC LIMIT 1');
  if (!row) return null;
  const info = releaseInfo(row);
  if (includeNodes) info.nodes = (await q(connection, 'SELECT node_json FROM ig_hs_tariff_nodes WHERE release_id = ? ORDER BY node_index', [row.release_id])).map(item => parse(item.node_json));
  return info;
}
async function prepareScan(connection, { releaseId, classifierVersion, refresh = false }) {
  return transaction(connection, async () => {
    const high = await source.highWaterId(connection);
    const [scan] = await q(connection, "SELECT s.*, CAST(cursor_id AS CHAR) AS cursor_id, CAST(high_water_id AS CHAR) AS high_water_id FROM ig_hs_scan_state s WHERE scan_key = 'companies' FOR UPDATE");
    const reset = refresh || !scan || scan.release_id !== releaseId || scan.classifier_version !== classifierVersion;
    if (reset) {
      await q(connection, "INSERT INTO ig_hs_scan_state (scan_key, cursor_id, high_water_id, release_id, classifier_version, updated_at) VALUES ('companies', 0, ?, ?, ?, UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE cursor_id = 0, high_water_id = VALUES(high_water_id), release_id = VALUES(release_id), classifier_version = VALUES(classifier_version), scan_complete = 0, updated_at = UTC_TIMESTAMP(3)", [high, releaseId, classifierVersion]);
      await q(connection, "UPDATE ig_hs_company_profiles SET status = 'stale', updated_at = UTC_TIMESTAMP(3) WHERE current_job_key IS NOT NULL AND (release_id <> ? OR classifier_version <> ?)", [releaseId, classifierVersion]);
    } else if (BigInt(high) > BigInt(scan.high_water_id)) await q(connection, "UPDATE ig_hs_scan_state SET high_water_id = ?, scan_complete = 0, updated_at = UTC_TIMESTAMP(3) WHERE scan_key = 'companies'", [high]);
    // This connection owns the worker named lock; unfinished local classification
    // has no external side effect and can safely resume after an earlier crash.
    await q(connection, "UPDATE ig_hs_jobs SET status = 'pending' WHERE status = 'running'");
    return { reset, highWaterId: high };
  });
}
async function scanBatch(connection, limit) {
  return transaction(connection, async () => {
    const [scan] = await q(connection, "SELECT s.*, CAST(cursor_id AS CHAR) AS cursor_id, CAST(high_water_id AS CHAR) AS high_water_id FROM ig_hs_scan_state s WHERE scan_key = 'companies' FOR UPDATE");
    if (!scan || scan.scan_complete) return { scanned: 0, complete: Boolean(scan?.scan_complete) };
    const rows = await source.readCompanies({ afterId: String(scan.cursor_id), highWaterId: String(scan.high_water_id), limit }, connection);
    await enqueueDirty(connection, rows.map(row => row.id), { reason: 'keyset_scan', markStale: false });
    const cursor = rows.length ? rows[rows.length - 1].id : String(scan.high_water_id);
    const complete = !rows.length || BigInt(cursor) >= BigInt(scan.high_water_id);
    await q(connection, "UPDATE ig_hs_scan_state SET cursor_id = ?, scan_complete = ?, updated_at = UTC_TIMESTAMP(3) WHERE scan_key = 'companies'", [cursor, complete ? 1 : 0]);
    return { scanned: rows.length, cursorId: cursor, highWaterId: String(scan.high_water_id), complete };
  });
}
async function pendingCompanies(connection, limit = 200, { failureCutoff } = {}) {
  const failed = failureCutoff ? '(not_before <= UTC_TIMESTAMP(3) AND not_before < ?)' : 'not_before <= UTC_TIMESTAMP(3)';
  return q(connection, `SELECT CAST(company_id AS CHAR) AS companyId, CAST(generation AS CHAR) AS generation FROM ig_hs_dirty WHERE not_before IS NULL OR ${failed} ORDER BY company_id LIMIT ${Math.min(1000, Math.max(1, Number(limit)))}`, failureCutoff ? [failureCutoff] : []);
}
function jobKey({ companyId, inputHash, releaseId, classifierVersion }) { return digest(JSON.stringify([String(companyId), inputHash, releaseId, classifierVersion])); }
async function startJob(connection, job, { refresh = false } = {}) {
  const key = jobKey(job);
  const [existing] = await q(connection, 'SELECT * FROM ig_hs_jobs WHERE job_key = ?', [key]);
  if (existing?.status === 'completed' && !refresh) {
    const result = parse(existing.result_json);
    result.assessments = (await q(connection, 'SELECT assessment_json FROM ig_hs_assessments WHERE job_key = ? ORDER BY evidence_index', [key])).map(row => parse(row.assessment_json));
    return { key, cached: result };
  }
  await q(connection, "INSERT INTO ig_hs_jobs (job_key, company_id, input_hash, release_id, classifier_version, status, started_at) VALUES (?, ?, ?, ?, ?, 'running', UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE status = 'running', attempts = attempts + 1, last_error = NULL, started_at = UTC_TIMESTAMP(3), finished_at = NULL", [key, String(job.companyId), job.inputHash, job.releaseId, job.classifierVersion]);
  return { key, cached: null };
}
async function saveResult(connection, job, result, { cached = false } = {}) {
  return transaction(connection, async () => {
    const [dirty] = await q(connection, 'SELECT CAST(generation AS CHAR) AS generation FROM ig_hs_dirty WHERE company_id = ? FOR UPDATE', [job.companyId]);
    const current = await source.readCompany(job.companyId, connection);
    const changed = !current || source.sourceFingerprint(current) !== job.inputHash || !dirty || String(dirty.generation) !== String(job.generation);
    const profile = { ...result.profile, storedShipments: result.storedShipments ?? result.profile.storedShipments, describedShipments: result.describedShipments ?? result.profile.describedShipments, inputHash: job.inputHash, classifierVersion: job.classifierVersion, releaseId: job.releaseId };
    if (!cached) {
      await q(connection, 'DELETE FROM ig_hs_assessments WHERE job_key = ?', [job.key]);
      const evidence = result.assessments || [];
      for (let start = 0; start < evidence.length; start += 50) {
        const chunk = evidence.slice(start, start + 50);
        await q(connection, `INSERT INTO ig_hs_assessments (job_key, company_id, evidence_index, evidence_id, assessment_json, assessed_at) VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, UTC_TIMESTAMP(3))').join(',')}`, chunk.flatMap((item, index) => [job.key, job.companyId, start + index, /^[\x20-\x7e]{1,128}$/.test(item.evidenceId || '') ? item.evidenceId : digest(JSON.stringify(item)), JSON.stringify(item)]));
      }
      const { assessments, ...summary } = result;
      await q(connection, "UPDATE ig_hs_jobs SET status = 'completed', result_json = ?, finished_at = UTC_TIMESTAMP(3), last_error = NULL WHERE job_key = ?", [JSON.stringify({ ...summary, profile }), job.key]);
    }
    if (changed) {
      if (current) await enqueueDirty(connection, [job.companyId], { reason: 'changed_during_classification' });
      else await q(connection, 'DELETE FROM ig_hs_dirty WHERE company_id = ? AND generation = ?', [job.companyId, job.generation]);
      return { published: false, changed: true };
    }
    const status = ['classified', 'partial', 'unknown', 'no_data'].includes(profile.status) ? profile.status : 'unknown';
    await q(connection, 'INSERT INTO ig_hs_company_profiles (company_id, current_job_key, input_hash, release_id, classifier_version, status, profile_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE current_job_key = VALUES(current_job_key), input_hash = VALUES(input_hash), release_id = VALUES(release_id), classifier_version = VALUES(classifier_version), status = VALUES(status), profile_json = VALUES(profile_json), updated_at = UTC_TIMESTAMP(3)', [job.companyId, job.key, job.inputHash, job.releaseId, job.classifierVersion, status, JSON.stringify(profile)]);
    await q(connection, 'DELETE FROM ig_hs_company_codes WHERE company_id = ?', [job.companyId]);
    const codes = new Map((result.codes || profile.codes || []).filter(code => /^\d{6}$/.test(String(code.hs6 || ''))).map(code => [String(code.hs6), code]));
    for (const [hs6, code] of codes) await q(connection, 'INSERT INTO ig_hs_company_codes (company_id, hs6, status, shipment_count, last_seen, description, code_json) VALUES (?, ?, ?, ?, ?, ?, ?)', [job.companyId, hs6, code.status || 'candidate', Number(code.shipmentCount) || 0, code.lastSeen == null ? null : String(code.lastSeen).slice(0, 64), code.description || '', JSON.stringify(code)]);
    await q(connection, 'DELETE FROM ig_hs_dirty WHERE company_id = ? AND generation = ?', [job.companyId, job.generation]);
    return { published: true, status };
  });
}
async function failJob(connection, job, error) {
  const reason = String(error.code || 'CLASSIFICATION_FAILED').slice(0, 100);
  return transaction(connection, async () => {
    await q(connection, "UPDATE ig_hs_jobs SET status = 'failed', last_error = ?, finished_at = UTC_TIMESTAMP(3) WHERE job_key = ?", [reason, job.key]);
    await q(connection, 'UPDATE ig_hs_dirty SET not_before = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 5 MINUTE), last_error = ? WHERE company_id = ? AND generation = ?', [reason, job.companyId, job.generation]);
    await q(connection, "UPDATE ig_hs_company_profiles p JOIN ig_hs_dirty d ON d.company_id = p.company_id SET p.status = 'failed', p.updated_at = UTC_TIMESTAMP(3) WHERE p.company_id = ? AND d.generation = ?", [job.companyId, job.generation]);
  });
}
function profileView(row) { return row ? { primaryHs6: null, codes: [], storedShipments: null, describedShipments: null, unknownShipments: null, ...(parse(row.profile_json) || {}), status: row.status, releaseId: row.release_id, classifierVersion: row.classifier_version, inputHash: row.input_hash, updatedAt: iso(row.updated_at) } : null; }
async function companySummaries(ids) {
  if (!Array.isArray(ids) || ids.length > 1000) throw fail('公司数量超过查询上限。', 'HS_QUERY_INVALID', 400);
  if (!ids.length || !await isInitialized()) return new Map();
  const rows = await q(database.getPool(), `SELECT p.*, CAST(company_id AS CHAR) AS company_id, CAST(updated_at AS CHAR) AS updated_at FROM ig_hs_company_profiles p WHERE company_id IN (${ids.map(() => '?').join(',')})`, ids.map(source.companyId));
  return new Map(rows.map(row => [String(row.company_id), profileView(row)]));
}
async function companyDetail(id, { page = 1, pageSize = 20 } = {}) {
  await requireReady();
  id = source.companyId(id); page = Number(page); pageSize = Number(pageSize);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) throw fail('证据分页参数无效。', 'HS_QUERY_INVALID', 400);
  const company = await source.readCompany(id);
  if (!company) throw fail('ImportGenius 公司不存在。', 'HS_COMPANY_NOT_FOUND', 404);
  const [row] = await q(database.getPool(), 'SELECT p.*, CAST(updated_at AS CHAR) AS updated_at FROM ig_hs_company_profiles p WHERE company_id = ?', [id]);
  const codes = (await q(database.getPool(), 'SELECT code_json FROM ig_hs_company_codes WHERE company_id = ? ORDER BY shipment_count DESC, hs6', [id])).map(value => parse(value.code_json));
  let total = 0, assessments = [];
  if (row?.current_job_key) {
    const [count] = await q(database.getPool(), 'SELECT COUNT(*) AS count FROM ig_hs_assessments WHERE job_key = ?', [row.current_job_key]); total = Number(count.count);
    assessments = (await q(database.getPool(), `SELECT assessment_json FROM ig_hs_assessments WHERE job_key = ? ORDER BY evidence_index LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, [row.current_job_key])).map(value => parse(value.assessment_json));
  }
  const [release] = row?.release_id ? await q(database.getPool(), 'SELECT r.*, CAST(downloaded_at AS CHAR) AS downloaded_at FROM ig_hs_releases r WHERE release_id = ?', [row.release_id]) : [];
  const { raw, ...identity } = company;
  return { initialized: true, company: identity, companyId: id, profile: profileView(row), codes, assessments, total, page, pageSize, release: releaseInfo(release) };
}
async function status() {
  if (!await isInitialized()) return { initialized: false, activeRelease: null, queue: null, companies: null, scan: null };
  const pool = database.getPool();
  const activeRelease = await getActiveReference({ includeNodes: false });
  const companies = { classified: 0, partial: 0, unknown: 0, no_data: 0, pending: 0, failed: 0, stale: 0, unanalysed: 0, total: 0 };
  const groups = await q(pool, 'SELECT status, COUNT(*) AS count FROM ig_hs_company_profiles GROUP BY status');
  for (const row of groups) companies[row.status] = Number(row.count);
  const [[count]] = await pool.query('SELECT COUNT(*) AS count FROM importgenius'); companies.total = Number(count.count);
  const profiled = groups.reduce((sum, row) => sum + Number(row.count), 0); companies.unanalysed = Math.max(0, companies.total - profiled);
  const [dirty] = await q(pool, 'SELECT COUNT(*) AS count FROM ig_hs_dirty');
  const [current] = await q(pool, "SELECT COALESCE(SUM(last_error IS NOT NULL), 0) AS failed, (SELECT COUNT(DISTINCT j.company_id) FROM ig_hs_jobs j JOIN ig_hs_dirty d ON d.company_id = j.company_id WHERE j.status = 'running') AS running FROM ig_hs_dirty");
  const queue = { dirty: Number(dirty.count), pending: Math.max(0, Number(dirty.count) - Number(current.failed) - Number(current.running)), running: Number(current.running), failed: Number(current.failed) };
  const [scan] = await q(pool, "SELECT s.*, CAST(cursor_id AS CHAR) AS cursor_id, CAST(high_water_id AS CHAR) AS high_water_id, CAST(updated_at AS CHAR) AS updated_at FROM ig_hs_scan_state s WHERE scan_key = 'companies'");
  return { initialized: true, activeRelease, queue, companies, scan: scan ? { cursorId: String(scan.cursor_id), highWaterId: String(scan.high_water_id), complete: Boolean(scan.scan_complete), releaseId: scan.release_id, classifierVersion: scan.classifier_version, updatedAt: iso(scan.updated_at) } : null };
}
module.exports = { initialize, isInitialized, requireReady, saveReference, getActiveReference, status, companySummaries, companyDetail, enqueueDirty, acquireWorker, prepareScan, scanBatch, pendingCompanies, startJob, saveResult, failJob, jobKey, closePool: database.closePool };
