'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { loadConfig } = require('./config');
const { createStore } = require('./store');
const { createContactProvider } = require('./providers');
const { runBatch } = require('./pipeline');
const { normalizeSource } = require('./source');

async function fixture(t, { companies = 3, uncertain, noMobile = false, contactBalance = 100, onWait } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lead-free-integration-'));
  const config = loadConfig({ stateDir: directory, browserEnabled: false, allowContactReveal: true, allowPhoneReveal: true,
    searchTiers: [{ provider: 'serpapi', engine: 'google', maxQueries: 1 }] },
  { LEAD_SERPAPI_API_KEY: 'search-secret', LEAD_PROSPEO_API_KEY: 'contact-secret' });
  const store = createStore({ mode: 'file', stateDir: directory });
  await store.init();
  t.after(async () => { await store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const sources = Array.from({ length: companies }, (_, index) => normalizeSource({
    id: String(index + 1), company_raw: `Acme${index + 1} Glass Hardware Ltd`,
    address_raw: `${123 + index} Sample Road Austin Texas 78701 United States`, source_country: 'usa',
  }));
  const domains = sources.map((_, index) => `example-acme${index + 1}.com`);
  const calls = { searchAccount: 0, search: [], page: [], contactAccount: 0, people: [], enrich: [] };
  const members = new Map();
  const person = (companyIndex, number) => {
    const id = `c${companyIndex + 1}p${number}`;
    const value = { person: { person_id: id, full_name: `Person ${number}`, current_job_title: ['Procurement Manager', 'Purchasing Manager', 'Sales Manager'][number - 1],
      linkedin_url: `https://www.linkedin.com/in/${id}`, mobile: { status: 'VERIFIED', revealed: false }, email: { status: 'VERIFIED', revealed: false } },
    company: { name: sources[companyIndex].company_raw, domain: domains[companyIndex], website: `https://${domains[companyIndex]}` } };
    members.set(id, value); return value;
  };
  const contacts = createContactProvider(config, { httpClient: { request: async options => {
    if (options.url.endsWith('/account-information')) {
      calls.contactAccount++;
      return { status: 200, data: { error: false, response: { current_plan: 'FREE', remaining_credits: contactBalance - calls.people.length - calls.enrich.length * 10 } } };
    }
    if (options.url.endsWith('/search-person')) {
      const domain = options.data.filters.company.websites.include[0];
      calls.people.push(domain);
      assert.equal(options.data.page, 1);
      if (uncertain === 'search') throw new Error('synthetic provider timeout');
      const companyIndex = domains.indexOf(domain); assert.ok(companyIndex >= 0);
      return { status: 200, data: { error: false, free: false, results: [1, 2, 3].map(number => person(companyIndex, number)) } };
    }
    assert.ok(options.url.endsWith('/enrich-person'));
    assert.equal(options.data.only_verified_mobile, true);
    const id = options.data.data.person_id; calls.enrich.push(id);
    if (uncertain === 'enrich') return { status: 200, data: { error: false, person: { person_id: 'wrong-person' }, company: null } };
    if (noMobile) return { status: 400, data: { error: true, error_code: 'NO_MATCH' } };
    const known = members.get(id); assert.ok(known);
    return { status: 200, data: { error: false, free_enrichment: false, ...known,
      person: { ...known.person, mobile: { status: 'VERIFIED', revealed: true, mobile: `+12125550${id.replace(/\D/g, '').padStart(3, '0')}` },
        email: { status: 'VERIFIED', revealed: true, email: `${id}@${known.company.domain}` } } } };
  } } });
  const web = {
    readSearchAccount: async () => { calls.searchAccount++; return { status: 'ok', account: { plan_name: 'Free', plan_monthly_price: 0, searches_per_month: 250,
      total_searches_left: 250 - calls.search.length, this_hour_searches: calls.search.length, last_hour_searches: 0, account_rate_limit_per_hour: 50 } }; },
    search: async (query, context) => {
      await context.beforeRequest({ kind: 'search', provider: 'serpapi', engine: context.engine, key: `${context.engine}:${query}` });
      calls.search.push({ query, engine: context.engine });
      const index = sources.findIndex(source => query.includes(source.company_raw)); assert.ok(index >= 0);
      return { status: 'ok', results: [{ url: `https://${domains[index]}/`, title: sources[index].company_raw, snippet: sources[index].address_raw }] };
    },
    fetchPage: async (url, context) => {
      await context.beforeRequest({ kind: 'page', key: url }); calls.page.push(url);
      const index = domains.indexOf(new URL(url).hostname); assert.ok(index >= 0);
      return { url, final_url: url, access_status: 'ok', method: 'http', status: 200,
        html: `<title>${sources[index].company_raw}</title><body><h1>${sources[index].company_raw}</h1><p>${sources[index].address_raw}</p><a href="mailto:info@${domains[index]}">General contact</a></body>` };
    },
  };
  let time = Date.UTC(2026, 10, 1);
  const run = (selected = sources, overrides = {}) => runBatch({ sources: selected, config, store, contacts, web,
    now: () => new Date(time), providerWait: async milliseconds => { onWait?.(calls); time += milliseconds; }, ...overrides });
  return { config, store, sources, contacts, web, calls, run, advance: milliseconds => { time += milliseconds; } };
}

test('three-company Free API run reveals six people at 63 credits and adds only the third person after increasing the cap', async t => {
  const f = await fixture(t);
  const first = await f.run();
  assert.equal(first.jobs.length, 3); assert.equal(first.jobs.every(job => job.status === 'completed'), true);
  assert.equal(f.calls.people.length, 3); assert.equal(f.calls.enrich.length, 6);
  assert.equal(f.calls.search.length, 3); assert.equal(f.calls.page.length, 3);
  assert.equal(first.jobs.every(job => job.result.people.filter(person => person.source_provider === 'prospeo').length === 2), true);
  assert.equal(first.jobs.reduce((sum, job) => sum + job.usage.prospeo_credit_reservations, 0), 63);
  assert.equal(first.jobs.every(job => !job.pending_request), true);
  const initialPeople = new Set(f.calls.enrich);
  f.config.maxPeople = 3;
  const capped = await f.run();
  assert.equal(f.calls.enrich.length, 6, 'raising people count cannot bypass the original credit cap');
  assert.equal(capped.jobs.every(job => job.status === 'partial' && !job.pending_request), true);
  assert.equal(capped.jobs.every(job => job.error === 'PILOT_BUDGET_EXHAUSTED' && job.resume_requires_configuration && !job.next_attempt_at), true);
  f.config.pilotCreditLimit = 93;
  const second = await f.run();
  assert.equal(f.calls.people.length, 3, 'the cached third preview avoids another search page');
  assert.equal(f.calls.enrich.length, 9, 'previously revealed people are not purchased again');
  assert.equal(f.calls.enrich.filter(id => initialPeople.has(id)).length, 6);
  assert.equal(new Set(f.calls.enrich).size, 9);
  assert.equal(f.calls.search.length, 3); assert.equal(f.calls.page.length, 3);
  assert.equal(second.jobs.every(job => job.result.people.filter(person => person.source_provider === 'prospeo').length === 3), true);
  assert.equal(second.jobs.every(job => !job.pending_request), true);
  for (const job of second.jobs) for (const person of job.result.people) {
    assert.equal(person.phone.ownership_verified, false);
    assert.equal(person.employment_status, 'unconfirmed');
  }
  const before = JSON.stringify(f.calls);
  assert.equal((await f.run()).skipped, 3);
  assert.equal(JSON.stringify(f.calls), before);
});

test('SerpAPI engine-specific cached results cannot leak from an empty Google page into Bing', async t => {
  const f = await fixture(t, { companies: 1 });
  f.config.allowContactReveal = false; f.config.allowPhoneReveal = false;
  f.config.searchTiers = [{ provider: 'serpapi', engine: 'google', maxQueries: 1 }, { provider: 'serpapi', engine: 'bing', maxQueries: 1 }];
  const search = f.web.search;
  f.web.search = async (query, context) => {
    if (context.engine !== 'google') return search(query, context);
    await context.beforeRequest({ kind: 'search', provider: 'serpapi', engine: context.engine, key: `${context.engine}:${query}` });
    f.calls.search.push({ query, engine: context.engine });
    return { status: 'ok', results: [] };
  };
  const first = await f.run();
  assert.deepEqual(f.calls.search.map(call => call.engine), ['google', 'bing']);
  assert.equal(first.jobs[0].result.identity.status, 'confirmed');
  assert.deepEqual(first.jobs[0].result.search_diagnostics.map(item => item.engine), ['google', 'bing']);
  assert.equal(first.jobs[0].checkpoint.tier_history[1].engine, 'bing');
  f.config.searchTiers.reverse();
  const second = await f.run();
  assert.equal(second.skipped, 0);
  assert.equal(second.jobs[0].result.identity.status, 'confirmed');
  assert.equal(f.calls.search.length, 2, 'the cached Bing result is independently reusable');
  assert.equal(f.calls.people.length, 0);
});

for (const operation of ['search', 'enrich']) {
  test(`uncertain Prospeo ${operation} is not repeated by refresh, a new source hash or a new budget scope`, async t => {
    const f = await fixture(t, { companies: 1, uncertain: operation });
    const first = await f.run();
    assert.equal(first.jobs[0].status, 'partial');
    assert.equal(first.jobs[0].pending_request.kind, operation === 'search' ? 'people_search' : 'contact_enrich');
    assert.equal(f.calls.people.length, 1);
    assert.equal(f.calls.enrich.length, operation === 'search' ? 0 : 1);
    assert.equal(first.jobs[0].result.people.some(person => person.phone || person.work_email), false);
    assert.ok(first.jobs[0].result.limitations.includes('provider_request_uncertain_requires_reconciliation'));
    f.config.refresh = true;
    f.config.prospeoApiKey = 'rotated-secret';
    const repeated = await f.run();
    assert.equal(repeated.jobs[0].status, 'partial');
    assert.equal(f.calls.people.length, 1); assert.equal(f.calls.enrich.length, operation === 'search' ? 0 : 1);
    f.config.refresh = false; f.config.budgetScope = 'different-scope';
    const changed = [{ ...f.sources[0], source_total_shipments: 999 }];
    const restarted = await f.run(changed);
    assert.notEqual(restarted.jobs[0].id, first.jobs[0].id);
    assert.equal(restarted.jobs[0].status, 'partial'); assert.ok(restarted.jobs[0].pending_request);
    assert.equal(f.calls.people.length, 1, 'uncertain charged search cannot be hidden by a new job');
    assert.equal(f.calls.enrich.length, operation === 'search' ? 0 : 1, 'uncertain reveal cannot be purchased again');
    assert.equal(restarted.jobs[0].result.people.some(person => person.phone || person.work_email), false);
  });
}

test('a documented no-mobile match keeps only unverified previews and creates no phone or mailbox facts', async t => {
  const f = await fixture(t, { companies: 1, noMobile: true });
  const result = await f.run(); const job = result.jobs[0];
  assert.equal(job.result.identity.status, 'confirmed');
  assert.equal(job.result.provider_status.contact_enrich, 'no_match');
  assert.equal(job.pending_request, undefined);
  assert.equal(job.result.people.length, 2);
  assert.equal(job.result.people.every(person => !person.phone && !person.work_email && person.status === 'provider_reported_unverified'), true);
  assert.equal(job.result.channels.phones.length, 0);
  assert.equal(job.result.coverage.procurement_contact_verified, false);
});

test('insufficient real provider balance stops as partial and does not turn into a periodic paid retry', async t => {
  const f = await fixture(t, { companies: 1, contactBalance: 9 });
  const first = await f.run(); const job = first.jobs[0];
  assert.equal(job.status, 'partial'); assert.equal(job.error, 'PROVIDER_BALANCE_INSUFFICIENT');
  assert.equal(job.resume_requires_configuration, true);
  assert.equal(job.pending_request, undefined); assert.equal(job.next_attempt_at, undefined);
  assert.equal(f.calls.people.length, 1); assert.equal(f.calls.enrich.length, 0);
  const before = JSON.stringify(f.calls);
  f.advance(8 * 86400000);
  const repeated = await f.run();
  assert.equal(repeated.skipped, 1); assert.equal(JSON.stringify(f.calls), before);
});

test('refresh blocked by the existing credit cap retains the previous successful contact evidence', async t => {
  const f = await fixture(t, { companies: 1 });
  const first = await f.run();
  const previousPeople = first.jobs[0].result.people;
  assert.equal(previousPeople.length, 2);
  f.config.pilotCreditLimit = 21;
  f.config.refresh = true;
  for (let attempt = 0; attempt < 2; attempt++) {
    const refreshed = await f.run();
    assert.equal(refreshed.jobs[0].error, 'PILOT_BUDGET_EXHAUSTED');
    assert.deepEqual(refreshed.jobs[0].previous_result.result.people, previousPeople);
    assert.equal(f.calls.enrich.length, 2);
  }
});

test('STOPPED before the second phone request resumes with unique people and reuses the first paid result', async t => {
  const abort = new AbortController(); let stoppedOnce = false;
  const f = await fixture(t, { companies: 1, onWait: calls => {
    if (calls.enrich.length === 1 && !stoppedOnce) { stoppedOnce = true; abort.abort(); }
  } });
  await assert.rejects(f.run(f.sources, { signal: abort.signal }), { code: 'STOPPED' });
  const saved = (await f.store.listJobs())[0];
  assert.equal(saved.status, 'queued'); assert.equal(saved.stage, 'discover_people');
  assert.equal(saved.pending_request, undefined);
  assert.equal(saved.result.people.length, 1);
  assert.equal(f.calls.enrich.length, 1); assert.equal(f.calls.people.length, 1);
  const result = await f.run(); const job = result.jobs[0];
  assert.equal(job.status, 'completed');
  assert.equal(job.result.people.length, 2);
  assert.equal(new Set(job.result.people.map(person => `${person.source_provider}:${person.provider_id}`)).size, 2);
  assert.equal(f.calls.enrich.length, 2, 'the completed first reveal is read from cache');
  assert.equal(new Set(f.calls.enrich).size, 2);
  assert.equal(f.calls.people.length, 1, 'the original search page is reused');
  assert.equal(job.usage.prospeo_credit_reservations, 21, 'only one search and two distinct reveals reserve credits');
});
