const database = require('../database/db');
const importInfo = require('./importinfo');
const { normalizeImportInfoParams } = require('./profileUrl');

const REFRESH_DAYS = 4;
const MINIMUM_BLOCKED_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const MAX_CONSECUTIVE_SITE_FAILURES = 3;
const BATCH_LOCK = 'import-data:importyeti:importinfo-enrichment';

const HAS_IDENTIFIER = `(COALESCE(s.bol_number, '') REGEXP '[A-Za-z0-9]{6,}' OR COALESCE(s.master_bol_number, '') REGEXP '[A-Za-z0-9]{6,}')`;
const HAS_SHIPMENTS = `(
  EXISTS (SELECT 1 FROM iy_shipments s WHERE s.company_entity_id = e.id AND ${HAS_IDENTIFIER})
  OR EXISTS (SELECT 1 FROM iy_shipments s WHERE s.supplier_entity_id = e.id AND ${HAS_IDENTIFIER})
)`;
const HAS_NEW_SHIPMENTS = `(
  EXISTS (SELECT 1 FROM iy_shipments s WHERE s.company_entity_id = e.id AND s.id > q.last_shipment_id AND ${HAS_IDENTIFIER})
  OR EXISTS (SELECT 1 FROM iy_shipments s WHERE s.supplier_entity_id = e.id AND s.id > q.last_shipment_id AND ${HAS_IDENTIFIER})
)`;
const ENTITY_COLUMNS = 'CAST(e.id AS CHAR) AS id, e.entity_type, e.slug, e.name, e.address, e.country_code, e.source_url';

function dueDateText(value) {
  if (!value) return '—';
  // MySQL DATETIME values are UTC strings; keep that timezone explicit in logs.
  return value instanceof Date ? value.toISOString() : `${String(value).replace(' ', 'T')}Z`;
}

function entityLabel(entity) {
  const name = String(entity.name || entity.slug || '').replace(/[\r\n]+/g, ' ').trim();
  return `${entity.entity_type}/${entity.id}${name ? ` ${name}` : ''}`;
}

async function selectCandidates(pool, maxTargets, retryFailed) {
  const candidates = [];
  // The dedicated batch lock also covers CLI runs, so an explicit rerun can
  // safely recover processing entries left by a killed worker.
  await pool.execute(
    `UPDATE iy_importinfo_enrichment
     SET status = 'pending', next_attempt_at = NULL,
       last_error = 'Recovered interrupted ImportInfo batch; continue from saved checkpoint.', updated_at = UTC_TIMESTAMP()
     WHERE status = 'processing'`
  );

  const [resumable] = await pool.execute(
    `SELECT ${ENTITY_COLUMNS}, q.profile_url, q.last_shipment_id
     FROM iy_importinfo_enrichment q JOIN iy_entities e ON e.id = q.entity_id
     WHERE e.entity_type IN ('company', 'supplier')
       AND (q.status = 'pending' OR (q.status = 'blocked' AND q.next_attempt_at <= UTC_TIMESTAMP())
         ${retryFailed ? "OR (q.status = 'failed' AND (q.next_attempt_at IS NULL OR q.next_attempt_at <= UTC_TIMESTAMP()))" : ''})
       AND ${HAS_SHIPMENTS}
     ORDER BY CASE WHEN q.status = 'failed' THEN 1 ELSE 0 END, q.updated_at ASC, q.entity_id ASC LIMIT ${maxTargets}`
  );
  candidates.push(...resumable);
  let remaining = maxTargets - candidates.length;
  if (!remaining) return candidates;

  const [fresh] = await pool.execute(
    `SELECT ${ENTITY_COLUMNS}, NULL AS profile_url, 0 AS last_shipment_id
     FROM iy_entities e LEFT JOIN iy_importinfo_enrichment q ON q.entity_id = e.id
     WHERE q.entity_id IS NULL AND e.entity_type IN ('company', 'supplier') AND ${HAS_SHIPMENTS}
     ORDER BY e.id ASC LIMIT ${remaining}`
  );
  candidates.push(...fresh);
  remaining = maxTargets - candidates.length;
  if (!remaining) return candidates;

  const [refresh] = await pool.execute(
    `SELECT ${ENTITY_COLUMNS}, q.profile_url, q.last_shipment_id
     FROM iy_importinfo_enrichment q JOIN iy_entities e ON e.id = q.entity_id
     WHERE e.entity_type IN ('company', 'supplier') AND ${HAS_SHIPMENTS} AND (
       q.status IN ('success', 'not_found', 'no_match')
       AND (q.next_attempt_at IS NULL OR q.next_attempt_at <= UTC_TIMESTAMP() OR ${HAS_NEW_SHIPMENTS})
     )
     ORDER BY q.updated_at ASC, q.entity_id ASC LIMIT ${remaining}`
  );
  candidates.push(...refresh);
  return candidates;
}

