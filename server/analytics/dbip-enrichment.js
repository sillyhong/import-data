'use strict';

const net = require('net');
const database = require('../../importgenius/database/db');

const API_URL = 'http://api.db-ip.com/v2/free/';
const ROLLING_QUOTA_MS = 24 * 60 * 60 * 1000;
const SAFE_LOOKUPS_PER_24H = 450;
const BACKFILL_BATCH_SIZE = 10;
const BACKFILL_INTERVAL_MS = 1000;
const BACKFILL_HOUR_SHANGHAI = 2;
const BACKFILL_MINUTE_SHANGHAI = 5;
const QUOTA_STATE_KEY = 'dbip_quota_pause_until';
const LOOKUP_LOCK = 'website_analytics_dbip_lookup';

let dailyTimer = null;
let schedulerStarted = false;
let dailyBackfillRunning = false;
let busy = false;
let immediateDrainHandle = null;
let immediateRetryTimer = null;
let immediateDrainRunning = false;
let nextBackfillAt = null;
let backfillRetryAt = null;
const immediateVisitorKeys = new Set();

function toSqlUtc(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function fromSqlUtc(value) {
  if (!value) return null;
  const text = String(value).replace(' ', 'T');
  const date = new Date(text + 'Z');
  return Number.isFinite(date.getTime()) ? date : null;
}

function retryDelay(attempts) {
  return Math.min(24 * 60 * 60 * 1000, 15 * 60 * 1000 * (2 ** Math.min(Math.max(0, attempts - 1), 6)));
}

function shanghaiDateParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  return Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
}

function getNextBackfillAt(now = new Date()) {
  const { year, month, day } = shanghaiDateParts(now);
  let candidate = new Date(`${year}-${month}-${day}T${String(BACKFILL_HOUR_SHANGHAI).padStart(2, '0')}:${String(BACKFILL_MINUTE_SHANGHAI).padStart(2, '0')}:00+08:00`);
  if (candidate <= now) {
    const nextDay = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) + 1));
    const nextYear = nextDay.getUTCFullYear();
    const nextMonth = String(nextDay.getUTCMonth() + 1).padStart(2, '0');
    const nextDate = String(nextDay.getUTCDate()).padStart(2, '0');
    candidate = new Date(`${nextYear}-${nextMonth}-${nextDate}T${String(BACKFILL_HOUR_SHANGHAI).padStart(2, '0')}:${String(BACKFILL_MINUTE_SHANGHAI).padStart(2, '0')}:00+08:00`);
  }
  return candidate;
}

function isPublicIpAddress(value) {
  const address = String(value || '').trim();
  const version = net.isIP(address);
  if (version === 4) {
    const [a, b, c] = address.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && ((b === 0 && (c === 0 || c === 2)) || b === 168 || (b === 88 && c === 99))) return false;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (version !== 6) return false;

  const normalized = address.toLowerCase();
  const mappedIpv4 = normalized.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mappedIpv4) return isPublicIpAddress(mappedIpv4[1]);
  if (normalized.startsWith('::ffff:')) return false;
  if (normalized === '::' || normalized === '::1' || normalized.startsWith('2001:db8:')) return false;
  return /^[23]/.test(normalized);
}

function isQuotaError(status, payload) {
  const code = String(payload?.errorCode || '') + ' ' + String(payload?.error || '');
  return status === 429 || /OVER_QUERY_LIMIT|TOO_MANY_ADDRESSES|TEMPORARY_BLOCKED/i.test(code);
}

function buildBatchUrl(ipAddresses) {
  if (!Array.isArray(ipAddresses) || ipAddresses.length < 1 || ipAddresses.length > BACKFILL_BATCH_SIZE) {
    throw new Error(`DB-IP batch must contain 1 to ${BACKFILL_BATCH_SIZE} IP addresses.`);
  }
  return API_URL + ipAddresses.map(ip => encodeURIComponent(ip)).join(',');
}

