'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { execute, parseArguments } = require('./cli');

const freeSearch = { status: 'ok', account: { plan_name: 'Free', plan_monthly_price: 0, searches_per_month: 250,
  total_searches_left: 250, this_hour_searches: 0, last_hour_searches: 0, account_rate_limit_per_hour: 50 } };
const freeContacts = { status: 'ok', account: { current_plan: 'FREE', remaining_credits: 100 } };
const env = { LEAD_SERPAPI_API_KEY: 'search-secret', LEAD_PROSPEO_API_KEY: 'contact-secret' };
function noResult(source) {
  return { id: `job-${source.id}`, source, status: 'unresolved', stage: 'complete', usage: {},
    result: { identity: { status: 'unresolved' }, website: null, channels: { emails: [], phones: [], socials: [] }, people: [], provider_status: {}, limitations: [] } };
}

test('real CLI missing-key doctor, check and pilot perform no network requests', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lead-cli-no-network-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const marker = path.join(directory, 'network-attempts.txt');
  const preload = path.join(directory, 'block-network.cjs');
  await fs.writeFile(preload, `const fs = require('node:fs');
const deny = name => (...args) => { fs.appendFileSync(${JSON.stringify(marker)}, name + '\\n'); throw new Error('NETWORK_FORBIDDEN'); };
for (const name of ['http','https']) { const mod = require('node:' + name); mod.request = deny(name + '.request'); mod.get = deny(name + '.get'); }
require('node:net').connect = deny('net.connect'); require('node:tls').connect = deny('tls.connect'); global.fetch = deny('fetch');
`);
  const results = {};
  for (const command of ['doctor', 'check', 'pilot']) {
    const run = spawnSync(process.execPath, ['--require', preload, path.join(__dirname, 'cli.js'), command], {
      cwd: directory, env: { PATH: process.env.PATH || '' }, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(run.error, undefined);
    assert.equal(run.signal, null);
    assert.equal(run.status, command === 'pilot' ? 1 : command === 'check' ? 2 : 0, run.stderr);
    assert.doesNotMatch(run.stdout + run.stderr, /NETWORK_FORBIDDEN/);
    results[command] = run.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    if (command === 'pilot') assert.match(run.stderr, /CONFIGURATION_REQUIRED/);
  }
  assert.equal(results.doctor[0].search_ready, false);
  assert.deepEqual(results.doctor[0].missing_credentials, ['LEAD_SERPAPI_API_KEY', 'LEAD_PROSPEO_API_KEY']);
  assert.equal(results.check[0].ready, false);
  assert.equal(results.check[0].cash_budget_usd, 0);
  assert.equal(results.check[0].automatically_purchase, false);
  assert.equal(results.pilot[0].event, 'configuration_required');
  await assert.rejects(fs.access(marker), { code: 'ENOENT' });
});

test('pilot missing keys fails before creating a store, reading sources or checking accounts', async () => {
  const touched = [];
  await assert.rejects(execute('pilot', {}, { env: {}, log: value => touched.push(value.event),
    storeModule: { createStore: () => { throw new Error('store must not be created'); } },
    loadSources: () => { throw new Error('sources must not be read'); },
    web: { readSearchAccount: () => { throw new Error('account must not be checked'); } },
  }), { code: 'CONFIGURATION_REQUIRED' });
  assert.deepEqual(touched, ['configuration_required']);
});

test('pilot forces at most three companies and only free contact reveal flags even against environment overrides', async () => {
  let captured, sourceReads = 0, closed = 0;
  const logs = [];
  const result = await execute('pilot', { sourceFile: '/synthetic/source.json', maxCompanies: 99,
    contactProvider: 'apollo', allowContactReveal: false, allowPhoneReveal: false, allowPaidEnrichment: true, allowEmailVerification: true }, {
    env: { ...env, LEAD_MAX_COMPANIES: '100', LEAD_ALLOW_PAID_ENRICHMENT: 'true', LEAD_ALLOW_EMAIL_VERIFICATION: 'true' },
    log: entry => logs.push(entry),
    store: { init: async () => {}, close: async () => { closed++; } },
    web: { readSearchAccount: async () => freeSearch, close: async () => { closed++; } },
    contacts: { readAccount: async () => freeContacts, close: async () => { closed++; } },
    loadSources: async () => { sourceReads++; return Array.from({ length: 5 }, (_, index) => ({ id: String(index + 1), company_raw: `Example ${index + 1}` })); },
    pipeline: { runBatch: async args => { captured = args; return { jobs: args.sources.slice(0, args.config.maxCompanies).map(noResult), skipped: 0 }; } },
  });
  assert.equal(captured.config.maxCompanies, 3); assert.equal(result.jobs.length, 3);
  assert.equal(captured.config.contactProvider, 'prospeo');
  assert.equal(captured.config.allowContactReveal, true); assert.equal(captured.config.allowPhoneReveal, true);
  assert.equal(captured.config.allowPaidEnrichment, false); assert.equal(captured.config.allowEmailVerification, false);
  assert.equal(captured.config.requireFreePlan, true);
  assert.equal(captured.config.maxPeople, 2); assert.equal(captured.config.pilotCreditLimit, 63);
  assert.equal(captured.config.maxPages, 15);
  assert.equal(sourceReads, 1); assert.equal(closed, 3);
  assert.equal(logs.some(entry => entry.event === 'pilot_preflight' && entry.ready), true);
  assert.doesNotMatch(JSON.stringify(logs), /search-secret|contact-secret/);
});

test('pilot refuses public HTML sources and paid API accounts before business data is read', async () => {
  await assert.rejects(execute('pilot', { searchProvider: 'google-html' }, { env, log: () => {},
    loadSources: () => { throw new Error('must not read'); },
  }), { code: 'PILOT_SEARCH_PROVIDER_REQUIRED' });
  let sourceReads = 0, calls = 0, closed = 0;
  await assert.rejects(execute('pilot', { sourceFile: '/synthetic/source.json' }, {
    env, log: () => {}, store: { init: async () => {}, close: async () => { closed++; } },
    web: { readSearchAccount: async () => { calls++; return { ...freeSearch, account: { ...freeSearch.account, plan_name: 'Starter', plan_monthly_price: 25 } }; }, close: async () => { closed++; } },
    contacts: { readAccount: async () => { calls++; return freeContacts; }, close: async () => { closed++; } },
    loadSources: async () => { sourceReads++; return []; },
  }), { code: 'PREFLIGHT_FAILED' });
  assert.equal(sourceReads, 0); assert.equal(calls, 2); assert.equal(closed, 3);
});

test('status output includes observed telephone and social values plus explicit missing procurement reasons', async () => {
  const job = noResult({ id: '1', company_raw: 'Example' });
  job.result.identity.status = 'confirmed'; job.result.website = 'https://example.test';
  job.result.channels.phones.push({ value: '+12125550185', type: 'unknown', ownership_verified: false, source_url: 'https://example.test/contact' });
  job.result.channels.socials.push({ platform: 'linkedin', url: 'https://www.linkedin.com/company/example' });
  const output = [];
  await execute('status', {}, { env: {}, log: entry => output.push(entry),
    store: { init: async () => {}, listJobs: async () => [job], close: async () => {} } });
  const report = output[0].jobs[0];
  assert.equal(report.fields.public_phones[0].value, '+12125550185');
  assert.equal(report.fields.public_phones[0].ownership_verified, false);
  assert.equal(report.fields.socials[0].platform, 'linkedin');
  assert.ok(report.missing_reasons.includes('no_named_procurement_person_found'));
  assert.ok(report.missing_reasons.includes('no_procurement_person_phone_observed'));
});

test('CLI exposes check and pilot without allowing accidental truthy reveal arguments', () => {
  assert.equal(parseArguments(['check']).command, 'check');
  assert.equal(parseArguments(['pilot', '--reveal-phones', 'false']).options.allowPhoneReveal, false);
  assert.throws(() => parseArguments(['pilot', '--reveal-phones', '1']));
});
