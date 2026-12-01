const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let fullText = true;
let calls = [];
const dbPath = require.resolve('../../importgenius/database/db');
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: {
    hasFullTextIndex: async () => fullText,
    getPool: () => ({ execute: async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) return [[{ columnCount: 1 }]];
      if (sql.includes('INFORMATION_SCHEMA.TABLES')) return [[{ tableCount: 2 }]];
      if (sql.includes('COUNT(*) AS total')) return [[{ total: 2 }]];
      return [[{ id: '7', mostRecentDate: '2026-10-20 12:00:00' }, { id: '6', mostRecentDate: null }]];
    } }),
  },
};
const hsPath = path.resolve(__dirname, '../../importgenius/hs/store.js');
if (fs.existsSync(hsPath)) require.cache[hsPath] = { id: hsPath, filename: hsPath, loaded: true, exports: { companySummaries: async () => new Map() } };
const { getImportgenius } = require('./importgenius');

test('keyword queries preserve filters, count and cursor while starting at the fulltext table', async () => {
  fullText = true; calls = [];
  const ctx = { query: { keyword: 'metal', country: 'usa', page: '1', pageSize: '1', mostRecentFrom: '2026-10-01' } };
  await getImportgenius(ctx);
  assert.equal(ctx.body.total, 2);
  assert.equal(ctx.body.data.length, 1);
  assert.equal(ctx.body.hasMore, true);
  assert.ok(ctx.body.nextCursor);
  const count = calls.find(c => c.sql.includes('COUNT(*) AS total'));
  const data = calls.find(c => c.sql.includes('ORDER BY i.mostRecentDate'));
  for (const q of [count, data]) {
    assert.match(q.sql, /FROM importgenius_search igs STRAIGHT_JOIN importgenius i/);
    assert.match(q.sql, /MATCH\(igs\.product_description\) AGAINST/);
    assert.deepEqual(q.params, ['usa', '+metal*', '2026-10-01 00:00:00']);
  }
});

test('without a fulltext index keyword queries retain the generated-column fallback', async () => {
  fullText = false; calls = [];
  const ctx = { query: { keyword: 'metal', pageSize: '1' } };
  await getImportgenius(ctx);
  assert.equal(ctx.body.total, 2);
  const query = calls.find(c => c.sql.includes('ORDER BY i.mostRecentDate'));
  assert.match(query.sql, /FROM importgenius i/);
  assert.match(query.sql, /i\.product_description_generated LIKE \?/);
  assert.doesNotMatch(query.sql, /importgenius_search/);
  assert.deepEqual(query.params, ['%metal%']);
});
