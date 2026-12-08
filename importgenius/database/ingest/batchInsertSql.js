const fs = require('fs/promises');
const path = require('path');
const database = require('../db');
const { enqueueDirty } = require('../../hs/store');
const { openBatch, pagePath, setPageStage } = require('../../storage/batches');
const { getShipmentEntryId, omitInvalidEntryIds } = require('../../shipmentIdentity');

const SELECT_CHUNK_SIZE = 300;
const INSERT_CHUNK_SIZE = 25;
const UPDATE_CHUNK_SIZE = 40;

function parseExistingRaw(value) {
  if (value && typeof value === 'object') return value;
  try {
    return JSON.parse(value || '{}');
  } catch (_) {
    return {};
  }
}

function shipmentIdentity(shipment) {
  const bill = String(shipment?.BillOfLading || '').trim();
  const normalizedEntryId = getShipmentEntryId(shipment);
  const entryId = normalizedEntryId === null ? '' : String(normalizedEntryId);
  // Some country adapters use an arrival date as the bill. Keep separate entries distinct.
  const dateLikeBill = /^\d{4}-\d{2}-\d{2}(?:[T ].*)?$/.test(bill) || (bill && bill === String(shipment?.ArrivalDate ?? shipment?.arrivalDate ?? shipment?.arrival_date ?? '').trim());
  const keys = [];
  if (bill && !/^(?:n\/?a|null|none|unknown|-|0)$/i.test(bill)) {
    if (dateLikeBill && entryId) keys.push(`date-entry:${bill}:${entryId}`);
    else if (!dateLikeBill) keys.push(`bol:${bill.toUpperCase()}`);
  }
  if (entryId) keys.push(`entry:${entryId}`);
  return {
    bill: bill && !dateLikeBill && !/^(?:n\/?a|null|none|unknown|-|0)$/i.test(bill) ? bill.toUpperCase() : null,
    entryId: entryId || null,
    keys: keys.length ? keys : [`raw:${stableJson(shipment || {})}`],
  };
}

function indexShipmentKeys(indices, shipment, index) {
  for (const key of shipmentIdentity(shipment).keys) {
    if (!indices.has(key)) indices.set(key, new Set());
    indices.get(key).add(index);
  }
}

function assertCompatibleShipmentIdentity(existing, incoming) {
  const left = shipmentIdentity(existing);
  const right = shipmentIdentity(incoming);
  if ((left.bill && right.bill && left.bill !== right.bill) ||
      (left.entryId && right.entryId && left.entryId !== right.entryId)) {
    throw new Error('提单标识存在冲突或歧义，已停止合并以避免覆盖。');
  }
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function mergePresent(existing, incoming) {
  const result = { ...existing };
  for (const [key, value] of Object.entries(incoming || {})) {
    if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) continue;
    result[key] = value && typeof value === 'object' && !Array.isArray(value)
      ? mergePresent(existing?.[key], value) : value;
  }
  return result;
}

