'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createStore } = require('./store');

async function fixture(t, options = {}) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'enrichment-store-'));
  const store = createStore({ mode: 'file', stateDir, ...options });
  t.after(async () => { await store.close(); await fs.rm(stateDir, { recursive: true, force: true }); });
  await store.init();
  return { store, stateDir };
}

test('mode is explicit; MySQL configuration failure never creates file storage', async t => {
  assert.throws(() => createStore({}), { code: 'STORE_INVALID_MODE' });
  assert.throws(() => createStore({ mode: 'mysql' }), { code: 'STORE_INVALID_CONFIG' });
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'enrichment-no-fallback-'));
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  const store = createStore({ mode: 'mysql', stateDir, mysqlSettings: { createConnection: async () => { throw new Error('offline'); } } });
  await assert.rejects(store.init(), /offline/);
  await assert.rejects(store.acquire('worker'), /offline/);
  assert.deepEqual(await fs.readdir(stateDir), []);
  await store.close();
});

test('file state persists complete jobs and cache through close and migration', async t => {
  const { store, stateDir } = await fixture(t);
  await assert.rejects(store.putJob({ id: 'one' }), { code: 'STORE_NOT_LOCKED' });
  await store.acquire('first');
  const original = { id: 'one', source_hash: 'abc', policy_version: '1', stage: 'website', status: 'running', source: { company_raw: 'Example' }, result: { emails: [] }, usage: { search: 2 } };
  await store.putJob(original);
  await store.putCache('search:example', { results: ['https://example.com'] }, { ttlMs: 60000 });
  await store.putJob({ id: '__proto__', status: 'complete' });
  await store.close();
  const migrationDir = await fs.mkdtemp(path.join(os.tmpdir(), 'enrichment-migration-'));
  t.after(() => fs.rm(migrationDir, { recursive: true, force: true }));
  await fs.copyFile(path.join(stateDir, 'state.json'), path.join(migrationDir, 'state.json'));
  const second = createStore({ mode: 'file', stateDir: migrationDir });
  t.after(() => second.close());
  await second.acquire('migrated');
  const saved = await second.getJob('one');
  assert.equal(saved.stage, 'website');
  assert.deepEqual(saved.source, original.source);
  assert.equal((await second.getJob('__proto__')).status, 'complete');
  assert.equal(await second.getJob('toString'), null);
  assert.deepEqual(await second.getCache('search:example'), { results: ['https://example.com'] });
  saved.source.company_raw = 'mutated';
  assert.equal((await second.getJob('one')).source.company_raw, 'Example');
  assert.equal((await second.listJobs()).length, 2);
});

test('concurrent file mutations serialize without losing jobs or exceeding budget', async t => {
  const { store } = await fixture(t);
  await store.acquire('worker');
  await Promise.all(Array.from({ length: 30 }, (_, i) => store.putJob({ id: `job-${i}`, status: 'pending' })));
  assert.equal((await store.listJobs()).length, 30);
  const reserves = await Promise.all(Array.from({ length: 20 }, (_, i) => store.reserveUsage({ day: '2026-10-31', kind: 'search', key: `request-${i}`, limit: 7 })));
  assert.equal(reserves.filter(value => value.allowed).length, 7);
  assert.deepEqual(await store.reserveUsage({ day: '2026-10-31', kind: 'search', key: 'request-0', limit: 0 }), { allowed: true, count: 7, reused: true });
  assert.deepEqual(await store.reserveUsage({ day: '2026-11-01', kind: 'search', key: 'request-0', limit: 7 }), { allowed: true, count: 1, reused: false });
});

test('cache expires and persisted budget survives reopening', async t => {
  const { store, stateDir } = await fixture(t);
  await store.acquire('first');
  await store.putCache('expired', { value: 42 }, { ttlMs: 0 });
  assert.equal(await store.getCache('expired'), null);
  await store.reserveUsage({ day: '2026-10-31', kind: 'page', key: 'first', limit: 1 });
  await store.close();
  const reopened = createStore({ mode: 'file', stateDir });
  t.after(() => reopened.close());
  await reopened.acquire('second');
  assert.deepEqual(await reopened.reserveUsage({ day: '2026-10-31', kind: 'page', key: 'second', limit: 1 }), { allowed: false, count: 1, reused: false });
  assert.deepEqual(await reopened.reserveUsage({ day: '2026-10-31', kind: 'page', key: 'first', limit: 1 }), { allowed: true, count: 1, reused: true });
});

