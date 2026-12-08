const test = require('node:test');
const assert = require('node:assert/strict');
const analytics = require('../analytics/nginx-access');
const controller = require('./analytics');

function ctx(query = {}, headers = {}) {
  return {
    query,
    headers,
    get(name) { return this.headers[name.toLowerCase()] || ''; },
    set() {},
  };
}

test('production analytics summary requires the configured control token; local remains usable', async () => {
  const previousEnvironment = process.env.TASK_ENV;
  const previousToken = process.env.TASK_CONTROL_TOKEN;
  const originalSummary = analytics.getSummary;
  let calls = 0;
  analytics.getSummary = async () => { calls += 1; return { totals: { pv: 0, uv: 0 } }; };
  try {
    process.env.TASK_ENV = 'production';
    process.env.TASK_CONTROL_TOKEN = 'analytics-test-token';
    await assert.rejects(controller.summary(ctx()), error => error.status === 401);
    await assert.rejects(controller.summary(ctx({}, { 'x-task-control-token': 'wrong-token' })), error => error.status === 401);
    assert.equal(calls, 0);
    await controller.summary(ctx({}, { 'x-task-control-token': 'analytics-test-token' }));
    assert.equal(calls, 1);
    process.env.TASK_ENV = 'local';
    await controller.summary(ctx());
    assert.equal(calls, 2);
  } finally {
    analytics.getSummary = originalSummary;
    if (previousEnvironment === undefined) delete process.env.TASK_ENV;
    else process.env.TASK_ENV = previousEnvironment;
    if (previousToken === undefined) delete process.env.TASK_CONTROL_TOKEN;
    else process.env.TASK_CONTROL_TOKEN = previousToken;
  }
});

test('production analytics summary fails closed when its token is not configured', async () => {
  const previousEnvironment = process.env.TASK_ENV;
  const previousToken = process.env.TASK_CONTROL_TOKEN;
  try {
    process.env.TASK_ENV = 'production';
    delete process.env.TASK_CONTROL_TOKEN;
    await assert.rejects(controller.summary(ctx()), error => error.status === 503);
  } finally {
    if (previousEnvironment === undefined) delete process.env.TASK_ENV;
    else process.env.TASK_ENV = previousEnvironment;
    if (previousToken === undefined) delete process.env.TASK_CONTROL_TOKEN;
    else process.env.TASK_CONTROL_TOKEN = previousToken;
  }
});

test('analytics queries are capped to the 90-day UI range', async () => {
  const previousEnvironment = process.env.TASK_ENV;
  process.env.TASK_ENV = 'local';
  try {
    await assert.rejects(controller.summary(ctx({ from: '2026-01-01', to: '2026-04-01' })), /最多 90 天/);
  } finally {
    if (previousEnvironment === undefined) delete process.env.TASK_ENV;
    else process.env.TASK_ENV = previousEnvironment;
  }
});