function mergeShipmentRaw(item, existingRaw) {
  const existingShipments = Array.isArray(existingRaw.shipments) ? existingRaw.shipments : [];
  const indices = new Map();
  existingShipments.forEach((shipment, index) => {
    indexShipmentKeys(indices, shipment, index);
  });
  const mergedShipments = [...existingShipments];
  const newShipmentIndexes = new Set();
  let revised = false;
  for (const incomingShipment of Array.isArray(item.shipments) ? item.shipments : []) {
    const shipment = omitInvalidEntryIds(incomingShipment);
    const keys = shipmentIdentity(shipment).keys;
    const matches = new Set(keys.flatMap(key => [...(indices.get(key) || [])]));
    if (matches.size > 1) throw new Error('提单号与 EntryId 指向不同历史记录，已停止合并以避免重复或覆盖。');
    let index;
    if (matches.size === 1) {
      [index] = matches;
      const previous = mergedShipments[index];
      assertCompatibleShipmentIdentity(previous, shipment);
      // Public preview descriptions may be abbreviated. Never replace an
      // already collected description with one whose completeness is unknown.
      let incoming = shipment.sourceCoverage === 'public-preview' &&
        (Array.isArray(previous.ProductDescription) ? previous.ProductDescription.length : previous.ProductDescription)
        ? { ...shipment, ProductDescription: previous.ProductDescription } : shipment;
      const previousIdentity = shipmentIdentity(previous);
      const incomingIdentity = shipmentIdentity(incoming);
      if (previousIdentity.bill && !incomingIdentity.bill && incomingIdentity.entryId) {
        incoming = { ...incoming, BillOfLading: previous.BillOfLading };
      }
      const merged = mergePresent(previous, incoming);
      if (stableJson(merged) !== stableJson(mergedShipments[index])) {
        mergedShipments[index] = merged;
        revised = true;
      }
    } else {
      index = mergedShipments.length;
      mergedShipments.push(shipment);
      newShipmentIndexes.add(index);
    }
    indexShipmentKeys(indices, mergedShipments[index], index);
    indexShipmentKeys(indices, shipment, index);
  }
  const merged = mergePresent(existingRaw, item);
  if (existingRaw.totalShipments != null || item.totalShipments != null) merged.totalShipments = Math.max(Number(existingRaw.totalShipments || 0), Number(item.totalShipments || 0));
  if (existingRaw.mostRecentDate && (!item.mostRecentDate || String(existingRaw.mostRecentDate) > String(item.mostRecentDate))) merged.mostRecentDate = existingRaw.mostRecentDate;
  const result = { ...merged, shipments: [
    ...mergedShipments.filter((_, index) => newShipmentIndexes.has(index)),
    ...mergedShipments.filter((_, index) => !newShipmentIndexes.has(index)),
  ] };
  if (!newShipmentIndexes.size && !revised && stableJson(result) === stableJson(existingRaw)) return null;
  return JSON.stringify(result);
}

async function markHsDirty(connection, rows) {
  const urls = rows.map(row => row.url);
  const ids = [];
  for (let start = 0; start < urls.length; start += SELECT_CHUNK_SIZE) {
    const chunk = urls.slice(start, start + SELECT_CHUNK_SIZE);
    const [matches] = await connection.query(`SELECT CAST(id AS CHAR) AS id FROM importgenius WHERE url IN (${chunk.map(() => '?').join(',')})`, chunk);
    ids.push(...matches.map(row => String(row.id)));
  }
  if (ids.length) await enqueueDirty(connection, ids);
}

async function loadExistingRecords(connection, urls) {
  const records = new Map();
  for (let start = 0; start < urls.length; start += SELECT_CHUNK_SIZE) {
    const chunk = urls.slice(start, start + SELECT_CHUNK_SIZE);
    const [rows] = await connection.query(
      `SELECT url, raw, totalShipments, mostRecentDate FROM importgenius WHERE url IN (${chunk.map(() => '?').join(',')})`,
      chunk
    );
    for (const row of rows) records.set(row.url, row);
  }
  return records;
}

async function insertChunks(connection, rows) {
  for (let start = 0; start < rows.length; start += INSERT_CHUNK_SIZE) {
    const chunk = rows.slice(start, start + INSERT_CHUNK_SIZE);
    const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(',');
    const params = chunk.flatMap(row => [row.raw, row.totalShipments, row.company, row.contactInfo, row.mostRecentDate, row.url, row.country]);
    await connection.execute(
      `INSERT INTO importgenius (raw, totalShipments, company, contactInfo, mostRecentDate, url, country) VALUES ${placeholders}`,
      params
    );
  }
}

async function updateChunks(connection, rows) {
  for (let start = 0; start < rows.length; start += UPDATE_CHUNK_SIZE) {
    const chunk = rows.slice(start, start + UPDATE_CHUNK_SIZE);
    const assignments = ['totalShipments', 'mostRecentDate', 'raw'].map(column =>
      `${column} = CASE url ${chunk.map(() => 'WHEN ? THEN ?').join(' ')} ELSE ${column} END`
    );
    const params = [];
    for (const column of ['totalShipments', 'mostRecentDate', 'raw']) {
      for (const row of chunk) params.push(row.url, row[column]);
    }
    params.push(...chunk.map(row => row.url));
    await connection.execute(
      `UPDATE importgenius SET ${assignments.join(', ')} WHERE url IN (${chunk.map(() => '?').join(',')})`,
      params
    );
  }
}