test('live owner is exclusive, wrong owner is rejected, lost owner cannot write', async t => {
  const { store, stateDir } = await fixture(t, { leaseMs: 300 });
  const other = createStore({ mode: 'file', stateDir, leaseMs: 300 });
  t.after(() => other.close());
  await store.acquire('first');
  await assert.rejects(other.acquire('second'), { code: 'STORE_LOCKED' });
  await assert.rejects(store.release('second'), { code: 'STORE_LOCK_OWNER' });
  await assert.rejects(store.heartbeat('second'), { code: 'STORE_LOCK_OWNER' });
  const oldLock = JSON.parse(await fs.readFile(path.join(stateDir, 'worker.lock'), 'utf8'));
  await store.heartbeat('first');
  const newLock = JSON.parse(await fs.readFile(path.join(stateDir, 'worker.lock'), 'utf8'));
  assert.equal(newLock.token, oldLock.token);
  newLock.token = 'replacement';
  await fs.writeFile(path.join(stateDir, 'worker.lock'), JSON.stringify(newLock));
  await assert.rejects(store.putJob({ id: 'not-written' }), { code: 'STORE_LOCK_LOST' });
  assert.equal(await store.getJob('not-written'), null);
  await store.close();
  // Closing a former owner must not remove the replacement lock.
  assert.equal(JSON.parse(await fs.readFile(path.join(stateDir, 'worker.lock'), 'utf8')).token, 'replacement');
});

test('dead process is recovered automatically; atomic state survives abrupt exit', async t => {
  const { store, stateDir } = await fixture(t);
  const source = `const {createStore}=require(${JSON.stringify(require.resolve('./store'))});
    (async()=>{const s=createStore({mode:'file',stateDir:process.argv[1]});await s.acquire('child');await s.putJob({id:'saved-before-crash',stage:'website',status:'running'});console.log('ready');setInterval(()=>{},1000)})().catch(e=>{console.error(e);process.exit(1)});`;
  const child = spawn(process.execPath, ['-e', source, stateDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL'); });
  await Promise.race([
    new Promise((resolve, reject) => {
      child.stdout.on('data', data => { if (String(data).includes('ready')) resolve(); });
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`child exited early: ${code}`)));
    }),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('child startup timeout')), 5000); timer.unref(); }),
  ]);
  await assert.rejects(store.acquire('parent'), { code: 'STORE_LOCKED' });
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  await store.acquire('parent');
  assert.equal((await store.getJob('saved-before-crash')).stage, 'website');
  await store.putJob({ id: 'saved-after-restart', status: 'complete' });
  assert.equal((await store.listJobs()).length, 2);
});

test('abandoned acquisition gate and foreign host fail safely', async t => {
  const { store, stateDir } = await fixture(t);
  await fs.writeFile(path.join(stateDir, 'acquire.lock'), JSON.stringify({ pid: 2147483647, hostname: os.hostname() }));
  await assert.rejects(store.acquire('worker'), { code: 'STORE_RECOVERY_REQUIRED' });
  await fs.unlink(path.join(stateDir, 'acquire.lock'));
  await fs.writeFile(path.join(stateDir, 'worker.lock'), JSON.stringify({ owner: 'remote', hostname: 'other-host', pid: 2147483647 }));
  await assert.rejects(store.acquire('worker'), { code: 'STORE_LOCKED' });
});

