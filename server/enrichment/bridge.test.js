'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { PILOT_SOURCE_IDS, normalizePilotParams, runPilot } = require('./bridge');
const missingEnvFile = path.join(__dirname, 'fixtures', 'absent.env');

test('pilot uses only source IDs and one capped run command, with server environment forwarded', async () => {
  const calls = [];
  const env = { LEAD_MAX_COMPANIES: '100', LEAD_APOLLO_API_KEY: 'private-key' };
  const result = await runPilot({}, { envFile: missingEnvFile, env, execute: async (...args) => { calls.push(args); return { jobs: [] }; } });
  assert.deepEqual(result, { jobs: [] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'pilot');
  assert.deepEqual(calls[0][1], { maxCompanies: 3, sourceIds: '273365,273707,236643' });
  assert.deepEqual(calls[0][2].env, env);
  assert.ok(PILOT_SOURCE_IDS.every(id => /^\d+$/.test(id)));
});

test('server source file and optional ID filter replace defaults without accepting client paths', async () => {
  for (const [env, expected] of [
    [{ LEAD_SOURCE_FILE: ' /server/source.json ' }, { maxCompanies: 3, sourceFile: '/server/source.json' }],
    [{ LEAD_SOURCE_IDS: '12,13' }, { maxCompanies: 3, sourceIds: '12,13' }],
    [{ LEAD_SOURCE_FILE: '/server/source.json', LEAD_SOURCE_IDS: '12' }, { maxCompanies: 3, sourceFile: '/server/source.json', sourceIds: '12' }],
  ]) {
    await runPilot({}, { envFile: missingEnvFile, env, execute: async (command, options) => { assert.equal(command, 'pilot'); assert.deepEqual(options, expected); } });
  }
});

test('all client options and invalid parameter shapes are rejected before execution', async () => {
  let called = false;
  for (const params of [null, [], 'anything', 3, { sourceFile: '/etc/passwd' }, { sourceIds: '1' },
    { command: 'worker' }, { maxCompanies: 100 }, { shell: 'anything' }, { ['__proto__']: {} }]) {
    await assert.rejects(runPilot(params, { env: {}, execute: async () => { called = true; } }), { status: 400, code: 'INVALID_PILOT_PARAMS' });
  }
  assert.equal(called, false);
  assert.deepEqual(normalizePilotParams({}), {});
});

test('page pilot reads only LEAD configuration from the fixed local env file and server env overrides it', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-bridge-env-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const envFile = path.join(directory, '.env');
  fs.writeFileSync(envFile, 'LEAD_SERPAPI_API_KEY=local-secret\nLEAD_PROSPEO_API_KEY=contact-secret\nLEAD_SOURCE_FILE=./source.json\nLEAD_STATE_DIR=./state\nUNRELATED_PRIVATE_CONFIG=omit\n', { mode: 0o600 });
  await runPilot({}, { envFile, env: { LEAD_SERPAPI_API_KEY: 'server-secret' }, execute: async (command, options, dependencies) => {
    assert.equal(command, 'pilot');
    assert.equal(options.sourceFile, path.join(directory, 'source.json'));
    assert.equal(dependencies.env.LEAD_STATE_DIR, path.join(directory, 'state'));
    assert.equal(dependencies.env.LEAD_SERPAPI_API_KEY, 'server-secret');
    assert.equal(dependencies.env.LEAD_PROSPEO_API_KEY, 'contact-secret');
    assert.equal(dependencies.env.UNRELATED_PRIVATE_CONFIG, undefined);
  } });
});

test('task controller accepts an empty pilot request and rejects unknown fields', async () => {
  const calls = [];
  const sandbox = { module: { exports: {} }, URL,
    require(name) {
      if (name === 'crypto') return require('node:crypto');
      if (name === '../task-runner') return { getEnvironment: () => 'local', runTask: async (...args) => { calls.push(args); return { status: 'running' }; } };
      if (name === '../enrichment/bridge') return require('./bridge');
      if (name === '../robot/catalog') return { getRobotTask: () => null };
      return {};
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../controller/tasks.js'), 'utf8'), sandbox);
  function context(body) { return { params: { taskId: 'lead.enrich-pilot' }, request: { body }, get: name => name === 'origin' ? 'http://localhost' : '' }; }
  const valid = context({});
  await sandbox.module.exports.runTask(valid);
  assert.equal(valid.status, 202);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'lead.enrich-pilot');
  assert.equal(Object.keys(calls[0][1]).length, 0);
  for (const body of [null, [], 'anything', { output: '/arbitrary/path' }]) {
    await assert.rejects(sandbox.module.exports.runTask(context(body)), { status: 400 });
  }
  assert.equal(calls.length, 1);
});

test('task worker invokes bridge and does not load legacy database pools', async () => {
  const bridgeCalls = [];
  const sandbox = {
    process: { argv: ['node', 'worker.js', 'lead.enrich-pilot', '{}'] },
    console: { log() {}, error() {} },
    require(name) {
      if (name === 'path') return require('node:path');
      if (name === '../enrichment/bridge') return { runPilot: async params => { bridgeCalls.push(params); return {}; } };
      throw new Error(`Unexpected legacy dependency: ${name}`);
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../tasks/worker.js'), 'utf8'), sandbox);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bridgeCalls.length, 1);
  assert.equal(Object.keys(bridgeCalls[0]).length, 0);
  assert.equal(sandbox.process.exitCode, undefined);
});