async function updateVisitor(visitorHash, fields, existingConnection = null) {
  const connection = existingConnection || await database.getPool().getConnection();
  try {
    await connection.execute(
      'UPDATE website_analytics_visitors ' +
      'SET country_code = ?, country_name = ?, region_name = ?, city_name = ?, ' +
      'geo_status = ?, geo_retry_after = ?, geo_error = ?, geo_updated_at = UTC_TIMESTAMP() ' +
      'WHERE visitor_hash = ?',
      [
        fields.countryCode || null,
        fields.countryName || null,
        fields.regionName || null,
        fields.cityName || null,
        fields.status,
        fields.retryAfter ? toSqlUtc(fields.retryAfter) : null,
        fields.error || null,
        visitorHash,
      ]
    );
  } finally {
    if (!existingConnection) connection.release();
  }
}

async function checkQuota(connection, requestedSize = 1) {
  await connection.execute(
    'DELETE FROM website_analytics_geoip_requests WHERE requested_at < UTC_TIMESTAMP() - INTERVAL 48 HOUR'
  );
  const [quotaRows] = await connection.execute(
    'SELECT COUNT(*) AS request_count, MIN(requested_at) AS oldest_request_at FROM website_analytics_geoip_requests ' +
    'WHERE requested_at >= UTC_TIMESTAMP() - INTERVAL 24 HOUR'
  );
  const requestCount = Number(quotaRows[0]?.request_count || 0);
  const remaining = Math.max(0, SAFE_LOOKUPS_PER_24H - requestCount);
  const waitForSlots = Math.min(Math.max(1, requestedSize), requestCount);
  let nextAvailableAt = null;
  if (!remaining && quotaRows[0]?.oldest_request_at) {
    const [slotRows] = await connection.execute(
      'SELECT requested_at FROM website_analytics_geoip_requests ' +
      'WHERE requested_at >= UTC_TIMESTAMP() - INTERVAL 24 HOUR ' +
      `ORDER BY requested_at ASC LIMIT 1 OFFSET ${waitForSlots - 1}`
    );
    const oldestNeeded = fromSqlUtc(slotRows[0]?.requested_at);
    if (oldestNeeded) nextAvailableAt = new Date(oldestNeeded.getTime() + ROLLING_QUOTA_MS + 60_000);
  }
  return { remaining, nextAvailableAt };
}

