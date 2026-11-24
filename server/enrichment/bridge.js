'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseEnv } = require('node:util');

// These are source database record IDs, not discovered website/contact answers.
const PILOT_SOURCE_IDS = Object.freeze(['273365', '273707', '236643']);

function normalizePilotParams(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Reflect.ownKeys(value).length) {
    throw Object.assign(new Error('三家公司可行性任务不接受客户端参数；来源与接口只能由服务端配置。'), { status: 400, code: 'INVALID_PILOT_PARAMS' });
  }
  return {};
}

async function runPilot(params = {}, dependencies = {}) {
  normalizePilotParams(params);
  const inherited = dependencies.env || process.env;
  const file = dependencies.envFile || path.join(__dirname, '.env');
  const local = fs.existsSync(file) ? Object.fromEntries(Object.entries(parseEnv(fs.readFileSync(file, 'utf8'))).filter(([name]) => name.startsWith('LEAD_'))) : {};
  // The fixed server-local file is shared with the standalone CLI. Explicit server env wins.
  for (const name of ['LEAD_SOURCE_FILE', 'LEAD_STATE_DIR']) if (local[name] && !Object.hasOwn(inherited, name)) local[name] = path.resolve(path.dirname(file), local[name]);
  const env = { ...local, ...inherited };
  const execute = dependencies.execute || require('./cli').execute;
  const options = { maxCompanies: 3 };
  const sourceFile = typeof env.LEAD_SOURCE_FILE === 'string' ? env.LEAD_SOURCE_FILE.trim() : '';
  const sourceIds = typeof env.LEAD_SOURCE_IDS === 'string' ? env.LEAD_SOURCE_IDS.trim() : '';
  if (sourceFile) options.sourceFile = sourceFile;
  if (sourceIds) options.sourceIds = sourceIds;
  else if (!sourceFile) options.sourceIds = PILOT_SOURCE_IDS.join(',');
  // Only this fixed single-batch command is reachable from the task endpoint.
  // Provider, storage, credentials and budgets are resolved by the standalone CLI.
  return execute('pilot', options, { env });
}

module.exports = { PILOT_SOURCE_IDS, normalizePilotParams, runPilot };
