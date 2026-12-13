'use strict';

const net = require('net');
const database = require('../../importgenius/database/db');

const API_URL = 'http://api.db-ip.com/v2/free/';
const POLL_INTERVAL_MS = 5 * 60 * 1000;
const ROLLING_QUOTA_MS = 24 * 60 * 60 * 1000;
const SAFE_LOOKUPS_PER_24H = 450;
const QUOTA_STATE_KEY = 'dbip_quota_pause_until';

let timer = null;
let startupTimer = null;
let busy = false;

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
  // Public IPv6 unicast is currently allocated from 2000::/3.
  if (!/^[23]/.test(normalized)) return false;
  return true;
}

function isQuotaError(status, payload) {
  const code = String(payload?.errorCode || '') + ' ' + String(payload?.error || '');
  return status === 429 || /OVER_QUERY_LIMIT|TOO_MANY_ADDRESSES|TEMPORARY_BLOCKED/i.test(code);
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

async function claimNextVisitor(connection, visitorHash = null) {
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

    await connection.execute(
      'DELETE FROM website_analytics_geoip_requests WHERE requested_at < UTC_TIMESTAMP() - INTERVAL 48 HOUR'
    );
    const [quotaRows] = await connection.execute(
      'SELECT COUNT(*) AS request_count FROM website_analytics_geoip_requests ' +
      'WHERE requested_at >= UTC_TIMESTAMP() - INTERVAL 24 HOUR'
    );
    if (Number(quotaRows[0]?.request_count || 0) >= SAFE_LOOKUPS_PER_24H) {
      await connection.commit();
      return { quotaLimited: true };
    }

    const [rows] = visitorHash
      ? await connection.execute(
        'SELECT visitor_hash, ip_address, geo_attempts FROM website_analytics_visitors ' +
        'WHERE visitor_hash = ? AND (country_code IS NULL OR country_name IS NULL OR city_name IS NULL) ' +
        "AND (geo_status <> 'processing' OR geo_last_attempt_at < UTC_TIMESTAMP() - INTERVAL 10 MINUTE) " +
        'LIMIT 1 FOR UPDATE',
        [visitorHash]
      )
      : await connection.execute(
        'SELECT visitor_hash, ip_address, geo_attempts FROM website_analytics_visitors ' +
        "WHERE (geo_status IN ('pending', 'retry') AND (geo_retry_after IS NULL OR geo_retry_after <= UTC_TIMESTAMP())) " +
        "OR (geo_status = 'processing' AND geo_last_attempt_at < UTC_TIMESTAMP() - INTERVAL 10 MINUTE) " +
        'ORDER BY first_seen_at ASC LIMIT 1 FOR UPDATE'
      );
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

async function setQuotaPause(connection, pauseUntil) {
  await connection.execute(
    'INSERT INTO website_analytics_state (state_key, state_value) VALUES (?, ?) ' +
    'ON DUPLICATE KEY UPDATE state_value = VALUES(state_value)',
    [QUOTA_STATE_KEY, toSqlUtc(pauseUntil)]
  );
}

async function runOneLookup(visitorHash = null) {
  if (busy) return { status: 'busy' };
  busy = true;
  let connection;
  let hasLock = false;
  try {
    connection = await database.getPool().getConnection();
    const [lockRows] = await connection.execute(
      'SELECT GET_LOCK(?, 0) AS acquired', ['website_analytics_dbip_lookup']
    );
    hasLock = Number(lockRows[0]?.acquired) === 1;
    if (!hasLock) return { status: 'busy' };

    const visitor = await claimNextVisitor(connection, visitorHash);
    if (visitor.empty) return { status: 'no_pending' };
    if (visitor.pausedUntil) return { status: 'quota_paused', pausedUntil: visitor.pausedUntil };
    if (visitor.quotaLimited) return { status: 'daily_limit_reached' };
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
      if (isQuotaError(error.status, error.payload)) {
        const pauseUntil = new Date(Date.now() + ROLLING_QUOTA_MS);
        await setQuotaPause(connection, pauseUntil);
        await updateVisitor(visitor.visitor_hash, {
          status: 'retry',
          retryAfter: pauseUntil,
          error: 'DAILY_QUOTA_REACHED',
        }, connection);
        await connection.execute(
          "UPDATE website_analytics_geoip_requests SET outcome = 'quota' WHERE request_id = ?",
          [visitor.requestId]
        );
        console.warn('[web-analytics][db-ip] daily free quota reached; lookups paused for 24 hours.');
        return { status: 'quota_paused', pausedUntil: toSqlUtc(pauseUntil) };
      }

      const delay = retryDelay(visitor.attempts);
      await updateVisitor(visitor.visitor_hash, {
        status: 'retry',
        retryAfter: new Date(Date.now() + delay),
        error: String(error.message || 'LOOKUP_FAILED').slice(0, 128),
      }, connection);
      await connection.execute(
        "UPDATE website_analytics_geoip_requests SET outcome = 'error' WHERE request_id = ?",
        [visitor.requestId]
      );
      console.warn('[web-analytics][db-ip] lookup failed; retry queued.');
      return { status: 'retry_queued' };
    }
  } catch (error) {
    console.error('[web-analytics][db-ip] lookup worker failed:', error.message);
    return { status: 'error' };
  } finally {
    if (connection) {
      if (hasLock) {
        try { await connection.execute('SELECT RELEASE_LOCK(?)', ['website_analytics_dbip_lookup']); } catch (_) {}
      }
      connection.release();
    }
    busy = false;
  }
}

async function lookupNow(visitorKey) {
  if (typeof visitorKey !== 'string' || !/^[a-f0-9]{64}$/i.test(visitorKey)) {
    throw new Error('Invalid analytics visitor key.');
  }
  return runOneLookup(Buffer.from(visitorKey, 'hex'));
}

function start() {
  if (timer) return;
  startupTimer = setTimeout(() => { void runOneLookup(); }, 30_000);
  startupTimer.unref?.();
  timer = setInterval(() => { void runOneLookup(); }, POLL_INTERVAL_MS);
  timer.unref?.();
}

function stop() {
  if (startupTimer) clearTimeout(startupTimer);
  if (timer) clearInterval(timer);
  startupTimer = null;
  timer = null;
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
    running: Boolean(timer),
    dailySafeLimit: SAFE_LOOKUPS_PER_24H,
  };
}

module.exports = { start, stop, getStatus, lookupNow };
