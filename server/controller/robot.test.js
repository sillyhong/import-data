const test = require('node:test');
const assert = require('node:assert/strict');
const { createRobotController } = require('./robot');

const ID = '00000000-0000-4000-8000-000000000001';
function fixture(environment = 'local') {
  const calls = [];
  const store = {
    initialize: async () => calls.push('initialize'),
    summary: async () => ({ scenarios: [], runs: [] }),
    listContacts: async filters => ({ items: [], total: 0, ...filters }),
    previewSelection: async scope => { calls.push(scope); return { id: ID, ...scope, eligibleCount: 1 }; },
    getPreview: async () => ({ id: ID, scenarioId: 'robot.tools.android', taskId: 'robot.android.full' }),
    registry: { getScenario: value => {
      if (!['robot.email.first', 'robot.tools.android', 'robot.android.full'].includes(value)) throw Object.assign(new Error('Unknown scenario'), { status: 400 });
      return { id: value, taskId: value };
    } },
    reconcileAttempt: async (id, input) => { calls.push({ id, ...input }); return { id, ...input }; },
  };
  const runner = { getEnvironment: () => environment, runTask: async (taskId, params) => { calls.push({ taskId, params }); return { runId: ID, taskId, status: 'running' }; } };
  const controller = createRobotController({ store, runner, readTokenRequired: () => true });
  const ctx = (body = {}, headers = {}) => ({ query: {}, params: { id: ID }, request: { body }, get: key => ({ origin: 'http://localhost:8080', ...headers })[key] || '' });
  return { controller, calls, ctx };
}

test('production customer reads require a token before initializing or returning personal data', async () => {
  const previous = process.env.TASK_CONTROL_TOKEN;
  process.env.TASK_CONTROL_TOKEN = 'fixture-token';
  try {
    const f = fixture('production');
    await assert.rejects(f.controller.contacts(f.ctx()), error => error.status === 401);
    assert.deepEqual(f.calls, []);
    const ctx = f.ctx({}, { 'x-task-control-token': 'fixture-token' });
    await f.controller.contacts(ctx);
    assert.equal(ctx.body.total, 0);
    assert.deepEqual(f.calls, ['initialize']);
  } finally { if (previous === undefined) delete process.env.TASK_CONTROL_TOKEN; else process.env.TASK_CONTROL_TOKEN = previous; }
});

test('local preview accepts UUID records and freezes only the explicit selection', async () => {
  const f = fixture();
  const ctx = f.ctx({ scenarioId: 'robot.email.first', mode: 'retry', contactIds: [ID] });
  await f.controller.preview(ctx);
  assert.deepEqual(f.calls[1], { scenarioId: 'robot.email.first', mode: 'retry', contactIds: [ID], runId: undefined });
  await assert.rejects(f.controller.preview(f.ctx({ scenarioId: 'robot.email.first', mode: 'retry', contactIds: [] })), /请选择/);
});

test('continuing the Android composite preserves Appium preparation and uses only a preview ID', async () => {
  const f = fixture();
  const ctx = f.ctx({ previewId: ID, acknowledged: true });
  await f.controller.execute(ctx);
  assert.equal(ctx.status, 202);
  assert.deepEqual(f.calls[1], { taskId: 'robot.android.full', params: { acknowledged: true, previewId: ID } });
  await assert.rejects(f.controller.execute(f.ctx({ previewId: ID })), /确认/);
});

test('continue derives pending rows from the frozen old run, even if a client sends an empty selection', async () => {
  for (const contactIds of [[], [ID], undefined]) {
    const f = fixture();
    const ctx = f.ctx({ scenarioId: 'robot.email.first', mode: 'continue', runId: ID, contactIds });
    await f.controller.preview(ctx);
    assert.deepEqual(f.calls[1], { scenarioId: 'robot.email.first', mode: 'continue', runId: ID, contactIds: undefined });
    assert.equal(ctx.body.eligibleCount, 1);
  }
});

test('production writes require explicit confirmation in addition to the read token', async () => {
  const previous = process.env.TASK_CONTROL_TOKEN; process.env.TASK_CONTROL_TOKEN = 'fixture-token';
  try {
    const f = fixture('production');
    await assert.rejects(f.controller.initialize(f.ctx({}, { 'x-task-control-token': 'fixture-token' })), error => error.status === 403);
    assert.deepEqual(f.calls, []);
    const ctx = f.ctx({}, { 'x-task-control-token': 'fixture-token', 'x-task-confirmed': 'true' });
    await f.controller.initialize(ctx);
    assert.equal(ctx.body.ready, true);
  } finally { if (previous === undefined) delete process.env.TASK_CONTROL_TOKEN; else process.env.TASK_CONTROL_TOKEN = previous; }
});

test('invalid paging and reconciliation input are rejected without changing customer records', async () => {
  const f = fixture(); const ctx = f.ctx(); ctx.query = { pageSize: '1000000' };
  await assert.rejects(f.controller.contacts(ctx), /分页/);
  await assert.rejects(f.controller.reconcile(f.ctx({ attemptId: ID, result: 'confirmed', note: '' })), /核对/);
  const reconciled = f.ctx({ attemptId: ID, result: 'not_submitted', note: 'Fixture: no outgoing platform record.' });
  await f.controller.reconcile(reconciled);
  assert.equal(reconciled.body.result, 'not_submitted');
});
