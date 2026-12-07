'use strict';

// Opt in with an empty local-only fixture database, for example:
// IG_COMPANY_TEST_MYSQL_URL=mysql://user:password@127.0.0.1:3306/codex_company_index_fixture_test node --test importgenius/company-index/query.integration.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const fixtureUrl = process.env.IG_COMPANY_TEST_MYSQL_URL;

test('company ngram candidates preserve company LIKE and product search results', { skip: !fixtureUrl }, async t => {
  let url;
  try { url = new URL(fixtureUrl); } catch (_) { throw new Error('Invalid fixture database URL.'); }
  const database = url.pathname.slice(1);
  if (url.protocol !== 'mysql:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      !/^codex_company_index_fixture_[a-z0-9_]{1,32}$/.test(database) || url.search || url.hash) {
    throw new Error('Test requires a loopback MySQL URL naming an isolated codex_company_index_fixture_* database.');
  }

  const mysql = require('mysql2/promise');
  const pool = mysql.createPool({
    host: url.hostname === '[::1]' ? '::1' : url.hostname,
    port: url.port ? Number(url.port) : 3306,
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    database, dateStrings: true, charset: 'utf8mb4', connectionLimit: 2,
  });
  let connection;
  const createdTables = [];
  const savedModules = new Map();
  const queries = [];
  let indexReady = false;
  try {
    connection = await pool.getConnection();
    const [[{ tableCount }]] = await connection.execute(
      'SELECT COUNT(*) AS tableCount FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE()'
    );
    assert.equal(Number(tableCount), 0, 'Fixture database must initially contain no tables or views.');
    const [[{ tokenSize }]] = await connection.query('SELECT @@GLOBAL.ngram_token_size AS tokenSize');
    assert.equal(Number(tokenSize), 2, 'Fixture MySQL must use ngram_token_size=2.');
    async function createTable(name, sql) {
      await connection.query(sql);
      createdTables.push(name);
    }
    await createTable('importgenius', `CREATE TABLE importgenius (
      id BIGINT UNSIGNED PRIMARY KEY, company VARCHAR(255) NOT NULL, country VARCHAR(32) NOT NULL,
      raw JSON NOT NULL, contactInfo TEXT, totalShipments BIGINT, url VARCHAR(512),
      isTarget TINYINT, mostRecentDate DATETIME, createdAt DATETIME, product_description_generated TEXT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
    await createTable('importgenius_search', `CREATE TABLE importgenius_search (
      importgenius_id BIGINT UNSIGNED PRIMARY KEY, product_description MEDIUMTEXT NOT NULL,
      FULLTEXT KEY ft_ig_product_description (product_description)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
    await connection.query('SET SESSION innodb_ft_enable_stopword = OFF');
    await createTable('ig_company_search', `CREATE TABLE ig_company_search (
      importgenius_id BIGINT UNSIGNED PRIMARY KEY, company VARCHAR(255) NOT NULL,
      has_non_ascii TINYINT GENERATED ALWAYS AS (OCTET_LENGTH(company) <> CHAR_LENGTH(company)) STORED,
      KEY idx_non_ascii (has_non_ascii, importgenius_id),
      FULLTEXT KEY ft_company (company) WITH PARSER ngram
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);

    const fixtures = [
      [1, 'MMD DISTRIBUTERS INC', 'usa', 'stainless glass shower door'],
      [2, 'MMD-DISTRIBUTERS INC', 'india', 'wooden panels'],
      [3, 'OR AS IF ON', 'usa', ''],
      [4, 'A B COMPANY', 'usa', 'shower panel'],
      [5, 'FÉE CARÁ', 'usa', ''],
      [6, 'FREE SERVICE', 'usa', ''],
      [7, '中国贸易公司', 'usa', 'shower glass'],
      [8, 'MMD DISTRIBUTERS INC', 'usa', 'mmd distributers inc'],
      [9, 'Acme International', 'usa', 'polytetrafluoroethylene'],
      [10, 'Cafe\u0301 Company', 'usa', ''],
      [11, 'ACME-SUPPLY', 'usa', 'shower door'],
      [12, 'MOM AND POP', 'usa', 'acme supply'],
      [13, 'Straße GmbH', 'usa', ''],
      [14, 'STRASSE GmbH', 'usa', ''],
      [15, 'ÆTHER', 'usa', ''],
      [16, 'AETHER', 'usa', ''],
    ];
    for (const [id, company, country, product] of fixtures) {
      await connection.execute(`INSERT INTO importgenius
        (id, company, country, raw, url, isTarget, mostRecentDate, createdAt, product_description_generated)
        VALUES (?, ?, ?, '{}', ?, 0, '2026-01-01 00:00:00', '2026-01-02 00:00:00', ?)`,
      [id, company, country, `https://example.test/${id}`, product]);
      await connection.execute('INSERT INTO ig_company_search (importgenius_id, company) VALUES (?, ?)', [id, company]);
      if (product) await connection.execute('INSERT INTO importgenius_search (importgenius_id, product_description) VALUES (?, ?)', [id, product]);
    }
    connection.release();
    connection = null;

    const dbPath = require.resolve('../database/db');
    const maintenancePath = require.resolve('./maintenance');
    const hsPath = require.resolve('../hs/store');
    const controllerPath = require.resolve('../../server/controller/importgenius');
    for (const path of [dbPath, maintenancePath, hsPath, controllerPath]) savedModules.set(path, require.cache[path]);
    const execute = pool.execute.bind(pool);
    pool.execute = (sql, values) => { queries.push(sql); return execute(sql, values); };
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { getPool: () => pool, hasFullTextIndex: async () => true } };
    require.cache[maintenancePath] = { id: maintenancePath, filename: maintenancePath, loaded: true, exports: { getMaintenanceStatus: async () => ({ complete: indexReady }) } };
    require.cache[hsPath] = { id: hsPath, filename: hsPath, loaded: true, exports: { companySummaries: async () => new Map() } };
    delete require.cache[controllerPath];
    const { getImportgenius } = require(controllerPath);
    async function run(query, ready) {
      indexReady = ready;
      queries.length = 0;
      const ctx = { query };
      await getImportgenius(ctx);
      assert.equal(ctx.status || 200, 200, `Query failed: ${JSON.stringify(query)} ${JSON.stringify(ctx.body)}`);
      return { body: ctx.body, queries: [...queries] };
    }
    async function compare(keyword, country, expectedIds = []) {
      const query = { keyword, pageSize: '2', ...(country ? { country } : {}) };
      const firstBaseline = await run(query, false);
      const firstIndexed = await run(query, true);
      assert.deepEqual(firstIndexed.body, firstBaseline.body, `First page differs for ${keyword}/${country || '*'}`);
      const ids = firstIndexed.body.data.map(row => row.id);
      for (let page = 2; page <= firstIndexed.body.totalPages; page++) {
        const baseline = await run({ ...query, page: String(page) }, false);
        const indexed = await run({ ...query, page: String(page) }, true);
        assert.deepEqual(indexed.body, baseline.body, `Page ${page} differs for ${keyword}/${country || '*'}`);
        ids.push(...indexed.body.data.map(row => row.id));
      }
      assert.equal(ids.length, firstIndexed.body.total);
      assert.equal(new Set(ids).size, ids.length, 'Company/product UNION must remove duplicates');
      for (const id of expectedIds) assert.ok(ids.includes(String(id)), `Missing expected id ${id} for ${keyword}`);
      return firstIndexed;
    }

    await t.test('company without product, product-only, duplicates, separators, and country', async () => {
      const first = await compare('MMD DISTRIBUTERS INC', 'usa', [1, 8]);
      assert.ok(first.queries.some(sql => sql.includes('MATCH(ci.company)')), 'Expected ngram index path');
      const india = await compare('MMD DISTRIBUTERS INC', 'india', [2]);
      assert.deepEqual(india.body.data.map(row => row.id), ['2']);
      await compare('OR', 'usa', [3]);
      await compare('acme supply', 'usa', [11, 12]);
      await compare('polytetrafluoroethylene', 'usa', [9]);
    });
    await t.test('collation, Unicode, CJK, short tokens, and stopwords', async () => {
      await compare('cafe', 'usa', [10]);
      await compare('fee', 'usa', [5]);
      await compare('贸易', 'usa', [7]);
      await compare('strasse', 'usa', [14]);
      await compare('ae', 'usa', [16]);
      for (const word of ['OR', 'AS', 'IF', 'ON']) await compare(word, 'usa', [3]);
      const short = await compare('A B', 'usa', [4]);
      assert.ok(!short.queries.some(sql => sql.includes('MATCH(ci.company)')), 'Separate single-character tokens need LIKE fallback');
      const ctx = { query: { keyword: 'A' } };
      await getImportgenius(ctx);
      assert.equal(ctx.status, 400);
    });
    await t.test('cursor pagination preserves total and row order', async () => {
      const query = { keyword: 'MMD DISTRIBUTERS INC', country: 'usa', pageSize: '1' };
      const first = await run(query, true);
      assert.ok(first.body.nextCursor);
      const nextQuery = { ...query, cursor: first.body.nextCursor };
      const baseline = await run(nextQuery, false);
      const indexed = await run(nextQuery, true);
      assert.deepEqual(indexed.body, baseline.body);
      assert.equal(indexed.body.total, 2);
      assert.notEqual(indexed.body.data[0].id, first.body.data[0].id);
    });
  } finally {
    for (const [path, previous] of savedModules) {
      if (previous) require.cache[path] = previous;
      else delete require.cache[path];
    }
    if (connection) connection.release();
    for (const table of createdTables.reverse()) await pool.query(`DROP TABLE IF EXISTS \`${table}\``);
    await pool.end();
  }
});
