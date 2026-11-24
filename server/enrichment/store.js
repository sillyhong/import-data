'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const STATE_VERSION = 1;
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
const failure = (code, message) => Object.assign(new Error(message), { code });
const emptyState = () => ({ version: STATE_VERSION, jobs: {}, cache: {}, usage: {} });
const parseJson = value => typeof value === 'string' || Buffer.isBuffer(value) ? JSON.parse(String(value)) : value;
const PROVIDER_LEDGER_DAY = '1970-01-01';
const PROVIDER_LEDGER_KIND = 'provider_resources';
const emptyProviderLedger = () => ({ version: 1, reservations: [], intents: {} });
const safeInteger = value => Number.isSafeInteger(value) && value >= 0;

function opaqueKey(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw failure('STORE_INVALID_BUDGET', 'Budget keys require a nonempty string of at most 4096 characters');
  return hash(value);
}

function providerLedger(value, count) {
  // The dedicated row may be absent in a v1 store, or initially contain the
  // existing usage table's empty-array default. No schema migration is needed.
  if (Array.isArray(value) && value.length === 0 && count === 0) return emptyProviderLedger();
  if (!value || value.version !== 1 || !Array.isArray(value.reservations) || !safeInteger(count) || count !== value.reservations.length || !value.intents || typeof value.intents !== 'object' || Array.isArray(value.intents) ||
      value.reservations.some(entry => !entry || !/^[a-f0-9]{64}$/.test(entry.key) || !safeInteger(entry.at_ms) || entry.intent_key !== undefined && !/^[a-f0-9]{64}$/.test(entry.intent_key) || !Array.isArray(entry.charges) || !entry.charges.length || entry.charges.some(charge => !charge || typeof charge.bucket !== 'string' || !charge.bucket || !Number.isSafeInteger(charge.amount) || charge.amount <= 0)) ||
      Object.entries(value.intents).some(([key, intent]) => !/^[a-f0-9]{64}$/.test(key) || !intent || !['pending', 'resolved'].includes(intent.status) || !safeInteger(intent.created_at_ms) || !safeInteger(intent.updated_at_ms) || !value.reservations.some(entry => entry.key === intent.reservation_key && entry.intent_key === key))) {
    throw failure('STORE_INVALID_BUDGET_LEDGER', 'Provider budget ledger is incompatible or incomplete');
  }
  return value;
}

function budgetInput({ key, nowMs = Date.now(), limits, intentKey, intent } = {}) {
  const requestKey = opaqueKey(key);
  if (!safeInteger(nowMs) || !Array.isArray(limits) || !limits.length || limits.length > 32) throw failure('STORE_INVALID_BUDGET', 'Budget requires a timestamp and 1 to 32 limits');
  const charges = new Map();
  const checkedLimits = limits.map(entry => {
    if (!entry || typeof entry.bucket !== 'string' || !entry.bucket.trim() || entry.bucket.length > 200 || !Number.isSafeInteger(entry.amount) || entry.amount <= 0 || !safeInteger(entry.limit) ||
        entry.windowMs !== undefined && (!Number.isSafeInteger(entry.windowMs) || entry.windowMs <= 0)) throw failure('STORE_INVALID_BUDGET', 'Budget limits require a bucket, positive integer amount, nonnegative integer limit and optional positive window');
    if (charges.has(entry.bucket) && charges.get(entry.bucket) !== entry.amount) throw failure('STORE_INVALID_BUDGET', 'Limits for one bucket must reserve the same amount');
    charges.set(entry.bucket, entry.amount);
    return { bucket: entry.bucket, amount: entry.amount, limit: entry.limit, ...(entry.windowMs === undefined ? {} : { windowMs: entry.windowMs }) };
  });
  let intentHash;
  let metadata;
  if (intentKey !== undefined) {
    intentHash = opaqueKey(intentKey);
    metadata = intent || {};
    const allowed = new Set(['kind', 'job_id', 'cache_key', 'provider', 'operation', 'engine']);
    if (typeof metadata !== 'object' || Array.isArray(metadata) || Object.entries(metadata).some(([name, value]) => !allowed.has(name) || typeof value !== 'string' || value.length > 1024)) throw failure('STORE_INVALID_INTENT', 'Provider intent supports only whitelisted string metadata');
    metadata = { ...metadata };
  } else if (intent !== undefined) throw failure('STORE_INVALID_INTENT', 'Provider intent metadata requires intentKey');
  return { requestKey, nowMs, limits: checkedLimits, charges: [...charges].map(([bucket, amount]) => ({ bucket, amount })).sort((a, b) => a.bucket.localeCompare(b.bucket)), intentHash, metadata };
}