async function currentShipmentId(pool, entityId) {
  const [rows] = await pool.execute(
    `SELECT CAST(COALESCE(MAX(shipment_id), 0) AS CHAR) AS shipment_id FROM (
       (SELECT s.id AS shipment_id FROM iy_shipments s
        WHERE s.company_entity_id = ? AND ${HAS_IDENTIFIER} ORDER BY s.id DESC LIMIT 1)
       UNION ALL
       (SELECT s.id AS shipment_id FROM iy_shipments s
        WHERE s.supplier_entity_id = ? AND ${HAS_IDENTIFIER} ORDER BY s.id DESC LIMIT 1)
     ) current_shipments`,
    [entityId, entityId]
  );
  // Leave BIGINT values as strings when mysql2 returns them that way.
  return rows[0]?.shipment_id || 0;
}

async function beginCheckpoint(pool, entityId) {
  await pool.execute(
    `INSERT INTO iy_importinfo_enrichment (entity_id, status, attempts, started_at)
     VALUES (?, 'processing', 1, UTC_TIMESTAMP())
     ON DUPLICATE KEY UPDATE status = 'processing', attempts = attempts + 1,
       started_at = UTC_TIMESTAMP(), finished_at = NULL, last_error = NULL,
       records_count = 0, matched_count = 0,
       next_attempt_at = NULL, updated_at = UTC_TIMESTAMP()`,
    [entityId]
  );
}

async function finishCheckpoint(pool, entityId, { status, shipmentId, records = 0, matched = 0, profileUrl }) {
  await pool.execute(
    `UPDATE iy_importinfo_enrichment
     SET status = ?, profile_url = ?, last_shipment_id = ?, records_count = ?, matched_count = ?,
       total_records_count = total_records_count + ?, total_matched_count = total_matched_count + ?,
       last_error = NULL, finished_at = UTC_TIMESTAMP(),
       next_attempt_at = UTC_TIMESTAMP() + INTERVAL ${REFRESH_DAYS} DAY, updated_at = UTC_TIMESTAMP()
     WHERE entity_id = ?`,
    [status, profileUrl || null, shipmentId, records, matched, records, matched, entityId]
  );
}

function failureDetails(error) {
  const code = Number(error.statusCode || error.response?.status || error.status) || null;
  const blocked = Boolean(error.blocked || [401, 403, 429, 456, 567].includes(code));
  const siteFailure = !blocked && (Boolean(error.networkFailure) || (code >= 500 && code <= 599) ||
    /ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|network|timeout|socket|request failed/i.test(`${error.code || ''} ${error.message || ''}`));
  return { blocked, siteFailure };
}