function fakeMysql() {
  const calls = [];
  const jobs = new Map();
  const cache = new Map();
  const usage = new Map();
  let nextId = 0;
  let holder = null;
  let forceLost = false;
  let failUsageUpdate = false;
  const settings = { database: 'test_only', createConnection: async () => {
    const id = ++nextId;
    return {
      async query(sql, params = []) {
        calls.push({ sql, params, id });
        if (sql.includes('GET_LOCK')) { if (holder == null) holder = id; return [[{ acquired: holder === id ? 1 : 0 }]]; }
        if (sql.includes('IS_USED_LOCK')) return [[{ holder: forceLost ? null : holder, connection_id: id }]];
        if (sql.includes('RELEASE_LOCK')) { if (holder === id) holder = null; return [[{ released: 1 }]]; }
        if (/INSERT INTO lead_enrichment_jobs/.test(sql)) { jobs.set(params[0], params[1]); return [{}]; }
        if (/SELECT job_json/.test(sql)) return [params.length ? (jobs.has(params[0]) ? [{ job_json: jobs.get(params[0]) }] : []) : [...jobs.values()].map(job_json => ({ job_json }))];
        if (/INSERT INTO lead_enrichment_cache/.test(sql)) { cache.set(params[0], { value_json: params[1], expires_at_ms: params[2] }); return [{}]; }
        if (/SELECT value_json/.test(sql)) return [cache.has(params[0]) ? [cache.get(params[0])] : []];
        if (/INSERT IGNORE INTO lead_enrichment_usage/.test(sql)) { const key = params.slice(0, 2).join(':'); if (!usage.has(key)) usage.set(key, { request_count: 0, keys_json: '[]' }); return [{}]; }
        if (/SELECT request_count/.test(sql)) return [usage.has(params.join(':')) ? [usage.get(params.join(':'))] : []];
        if (/UPDATE lead_enrichment_usage/.test(sql)) { if (failUsageUpdate) { failUsageUpdate = false; throw new Error('usage write unavailable'); } usage.set(params.slice(2).join(':'), { request_count: params[0], keys_json: params[1] }); return [{}]; }
        return [{}];
      },
      async beginTransaction() { calls.push({ sql: 'BEGIN', id }); },
      async commit() { calls.push({ sql: 'COMMIT', id }); },
      async rollback() { calls.push({ sql: 'ROLLBACK', id }); },
      async end() { if (holder === id) holder = null; calls.push({ sql: 'END', id }); },
    };
  } };
  return { settings, calls, loseLock: () => { forceLost = true; }, failNextUsageUpdate: () => { failUsageUpdate = true; } };
}

test('MySQL init is explicit, dedicated lock connection fences writes and usage transaction', async t => {
  const fake = fakeMysql();
  const store = createStore({ mode: 'mysql', mysqlSettings: fake.settings });
  const other = createStore({ mode: 'mysql', mysqlSettings: fake.settings });
  t.after(() => store.close());
  t.after(() => other.close());
  await store.acquire('first');
  assert.equal(fake.calls.some(call => /CREATE TABLE/.test(call.sql)), false);
  await assert.rejects(other.acquire('second'), { code: 'STORE_LOCKED' });
  await store.putJob({ id: 'mysql-job', status: 'running' });
  assert.equal((await store.getJob('mysql-job')).status, 'running');
  await store.putCache('key', { example: true }, { ttlMs: 60000 });
  assert.deepEqual(await store.getCache('key'), { example: true });
  assert.deepEqual(await store.reserveUsage({ day: '2026-10-31', kind: 'search', key: 'one', limit: 1 }), { allowed: true, count: 1, reused: false });
  assert.deepEqual(await store.reserveUsage({ day: '2026-10-31', kind: 'search', key: 'one', limit: 1 }), { allowed: true, count: 1, reused: true });
  assert.deepEqual(await store.reserveUsage({ day: '2026-10-31', kind: 'search', key: 'two', limit: 1 }), { allowed: false, count: 1, reused: false });
  assert.equal(fake.calls.filter(call => call.sql === 'COMMIT').length, 3);
  const lockConnection = fake.calls.find(call => call.sql.includes('GET_LOCK')).id;
  assert.equal(fake.calls.find(call => call.sql.includes('INSERT INTO lead_enrichment_jobs')).id, lockConnection);
  fake.loseLock();
  await assert.rejects(store.putJob({ id: 'fenced' }), { code: 'STORE_LOCK_LOST' });
  await store.close();
  const initializer = createStore({ mode: 'mysql', mysqlSettings: fake.settings });
  await initializer.init();
  assert.equal(fake.calls.filter(call => /CREATE TABLE IF NOT EXISTS/.test(call.sql)).length, 3);
  assert.equal(fake.calls.some(call => /ALTER TABLE|import_genius|robot_contacts/.test(call.sql)), false);
  await initializer.close();
});

