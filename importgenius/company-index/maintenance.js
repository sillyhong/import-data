const database = require('../database/db');

const TABLE = 'ig_company_search';
const STATE = 'ig_company_search_state';
const INDEX = 'ft_ig_company_ngram';
const TABLE_COMMENT = 'ig_company_search_v1_ngram2_stopwords_off';
const LOCK = 'import-data:company-search:maintenance';
const TRIGGERS = {
  ig_company_search_ai: ['INSERT', `INSERT INTO ${TABLE} (importgenius_id, company) VALUES (NEW.id, COALESCE(NEW.company, '')) ON DUPLICATE KEY UPDATE FTS_DOC_ID = VALUES(FTS_DOC_ID), company = VALUES(company)`],
  ig_company_search_au: ['UPDATE', `BEGIN IF NOT (BINARY OLD.company <=> BINARY NEW.company) OR NOT (OLD.id <=> NEW.id) THEN DELETE FROM ${TABLE} WHERE importgenius_id = OLD.id; INSERT INTO ${TABLE} (importgenius_id, company) VALUES (NEW.id, COALESCE(NEW.company, '')) ON DUPLICATE KEY UPDATE FTS_DOC_ID = VALUES(FTS_DOC_ID), company = VALUES(company); END IF; END`],
  ig_company_search_ad: ['DELETE', `DELETE FROM ${TABLE} WHERE importgenius_id = OLD.id`],
};