async function failCheckpoint(pool, entityId, error, blocked) {
  const retryAfterMs = Number(error.retryAfterMs);
  const cooldownMs = blocked
    ? Math.max(MINIMUM_BLOCKED_COOLDOWN_MS, Number.isFinite(retryAfterMs) ? retryAfterMs : 0)
    : 0;
  const nextAttemptAt = cooldownMs ? new Date(Date.now() + cooldownMs) : null;
  await pool.execute(
    `UPDATE iy_importinfo_enrichment
     SET status = ?, last_error = ?, last_request_url = ?, finished_at = UTC_TIMESTAMP(), next_attempt_at = ?, updated_at = UTC_TIMESTAMP()
     WHERE entity_id = ?`,
    [blocked ? 'blocked' : 'failed', String(error.message || error).slice(0, 4000),
      error.url ? String(error.url).slice(0, 2048) : null, nextAttemptAt, entityId]
  );
  return nextAttemptAt;
}

async function runBatch(params) {
  await database.ensureImportInfoEnrichmentSchema();
  const pool = database.getPool();
  const [cooling] = await pool.execute(
    `SELECT entity_id, profile_url, last_request_url, next_attempt_at, last_error FROM iy_importinfo_enrichment
     WHERE status = 'blocked' AND next_attempt_at > UTC_TIMESTAMP()
     ORDER BY next_attempt_at DESC LIMIT 1`
  );
  if (cooling.length) {
    const checkpoint = cooling[0];
    if (checkpoint.last_request_url || checkpoint.profile_url) {
      console.error(`[ImportInfo][批量] 上次受限请求地址：${checkpoint.last_request_url || checkpoint.profile_url}`);
    }
    const message = `[ImportInfo][批量] 上次访问受限，暂停至 ${dueDateText(checkpoint.next_attempt_at)}；冷却结束后可再次执行续跑。`;
    console.error(message);
    throw Object.assign(new Error(message), { blocked: true });
  }

  const candidates = await selectCandidates(pool, params.maxTargets, params.retryFailed);
  const summary = { selected: candidates.length, attempted: 0, completed: 0, notFound: 0, noMatch: 0, failed: 0, blocked: 0, records: 0, matched: 0, stopped: false };
  console.log(`[ImportInfo][批量] 开始：本轮上限 ${params.maxTargets}，选中 ${candidates.length} 个公司/供应商；请求间隔 ${params.delayMs}ms；重试失败 ${params.retryFailed ? '是' : '否'}。`);
  if (!candidates.length) {
    console.log(`[ImportInfo][批量] 暂无可执行目标：需本库已有可匹配提单号；已完成/未找到/未匹配档案冷却 ${REFRESH_DAYS} 天，失败项需勾选重试。`);
    return summary;
  }
  const client = importInfo.createImportInfoClient({ delayMs: params.delayMs });
  let consecutiveSiteFailures = 0;

  for (const entity of candidates) {
    summary.attempted += 1;
    const label = entityLabel(entity);
    console.log(`[ImportInfo][${summary.attempted}/${candidates.length}] ${label}；开始${entity.profile_url ? `，已有地址 ${entity.profile_url}` : '自动查找公开公司页'}。`);
    await beginCheckpoint(pool, entity.id);
    try {
      const shipmentId = await currentShipmentId(pool, entity.id);
      const profile = await importInfo.findImportInfoProfile(client, entity, entity.profile_url || null);
      if (!profile) {
        await finishCheckpoint(pool, entity.id, { status: 'not_found', shipmentId, profileUrl: null });
        summary.notFound += 1;
        consecutiveSiteFailures = 0;
        console.log(`[ImportInfo][${label}] 未找到可唯一确认的公司页；记录检查点，${REFRESH_DAYS} 天后可再次查找。`);
        continue;
      }
      console.log(`[ImportInfo][${label}] 已发现公司页：${profile.url}；公开明细 ${profile.records.length} 条。`);
      await pool.execute('UPDATE iy_importinfo_enrichment SET profile_url = ?, updated_at = UTC_TIMESTAMP() WHERE entity_id = ?', [profile.url, entity.id]);
      const result = await importInfo.applyImportInfoProfile(profile, { entityId: entity.id });
      const records = Number(result.records) || 0;
      const matched = Number(result.matched) || 0;
      const status = matched ? 'success' : 'no_match';
      await finishCheckpoint(pool, entity.id, { status, shipmentId, records, matched, profileUrl: profile.url });
      summary.records += records;
      summary.matched += matched;
      summary.completed += 1;
      if (!matched) summary.noMatch += 1;
      consecutiveSiteFailures = 0;
      console.log(`[ImportInfo][${label}] ${matched ? '补充完成' : '没有本公司/供应商可匹配的本库提单'}：公开 ${records} 条，匹配更新 ${matched} 次；本轮累计匹配 ${summary.matched} 次。`);
    } catch (error) {
      const { blocked, siteFailure } = failureDetails(error);
      const nextAttemptAt = await failCheckpoint(pool, entity.id, error, blocked);
      if (error.url) console.error(`[ImportInfo][${label}] 请求地址：${error.url}`);
      console.error(`[ImportInfo][${label}] ${blocked ? '访问受限' : '失败'}：${error.message}`);
      if (blocked) {
        summary.blocked += 1;
        summary.stopped = true;
        console.error(`[ImportInfo][批量] 已停止整批，冷却至 ${dueDateText(nextAttemptAt)}；其余未开始目标留待后续执行。`);
        break;
      }
      summary.failed += 1;
      consecutiveSiteFailures = siteFailure ? consecutiveSiteFailures + 1 : 0;
      if (consecutiveSiteFailures >= MAX_CONSECUTIVE_SITE_FAILURES) {
        summary.stopped = true;
        console.error(`[ImportInfo][批量] 连续 ${MAX_CONSECUTIVE_SITE_FAILURES} 个网络或站点错误，停止本轮；未开始目标保留。`);
        break;
      }
    }
  }
  console.log(`[ImportInfo][批量] 完成：尝试 ${summary.attempted}/${summary.selected}；已找到 ${summary.completed}；未找到 ${summary.notFound}；未匹配 ${summary.noMatch}；公开明细 ${summary.records}；累计匹配更新 ${summary.matched} 次；失败 ${summary.failed}；受限 ${summary.blocked}。`);
  if (summary.failed || summary.blocked) {
    const error = new Error(`[ImportInfo][批量] 本轮失败 ${summary.failed} 个、访问受限 ${summary.blocked} 个；已保存进度，成功和未找到项保留检查点。失败项需显式重试，受限项冷却到期后可续接。`);
    error.summary = summary;
    error.blocked = Boolean(summary.blocked);
    throw error;
  }
  return summary;
}

async function enrichBatchFromImportInfo(options = {}) {
  const params = normalizeImportInfoParams(options);
  if (params.profileUrl) {
    throw Object.assign(new Error('批量补充请留空公司档案链接；指定链接请使用单公司补充任务。'), { status: 400 });
  }
  const connection = await database.getPool().getConnection();
  let acquired = false;
  try {
    const [rows] = await connection.execute('SELECT GET_LOCK(?, 0) AS acquired', [BATCH_LOCK]);
    acquired = Number(rows[0]?.acquired) === 1;
    if (!acquired) {
      throw Object.assign(new Error('已有 ImportInfo 批量补充正在执行，请等待当前任务完成。'), { status: 409 });
    }
    return await runBatch(params);
  } finally {
    let releaseFailed = false;
    if (acquired) {
      try {
        await connection.execute('SELECT RELEASE_LOCK(?)', [BATCH_LOCK]);
      } catch (error) {
        releaseFailed = true;
        console.error(`[ImportInfo][批量] 释放批量任务锁失败：${error.message}`);
      }
    }
    // Never return a session with a possibly held named lock to the pool.
    if (releaseFailed) connection.destroy();
    else connection.release();
  }
}

module.exports = { enrichBatchFromImportInfo };