test('weighted provider limits reserve all resources or none and keep legacy usage independent', async t => {
  const { store } = await fixture(t); await store.acquire('budget');
  const denied = await store.reserveBudget({ key: 'denied', nowMs: 1000, limits: [
    { bucket: 'credits', amount: 10, limit: 15 }, { bucket: 'requests', amount: 1, limit: 0 },
  ], intentKey: 'purchase', intent: { kind: 'contact_enrich', job_id: 'job-1' } });
  assert.equal(denied.allowed, false); assert.equal(denied.denied_bucket, 'requests');
  assert.equal(await store.getProviderIntent('purchase'), null);
  assert.deepEqual(await store.reserveBudget({ key: 'allowed', nowMs: 1000, limits: [{ bucket: 'credits', amount: 15, limit: 15 }] }), { allowed: true, reused: false });
  assert.equal((await store.reserveBudget({ key: 'over', nowMs: 1001, limits: [{ bucket: 'credits', amount: 1, limit: 15 }] })).allowed, false);
  assert.equal((await store.reserveUsage({ day: '2026-10-31', kind: 'search', key: 'legacy', limit: 1 })).allowed, true);
  assert.equal((await store.reserveBudget({ key: 'allowed', nowMs: 2000, limits: [{ bucket: 'credits', amount: 15, limit: 0 }] })).reused, true);
});

test('concurrent weighted reservations cannot exceed a shared lifetime cap', async t => {
  const { store } = await fixture(t); await store.acquire('budget');
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => store.reserveBudget({ key: `person-${i}`, nowMs: 1000 + i, limits: [{ bucket: 'prospeo-trial', amount: 10, limit: 63 }] })));
  assert.equal(results.filter(result => result.allowed).length, 6);
  assert.deepEqual(await store.reserveBudget({ key: 'person-0', nowMs: 3000, limits: [{ bucket: 'prospeo-trial', amount: 10, limit: 63 }] }), { allowed: true, reused: true });
  assert.equal((await store.reserveBudget({ key: 'final-three', nowMs: 4000, limits: [{ bucket: 'prospeo-trial', amount: 3, limit: 63 }] })).allowed, true);
  assert.equal((await store.reserveBudget({ key: 'one-too-many', nowMs: 4001, limits: [{ bucket: 'prospeo-trial', amount: 1, limit: 63 }] })).allowed, false);
});

test('rolling windows expire at their boundary while lifetime totals and stable keys remain', async t => {
  const { store } = await fixture(t); await store.acquire('budget');
  const limits = [{ bucket: 'credits', amount: 10, limit: 25 }, { bucket: 'credits', amount: 10, limit: 15, windowMs: 1000 }];
  assert.equal((await store.reserveBudget({ key: 'first', nowMs: 10000, limits })).allowed, true);
  const denied = await store.reserveBudget({ key: 'second', nowMs: 10500, limits });
  assert.equal(denied.allowed, false); assert.equal(denied.retry_after_ms, 500);
  const rollback = await store.reserveBudget({ key: 'clock-rollback', nowMs: 9900, limits });
  assert.equal(rollback.allowed, false); assert.equal(rollback.retry_after_ms, 1100);
  assert.equal((await store.reserveBudget({ key: 'second', nowMs: 11000, limits })).allowed, true);
  const lifetime = await store.reserveBudget({ key: 'third', nowMs: 12000, limits });
  assert.equal(lifetime.allowed, false); assert.equal(lifetime.retry_after_ms, undefined);
  assert.deepEqual(await store.reserveBudget({ key: 'first', nowMs: 99999, limits }), { allowed: true, reused: true });
});

