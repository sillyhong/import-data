'use strict';
const store = require('./store');
const source = require('./source');

function stopped(signal) {
  if (signal?.aborted) throw Object.assign(new Error('HS 任务已停止；队列与扫描检查点已保留。'), { code: 'ABORT_ERR' });
}
function report(options, message, progress) {
  (options.logger || console.log)(`[ImportGenius HS] ${message}`);
  options.onProgress?.(progress || {});
}
async function sync(options = {}) {
  await store.initialize();
  stopped(options.signal);
  report(options, '读取并校验美国官方税则；校验失败时保留上次活动版本。');
  const adapter = require('./reference');
  const reference = await adapter.syncReference({ ...options, deferActivation: true });
  stopped(options.signal);
  const lease = await store.acquireWorker();
  try {
    report(options, `保存官方版本 ${reference.releaseId}，共 ${reference.nodes.length} 个完整层级节点。`);
    const result = await store.saveReference(reference, lease.connection);
    let cacheWarning = null;
    try { await adapter.activateCachedReference(reference, options); }
    catch (_) { cacheWarning = '数据库版本已激活，但本地缓存指针未更新；分析仍使用数据库版本。'; report(options, cacheWarning); }
    report(options, `官方版本已激活：${result.releaseId}；${result.reused ? '相同内容已存在，复用版本' : '新版本保存完成'}。`);
    return { ...result, sourceUrl: reference.sourceUrl, downloadedAt: reference.downloadedAt, notes: reference.notes, cacheWarning };
  } finally { await lease.release(); }
}
async function classify(options = {}) {
  const limit = Number(options.limit ?? 200);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000000) throw new Error('归类上限必须为 1 到 1000000 的整数；全量使用 --all。');
  await store.requireReady();
  const lease = await store.acquireWorker();
  const summary = { limit: options.all ? null : limit, all: options.all === true, checked: 0, classified: 0, partial: 0, unknown: 0, no_data: 0, failed: 0, reused: 0, changedDuringRun: 0, scanned: 0, missing: 0, startedAt: new Date().toISOString() };
  try {
    const reference = await store.getActiveReference({}, lease.connection);
    if (!reference) throw Object.assign(new Error('尚无可用官方税则，请先执行 HS 官方税则同步。'), { code: 'HS_REFERENCE_MISSING', status: 409 });
    const classifier = require('./classifier');
    const version = String(classifier.CLASSIFIER_VERSION || '');
    if (!version || version.length > 128) throw new Error('归类器版本缺失或无效。');
    summary.releaseId = reference.releaseId; summary.classifierVersion = version;
    const [[{ failureCutoff }]] = await lease.connection.query('SELECT UTC_TIMESTAMP(3) AS failureCutoff');
    await store.prepareScan(lease.connection, { releaseId: reference.releaseId, classifierVersion: version, refresh: options.refresh === true });
    report(options, `开始归类；官方版本 ${reference.releaseId}；${options.all ? '显式全量，按检查点持续处理' : `本次最多检查 ${limit} 家公司`}。`);
    while (options.all || summary.checked < limit) {
      stopped(options.signal);
      const batchLimit = options.all ? 100 : Math.min(100, limit - summary.checked);
      let pending = await store.pendingCompanies(lease.connection, batchLimit, { failureCutoff });
      if (!pending.length) {
        const scanned = await store.scanBatch(lease.connection, batchLimit);
        summary.scanned += scanned.scanned;
        report(options, `主键扫描 ${scanned.scanned} 家；游标 ${scanned.cursorId || '已完成'} / ${scanned.highWaterId || '当前高水位'}。`, { ...summary, scan: scanned });
        pending = await store.pendingCompanies(lease.connection, batchLimit, { failureCutoff });
        if (!pending.length && scanned.complete) break;
        if (!pending.length) continue;
      }
      for (const queued of pending) {
        stopped(options.signal);
        const row = await source.readCompany(queued.companyId, lease.connection);
        if (!row) {
          await lease.connection.execute('DELETE FROM ig_hs_dirty WHERE company_id = ? AND generation = ?', [queued.companyId, queued.generation]);
          summary.missing += 1; summary.checked += 1; continue;
        }
        const job = { companyId: row.id, inputHash: source.sourceFingerprint(row), releaseId: reference.releaseId, classifierVersion: version, generation: queued.generation };
        const started = await store.startJob(lease.connection, job, { refresh: options.refresh === true }); job.key = started.key;
        let result;
        try {
          result = started.cached || await classifier.classifyCompany(row, reference);
          if (!result || result.inputHash !== job.inputHash || !result.profile || !Array.isArray(result.assessments) || !Array.isArray(result.codes)) throw Object.assign(new Error('归类器输入指纹或返回结构不一致。'), { code: 'HS_RESULT_INVALID' });
        } catch (error) {
          stopped(options.signal);
          await store.failJob(lease.connection, job, error);
          summary.checked += 1; summary.failed += 1;
          report(options, `公司 ${job.companyId} 未完成，错误 ${error.code || 'CLASSIFICATION_FAILED'}；已保留队列，5 分钟后可续跑。`, summary);
          continue;
        }
        stopped(options.signal);
        const saved = await store.saveResult(lease.connection, job, result, { cached: Boolean(started.cached) });
        summary.checked += 1;
        if (started.cached) summary.reused += 1;
        if (saved.changed) summary.changedDuringRun += 1;
        else if (Object.prototype.hasOwnProperty.call(summary, saved.status)) summary[saved.status] += 1;
        if (summary.checked % 20 === 0 || (!options.all && summary.checked === limit)) report(options, `已检查 ${summary.checked}；已归类 ${summary.classified}，部分 ${summary.partial}，未知 ${summary.unknown}，无描述 ${summary.no_data}，失败 ${summary.failed}，复用 ${summary.reused}。`, summary);
      }
    }
    summary.finishedAt = new Date().toISOString();
    report(options, `本次结束，共检查 ${summary.checked} 家；原始数据与推断编码分开保存，未进行历史报关有效性确认。`, summary);
    return summary;
  } finally { await lease.release(); }
}
async function status() { return store.status(); }
module.exports = { sync, classify, status };
