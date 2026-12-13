const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const SCHEDULER_ID = 'importgenius.company-index-nightly';
const TASK_ID = 'importgenius.company-index-maintenance';
const CRON = '* 2-4 * * *';
const TIMEZONE = 'Asia/Shanghai';
const OFFSET_MS = 8 * 60 * 60 * 1000;

function windowFor(now = new Date()) {
  const local = new Date(now.getTime() + OFFSET_MS);
  const date = local.toISOString().slice(0, 10);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - OFFSET_MS;
  return { date, start: new Date(midnight + 2 * 3600000), deadline: new Date(midnight + 5 * 3600000) };
}

function nextStart(now = new Date(), lastDate = null) {
  const window = windowFor(now);
  if (now >= window.start && now < window.deadline && lastDate !== window.date) {
    return new Date((Math.floor(now.getTime() / 60000) + 1) * 60000).toISOString();
  }
  return new Date(window.start.getTime() + (now >= window.start ? 86400000 : 0)).toISOString();
}

function createState(projectRoot, environment) {
  const filePath = path.join(projectRoot, 'logs', 'tasks', 'schedulers', `${SCHEDULER_ID}-${environment}.json`);
  let state = { schemaVersion: 1, environment, enabled: environment === 'production', lastDate: null,
    lastTriggeredAt: null, lastRunStatus: null, lastError: null, complete: false };
  let error = null;
  function save(next) {
    const directory = path.dirname(filePath);
    fs.mkdirSync(directory, { recursive: true });
    const temporary = path.join(directory, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, filePath);
    } finally {
      try { fs.unlinkSync(temporary); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    state = next;
    return { ...state };
  }
  try {
    let previous;
    try { previous = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (previous) {
      if (previous.schemaVersion !== 1 || previous.environment !== environment || typeof previous.enabled !== 'boolean' ||
          (previous.lastDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(previous.lastDate)) || typeof previous.complete !== 'boolean') throw new Error('状态文件格式无效。');
      state = { ...state, ...previous };
      if (['pending', 'running'].includes(state.lastRunStatus)) save({ ...state, lastRunStatus: 'interrupted', lastError: 'API 重启前的维护未正常结束，下次窗口将从断点继续。' });
    } else save(state);
  } catch (err) { error = `公司索引定时计划读取或保存失败：${err.message}`; state = { ...state, enabled: false, lastError: error }; }
  return { snapshot: () => ({ ...state }), update(patch) { if (error) throw new Error(error); return save({ ...state, ...patch }); } };
}

function createCompanyIndexScheduler({ projectRoot, environment, cron, getStatus, hasConflict, start, logSkip, now = () => new Date() }) {
  const state = createState(projectRoot, environment);
  let pending = false;
  let runId = null;
  let runtimeError = null;

  async function tick() {
    const time = now();
    const window = windowFor(time);
    const current = state.snapshot();
    if (pending || !current.enabled || current.lastDate === window.date || time < window.start || time >= window.deadline) return;
    pending = true;
    let started = false;
    try {
      state.update({ lastDate: window.date, lastTriggeredAt: time.toISOString(), lastRunStatus: 'pending', lastError: null });
      const conflict = hasConflict();
      if (conflict) {
        const message = '维护窗口开始时已有任务运行，本轮跳过，保留断点等待下一天。';
        state.update({ lastRunStatus: 'skipped', lastError: message });
        await logSkip({ deadline: window.deadline.toISOString() }, conflict, message);
        return;
      }
      const status = await getStatus();
      if (status.complete) {
        state.update({ complete: true, lastRunStatus: 'success', lastError: null });
        return;
      }
      if (now() >= window.deadline) {
        state.update({ lastRunStatus: 'skipped', lastError: '维护窗口已结束，下一天从断点继续。' });
        return;
      }
      const laterConflict = hasConflict();
      if (laterConflict) {
        const message = '维护启动前已有任务运行，本轮跳过，保留断点等待下一天。';
        state.update({ lastRunStatus: 'skipped', lastError: message });
        await logSkip({ deadline: window.deadline.toISOString() }, laterConflict, message);
        return;
      }
      const result = await start({ deadline: window.deadline.toISOString() }, id => { started = true; runId = id; });
      const latest = result.status === 'success' ? await getStatus() : { complete: false };
      state.update({ complete: Boolean(latest.complete), lastRunStatus: result.status, lastError: result.error || null });
    } catch (err) {
      try { state.update({ lastRunStatus: err.status === 409 ? 'skipped' : 'failed', lastError: err.message }); }
      catch (stateError) { runtimeError = stateError.message; }
      if (!started && !err.logId) {
        try { await logSkip({ deadline: window.deadline.toISOString() }, null, `维护未启动：${err.message}`, err.status === 409 ? 'skipped' : 'failed'); }
        catch (logError) { console.error('[task-runner] 公司索引维护日志写入失败:', logError.message); }
      }
      console.error('[task-runner] 公司索引定时维护未完成:', err.message);
    } finally { runId = null; pending = false; }
  }

  const task = cron.schedule(CRON, tick, { scheduled: state.snapshot().enabled, timezone: TIMEZONE });
  return {
    tick,
    stop() { task.stop(); },
    setEnabled(enabled) { state.update({ enabled }); runtimeError = null; if (enabled) task.start(); else task.stop(); },
    status() {
      const current = state.snapshot();
      return { id: SCHEDULER_ID, taskId: TASK_ID, name: 'ImportGenius 公司名称索引维护', enabled: current.enabled && !runtimeError,
        cron: CRON, timezone: TIMEZONE, nextRunAt: current.enabled && !runtimeError ? nextStart(now(), current.lastDate) : null,
        running: Boolean(runId), activeRunId: runId, lastTriggeredAt: current.lastTriggeredAt,
        lastRunStatus: runId ? 'running' : current.lastRunStatus, lastError: runtimeError || current.lastError,
        complete: current.complete, window: '02:00–05:00' };
    },
  };
}

module.exports = { SCHEDULER_ID, TASK_ID, CRON, TIMEZONE, windowFor, nextStart, createCompanyIndexScheduler };