test('provider pending intent blocks old and new generation keys until explicitly settled', async t => {
  const { store, stateDir } = await fixture(t); await store.acquire('budget');
  const limits = [{ bucket: 'trial', amount: 10, limit: 30 }];
  const first = { key: 'PRIVATE_KEY_GENERATION_ONE', nowMs: 1000, limits, intentKey: 'stable-person-operation', intent: { kind: 'contact_enrich', job_id: 'job-policy-v1', cache_key: 'cache-opaque-hash', provider: 'prospeo' } };
  assert.equal((await store.reserveBudget(first)).allowed, true);
  assert.deepEqual(await store.reserveBudget(first), { allowed: false, reused: false, reason: 'provider_pending' });
  assert.deepEqual(await store.reserveBudget({ ...first, key: 'generation-two', intent: { kind: 'contact_enrich', job_id: 'changed-source-hash-policy-v2' } }), { allowed: false, reused: false, reason: 'provider_pending' });
  await store.settleProviderIntent('stable-person-operation', { status: 'pending', request_id: 'req-1', nowMs: 1500 });
  const observed = await store.getProviderIntent('stable-person-operation');
  assert.equal(observed.status, 'pending'); assert.equal(observed.request_id, 'req-1');
  observed.status = 'resolved'; assert.equal((await store.getProviderIntent('stable-person-operation')).status, 'pending');
  await store.settleProviderIntent('stable-person-operation', { status: 'resolved', nowMs: 2000 });
  assert.equal((await store.reserveBudget({ ...first, key: 'generation-two', nowMs: 3000 })).allowed, true);
  await store.settleProviderIntent('stable-person-operation', { status: 'resolved', nowMs: 4000 });
  assert.equal((await store.reserveBudget({ key: 'over-after-settled', nowMs: 5000, limits: [{ bucket: 'trial', amount: 11, limit: 30 }] })).allowed, false);
  assert.equal(await store.settleProviderIntent('unknown', { status: 'resolved', nowMs: 5000 }), null);
  assert.doesNotMatch(await fs.readFile(path.join(stateDir, 'state.json'), 'utf8'), /PRIVATE_KEY_GENERATION_ONE|stable-person-operation/);
});

test('provider lifetime cap and pending intent survive restart and state migration', async t => {
  const { store, stateDir } = await fixture(t); await store.acquire('original');
  await store.reserveBudget({ key: 'search-page', nowMs: 1000, limits: [{ bucket: 'trial', amount: 3, limit: 63 }] });
  await store.reserveBudget({ key: 'people', nowMs: 2000, limits: [{ bucket: 'trial', amount: 60, limit: 63 }], intentKey: 'unresolved-people', intent: { kind: 'people_search', job_id: 'original-job' } });
  await store.close();
  const migrationDir = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-budget-migration-'));
  t.after(() => fs.rm(migrationDir, { recursive: true, force: true }));
  await fs.copyFile(path.join(stateDir, 'state.json'), path.join(migrationDir, 'state.json'));
  const migrated = createStore({ mode: 'file', stateDir: migrationDir }); t.after(() => migrated.close());
  await migrated.acquire('migrated');
  assert.equal((await migrated.getProviderIntent('unresolved-people')).status, 'pending');
  assert.equal((await migrated.reserveBudget({ key: 'refreshed', nowMs: 90000000, limits: [{ bucket: 'trial', amount: 1, limit: 63 }], intentKey: 'unresolved-people' })).reason, 'provider_pending');
  await migrated.settleProviderIntent('unresolved-people', { status: 'resolved', nowMs: 90000000 });
  assert.equal((await migrated.reserveBudget({ key: 'new-after-migration', nowMs: 90000000, limits: [{ bucket: 'trial', amount: 1, limit: 63 }] })).allowed, false);
});

test('provider ledger validates metadata and never permits mutations without ownership', async t => {
  const { store } = await fixture(t);
  const good = { key: 'test', nowMs: 1000, limits: [{ bucket: 'credits', amount: 1, limit: 5 }] };
  await assert.rejects(store.reserveBudget(good), { code: 'STORE_NOT_LOCKED' });
  await assert.rejects(store.settleProviderIntent('unknown', { status: 'pending' }), { code: 'STORE_NOT_LOCKED' });
  await store.acquire('budget');
  for (const bad of [{ ...good, limits: [] }, { ...good, nowMs: -1 }, { ...good, limits: [{ bucket: 'credits', amount: 0, limit: 5 }] }, { ...good, limits: [{ bucket: 'credits', amount: 1, limit: 5, windowMs: 0 }] }]) await assert.rejects(store.reserveBudget(bad), { code: 'STORE_INVALID_BUDGET' });
  await assert.rejects(store.reserveBudget({ ...good, intentKey: 'intent', intent: { api_key: 'never-store' } }), { code: 'STORE_INVALID_INTENT' });
  assert.equal(await store.getProviderIntent('intent'), null);
});