async function syncSearchSidecar(connection, rows) {
  const idsByUrl = new Map();
  const urls = rows.map(row => row.url);
  for (let start = 0; start < urls.length; start += SELECT_CHUNK_SIZE) {
    const chunk = urls.slice(start, start + SELECT_CHUNK_SIZE);
    const [matches] = await connection.query(
      `SELECT CAST(id AS CHAR) AS id, url FROM importgenius WHERE url IN (${chunk.map(() => '?').join(',')})`,
      chunk
    );
    for (const match of matches) idsByUrl.set(match.url, String(match.id));
  }
  const searchRows = [];
  const emptyIds = [];
  for (const row of rows) {
    const id = idsByUrl.get(row.url);
    if (!id) continue;
    const description = database.extractProductDescription(row.raw);
    if (description) searchRows.push([id, description]);
    else emptyIds.push(id);
  }
  for (let start = 0; start < searchRows.length; start += 100) {
    const chunk = searchRows.slice(start, start + 100);
    await connection.execute(
      `INSERT INTO importgenius_search (importgenius_id, product_description)
       VALUES ${chunk.map(() => '(?, ?)').join(',')}
       ON DUPLICATE KEY UPDATE
         FTS_DOC_ID = VALUES(FTS_DOC_ID),
         product_description = VALUES(product_description)`,
      chunk.flat()
    );
  }
  for (let start = 0; start < emptyIds.length; start += SELECT_CHUNK_SIZE) {
    const chunk = emptyIds.slice(start, start + SELECT_CHUNK_SIZE);
    await connection.execute(
      `DELETE FROM importgenius_search WHERE importgenius_id IN (${chunk.map(() => '?').join(',')})`,
      chunk
    );
  }
}

async function insertData(country, data, connection, sourceFile, searchTableAvailable = false) {
  const byUrl = new Map();
  for (const item of data) {
    if (!item?.url) continue;
    byUrl.set(item.url, item);
  }
  const records = [...byUrl.values()];
  const existing = await loadExistingRecords(connection, records.map(item => item.url));
  const inserts = [];
  const updates = [];
  const missingShipmentDetails = [];

  for (const item of records) {
    const old = existing.get(item.url);
    if (!Array.isArray(item.shipments)) {
      if (!old) missingShipmentDetails.push(item.company || item.url);
      continue;
    }

    const row = {
      raw: JSON.stringify(item),
      totalShipments: item.totalShipments ?? 0,
      company: item.company || '',
      contactInfo: item.contactInfo || null,
      mostRecentDate: item.mostRecentDate || null,
      url: item.url,
      country,
    };
    if (!old) {
      inserts.push(row);
      continue;
    }
    const mergedRaw = mergeShipmentRaw(item, parseExistingRaw(old.raw));
    if (!mergedRaw) continue;
    // Importing an older snapshot must not move the company's latest date or total backwards.
    const totalShipments = Math.max(Number(old.totalShipments || 0), Number(row.totalShipments || 0));
    const oldDate = old.mostRecentDate instanceof Date ? old.mostRecentDate.toISOString().slice(0, 19).replace('T', ' ') : old.mostRecentDate;
    const mostRecentDate = oldDate && (!row.mostRecentDate || String(oldDate) > String(row.mostRecentDate)) ? oldDate : row.mostRecentDate;
    const merged = JSON.parse(mergedRaw);
    merged.totalShipments = totalShipments;
    merged.mostRecentDate = mostRecentDate;
    updates.push({ ...row, totalShipments, mostRecentDate, raw: JSON.stringify(merged) });
  }

  if (missingShipmentDetails.length) {
    const examples = missingShipmentDetails.slice(0, 5).join('、');
    const remaining = missingShipmentDetails.length - 5;
    throw new Error(
      `拒绝导入 ${missingShipmentDetails.length} 条新记录：缺少 shipments 明细（${examples}${remaining > 0 ? `，另有 ${remaining} 条` : ''}）。请先运行 ImportGenius「补充 shipment 明细」，再重新入库。`
    );
  }

  let transactionStarted = false;
  try {
    await connection.beginTransaction();
    transactionStarted = true;
    await insertChunks(connection, inserts);
    await updateChunks(connection, updates);
    if (searchTableAvailable && (inserts.length || updates.length)) {
      await syncSearchSidecar(connection, [...inserts, ...updates]);
    }
    if (inserts.length || updates.length) await markHsDirty(connection, [...inserts, ...updates]);
    await connection.commit();
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) {
      await connection.rollback().catch(rollbackError => {
        console.error(`[ImportGenius][入库] 回滚失败：${rollbackError.message}`);
      });
    }
    throw error;
  }
  console.log(`[ImportGenius][入库] ${path.basename(sourceFile)}：新增 ${inserts.length} 条，合并 ${updates.length} 条，跳过 ${records.length - inserts.length - updates.length} 条。`);
  return { inserted: inserts.length, merged: updates.length, skipped: records.length - inserts.length - updates.length };
}

