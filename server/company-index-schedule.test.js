const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCompanyIndexScheduler, windowFor, nextStart, CRON } = require('./company-index-schedule');

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'company-index-schedule-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let current = new Date('2026-12-07T18:00:00.000Z'); // 02:00 Shanghai, Dec 8
  const calls = { status: 0, start: [], skipped: [], cron: null };
  const cron = { schedule: (expr, tick, options) => { calls.cron = { expr, tick, options }; return { start() {}, stop() {} }; } };
  let complete = false;
  let conflict = null;
  const args = { projectRoot: root, environment: 'production', cron, now: () => current,
    getStatus: async () => { calls.status += 1; return { complete }; },
    hasConflict: () => conflict,
    start: async (params, onStart) => { calls.start.push(params); onStart('run-1'); return { status: 'success' }; },
    logSkip: async (...items) => { calls.skipped.push(items); }, ...overrides };
  return { scheduler: createCompanyIndexScheduler(args), calls, root, args,
    advance: value => { current = new Date(value); }, setComplete: value => { complete = value; },
    setConflict: value => { conflict = value; } };
}

test('Shanghai maintenance window has a fixed 05:00 deadline', () => {
  const w = windowFor(new Date('2026-12-07T18:30:00.000Z'));
  assert.equal(w.date, '2026-12-08');
  assert.equal(w.start.toISOString(), '2026-12-07T18:00:00.000Z');
  assert.equal(w.deadline.toISOString(), '2026-12-07T21:00:00.000Z');
  assert.equal(nextStart(new Date('2026-12-07T18:30:01.000Z'), '2026-12-08'), '2026-12-08T18:00:00.000Z');
});

test('one run per window passes the deadline and resumes on a later day', async t => {
  const f = fixture(t);
  assert.equal(f.calls.cron.expr, CRON);
  assert.deepEqual(f.calls.cron.options, { scheduled: true, timezone: 'Asia/Shanghai' });
  await f.scheduler.tick();
  assert.deepEqual(f.calls.start, [{ deadline: '2026-12-07T21:00:00.000Z' }]);
  assert.equal(f.scheduler.status().lastRunStatus, 'success');
  await f.scheduler.tick();
  assert.equal(f.calls.start.length, 1);
  f.advance('2026-12-08T18:00:00.000Z');
  await f.scheduler.tick();
  assert.equal(f.calls.start.length, 2);
  assert.equal(f.calls.start[1].deadline, '2026-12-08T21:00:00.000Z');
});

test('conflict skips the entire window, logs once and survives a restart', async t => {
  const f = fixture(t);
  f.setConflict('other-run');
  await f.scheduler.tick();
  assert.equal(f.scheduler.status().lastRunStatus, 'skipped');
  assert.equal(f.calls.skipped.length, 1);
  assert.equal(f.calls.status, 0);
  f.setConflict(null);
  const restarted = createCompanyIndexScheduler(f.args);
  await restarted.tick();
  assert.equal(f.calls.start.length, 0);
  f.advance('2026-12-08T18:00:00.000Z');
  await restarted.tick();
  assert.equal(f.calls.start.length, 1);
});

test('completed index is checked without starting a worker, and outside window never runs', async t => {
  const f = fixture(t);
  f.advance('2026-12-07T21:00:00.000Z');
  await f.scheduler.tick();
  assert.equal(f.calls.status, 0);
  f.advance('2026-12-08T18:00:00.000Z');
  f.setComplete(true);
  await f.scheduler.tick();
  assert.equal(f.calls.status, 1);
  assert.equal(f.calls.start.length, 0);
  assert.equal(f.scheduler.status().complete, true);
});

test('a task starting during the readiness check skips the maintenance run', async t => {
  let conflict = null;
  const f = fixture(t, { getStatus: async () => { conflict = 'new-run'; return { complete: false }; }, hasConflict: () => conflict });
  await f.scheduler.tick();
  assert.equal(f.calls.start.length, 0);
  assert.equal(f.calls.skipped.length, 1);
  assert.equal(f.scheduler.status().lastRunStatus, 'skipped');
});

test('a readiness error is recorded as failed and retries in the next window', async t => {
  let failed = true;
  const f = fixture(t, { getStatus: async () => { if (failed) throw new Error('database unavailable'); return { complete: false }; } });
  await f.scheduler.tick();
  assert.equal(f.scheduler.status().lastRunStatus, 'failed');
  assert.equal(f.calls.skipped[0][3], 'failed');
  failed = false;
  f.advance('2026-12-08T18:00:00.000Z');
  await f.scheduler.tick();
  assert.equal(f.calls.start.length, 1);
});

test('a conflict already logged by the runner does not create a duplicate record', async t => {
  const f = fixture(t, { start: async () => { throw Object.assign(new Error('busy'), { status: 409, logId: 'logged' }); } });
  await f.scheduler.tick();
  assert.equal(f.scheduler.status().lastRunStatus, 'skipped');
  assert.equal(f.calls.skipped.length, 0);
});
