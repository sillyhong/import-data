const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let fullText = true;
let companyIndexReady = false;
let calls = [];
const maintenancePath = require.resolve('../../importgenius/company-index/maintenance');
require.cache[maintenancePath] = { id: maintenancePath, filename: maintenancePath, loaded: true,
  exports: { getMaintenanceStatus: async () => ({ complete: companyIndexReady }) } };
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

test('keyword queries union product and company matches while preserving filters and pagination', async () => {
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
    assert.match(q.sql, /MATCH\(product_description\) AGAINST/);
    assert.match(q.sql, /UNION SELECT id FROM importgenius WHERE company LIKE \? AND country = \?/);
    assert.match(q.sql, /STRAIGHT_JOIN importgenius i ON i\.id = candidates\.id/);
    assert.deepEqual(q.params, ['+metal*', '%metal%', 'usa', 'usa', '2026-10-01 00:00:00']);
  }
});

test('without a fulltext index keyword queries retain the generated-column fallback', async () => {
  fullText = false; calls = [];
  const ctx = { query: { keyword: 'metal', pageSize: '1' } };
  await getImportgenius(ctx);
  assert.equal(ctx.body.total, 2);
  const query = calls.find(c => c.sql.includes('ORDER BY i.mostRecentDate'));
  assert.match(query.sql, /FROM importgenius i/);
  assert.match(query.sql, /i\.company LIKE \? OR i\.product_description_generated LIKE \?/);
  assert.doesNotMatch(query.sql, /importgenius_search/);
  assert.deepEqual(query.params, ['%metal%', '%metal%']);
});

test('company keywords support hyphens and spaces with the same ordered match', async () => {
  for (const keyword of ['mmd-distributers-inc', 'MMD DISTRIBUTERS INC']) {
    fullText = true; calls = [];
    const ctx = { query: { keyword, country: 'usa', pageSize: '20' } };
    await getImportgenius(ctx);
    const query = calls.find(c => c.sql.includes('COUNT(*) AS total'));
    assert.equal(query.params[1].toLowerCase(), '%mmd%distributers%inc%');
    assert.deepEqual(query.params.slice(2), ['usa', 'usa']);
    assert.equal(ctx.body.total, 2);
  }
});

test('ready company index searches ASCII and non-ASCII candidates then verifies the original LIKE', async () => {
  fullText = true; companyIndexReady = true; calls = [];
  const ctx = { query: { keyword: 'mmd-distributers-inc', country: 'usa', page: '1', pageSize: '20' } };
  await getImportgenius(ctx);
  const query = calls.find(c => c.sql.includes('COUNT(*) AS total'));
  assert.match(query.sql, /ci\.has_non_ascii = 0 AND MATCH\(ci\.company\)/);
  assert.match(query.sql, /ci\.has_non_ascii = 1 AND c\.company LIKE \?/);
  assert.deepEqual(query.params, ['+mmd* +distributers* +inc*', '+distributers', '%mmd%distributers%inc%', 'usa', '%mmd%distributers%inc%', 'usa', 'usa']);
  companyIndexReady = false;
});

test('short individual tokens and non-ASCII-only input use the complete LIKE fallback', async () => {
  fullText = true; companyIndexReady = true;
  for (const keyword of ['A B', '玻璃']) {
    calls = [];
    await getImportgenius({ query: { keyword } });
    const query = calls.find(c => c.sql.includes('COUNT(*) AS total'));
    assert.match(query.sql, /UNION SELECT id FROM importgenius WHERE company LIKE \?/);
    assert.doesNotMatch(query.sql, /ig_company_search/);
  }
  companyIndexReady = false;
});

test('keywords with fewer than two letters or numbers are rejected', async () => {
  for (const keyword of ['A', 'a---', '玻', '---']) {
    const ctx = { query: { keyword } };
    await getImportgenius(ctx);
    assert.equal(ctx.status, 400);
    assert.match(ctx.body.message, /至少需要两个/);
  }
});
