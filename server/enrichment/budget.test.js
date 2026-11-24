'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createProviderGuard } = require('./budget');
const { createStore } = require('./store');
const { loadConfig } = require('./config');

const freeSearch = { status: 'ok', plan_name: 'Free', plan_monthly_price: 0,
  searches_per_month: 250, total_searches_left: 250, this_hour_searches: 0,
  last_hour_searches: 0, account_rate_limit_per_hour: 50 };
async function setup(t, overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lead-provider-budget-'));
  const config = loadConfig({ stateDir: dir, ...overrides }, { LEAD_SERPAPI_API_KEY: 'search-secret', LEAD_PROSPEO_API_KEY: 'contact-secret' });
  const store = createStore({ mode: 'file', stateDir: dir });
  await store.init(); await store.acquire('test');
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  let time = Date.now();
  let contactBalance = 100;
  let searchBalance = 250;
  const web = { readSearchAccount: async () => ({ ...freeSearch, total_searches_left: searchBalance }) };
  const contacts = { readAccount: async () => ({ status: 'ok', account: { current_plan: 'FREE', remaining_credits: contactBalance } }) };
  const options = { config, store, web, contacts, nowMs: () => time, wait: async ms => { time += ms; } };
  return { config, store, options, guard: createProviderGuard(options),
    advance: ms => { time += ms; }, setContactBalance: value => { contactBalance = value; }, setSearchBalance: value => { searchBalance = value; } };
}
function operation(id) { return { request_key: `request:${id}`, intent_key: `stable:${id}`, job_id: 'job', cache_key: `cache:${id}` }; }

test('missing keys are a local not-configured result with no account calls', async () => {
  let requests = 0;
  const guard = createProviderGuard({ config: loadConfig({}, {}), web: { readSearchAccount: async () => { requests++; } }, contacts: { readAccount: async () => { requests++; } } });
  const result = await guard.preflight({ includeContacts: true });
  assert.equal(result.ready, false); assert.equal(requests, 0);
  assert.equal(result.accounts.serpapi.reason, 'SERPAPI_KEY_MISSING');
  assert.equal(result.accounts.prospeo.reason, 'PROSPEO_KEY_MISSING');
});

test('paid and unknown plans cannot reserve even when account balance is high', async t => {
  const base = await setup(t);
  base.options.web.readSearchAccount = async () => ({ ...freeSearch, plan_name: 'Starter', plan_monthly_price: 25 });
  base.options.contacts.readAccount = async () => ({ status: 'ok', account: { current_plan: 'STARTER', remaining_credits: 2000 } });
  const guard = createProviderGuard(base.options);
  const check = await guard.preflight({ includeContacts: true });
  assert.equal(check.ready, false);
  await assert.rejects(guard.reserve({ kind: 'search', provider: 'serpapi' }, operation('paid')), { code: 'PROVIDER_ACCOUNT_NOT_READY' });
  await assert.rejects(guard.reserve({ kind: 'contact_enrich', provider: 'prospeo' }, operation('paid-contact')), { code: 'PROVIDER_ACCOUNT_NOT_READY' });
  assert.equal(await base.store.getProviderIntent('stable:paid-contact'), null);
  assert.doesNotMatch(JSON.stringify(check), /search-secret|contact-secret/);
});

test('three search pages plus six phone reveals reserve 63 credits; increasing cap adds only three people', async t => {
  const base = await setup(t);
  const charge = async (guard, kind, id) => {
    await guard.reserve({ kind, provider: 'prospeo', creditCost: 0 }, operation(id));
    await base.store.settleProviderIntent(`stable:${id}`, { status: 'resolved' });
  };
  for (let i = 0; i < 3; i++) await charge(base.guard, 'people_search', `search-${i}`);
  for (let i = 0; i < 6; i++) await charge(base.guard, 'contact_enrich', `person-${i}`);
  await assert.rejects(charge(base.guard, 'contact_enrich', 'person-6'), { code: 'PILOT_BUDGET_EXHAUSTED' });
  assert.equal(await base.store.getProviderIntent('stable:person-6'), null);
  base.config.pilotCreditLimit = 93;
  base.setContactBalance(37); base.advance(61000);
  const next = createProviderGuard(base.options);
  for (let i = 6; i < 9; i++) await charge(next, 'contact_enrich', `person-${i}`);
  await assert.rejects(charge(next, 'contact_enrich', 'person-9'), { code: 'PROVIDER_BALANCE_INSUFFICIENT' });
  assert.equal(await base.store.getProviderIntent('stable:person-9'), null);
});

test('search total persists across guard restarts and all engines share one cap', async t => {
  const base = await setup(t, { pilotSearchLimit: 2 });
  for (const [i, engine] of ['google', 'bing'].entries()) await base.guard.reserve({ kind: 'search', provider: 'serpapi', engine }, operation(`engine-${i}`));
  base.setSearchBalance(248);
  const restarted = createProviderGuard(base.options);
  await assert.rejects(restarted.reserve({ kind: 'search', provider: 'serpapi', engine: 'duckduckgo' }, operation('third-engine')), { code: 'PILOT_BUDGET_EXHAUSTED' });
});

test('unknown charged outcomes remain blocked across new job generations and budget scopes', async t => {
  const base = await setup(t);
  await base.guard.reserve({ kind: 'people_search', provider: 'prospeo' }, operation('uncertain-page'));
  base.config.budgetScope = 'new-scope'; base.advance(61000);
  const next = createProviderGuard(base.options);
  await assert.rejects(next.reserve({ kind: 'people_search', provider: 'prospeo' }, { ...operation('uncertain-page'), request_key: 'new-generation', job_id: 'different-job' }), { code: 'PROVIDER_REQUEST_UNCERTAIN' });
});

test('current vendor balance and hourly remainder can stop requests before any reservation', async t => {
  const base = await setup(t); base.setContactBalance(9);
  await assert.rejects(base.guard.reserve({ kind: 'contact_enrich', provider: 'prospeo' }, operation('too-costly')), { code: 'PROVIDER_BALANCE_INSUFFICIENT' });
  assert.equal(await base.store.getProviderIntent('stable:too-costly'), null);
  base.options.web.readSearchAccount = async () => ({ ...freeSearch, last_hour_searches: 50 });
  const next = createProviderGuard(base.options);
  await assert.rejects(next.reserve({ kind: 'search', provider: 'serpapi' }, operation('hour-exhausted')), { code: 'BUDGET_EXCEEDED' });
});