function reserveProviderLedger(ledger, input) {
  const { requestKey, nowMs, limits, charges, intentHash, metadata } = input;
  // An unresolved external purchase blocks even an otherwise idempotent key.
  if (intentHash && ledger.intents[intentHash]?.status === 'pending') return { changed: false, result: { allowed: false, reused: false, reason: 'provider_pending' } };
  const previous = ledger.reservations.find(entry => entry.key === requestKey);
  if (previous) {
    if ((previous.intent_key || undefined) !== intentHash || JSON.stringify(previous.charges) !== JSON.stringify(charges)) return { changed: false, result: { allowed: false, reused: true, reason: 'reservation_mismatch' } };
    return { changed: false, result: { allowed: true, reused: true } };
  }
  const denials = [];
  for (const limit of limits) {
    // Future timestamps remain counted after a clock rollback. Only records at
    // or before the rolling window's lower boundary have expired.
    const active = ledger.reservations.filter(entry => limit.windowMs === undefined || entry.at_ms > nowMs - limit.windowMs)
      .map(entry => ({ at_ms: entry.at_ms, amount: entry.charges.find(charge => charge.bucket === limit.bucket)?.amount || 0 })).filter(entry => entry.amount);
    const used = active.reduce((sum, entry) => sum + entry.amount, 0);
    if (used + limit.amount <= limit.limit) continue;
    const denial = { allowed: false, reused: false, denied_bucket: limit.bucket, reason: 'budget_exceeded' };
    if (limit.windowMs !== undefined && limit.amount <= limit.limit) {
      let remaining = used;
      for (const entry of active.sort((a, b) => a.at_ms - b.at_ms)) {
        remaining -= entry.amount;
        if (remaining + limit.amount <= limit.limit) { denial.retry_after_ms = Math.max(1, entry.at_ms + limit.windowMs - nowMs); break; }
      }
    }
    denials.push(denial);
  }
  if (denials.length) return { changed: false, result: denials.find(entry => entry.retry_after_ms === undefined) || denials.sort((a, b) => b.retry_after_ms - a.retry_after_ms)[0] };
  ledger.reservations.push({ key: requestKey, at_ms: nowMs, charges, ...(intentHash ? { intent_key: intentHash } : {}) });
  if (intentHash) ledger.intents[intentHash] = { ...metadata, status: 'pending', created_at_ms: nowMs, updated_at_ms: nowMs, reservation_key: requestKey };
  return { changed: true, result: { allowed: true, reused: false } };
}

function validateOwner(owner) {
  if (typeof owner !== 'string' || !owner.trim()) throw failure('STORE_INVALID_OWNER', 'A nonempty worker owner is required');
}