test('a corrupted provider ledger is never treated as a fresh budget', async t => {
  const { store, stateDir } = await fixture(t); await store.acquire('budget');
  await store.reserveBudget({ key: 'first', nowMs: 1000, limits: [{ bucket: 'trial', amount: 1, limit: 1 }] });
  const file = path.join(stateDir, 'state.json'); const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  saved.usage['1970-01-01:provider_resources'].keys = null;
  await fs.writeFile(file, JSON.stringify(saved));
  await assert.rejects(store.reserveBudget({ key: 'second', nowMs: 2000, limits: [{ bucket: 'trial', amount: 1, limit: 1 }] }), { code: 'STORE_INVALID_BUDGET_LEDGER' });
  await assert.rejects(store.getProviderIntent('anything'), { code: 'STORE_INVALID_BUDGET_LEDGER' });
});

test('MySQL provider ledger uses the existing usage row with atomic weighted limits and intents', async t => {
  const fake = fakeMysql(); const store = createStore({ mode: 'mysql', mysqlSettings: fake.settings }); t.after(() => store.close());
  await store.acquire('budget'); assert.equal(await store.getProviderIntent('none'), null);
  const input = { key: 'mysql-person', nowMs: 1000, limits: [{ bucket: 'credits', amount: 10, limit: 20 }, { bucket: 'per-second', amount: 1, limit: 1, windowMs: 1000 }], intentKey: 'person-operation', intent: { kind: 'contact_enrich', provider: 'prospeo' } };
  assert.deepEqual(await store.reserveBudget(input), { allowed: true, reused: false });
  assert.equal((await store.getProviderIntent('person-operation')).status, 'pending');
  assert.equal((await store.reserveBudget({ ...input, key: 'different-generation' })).reason, 'provider_pending');
  await store.settleProviderIntent('person-operation', { status: 'resolved', nowMs: 1100 });
  const denied = await store.reserveBudget({ ...input, key: 'next-attempt', nowMs: 1500 });
  assert.equal(denied.allowed, false); assert.equal(denied.retry_after_ms, 500);
  // A rate denial must not consume another ten credits.
  assert.equal((await store.reserveBudget({ ...input, key: 'next-attempt', nowMs: 2000 })).allowed, true);
  await store.settleProviderIntent('person-operation', { status: 'resolved', nowMs: 2100 });
  assert.equal((await store.reserveBudget({ ...input, key: 'third', nowMs: 3000 })).allowed, false);
  const writes = fake.calls.filter(call => /UPDATE lead_enrichment_usage/.test(call.sql));
  assert.ok(writes.every(call => call.params[2] === '1970-01-01' && call.params[3] === 'provider_resources'));
  assert.ok(fake.calls.filter(call => call.sql.includes('FOR UPDATE')).length >= 6);
  assert.equal(fake.calls.some(call => /CREATE TABLE|ALTER TABLE/.test(call.sql)), false);
  assert.equal(fake.calls.some(call => call.sql === 'ROLLBACK'), false);
});

test('MySQL provider reservation rolls back on a write failure without persisting purchase intent', async t => {
  const fake = fakeMysql(); const store = createStore({ mode: 'mysql', mysqlSettings: fake.settings }); t.after(() => store.close());
  await store.acquire('budget');
  const input = { key: 'retryable-write', nowMs: 1000, limits: [{ bucket: 'credits', amount: 10, limit: 10 }], intentKey: 'purchase', intent: { kind: 'people_search' } };
  fake.failNextUsageUpdate();
  await assert.rejects(store.reserveBudget(input), /usage write unavailable/);
  assert.equal(fake.calls.filter(call => call.sql === 'ROLLBACK').length, 1);
  assert.equal(await store.getProviderIntent('purchase'), null);
  assert.deepEqual(await store.reserveBudget(input), { allowed: true, reused: false });
  assert.equal((await store.getProviderIntent('purchase')).status, 'pending');
});
