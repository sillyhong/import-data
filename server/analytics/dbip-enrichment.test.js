'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const database = require('../../importgenius/database/db');
const enrichment = require('./dbip-enrichment');

test('daily backfill runs at 02:05 Asia/Shanghai and advances to next day after run time', () => {
  assert.equal(
    enrichment.getNextBackfillAt(new Date('2026-12-13T17:00:00.000Z')).toISOString(),
    '2026-12-13T18:05:00.000Z'
  );
  assert.equal(
    enrichment.getNextBackfillAt(new Date('2026-12-13T18:10:00.000Z')).toISOString(),
    '2026-12-14T18:05:00.000Z'
  );
});

test('DB-IP batch URL accepts at most ten IP addresses', () => {
  assert.equal(
    enrichment.buildBatchUrl(['8.8.8.8', '1.1.1.1']),
    'http://api.db-ip.com/v2/free/8.8.8.8,1.1.1.1'
  );
  assert.throws(() => enrichment.buildBatchUrl([]), /1 to 10/);
  assert.throws(() => enrichment.buildBatchUrl(Array.from({ length: 11 }, (_, index) => `8.8.8.${index + 1}`)), /1 to 10/);
});

test('nightly batch claims ten eligible IPs, makes one DB-IP request, and stores each result', async () => {
  const originalGetPool = database.getPool;
  const originalFetch = global.fetch;
  const visitors = Array.from({ length: 10 }, (_, index) => ({
    visitor_hash: Buffer.alloc(32, index + 1),
    ip_address: `8.8.4.${index + 1}`,
    geo_attempts: 0,
  }));
  const requests = [];
  const updatedVisitors = [];
  let nextRequestId = 1;
  let getLockReleased = false;

  const connection = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params = []) {
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
      if (sql.includes('RELEASE_LOCK')) {
        getLockReleased = true;
        return [[{ released: 1 }]];
      }
      if (sql.includes('SELECT state_value FROM website_analytics_state')) return [[]];
      if (sql.includes('DELETE FROM website_analytics_geoip_requests')) return [{ affectedRows: 0 }];
      if (sql.includes('SELECT COUNT(*) AS request_count')) return [[{ request_count: 0 }]];
      if (sql.includes('SELECT visitor_hash, ip_address, geo_attempts')) return [visitors];
      if (sql.includes("SET geo_status = 'processing'")) return [{ affectedRows: 1 }];
      if (sql.includes('INSERT INTO website_analytics_geoip_requests')) {
        const requestId = nextRequestId++;
        requests.push({ requestId, outcome: 'requested' });
        return [{ insertId: requestId }];
      }
      if (sql.includes('SET country_code = ?')) {
        updatedVisitors.push({ params });
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('UPDATE website_analytics_geoip_requests SET outcome')) {
        const request = requests.find(item => item.requestId === params[0] || item.requestId === params[1]);
        if (request) request.outcome = 'resolved';
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected SQL in test: ${sql}`);
    },
  };
  database.getPool = () => ({ getConnection: async () => connection });
  global.fetch = async (url, options) => {
    assert.equal(options.headers.Accept, 'application/json');
    const batchIps = url.slice('http://api.db-ip.com/v2/free/'.length).split(',');
    assert.equal(batchIps.length, 10);
    const body = Object.fromEntries(batchIps.map(ip => [ip, {
      ipAddress: ip,
      countryCode: 'US',
      countryName: 'United States',
      stateProv: 'California',
      city: 'Mountain View',
    }]));
    return { ok: true, json: async () => body };
  };

  try {
    const result = await enrichment.runBatchLookup();
    assert.deepEqual(result, { status: 'processed', count: 10, skippedNonPublic: 0 });
    assert.equal(updatedVisitors.length, 10);
    assert.equal(requests.length, 10);
    assert.ok(requests.every(request => request.outcome === 'resolved'));
    assert.equal(getLockReleased, true);
  } finally {
    database.getPool = originalGetPool;
    global.fetch = originalFetch;
  }
});

test('nightly batch stops at the shared 450 IP rolling quota', async () => {
  const originalGetPool = database.getPool;
  const originalFetch = global.fetch;
  let visitorQueryReached = false;
  database.getPool = () => ({
    getConnection: async () => ({
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      release() {},
      async execute(sql) {
        if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
        if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }]];
        if (sql.includes('SELECT state_value FROM website_analytics_state')) return [[]];
        if (sql.includes('DELETE FROM website_analytics_geoip_requests')) return [{ affectedRows: 0 }];
        if (sql.includes('SELECT COUNT(*) AS request_count')) return [[{ request_count: 450, oldest_request_at: '2026-12-13 23:05:00' }]];
        if (sql.includes('SELECT requested_at FROM website_analytics_geoip_requests')) return [[{ requested_at: '2026-12-13 23:05:09' }]];
        if (sql.includes('SELECT visitor_hash, ip_address, geo_attempts')) visitorQueryReached = true;
        throw new Error(`Unexpected SQL in quota test: ${sql}`);
      },
    }),
  });
  global.fetch = async () => { throw new Error('Quota limit must prevent API calls.'); };

  try {
    const result = await enrichment.runBatchLookup();
    assert.equal(result.status, 'daily_limit_reached');
    assert.equal(result.retryAt.toISOString(), '2026-12-14T23:06:09.000Z');
    assert.equal(visitorQueryReached, false);
  } finally {
    database.getPool = originalGetPool;
    global.fetch = originalFetch;
  }
});

test('immediate visitor remains queued while a shared lookup lock is busy', async () => {
  const originalGetPool = database.getPool;
  let lockAttempts = 0;
  const connection = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql) {
      if (sql.includes('GET_LOCK')) {
        lockAttempts += 1;
        return [[{ acquired: 0 }]];
      }
      throw new Error(`Unexpected SQL in contention test: ${sql}`);
    },
  };
  database.getPool = () => ({
    getConnection: async () => connection,
    async execute(sql) {
      if (sql.includes('SUM(geo_status')) return [[{ pending: 1, resolved: 0, unavailable: 0 }]];
      if (sql.includes('SELECT state_value FROM website_analytics_state')) return [[]];
      if (sql.includes('MIN(geo_retry_after)')) return [[{ next_retry_at: null }]];
      throw new Error(`Unexpected status SQL in contention test: ${sql}`);
    },
  });

  try {
    enrichment.enqueueImmediate([Buffer.alloc(32, 9)]);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(lockAttempts, 1);
    assert.equal((await enrichment.getStatus()).immediateQueued, 1);
  } finally {
    enrichment.stop();
    database.getPool = originalGetPool;
  }
});

test('daily backfill retries a briefly busy shared lookup lock instead of skipping the run', async () => {
  const originalGetPool = database.getPool;
  let lockAttempts = 0;
  const connection = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql) {
      if (sql.includes('GET_LOCK')) {
        lockAttempts += 1;
        return [[{ acquired: lockAttempts >= 3 ? 1 : 0 }]];
      }
      if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }]];
      if (sql.includes('SELECT state_value FROM website_analytics_state')) return [[]];
      if (sql.includes('DELETE FROM website_analytics_geoip_requests')) return [{ affectedRows: 0 }];
      if (sql.includes('SELECT COUNT(*) AS request_count')) return [[{ request_count: 0, oldest_request_at: null }]];
      if (sql.includes('SELECT visitor_hash, ip_address, geo_attempts')) return [[]];
      throw new Error(`Unexpected SQL in daily contention test: ${sql}`);
    },
  };
  database.getPool = () => ({ getConnection: async () => connection });

  try {
    assert.equal((await enrichment.runDailyBackfill()).status, 'no_pending');
    assert.equal(lockAttempts, 3);
  } finally {
    database.getPool = originalGetPool;
  }
});

test('daily backfill recovers after one minute of contention and resets retries after progress', async () => {
  let calls = 0;
  const result = await enrichment.runDailyBackfill({
    lookupBatch: async () => {
      calls += 1;
      if (calls <= 60) return { status: 'busy' };
      if (calls === 61) return { status: 'processed', count: 10 };
      return { status: 'no_pending' };
    },
    wait: async () => {},
  });

  assert.equal(result.status, 'no_pending');
  assert.equal(result.attempted, 10);
  assert.equal(result.batches, 1);
  assert.equal(calls, 62);
});

test('a still-busy dawn backfill schedules a one-shot continuation', () => {
  const now = new Date('2026-12-13T18:05:00.000Z');
  assert.equal(
    enrichment.getBackfillContinuationAt({ status: 'busy' }, now).toISOString(),
    '2026-12-13T18:06:00.000Z'
  );
});