function normalizeSql(sql) {
  return String(sql || '').replace(/`/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

async function tableExists(connection, table) {
  const [rows] = await connection.execute(
    'SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1', [table]
  );
  return rows.length > 0;
}

async function inspectTriggers(connection) {
  const [rows] = await connection.execute(
    'SELECT TRIGGER_NAME, EVENT_MANIPULATION, ACTION_TIMING, ACTION_STATEMENT FROM INFORMATION_SCHEMA.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = ?',
    ['importgenius']
  );
  const found = new Map(rows.map(row => [row.TRIGGER_NAME, row]));
  const missing = [];
  for (const [name, [event, statement]] of Object.entries(TRIGGERS)) {
    const row = found.get(name);
    if (!row) { missing.push(name); continue; }
    if (row.EVENT_MANIPULATION !== event || row.ACTION_TIMING !== 'AFTER' || normalizeSql(row.ACTION_STATEMENT) !== normalizeSql(statement)) {
      throw new Error(`公司索引触发器 ${name} 与预期不符，请检查后再继续。`);
    }
  }
  return missing;
}

async function inspectCompanySchema(connection) {
  const [rows] = await connection.execute(
    `SELECT COLUMN_NAME, COLUMN_TYPE, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, CHARACTER_SET_NAME, COLLATION_NAME
     FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'importgenius' AND COLUMN_NAME IN ('id', 'company')`
  );
  const id = rows.find(row => row.COLUMN_NAME === 'id');
  const company = rows.find(row => row.COLUMN_NAME === 'company');
  if (!id || !/^(tinyint|smallint|mediumint|int|integer|bigint)(\(\d+\))?( unsigned)?$/i.test(id.COLUMN_TYPE || '')) {
    throw new Error('ImportGenius 公司主键类型不受支持。');
  }
  if (!company || !['varchar', 'char'].includes(String(company.DATA_TYPE).toLowerCase()) ||
      !Number.isSafeInteger(Number(company.CHARACTER_MAXIMUM_LENGTH)) || Number(company.CHARACTER_MAXIMUM_LENGTH) < 1 ||
      Number(company.CHARACTER_MAXIMUM_LENGTH) > 1024 ||
      !/^utf8mb4$/i.test(company.CHARACTER_SET_NAME || '') || !/^utf8mb4_[a-z0-9_]+$/i.test(company.COLLATION_NAME || '')) {
    throw new Error('ImportGenius 公司名称列类型或排序规则不受支持。');
  }
  return { idType: id.COLUMN_TYPE, companyLength: Number(company.CHARACTER_MAXIMUM_LENGTH), collation: company.COLLATION_NAME };
}

async function inspectTable(connection, schema) {
  const [rows] = await connection.query(`SHOW CREATE TABLE ${TABLE}`);
  const createSql = Object.values(rows[0] || {}).find(value => typeof value === 'string' && /CREATE TABLE/i.test(value)) || '';
  const [columns] = await connection.execute(
    `SELECT COLUMN_NAME, COLUMN_TYPE, COLLATION_NAME, EXTRA, GENERATION_EXPRESSION FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [TABLE]
  );
  const byName = new Map(columns.map(column => [column.COLUMN_NAME, column]));
  const id = byName.get('importgenius_id');
  const company = byName.get('company');
  const nonAscii = byName.get('has_non_ascii');
  const docId = byName.get('FTS_DOC_ID');
  const [indexes] = await connection.execute(
    'SELECT INDEX_NAME, COLUMN_NAME, SEQ_IN_INDEX, INDEX_TYPE, NON_UNIQUE FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [TABLE]
  );
  const hasIndex = (name, type, column, position = 1) => indexes.some(index => index.INDEX_NAME === name && index.INDEX_TYPE === type && index.COLUMN_NAME === column && Number(index.SEQ_IN_INDEX) === position);
  const expression = normalizeSql(nonAscii?.GENERATION_EXPRESSION).replace(/[() ]/g, '');
  return Boolean(id && company && nonAscii && docId &&
    normalizeSql(id.COLUMN_TYPE) === normalizeSql(schema.idType) &&
    String(company.COLUMN_TYPE).toLowerCase() === `varchar(${schema.companyLength})` &&
    company.COLLATION_NAME === schema.collation &&
    /stored generated/i.test(nonAscii.EXTRA || '') && ['octet_lengthcompany<>char_lengthcompany', 'lengthcompany<>char_lengthcompany'].includes(expression) &&
    /auto_increment/i.test(docId.EXTRA || '') &&
    indexes.some(index => index.INDEX_NAME === 'FTS_DOC_ID_INDEX' && index.COLUMN_NAME === 'FTS_DOC_ID' && Number(index.NON_UNIQUE) === 0) &&
    hasIndex('PRIMARY', 'BTREE', 'importgenius_id') &&
    hasIndex('idx_ig_company_non_ascii', 'BTREE', 'has_non_ascii') &&
    hasIndex('idx_ig_company_non_ascii', 'BTREE', 'importgenius_id', 2) &&
    hasIndex(INDEX, 'FULLTEXT', 'company') &&
    /FULLTEXT\s+(?:KEY|INDEX)\s+`?ft_ig_company_ngram`?\s*\(\s*`?company`?\s*\)\s*(?:\/\*!\d+\s*)?WITH\s+PARSER\s+`?ngram`?/i.test(createSql) &&
    createSql.includes(TABLE_COMMENT));
}

async function getMaintenanceStatus() {
  let connection;
  try {
    connection = await database.getPool().getConnection();
    if (!(await tableExists(connection, STATE)) || !(await tableExists(connection, TABLE))) return { complete: false, status: 'pending' };
    const [states] = await connection.execute(`SELECT status, CAST(last_id AS CHAR) lastId, CAST(high_water_id AS CHAR) highWaterId, ngram_size AS ngramSize, stopwords_disabled AS stopwordsDisabled FROM ${STATE} WHERE singleton_id = 1`);
    const state = states[0];
    if (!state) return { complete: false, status: 'pending' };
    if (state.status !== 'complete') return { ...state, complete: false };
    const [[config]] = await connection.query('SELECT @@global.ngram_token_size AS ngramSize');
    const schema = await inspectCompanySchema(connection);
    const complete = Number(config.ngramSize) === 2 && Number(state.ngramSize) === 2 && Number(state.stopwordsDisabled) === 1 &&
      await inspectTable(connection, schema) && !(await inspectTriggers(connection)).length;
    return { ...state, complete: Boolean(complete), ...(complete ? {} : { reason: '公司索引配置或同步触发器未就绪。' }) };
  } catch (error) {
    // An unusable index must never cause the caller to use an incomplete candidate set.
    return { complete: false, status: 'unavailable', reason: error.message };
  } finally { if (connection) connection.release(); }
}

