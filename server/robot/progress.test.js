const test = require('node:test');
const assert = require('node:assert/strict');
const { consumeSelection, finishProgress, hasScenario } = require('./progress');
const registry = require('../../my-robot/storage/registry');

test('a mismatched preview cannot be consumed or change a composite Android task', async () => {
  let consumed = 0;
  const store = { registry, getPreview: async () => ({ scenarioId: 'robot.tools.android', taskId: 'robot.android.full' }),
    consumePreview: async () => { consumed += 1; return { ok: true }; } };
  await assert.rejects(consumeSelection('robot.tools.android', 'preview', 'run', store), error => error.status === 409);
  assert.equal(consumed, 0);
  assert.deepEqual(await consumeSelection('robot.android.full', 'preview', 'run', store), { ok: true });
  assert.equal(consumed, 1);
});

test('a crashed worker finalizes existing progress and keeps submission recovery in storage', async () => {
  const calls = [];
  const store = { finishRun: async (...args) => calls.push(args) };
  await finishProgress({ runId: 'one', status: 'failed', robotProgressExpected: true }, store);
  assert.equal(calls[0][1].status, 'interrupted');
  await finishProgress({ runId: 'two', status: 'success', robotProgressExpected: true }, store);
  assert.equal(calls[1][1].status, 'completed');
  await finishProgress({ runId: 'three', status: 'stopped', robotProgressExpected: true }, store);
  assert.equal(calls[2][1].status, 'stopped');
  await finishProgress({ runId: 'unrelated' }, store);
  assert.equal(calls.length, 3);
});

test('missing worker sessions are ignored; database errors remain visible without leaking their text', async () => {
  const missing = { robotProgressExpected: true };
  await finishProgress(missing, { finishRun: async () => { throw Object.assign(new Error('not opened'), { code: 'ROBOT_RUN_NOT_FOUND' }); } });
  assert.equal(missing.progressPersistenceError, undefined);
  const broken = { robotProgressExpected: true };
  await finishProgress(broken, { finishRun: async () => { throw new Error('private database hostname'); } });
  assert.match(broken.progressPersistenceError, /MySQL/);
  assert.ok(!broken.progressPersistenceError.includes('private'));
});

test('only business scenarios participate in progress storage', () => {
  assert.equal(hasScenario('robot.android.full', { registry }), true);
  assert.equal(hasScenario('robot.email.first', { registry }), true);
  assert.equal(hasScenario('robot.android.appium', { registry }), false);
});