async function claimNextVisitor(connection, visitorHash = null, respectRetry = false) {
  await connection.beginTransaction();
  try {
    const [pauseRows] = await connection.execute(
      'SELECT state_value FROM website_analytics_state WHERE state_key = ?', [QUOTA_STATE_KEY]
    );
    const pauseUntil = fromSqlUtc(pauseRows[0]?.state_value);
    if (pauseUntil && pauseUntil > new Date()) {
      await connection.commit();
      return { pausedUntil: pauseUntil };
    }

    const quota = await checkQuota(connection, 1);
    if (!quota.remaining) {
      await connection.commit();
      return { quotaLimited: true, nextAvailableAt: quota.nextAvailableAt };
    }

    let rows;
    if (visitorHash) {
      const eligibility = respectRetry
        ? "AND (geo_status = 'pending' OR (geo_status = 'retry' AND (geo_retry_after IS NULL OR geo_retry_after <= UTC_TIMESTAMP())) " +
          "OR (geo_status = 'processing' AND geo_last_attempt_at < UTC_TIMESTAMP() - INTERVAL 10 MINUTE)) "
        : "AND (geo_status <> 'processing' OR geo_last_attempt_at < UTC_TIMESTAMP() - INTERVAL 10 MINUTE) ";
      [rows] = await connection.execute(
        'SELECT visitor_hash, ip_address, geo_attempts FROM website_analytics_visitors ' +
        'WHERE visitor_hash = ? AND (country_code IS NULL OR country_name IS NULL OR city_name IS NULL) ' +
        eligibility + 'LIMIT 1 FOR UPDATE',
        [visitorHash]
      );
    } else {
      [rows] = await connection.execute(
        'SELECT visitor_hash, ip_address, geo_attempts FROM website_analytics_visitors ' +
        "WHERE (geo_status IN ('pending', 'retry') AND (geo_retry_after IS NULL OR geo_retry_after <= UTC_TIMESTAMP())) " +
        "OR (geo_status = 'processing' AND geo_last_attempt_at < UTC_TIMESTAMP() - INTERVAL 10 MINUTE) " +
        'ORDER BY first_seen_at ASC LIMIT 1 FOR UPDATE'
      );
    }
    if (!rows.length) {
      await connection.commit();
      return { empty: true };
    }

    const visitor = rows[0];
    if (!isPublicIpAddress(visitor.ip_address)) {
      await connection.execute(
        "UPDATE website_analytics_visitors SET geo_status = 'unavailable', geo_retry_after = NULL, " +
        "geo_error = 'NON_PUBLIC_IP', geo_updated_at = UTC_TIMESTAMP() WHERE visitor_hash = ?",
        [visitor.visitor_hash]
      );
      await connection.commit();
      return { skippedNonPublic: true };
    }
    const attempts = Number(visitor.geo_attempts || 0) + 1;
    await connection.execute(
      "UPDATE website_analytics_visitors SET geo_status = 'processing', geo_attempts = ?, " +
      'geo_last_attempt_at = UTC_TIMESTAMP(), geo_retry_after = NULL, geo_error = NULL WHERE visitor_hash = ?',
      [attempts, visitor.visitor_hash]
    );
    const [requestResult] = await connection.execute(
      "INSERT INTO website_analytics_geoip_requests (requested_at, outcome) VALUES (UTC_TIMESTAMP(), 'requested')"
    );
    await connection.commit();
    return { ...visitor, attempts, requestId: Number(requestResult.insertId) };
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

async function claimNextBatch(connection, requestedSize = BACKFILL_BATCH_SIZE) {
  await connection.beginTransaction();
  try {
    const [pauseRows] = await connection.execute(
      'SELECT state_value FROM website_analytics_state WHERE state_key = ?', [QUOTA_STATE_KEY]
    );
    const pauseUntil = fromSqlUtc(pauseRows[0]?.state_value);
    if (pauseUntil && pauseUntil > new Date()) {
      await connection.commit();
      return { pausedUntil: pauseUntil };
    }

    const desiredSize = Number.isSafeInteger(requestedSize)
      ? Math.max(1, Math.min(requestedSize, BACKFILL_BATCH_SIZE))
      : BACKFILL_BATCH_SIZE;
    const quota = await checkQuota(connection, desiredSize);
    const batchLimit = Math.min(desiredSize, quota.remaining);
    if (!batchLimit) {
      await connection.commit();
      return { quotaLimited: true, nextAvailableAt: quota.nextAvailableAt };
    }

    const [rows] = await connection.execute(
      'SELECT visitor_hash, ip_address, geo_attempts FROM website_analytics_visitors ' +
      'WHERE (country_code IS NULL OR country_name IS NULL OR city_name IS NULL) AND (' +
      "(geo_status IN ('pending', 'retry') AND (geo_retry_after IS NULL OR geo_retry_after <= UTC_TIMESTAMP())) " +
      "OR (geo_status = 'processing' AND geo_last_attempt_at < UTC_TIMESTAMP() - INTERVAL 10 MINUTE)) " +
      `ORDER BY first_seen_at ASC LIMIT ${batchLimit} FOR UPDATE`
    );
    if (!rows.length) {
      await connection.commit();
      return { empty: true };
    }

    const visitors = [];
    let skippedNonPublic = 0;
    for (const visitor of rows) {
      if (!isPublicIpAddress(visitor.ip_address)) {
        skippedNonPublic += 1;
        await connection.execute(
          "UPDATE website_analytics_visitors SET geo_status = 'unavailable', geo_retry_after = NULL, " +
          "geo_error = 'NON_PUBLIC_IP', geo_updated_at = UTC_TIMESTAMP() WHERE visitor_hash = ?",
          [visitor.visitor_hash]
        );
        continue;
      }
      const attempts = Number(visitor.geo_attempts || 0) + 1;
      await connection.execute(
        "UPDATE website_analytics_visitors SET geo_status = 'processing', geo_attempts = ?, " +
        'geo_last_attempt_at = UTC_TIMESTAMP(), geo_retry_after = NULL, geo_error = NULL WHERE visitor_hash = ?',
        [attempts, visitor.visitor_hash]
      );
      const [requestResult] = await connection.execute(
        "INSERT INTO website_analytics_geoip_requests (requested_at, outcome) VALUES (UTC_TIMESTAMP(), 'requested')"
      );
      visitors.push({ ...visitor, attempts, requestId: Number(requestResult.insertId) });
    }
    await connection.commit();
    return visitors.length ? { visitors, skippedNonPublic } : { skippedNonPublic };
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

async function requestLocation(ipAddress) {
  const response = await fetch(API_URL + encodeURIComponent(ipAddress), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.errorCode || payload?.error) {
    const error = new Error(payload?.errorCode || ('HTTP_' + response.status));
    error.status = response.status;
    error.payload = payload;
    throw error;
  }
  return payload;
}

async function requestLocations(ipAddresses) {
  if (ipAddresses.length === 1) {
    const result = await requestLocation(ipAddresses[0]);
    return { [ipAddresses[0]]: result };
  }
  const response = await fetch(buildBatchUrl(ipAddresses), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.errorCode || payload?.error) {
    const error = new Error(payload?.errorCode || ('HTTP_' + response.status));
    error.status = response.status;
    error.payload = payload;
    throw error;
  }
  return payload;
}

async function setQuotaPause(connection, pauseUntil) {
  await connection.execute(
    'INSERT INTO website_analytics_state (state_key, state_value) VALUES (?, ?) ' +
    'ON DUPLICATE KEY UPDATE state_value = VALUES(state_value)',
    [QUOTA_STATE_KEY, toSqlUtc(pauseUntil)]
  );
}

async function markLookupError(connection, visitor, error, existingPauseUntil = null) {
  const quotaError = isQuotaError(error.status, error.payload);
  const pauseUntil = quotaError ? (existingPauseUntil || new Date(Date.now() + ROLLING_QUOTA_MS)) : null;
  if (quotaError && !existingPauseUntil) await setQuotaPause(connection, pauseUntil);
  const delay = quotaError ? ROLLING_QUOTA_MS : retryDelay(visitor.attempts);
  await updateVisitor(visitor.visitor_hash, {
    status: 'retry',
    retryAfter: new Date(Date.now() + delay),
    error: quotaError ? 'DAILY_QUOTA_REACHED' : String(error.message || 'LOOKUP_FAILED').slice(0, 128),
  }, connection);
  await connection.execute(
    'UPDATE website_analytics_geoip_requests SET outcome = ? WHERE request_id = ?',
    [quotaError ? 'quota' : 'error', visitor.requestId]
  );
  return { quotaError, pauseUntil };
}

async function runOneLookup(visitorHash = null, { respectRetry = false } = {}) {
  if (busy) return { status: 'busy' };
  busy = true;
  let connection;
  let hasLock = false;
  try {
    connection = await database.getPool().getConnection();
    const [lockRows] = await connection.execute('SELECT GET_LOCK(?, 0) AS acquired', [LOOKUP_LOCK]);
    hasLock = Number(lockRows[0]?.acquired) === 1;
    if (!hasLock) return { status: 'busy' };

    const visitor = await claimNextVisitor(connection, visitorHash, respectRetry);
    if (visitor.empty) return { status: 'no_pending' };
    if (visitor.pausedUntil) return { status: 'quota_paused', pausedUntil: visitor.pausedUntil };
    if (visitor.quotaLimited) return { status: 'daily_limit_reached', retryAt: visitor.nextAvailableAt };
    if (visitor.skippedNonPublic) return { status: 'non_public_ip' };

    try {
      const payload = await requestLocation(visitor.ip_address);
      const foundLocation = Boolean(payload.countryCode || payload.city);
      await updateVisitor(visitor.visitor_hash, {
        countryCode: payload.countryCode,
        countryName: payload.countryName,
        regionName: payload.stateProv,
        cityName: payload.city,
        status: foundLocation ? 'resolved' : 'unavailable',
        error: foundLocation ? null : 'NO_LOCATION_DATA',
      }, connection);
      await connection.execute(
        "UPDATE website_analytics_geoip_requests SET outcome = 'resolved' WHERE request_id = ?",
        [visitor.requestId]
      );
      return { status: foundLocation ? 'resolved' : 'unavailable' };
    } catch (error) {
      const { quotaError, pauseUntil } = await markLookupError(connection, visitor, error);
      if (quotaError) {
        console.warn('[web-analytics][db-ip] provider quota reached; lookups paused for 24 hours.');
        return { status: 'quota_paused', pausedUntil: pauseUntil };
      }
      console.warn('[web-analytics][db-ip] immediate lookup failed; queued for nightly retry.');
      return { status: 'retry_queued' };
    }
  } catch (error) {
    console.error('[web-analytics][db-ip] immediate lookup worker failed:', error.message);
    return { status: 'error' };
  } finally {
    if (connection) {
      if (hasLock) {
        try { await connection.execute('SELECT RELEASE_LOCK(?)', [LOOKUP_LOCK]); } catch (_) {}
      }
      connection.release();
    }
    busy = false;
  }
}

async function runBatchLookup(requestedSize = BACKFILL_BATCH_SIZE) {
  if (busy) return { status: 'busy' };
  busy = true;
  let connection;
  let hasLock = false;
  try {
    connection = await database.getPool().getConnection();
    const [lockRows] = await connection.execute('SELECT GET_LOCK(?, 0) AS acquired', [LOOKUP_LOCK]);
    hasLock = Number(lockRows[0]?.acquired) === 1;
    if (!hasLock) return { status: 'busy' };

    const batch = await claimNextBatch(connection, requestedSize);
    if (batch.empty) return { status: 'no_pending' };
    if (batch.pausedUntil) return { status: 'quota_paused', pausedUntil: batch.pausedUntil };
    if (batch.quotaLimited) return { status: 'daily_limit_reached', retryAt: batch.nextAvailableAt };
    if (!batch.visitors) return { status: 'skipped_non_public', count: batch.skippedNonPublic || 0 };

    const ips = batch.visitors.map(visitor => visitor.ip_address);
    try {
      const locations = await requestLocations(ips);
      let pauseUntil = null;
      for (const visitor of batch.visitors) {
        const payload = locations?.[visitor.ip_address];
        if (payload?.errorCode || payload?.error) {
          const error = new Error(payload.errorCode || payload.error);
          error.payload = payload;
          const { quotaError, pauseUntil: visitorPauseUntil } = await markLookupError(connection, visitor, error);
          if (quotaError) {
            pauseUntil = visitorPauseUntil;
          }
          continue;
        }
        const foundLocation = Boolean(payload?.countryCode || payload?.city);
        await updateVisitor(visitor.visitor_hash, {
          countryCode: payload?.countryCode,
          countryName: payload?.countryName,
          regionName: payload?.stateProv,
          cityName: payload?.city,
          status: foundLocation ? 'resolved' : 'unavailable',
          error: foundLocation ? null : 'NO_LOCATION_DATA',
        }, connection);
        await connection.execute(
          "UPDATE website_analytics_geoip_requests SET outcome = 'resolved' WHERE request_id = ?",
          [visitor.requestId]
        );
      }
      if (pauseUntil) {
        console.warn('[web-analytics][db-ip] provider quota reached during batch; remaining lookups paused.');
        return { status: 'quota_paused', count: batch.visitors.length, pausedUntil: pauseUntil };
      }
      return { status: 'processed', count: batch.visitors.length, skippedNonPublic: batch.skippedNonPublic || 0 };
    } catch (error) {
      const quotaError = isQuotaError(error.status, error.payload);
      const pauseUntil = quotaError ? new Date(Date.now() + ROLLING_QUOTA_MS) : null;
      if (quotaError) await setQuotaPause(connection, pauseUntil);
      for (const visitor of batch.visitors) await markLookupError(connection, visitor, error, pauseUntil);
      if (quotaError) {
        console.warn('[web-analytics][db-ip] provider quota reached; nightly backfill stopped.');
        return { status: 'quota_paused', count: batch.visitors.length, pausedUntil: pauseUntil };
      }
      console.warn('[web-analytics][db-ip] batch lookup failed; rows queued for nightly retry.');
      return { status: 'retry_queued', count: batch.visitors.length };
    }
  } catch (error) {
    console.error('[web-analytics][db-ip] nightly batch worker failed:', error.message);
    return { status: 'error' };
  } finally {
    if (connection) {
      if (hasLock) {
        try { await connection.execute('SELECT RELEASE_LOCK(?)', [LOOKUP_LOCK]); } catch (_) {}
      }
      connection.release();
    }
    busy = false;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getBackfillContinuationAt(result, now = new Date()) {
  if (result?.status === 'busy') return new Date(now.getTime() + 60_000);
  if (['quota_paused', 'daily_limit_reached'].includes(result?.status) && result.pausedUntil) {
    return new Date(new Date(result.pausedUntil).getTime() + 60_000);
  }
  return null;
}

async function runDailyBackfill({ lookupBatch = runBatchLookup, wait = sleep } = {}) {
  if (dailyBackfillRunning) return { status: 'busy' };
  dailyBackfillRunning = true;
  let lookedUp = 0;
  let batches = 0;
  let outcome = 'limit_reached';
  let pausedUntil = null;
  let busyRetries = 0;
  console.info(`[web-analytics][db-ip] nightly backfill started; batchSize=${BACKFILL_BATCH_SIZE}; dailyIpLimit=${SAFE_LOOKUPS_PER_24H}.`);
  try {
    while (lookedUp < SAFE_LOOKUPS_PER_24H) {
      const result = await lookupBatch(Math.min(BACKFILL_BATCH_SIZE, SAFE_LOOKUPS_PER_24H - lookedUp));
      if (result.status === 'processed' || result.status === 'retry_queued') {
        lookedUp += result.count || 0;
        batches += 1;
        busyRetries = 0;
        outcome = lookedUp >= SAFE_LOOKUPS_PER_24H ? 'limit_reached' : 'drained';
        if (lookedUp < SAFE_LOOKUPS_PER_24H) await wait(BACKFILL_INTERVAL_MS);
        continue;
      }
      if (result.status === 'skipped_non_public') {
        busyRetries = 0;
        await wait(BACKFILL_INTERVAL_MS);
        continue;
      }
      if (result.status === 'busy' && busyRetries < 60) {
        busyRetries += 1;
        await wait(BACKFILL_INTERVAL_MS);
        continue;
      }
      outcome = result.status;
      pausedUntil = result.pausedUntil || result.retryAt || null;
      break;
    }
    console.info(`[web-analytics][db-ip] nightly backfill finished; attempted=${lookedUp}; batches=${batches}; result=${outcome}.`);
    return { status: outcome, attempted: lookedUp, batches, pausedUntil };
  } finally {
    dailyBackfillRunning = false;
  }
}

function scheduleDailyBackfill() {
  if (!schedulerStarted) return;
  if (dailyTimer) clearTimeout(dailyTimer);
  const nextRegularRun = getNextBackfillAt();
  if (backfillRetryAt && backfillRetryAt > new Date() && backfillRetryAt < nextRegularRun) {
    nextBackfillAt = backfillRetryAt;
    backfillRetryAt = null;
  } else {
    nextBackfillAt = nextRegularRun;
  }
  const delay = Math.max(0, nextBackfillAt.getTime() - Date.now());
  dailyTimer = setTimeout(() => {
    dailyTimer = null;
    void runDailyBackfill().then(result => {
      backfillRetryAt = getBackfillContinuationAt(result);
    }).catch(error => {
      console.error('[web-analytics][db-ip] nightly backfill crashed:', error.message);
    }).finally(scheduleDailyBackfill);
  }, delay);
  dailyTimer.unref?.();
}

function scheduleImmediateDrain() {
  if (immediateDrainHandle || immediateRetryTimer || immediateDrainRunning || !immediateVisitorKeys.size) return;
  immediateDrainHandle = setImmediate(() => {
    immediateDrainHandle = null;
    void drainImmediateQueue();
  });
  immediateDrainHandle.unref?.();
}

async function drainImmediateQueue() {
  if (immediateDrainRunning) return;
  immediateDrainRunning = true;
  let retryAfterContention = false;
  try {
    while (immediateVisitorKeys.size) {
      const visitorKey = immediateVisitorKeys.values().next().value;
      immediateVisitorKeys.delete(visitorKey);
      const result = await runOneLookup(Buffer.from(visitorKey, 'hex'), { respectRetry: true });
      if (result.status === 'busy') {
        immediateVisitorKeys.add(visitorKey);
        retryAfterContention = true;
        break;
      }
      if (['quota_paused', 'daily_limit_reached', 'error'].includes(result.status)) {
        // Pending rows remain durable in the database for the nightly backfill.
        immediateVisitorKeys.clear();
        break;
      }
    }
  } finally {
    immediateDrainRunning = false;
    if (retryAfterContention) {
      immediateRetryTimer = setTimeout(() => {
        immediateRetryTimer = null;
        scheduleImmediateDrain();
      }, 1000);
      immediateRetryTimer.unref?.();
    } else {
      scheduleImmediateDrain();
    }
  }
}

function enqueueImmediate(visitorHashes) {
  if (!Array.isArray(visitorHashes)) return;
  for (const visitorHash of visitorHashes) {
    if (Buffer.isBuffer(visitorHash) && visitorHash.length === 32) {
      immediateVisitorKeys.add(visitorHash.toString('hex'));
    }
  }
  scheduleImmediateDrain();
}

async function lookupNow(visitorKey) {
  if (typeof visitorKey !== 'string' || !/^[a-f0-9]{64}$/i.test(visitorKey)) {
    throw new Error('Invalid analytics visitor key.');
  }
  return runOneLookup(Buffer.from(visitorKey, 'hex'));
}

function start() {
  if (schedulerStarted) return;
  schedulerStarted = true;
  scheduleDailyBackfill();
  console.info(`[web-analytics][db-ip] daily backfill scheduled for ${nextBackfillAt.toISOString()} (Asia/Shanghai 02:05).`);
}

function stop() {
  schedulerStarted = false;
  if (dailyTimer) clearTimeout(dailyTimer);
  if (immediateRetryTimer) clearTimeout(immediateRetryTimer);
  if (immediateDrainHandle) clearImmediate(immediateDrainHandle);
  dailyTimer = null;
  nextBackfillAt = null;
  backfillRetryAt = null;
  immediateDrainHandle = null;
  immediateRetryTimer = null;
  immediateVisitorKeys.clear();
}

async function getStatus() {
  const pool = database.getPool();
  const [counts] = await pool.execute(
    "SELECT SUM(geo_status IN ('pending', 'retry', 'processing')) AS pending, " +
    "SUM(geo_status = 'resolved') AS resolved, SUM(geo_status = 'unavailable') AS unavailable " +
    'FROM website_analytics_visitors'
  );
  const [pauseRows] = await pool.execute(
    'SELECT state_value FROM website_analytics_state WHERE state_key = ?', [QUOTA_STATE_KEY]
  );
  const [retryRows] = await pool.execute(
    "SELECT MIN(geo_retry_after) AS next_retry_at FROM website_analytics_visitors WHERE geo_status = 'retry'"
  );
  const pauseUntil = fromSqlUtc(pauseRows[0]?.state_value);
  return {
    provider: 'DB-IP Free API',
    pending: Number(counts[0]?.pending || 0),
    resolved: Number(counts[0]?.resolved || 0),
    unavailable: Number(counts[0]?.unavailable || 0),
    pausedUntil: pauseUntil && pauseUntil > new Date() ? pauseRows[0].state_value : null,
    nextRetryAt: retryRows[0]?.next_retry_at || null,
    running: schedulerStarted || dailyBackfillRunning,
    immediateQueued: immediateVisitorKeys.size,
    nextBackfillAt: nextBackfillAt ? nextBackfillAt.toISOString() : null,
    dailySafeLimit: SAFE_LOOKUPS_PER_24H,
    batchSize: BACKFILL_BATCH_SIZE,
    scheduleTime: '02:05 Asia/Shanghai',
  };
}

module.exports = {
  start,
  stop,
  getStatus,
  lookupNow,
  enqueueImmediate,
  getNextBackfillAt,
  buildBatchUrl,
  runBatchLookup,
  runDailyBackfill,
  getBackfillContinuationAt,
};