async function runMaintenance({ deadline, batchSize = 100, maxBatches = Infinity } = {}) {
  const deadlineMs = new Date(deadline).getTime();
  if (!Number.isFinite(deadlineMs)) throw new Error('公司索引维护需要有效的截止时间。');
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 500) throw new Error('公司索引回填批次大小无效。');
  if (!(maxBatches === Infinity || (Number.isSafeInteger(maxBatches) && maxBatches > 0))) throw new Error('公司索引回填批次上限无效。');
  if (Date.now() >= deadlineMs) return { complete: false, status: 'window-ended', processed: 0 };
  const connection = await database.getPool().getConnection();
  let locked = false;
  let transaction = false;
  let processed = 0;
  try {
    const [[lock]] = await connection.execute('SELECT GET_LOCK(?, 0) AS acquired', [LOCK]);
    if (Number(lock.acquired) !== 1) throw Object.assign(new Error('公司索引维护已在其他进程执行。'), { status: 409 });
    locked = true;
    const schema = await inspectCompanySchema(connection);
    const [[config]] = await connection.query('SELECT @@global.ngram_token_size AS ngramSize, @@session.innodb_ft_enable_stopword AS stopwordsEnabled');
    if (Number(config.ngramSize) !== 2) throw new Error('公司索引要求 MySQL ngram_token_size=2；未切换查询。');
    await connection.query(`CREATE TABLE IF NOT EXISTS ${STATE} (
      singleton_id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
      status ENUM('pending','backfilling','validating','complete') NOT NULL DEFAULT 'pending',
      high_water_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
      last_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
      ngram_size TINYINT UNSIGNED NOT NULL DEFAULT 0,
      stopwords_disabled TINYINT UNSIGNED NOT NULL DEFAULT 0,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`);
    await connection.query(`INSERT IGNORE INTO ${STATE} (singleton_id) VALUES (1)`);
    if (Date.now() >= deadlineMs) return { complete: false, status: 'window-ended', processed };
    if (!(await tableExists(connection, TABLE))) {
      // Invalidate any old completion marker before rebuilding a missing table.
      await connection.execute(`UPDATE ${STATE} SET status = 'pending' WHERE singleton_id = 1`);
      try {
        await connection.query('SET SESSION innodb_ft_enable_stopword = OFF');
        await connection.query(`CREATE TABLE ${TABLE} (
          importgenius_id ${schema.idType} NOT NULL,
          FTS_DOC_ID BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          company VARCHAR(${schema.companyLength}) CHARACTER SET utf8mb4 COLLATE ${schema.collation} NOT NULL,
          has_non_ascii TINYINT GENERATED ALWAYS AS (OCTET_LENGTH(company) <> CHAR_LENGTH(company)) STORED,
          PRIMARY KEY (importgenius_id),
          UNIQUE KEY FTS_DOC_ID_INDEX (FTS_DOC_ID),
          KEY idx_ig_company_non_ascii (has_non_ascii, importgenius_id),
          FULLTEXT KEY ${INDEX} (company) WITH PARSER ngram
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=${schema.collation} COMMENT='${TABLE_COMMENT}'`);
      } finally {
        await connection.query(`SET SESSION innodb_ft_enable_stopword = ${Number(config.stopwordsEnabled) ? 'ON' : 'OFF'}`);
      }
    }
    if (!(await inspectTable(connection, schema))) throw new Error('公司索引结构或 ngram 配置不符合预期，未启用优化查询。');
    if (Date.now() >= deadlineMs) return { complete: false, status: 'window-ended', processed };
    const missingTriggers = await inspectTriggers(connection);
    if (missingTriggers.length) {
      // Invalidate before the last missing trigger makes the structure appear ready.
      await connection.execute(`UPDATE ${STATE} SET status = 'pending' WHERE singleton_id = 1`);
    }
    for (const name of missingTriggers) {
      if (Date.now() >= deadlineMs) return { complete: false, status: 'window-ended', processed };
      const [event, statement] = TRIGGERS[name];
      await connection.query(`CREATE TRIGGER ${name} AFTER ${event} ON importgenius FOR EACH ROW ${statement}`);
    }
    if ((await inspectTriggers(connection)).length) throw new Error('公司索引触发器尚未就绪。');
    let [[state]] = await connection.execute(`SELECT status, CAST(last_id AS CHAR) lastId, CAST(high_water_id AS CHAR) highWaterId, ngram_size AS ngramSize, stopwords_disabled AS stopwordsDisabled FROM ${STATE} WHERE singleton_id = 1`);
    // If a trigger was missing, rows may have changed while it was absent: scan again.
    if (missingTriggers.length || state.status === 'pending') {
      const [[high]] = await connection.query('SELECT CAST(COALESCE(MAX(id), 0) AS CHAR) AS highWaterId FROM importgenius');
      await connection.execute(`UPDATE ${STATE} SET status = 'backfilling', high_water_id = ?, last_id = 0, ngram_size = 2, stopwords_disabled = 1 WHERE singleton_id = 1`, [high.highWaterId]);
      state = { status: 'backfilling', lastId: '0', highWaterId: high.highWaterId };
    }
    if (state.status === 'complete') {
      if (Number(state.ngramSize) !== 2 || Number(state.stopwordsDisabled) !== 1) throw new Error('公司索引创建配置记录缺失，未启用优化查询。');
      return { complete: true, status: 'complete', processed };
    }
    let batches = 0;
    while (state.status === 'backfilling' && Date.now() < deadlineMs && batches < maxBatches) {
      await connection.beginTransaction(); transaction = true;
      const [rows] = await connection.execute(
        `SELECT CAST(id AS CHAR) AS id, company FROM importgenius WHERE id > ? AND id <= ? ORDER BY id ASC LIMIT ${batchSize} FOR UPDATE`,
        [state.lastId, state.highWaterId]
      );
      if (!rows.length) {
        await connection.execute(`UPDATE ${STATE} SET status = 'validating' WHERE singleton_id = 1`);
        await connection.commit(); transaction = false;
        state.status = 'validating';
        break;
      }
      for (let start = 0; start < rows.length; start += 25) {
        const chunk = rows.slice(start, start + 25);
        await connection.execute(`INSERT INTO ${TABLE} (importgenius_id, company) VALUES ${chunk.map(() => '(?, ?)').join(', ')}
          ON DUPLICATE KEY UPDATE FTS_DOC_ID = VALUES(FTS_DOC_ID), company = VALUES(company)`,
        chunk.flatMap(row => [row.id, row.company || '']));
      }
      state.lastId = rows[rows.length - 1].id;
      await connection.execute(`UPDATE ${STATE} SET last_id = ? WHERE singleton_id = 1`, [state.lastId]);
      await connection.commit(); transaction = false;
      batches += 1; processed += rows.length;
    }
    if (state.status === 'validating' && Date.now() + 30000 < deadlineMs) {
      const [missing] = await connection.query(`SELECT i.id FROM importgenius i LEFT JOIN ${TABLE} s ON s.importgenius_id = i.id
        WHERE s.importgenius_id IS NULL OR NOT (BINARY s.company <=> BINARY COALESCE(i.company, '')) LIMIT 1`);
      if (missing.length) {
        await connection.execute(`UPDATE ${STATE} SET status = 'pending' WHERE singleton_id = 1`);
        throw new Error('公司索引校验发现缺失或不一致，已保留原查询并安排重新回填。');
      }
      if (!(await inspectTable(connection, schema)) || (await inspectTriggers(connection)).length) throw new Error('公司索引或触发器校验失败，未切换查询。');
      await connection.execute(`UPDATE ${STATE} SET status = 'complete', ngram_size = 2, stopwords_disabled = 1 WHERE singleton_id = 1`);
      state.status = 'complete';
    }
    return { complete: state.status === 'complete', status: state.status, lastId: state.lastId, highWaterId: state.highWaterId, processed };
  } catch (error) {
    if (transaction) await connection.rollback().catch(() => {});
    throw error;
  } finally {
    if (locked) await connection.execute('SELECT RELEASE_LOCK(?)', [LOCK]).catch(() => {});
    connection.release();
  }
}

module.exports = { runMaintenance, getMaintenanceStatus };