async function batchInsertSql(country, fileNumber, options = {}) {
  if (!/^[a-z]+$/i.test(String(country || ''))) throw new Error('Invalid country directory.');
  const batch = options.batch || (options.batchId
    ? await openBatch(country, options.batchId, { pages: fileNumber ? [Number(fileNumber)] : undefined, dataRoot: options.dataRoot })
    : null);
  if (batch && batch.country !== country) throw new Error('入库批次与国家不匹配。');
  const directory = batch?.directory || path.join(__dirname, `../../data/importer/${country}`);
  const files = fileNumber
    ? [`${Number(fileNumber)}.json`]
    : batch ? batch.pages.map(page => `${page}.json`)
      : (await fs.readdir(directory)).filter(file => /^\d+\.json$/.test(file)).sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
  const connection = await database.getPool().getConnection();
  let ingestLock = null;
  try {
    // Keep the read/merge/write sequence serial across CLI and task worker processes.
    const [[lock]] = await connection.execute("SELECT CONCAT('ig-ingest:', LEFT(SHA2(DATABASE(), 256), 40)) AS lockName");
    ingestLock = lock.lockName;
    const [[result]] = await connection.execute('SELECT GET_LOCK(?, 0) AS acquired', [ingestLock]);
    if (Number(result.acquired) !== 1) {
      ingestLock = null;
      throw new Error('ImportGenius 已有入库进程正在合并数据，请待其结束后续跑本批次。');
    }
    const [[searchTable]] = await connection.execute(
      "SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'importgenius_search' LIMIT 1"
    );
    for (const file of files) {
      const page = Number.parseInt(file, 10);
      const filePath = batch ? pagePath(batch, page) : path.join(directory, file);
      if (batch) await setPageStage(batch, page, 'import', 'running');
      try {
        const jsonData = JSON.parse(await fs.readFile(filePath, 'utf8'));
        if (!Array.isArray(jsonData)) throw new Error(`Expected a JSON array in ${filePath}`);
        if (batch && !batch.legacy && jsonData.some(item => item?.url && !Array.isArray(item.shipments))) {
          throw new Error(`批次 ${batch.batchId} 第 ${page} 页 shipment 明细尚未补齐，请先对同一批次执行“补充 shipment 明细”。`);
        }
        console.log(`[ImportGenius][入库] 来源 ${filePath}。`);
        const counts = await insertData(country, jsonData, connection, filePath, Boolean(searchTable));
        if (batch) await setPageStage(batch, page, 'import', 'success', { count: jsonData.length, ...counts });
      } catch (error) {
        if (batch) await setPageStage(batch, page, 'import', 'failed', { error: error.message });
        throw error;
      }
    }
  } finally {
    if (ingestLock) await connection.execute('SELECT RELEASE_LOCK(?)', [ingestLock]).catch(() => {});
    connection.release();
  }
}

module.exports = { batchInsertSql, insertData, mergeShipmentRaw };
