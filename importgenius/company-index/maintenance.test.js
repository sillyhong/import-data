const test = require('node:test');
const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');
const database = require('../database/db');
const { runMaintenance, getMaintenanceStatus } = require('./maintenance');

// Only run against an explicitly supplied disposable database.
const fixtureUrl = process.env.COMPANY_INDEX_TEST_MYSQL_URL;
test('company index resumes and synchronizes external writes', { skip: !fixtureUrl }, async () => {
  const pool = mysql.createPool(fixtureUrl);
  database.getPool = () => pool;
  const deadline = () => new Date(Date.now() + 3600000).toISOString();
  try {
    await pool.query(`CREATE TABLE importgenius (id INT NOT NULL PRIMARY KEY, company VARCHAR(255) COLLATE utf8mb4_0900_ai_ci NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await pool.query("INSERT INTO importgenius VALUES (1, 'MMD DISTRIBUTERS INC'), (2, 'THE COMPANY'), (3, '上海公司'), (4, NULL)");
    const partial = await runMaintenance({ deadline: deadline(), batchSize: 2, maxBatches: 1 });
    assert.equal(partial.status, 'backfilling');
    assert.equal((await getMaintenanceStatus()).complete, false);
    await pool.query("UPDATE importgenius SET company = 'UPDATED COMPANY' WHERE id = 1");
    await pool.query('DELETE FROM importgenius WHERE id = 2');
    await pool.query("INSERT INTO importgenius VALUES (5, 'NEW CO')");
    const completed = await runMaintenance({ deadline: deadline(), batchSize: 2 });
    assert.equal(completed.complete, true);
    assert.equal((await getMaintenanceStatus()).complete, true);
    const [matches] = await pool.query("SELECT importgenius_id, company, has_non_ascii FROM ig_company_search ORDER BY importgenius_id");
    assert.deepEqual(matches.map(row => [row.importgenius_id, row.company, row.has_non_ascii]), [[1, 'UPDATED COMPANY', 0], [3, '上海公司', 1], [4, '', 0], [5, 'NEW CO', 0]]);
    const [[found]] = await pool.query("SELECT COUNT(*) AS count FROM ig_company_search WHERE MATCH(company) AGAINST('+co*' IN BOOLEAN MODE) AND company LIKE '%CO%'");
    assert.ok(found.count >= 1, 'two-character stopword terms are indexed');
    // The backfill waits for the source row lock and must write the committed value.
    const writer = await pool.getConnection();
    try {
      await writer.beginTransaction();
      await writer.query("UPDATE importgenius SET company = 'CONCURRENT UPDATE' WHERE id = 1");
      await pool.query("UPDATE ig_company_search_state SET status = 'pending' WHERE singleton_id = 1");
      const running = runMaintenance({ deadline: deadline(), batchSize: 2 });
      await new Promise(resolve => setTimeout(resolve, 100));
      await writer.commit();
      assert.equal((await running).complete, true);
    } finally { writer.release(); }
    const [[concurrent]] = await pool.query('SELECT company FROM ig_company_search WHERE importgenius_id = 1');
    assert.equal(concurrent.company, 'CONCURRENT UPDATE');
    await pool.query('DROP TRIGGER ig_company_search_au');
    assert.equal((await getMaintenanceStatus()).complete, false);
    await pool.query("UPDATE importgenius SET company = 'CHANGED WHILE TRIGGER MISSING' WHERE id = 1");
    assert.equal((await runMaintenance({ deadline: deadline() })).complete, true);
    assert.equal((await getMaintenanceStatus()).complete, true);
    const [[updated]] = await pool.query('SELECT company FROM ig_company_search WHERE importgenius_id = 1');
    assert.equal(updated.company, 'CHANGED WHILE TRIGGER MISSING');
    // Recover a missing side table without accepting the old complete marker.
    await pool.query('DROP TABLE ig_company_search');
    assert.equal((await getMaintenanceStatus()).complete, false);
    assert.equal((await runMaintenance({ deadline: deadline() })).complete, true);
    assert.equal((await getMaintenanceStatus()).complete, true);
    await pool.query('UPDATE ig_company_search_state SET stopwords_disabled = 0 WHERE singleton_id = 1');
    assert.equal((await getMaintenanceStatus()).complete, false);
    await assert.rejects(runMaintenance({ deadline: deadline() }), /配置记录缺失/);
  } finally {
    await pool.end();
  }
});


test('status fails closed when a connection cannot be obtained', async () => {
  const originalGetPool = database.getPool;
  try {
    database.getPool = () => ({ getConnection: async () => { throw new Error('offline'); } });
    const status = await getMaintenanceStatus();
    assert.equal(status.complete, false);
    assert.equal(status.status, 'unavailable');
  } finally { database.getPool = originalGetPool; }
});

test('status fails closed when metadata cannot be read', async () => {
  const originalGetPool = database.getPool;
  let released = false;
  try {
    database.getPool = () => ({ getConnection: async () => ({
      execute: async () => { throw new Error('metadata unavailable'); },
      release: () => { released = true; },
    }) });
    const status = await getMaintenanceStatus();
    assert.equal(status.complete, false);
    assert.equal(status.status, 'unavailable');
    assert.equal(released, true);
  } finally { database.getPool = originalGetPool; }
});