function createStore(options = {}) {
  const { mode, stateDir, mysqlSettings, leaseMs = 120000 } = options;
  if (!['file', 'mysql'].includes(mode)) throw failure('STORE_INVALID_MODE', 'Store mode must explicitly be file or mysql');
  if (!Number.isFinite(leaseMs) || leaseMs < 300) throw failure('STORE_INVALID_LEASE', 'leaseMs must be at least 300');
  if (mode === 'file' && !stateDir) throw failure('STORE_INVALID_CONFIG', 'file mode requires stateDir');
  if (mode === 'mysql' && (!mysqlSettings || typeof mysqlSettings !== 'object')) throw failure('STORE_INVALID_CONFIG', 'mysql mode requires mysqlSettings');

  const directory = mode === 'file' ? path.resolve(stateDir) : null;
  const statePath = directory && path.join(directory, 'state.json');
  const lockPath = directory && path.join(directory, 'worker.lock');
  const gatePath = directory && path.join(directory, 'acquire.lock');
  const hostname = os.hostname();
  // GET_LOCK is already scoped to the server. Do not include host aliases or
  // credentials: two connection routes to the same database must contend.
  const lockName = mode === 'mysql' ? `lead_enrichment:${hash(mysqlSettings.database || '').slice(0, 46)}` : null;
  let ownership = null;
  let connection = null;
  let heartbeatTimer = null;
  let lockError = null;
  let closed = false;
  let tail = Promise.resolve();

  function serial(operation) {
    const result = tail.then(() => {
      if (closed) throw failure('STORE_CLOSED', 'Store is closed');
      return operation();
    });
    tail = result.catch(() => {});
    return result;
  }

  async function connect() {
    const { createConnection, ...settings } = mysqlSettings;
    const factory = createConnection || require('mysql2/promise').createConnection;
    return factory(settings);
  }

  async function useConnection(operation) {
    if (connection) return operation(connection);
    const temporary = await connect();
    try { return await operation(temporary); } finally { await temporary.end(); }
  }

  async function readState() {
    try {
      const state = JSON.parse(await fsp.readFile(statePath, 'utf8'));
      if (state.version !== STATE_VERSION || !state.jobs || !state.cache || !state.usage) {
        throw failure('STORE_INVALID_STATE', 'Unsupported or incomplete enrichment state');
      }
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') return emptyState();
      throw error;
    }
  }

  async function writeState(state) {
    await assertOwnership();
    const temporary = `${statePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    let handle;
    try {
      handle = await fsp.open(temporary, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(state));
      await handle.sync();
      await handle.close();
      handle = null;
      await assertOwnership();
      await fsp.rename(temporary, statePath);
      // Persist the rename too on filesystems supporting directory fsync.
      const dir = await fsp.open(directory, 'r');
      try { await dir.sync(); } catch (error) {
        if (!['EINVAL', 'ENOTSUP', 'EBADF', 'EPERM'].includes(error.code)) throw error;
      } finally { await dir.close(); }
    } finally {
      if (handle) await handle.close();
      await fsp.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }

  async function readProviderBudget() {
    if (mode === 'file') {
      const entry = (await readState()).usage[`${PROVIDER_LEDGER_DAY}:${PROVIDER_LEDGER_KIND}`];
      return entry === undefined ? emptyProviderLedger() : providerLedger(entry?.keys, entry?.count);
    }
    return useConnection(async db => {
      const [rows] = await db.query('SELECT request_count, keys_json FROM lead_enrichment_usage WHERE usage_day = ? AND kind = ?', [PROVIDER_LEDGER_DAY, PROVIDER_LEDGER_KIND]);
      return rows.length ? providerLedger(parseJson(rows[0].keys_json), Number(rows[0].request_count)) : emptyProviderLedger();
    });
  }

  async function updateProviderBudget(update) {
    await assertOwnership();
    if (mode === 'file') {
      const state = await readState();
      const usageKey = `${PROVIDER_LEDGER_DAY}:${PROVIDER_LEDGER_KIND}`;
      const entry = state.usage[usageKey];
      const ledger = entry === undefined ? emptyProviderLedger() : providerLedger(entry?.keys, entry?.count);
      const change = update(ledger);
      if (change.changed) {
        state.usage[usageKey] = { count: ledger.reservations.length, keys: ledger };
        await writeState(state);
      }
      return clone(change.result);
    }
    await connection.beginTransaction();
    try {
      await connection.query('INSERT IGNORE INTO lead_enrichment_usage (usage_day, kind, request_count, keys_json) VALUES (?, ?, 0, ?)', [PROVIDER_LEDGER_DAY, PROVIDER_LEDGER_KIND, JSON.stringify(emptyProviderLedger())]);
      const [rows] = await connection.query('SELECT request_count, keys_json FROM lead_enrichment_usage WHERE usage_day = ? AND kind = ? FOR UPDATE', [PROVIDER_LEDGER_DAY, PROVIDER_LEDGER_KIND]);
      if (!rows.length || !rows[0]) throw failure('STORE_INVALID_BUDGET_LEDGER', 'Provider budget row is unavailable');
      const ledger = providerLedger(parseJson(rows[0].keys_json), Number(rows[0].request_count));
      const change = update(ledger);
      if (change.changed) await connection.query('UPDATE lead_enrichment_usage SET request_count = ?, keys_json = ? WHERE usage_day = ? AND kind = ?', [ledger.reservations.length, JSON.stringify(ledger), PROVIDER_LEDGER_DAY, PROVIDER_LEDGER_KIND]);
      await assertOwnership();
      await connection.commit();
      return clone(change.result);
    } catch (error) { await connection.rollback(); throw error; }
  }

  function readLockSync(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw failure('STORE_RECOVERY_REQUIRED', `Unreadable lock metadata at ${file}; inspect before removing it`);
    }
  }

  function processAlive(pid) {
    if (!Number.isInteger(pid) || pid < 1) return true;
    try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
  }

  // All lock creation/reclamation is serialized by this short-lived gate. It is
  // deliberately never stolen: a crash inside this critical section must fail
  // conservatively rather than risk deleting another worker's newly held lock.
  function acquireFile(owner) {
    fs.mkdirSync(directory, { recursive: true });
    let gate;
    try { gate = fs.openSync(gatePath, 'wx', 0o600); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = readLockSync(gatePath);
      if (existing && existing.hostname === hostname && processAlive(existing.pid)) {
        throw failure('STORE_LOCKED', 'Another process is acquiring the enrichment store');
      }
      throw failure('STORE_RECOVERY_REQUIRED', `Abandoned acquire gate at ${gatePath}; verify no worker is acquiring before removing it`);
    }
    try {
      fs.writeFileSync(gate, JSON.stringify({ pid: process.pid, hostname }));
      const previous = readLockSync(lockPath);
      if (previous) {
        if (previous.hostname !== hostname) throw failure('STORE_LOCKED', 'File mode requires a local directory; a different host owns this lock');
        if (processAlive(previous.pid)) throw failure('STORE_LOCKED', `Store is owned by ${previous.owner || 'another worker'}`);
        fs.unlinkSync(lockPath);
      }
      const token = crypto.randomUUID();
      const record = { owner, token, pid: process.pid, hostname, heartbeat_at: Date.now(), lease_ms: leaseMs };
      fs.writeFileSync(lockPath, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      ownership = record;
    } finally {
      fs.closeSync(gate);
      fs.unlinkSync(gatePath);
    }
  }

  async function assertOwnership() {
    if (lockError) throw lockError;
    if (!ownership) throw failure('STORE_NOT_LOCKED', 'acquire(owner) must succeed before a store mutation');
    if (mode === 'file') {
      const current = readLockSync(lockPath);
      if (!current || current.token !== ownership.token || current.owner !== ownership.owner) {
        lockError = failure('STORE_LOCK_LOST', 'File store lock ownership was lost');
        throw lockError;
      }
    } else {
      if (!connection || Date.now() - ownership.heartbeat_at > leaseMs) {
        lockError = failure('STORE_LEASE_EXPIRED', 'MySQL store heartbeat lease expired');
        throw lockError;
      }
      try {
        const [rows] = await connection.query('SELECT IS_USED_LOCK(?) AS holder, CONNECTION_ID() AS connection_id', [lockName]);
        if (!rows.length || String(rows[0].holder) !== String(rows[0].connection_id) || rows[0].holder == null) {
          throw failure('STORE_LOCK_LOST', 'MySQL advisory lock ownership was lost');
        }
      } catch (error) {
        lockError = error.code === 'STORE_LOCK_LOST' ? error : failure('STORE_LOCK_LOST', `MySQL lock connection failed: ${error.message}`);
        throw lockError;
      }
    }
  }

  async function renew(owner) {
    validateOwner(owner);
    if (!ownership || ownership.owner !== owner) throw failure('STORE_LOCK_OWNER', 'Only the current lock owner can heartbeat');
    await assertOwnership();
    ownership.heartbeat_at = Date.now();
    if (mode === 'file') {
      // Atomic lock metadata update; the acquire gate never reclaims a live PID.
      const temp = `${lockPath}.${ownership.token}.tmp`;
      try {
        await fsp.writeFile(temp, JSON.stringify(ownership), { mode: 0o600 });
        await fsp.rename(temp, lockPath);
      } finally { await fsp.unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
    }
    return { owner, heartbeat_at: new Date(ownership.heartbeat_at).toISOString() };
  }

  function startHeartbeat() {
    heartbeatTimer = setInterval(() => {
      if (!ownership || closed) return;
      const owner = ownership.owner;
      serial(() => renew(owner)).catch(error => { lockError = error; });
    }, Math.max(100, Math.floor(leaseMs / 3)));
    heartbeatTimer.unref();
  }

  async function releaseInternal(owner) {
    validateOwner(owner);
    if (!ownership) return;
    if (owner !== ownership.owner) throw failure('STORE_LOCK_OWNER', 'Only the current lock owner can release');
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    if (mode === 'file') {
      const current = readLockSync(lockPath);
      if (current && current.token === ownership.token) await fsp.unlink(lockPath);
    } else if (connection) {
      try { await connection.query('SELECT RELEASE_LOCK(?) AS released', [lockName]); } finally {
        await connection.end();
        connection = null;
      }
    }
    ownership = null;
    lockError = null;
  }

  return {
    mode,
    init: () => serial(async () => {
      if (mode === 'file') { await fsp.mkdir(directory, { recursive: true }); return; }
      const ddl = await fsp.readFile(path.join(__dirname, 'migrations/001_enrichment.sql'), 'utf8');
      await useConnection(async db => {
        for (const statement of ddl.split(';').map(s => s.trim()).filter(Boolean)) await db.query(statement);
      });
    }),

    acquire: owner => serial(async () => {
      validateOwner(owner);
      if (ownership) {
        if (ownership.owner !== owner) throw failure('STORE_LOCK_OWNER', 'Store instance already has a different owner');
        await assertOwnership();
        return { owner };
      }
      lockError = null;
      if (mode === 'file') acquireFile(owner);
      else {
        const candidate = await connect();
        try {
          const [rows] = await candidate.query('SELECT GET_LOCK(?, 0) AS acquired', [lockName]);
          if (Number(rows[0] && rows[0].acquired) !== 1) throw failure('STORE_LOCKED', 'Another worker holds the MySQL enrichment lock');
          connection = candidate;
          ownership = { owner, token: crypto.randomUUID(), heartbeat_at: Date.now() };
        } catch (error) { await candidate.end(); throw error; }
      }
      startHeartbeat();
      return { owner };
    }),

    release: owner => serial(() => releaseInternal(owner)),
    heartbeat: owner => serial(() => renew(owner)),

    getJob: id => serial(async () => {
      if (mode === 'file') {
        const jobs = (await readState()).jobs;
        return Object.hasOwn(jobs, String(id)) ? clone(jobs[String(id)]) : null;
      }
      return useConnection(async db => {
        const [rows] = await db.query('SELECT job_json FROM lead_enrichment_jobs WHERE job_id = ?', [String(id)]);
        return rows.length ? clone(parseJson(rows[0].job_json)) : null;
      });
    }),

    putJob: job => serial(async () => {
      if (!job || job.id == null) throw failure('STORE_INVALID_JOB', 'job.id is required');
      const saved = clone({ ...job, id: String(job.id), updated_at: job.updated_at || new Date().toISOString() });
      await assertOwnership();
      if (mode === 'file') {
        const state = await readState();
        Object.defineProperty(state.jobs, saved.id, { value: saved, enumerable: true, configurable: true, writable: true });
        await writeState(state);
      } else {
        await connection.query('INSERT INTO lead_enrichment_jobs (job_id, job_json, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE job_json = VALUES(job_json), updated_at = VALUES(updated_at)',
          [saved.id, JSON.stringify(saved), new Date(saved.updated_at)]);
      }
      return clone(saved);
    }),

    listJobs: () => serial(async () => {
      if (mode === 'file') return clone(Object.values((await readState()).jobs));
      return useConnection(async db => {
        const [rows] = await db.query('SELECT job_json FROM lead_enrichment_jobs ORDER BY job_id');
        return rows.map(row => clone(parseJson(row.job_json)));
      });
    }),

    getCache: key => serial(async () => {
      let entry;
      if (mode === 'file') entry = (await readState()).cache[hash(key)];
      else entry = await useConnection(async db => {
        const [rows] = await db.query('SELECT value_json, expires_at_ms FROM lead_enrichment_cache WHERE cache_key = ?', [hash(key)]);
        return rows.length ? { value: parseJson(rows[0].value_json), expires_at_ms: Number(rows[0].expires_at_ms) } : null;
      });
      return entry && entry.expires_at_ms > Date.now() ? clone(entry.value) : null;
    }),

    putCache: (key, value, { ttlMs = 86400000 } = {}) => serial(async () => {
      if (!Number.isFinite(ttlMs) || ttlMs < 0) throw failure('STORE_INVALID_TTL', 'Cache ttlMs must be nonnegative');
      await assertOwnership();
      const entry = { value: clone(value), expires_at_ms: Date.now() + ttlMs };
      if (mode === 'file') {
        const state = await readState();
        state.cache[hash(key)] = entry;
        await writeState(state);
      } else await connection.query('INSERT INTO lead_enrichment_cache (cache_key, value_json, expires_at_ms) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value_json = VALUES(value_json), expires_at_ms = VALUES(expires_at_ms)',
        [hash(key), JSON.stringify(value), entry.expires_at_ms]);
    }),

    reserveUsage: ({ day, kind, key, limit }) => serial(async () => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || typeof kind !== 'string' || !/^[a-z_]{1,64}$/i.test(kind) || key == null || !Number.isInteger(limit) || limit < 0) {
        throw failure('STORE_INVALID_USAGE', 'Usage requires ISO day, kind, key and a nonnegative integer limit');
      }
      await assertOwnership();
      const requestKey = hash(key);
      function reserve(entry) {
        if (entry.keys.includes(requestKey)) return { allowed: true, count: entry.count, reused: true };
        if (entry.count >= limit) return { allowed: false, count: entry.count, reused: false };
        entry.keys.push(requestKey);
        entry.count += 1;
        return { allowed: true, count: entry.count, reused: false };
      }
      if (mode === 'file') {
        const state = await readState();
        const usageKey = `${day}:${kind}`;
        const entry = state.usage[usageKey] || { count: 0, keys: [] };
        const result = reserve(entry);
        if (result.allowed && !result.reused) {
          state.usage[usageKey] = entry;
          await writeState(state);
        }
        return result;
      }
      await connection.beginTransaction();
      try {
        await connection.query('INSERT IGNORE INTO lead_enrichment_usage (usage_day, kind, request_count, keys_json) VALUES (?, ?, 0, ?)', [day, kind, '[]']);
        const [rows] = await connection.query('SELECT request_count, keys_json FROM lead_enrichment_usage WHERE usage_day = ? AND kind = ? FOR UPDATE', [day, kind]);
        const entry = { count: Number(rows[0].request_count), keys: parseJson(rows[0].keys_json) };
        const result = reserve(entry);
        if (result.allowed && !result.reused) await connection.query('UPDATE lead_enrichment_usage SET request_count = ?, keys_json = ? WHERE usage_day = ? AND kind = ?', [entry.count, JSON.stringify(entry.keys), day, kind]);
        await connection.commit();
        return result;
      } catch (error) { await connection.rollback(); throw error; }
    }),

    reserveBudget: options => serial(() => {
      const input = budgetInput(options);
      return updateProviderBudget(ledger => reserveProviderLedger(ledger, input));
    }),

    getProviderIntent: intentKey => serial(async () => {
      const key = opaqueKey(intentKey);
      const ledger = await readProviderBudget();
      return clone(ledger.intents[key] || null);
    }),

    settleProviderIntent: (intentKey, { status, request_id, nowMs = Date.now() } = {}) => serial(() => {
      const key = opaqueKey(intentKey);
      if (!['resolved', 'pending'].includes(status) || !safeInteger(nowMs) || request_id !== undefined && request_id !== null && (typeof request_id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(request_id))) throw failure('STORE_INVALID_INTENT', 'Intent settlement requires a supported status, timestamp and optional opaque request ID');
      return updateProviderBudget(ledger => {
        if (!ledger.intents[key]) return { changed: false, result: null };
        ledger.intents[key] = { ...ledger.intents[key], status, updated_at_ms: nowMs, ...(request_id === undefined ? {} : { request_id }) };
        return { changed: true, result: ledger.intents[key] };
      });
    }),

    close: async () => {
      if (closed) return;
      clearInterval(heartbeatTimer);
      await serial(async () => { if (ownership) await releaseInternal(ownership.owner); });
      closed = true;
    },
  };
}

module.exports = { createStore };
