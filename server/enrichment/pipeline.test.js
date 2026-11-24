const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { runBatch } = require('./pipeline');
const { createStore } = require('./store');
const { loadConfig } = require('./config');
const { normalizeSource, sourceHash } = require('./source');

const source = normalizeSource({ id: '1', company_raw: 'Acme Glass Hardware Ltd', address_raw: '123 Sample Road Austin Texas 78701 United States', source_country: 'usa' });
const home = '<title>Acme Glass Hardware</title><body><h1>Acme Glass Hardware Ltd</h1><p>123 Sample Road Austin Texas 78701 United States</p><a href="/contact">Contact</a><p>Glass and shower hardware manufacturer</p></body>';
const contact = '<title>Acme Contact</title><body><h1>Acme Glass Hardware Ltd</h1><p>123 Sample Road Austin Texas 78701 United States</p><article><h2>Jane Smith</h2><p>Purchasing Manager</p><a href="mailto:jane@acme.example">Email</a><a href="tel:+15125550123">Phone</a></article><a href="https://www.linkedin.com/company/acme">LinkedIn</a></body>';
function adapters(counter, options = {}) {
  return {
    web: {
      async search(query, ctx) { counter.search++; await ctx.beforeRequest({ kind: 'search', key: query }); return { status: 'ok', results: [{ url: 'https://acme.example/', title: 'Acme Glass Hardware official', snippet: source.address_raw }] }; },
      async fetchPage(url, ctx) { counter.page++; await ctx.beforeRequest({ kind: 'page', key: url }); return { url, final_url: url, access_status: 'ok', method: 'http', status: 200, html: url.includes('contact') ? contact : home }; },
    },
    contacts: {
      async searchPeople() { return { status: 'not_configured', people: [] }; },
      async enrichPerson() { if (options.failPaid) throw new Error('Uncertain timeout'); return { status: 'not_configured' }; },
      async verifyEmail() { return { status: 'not_configured' }; },
    },
  };
}
async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lead-pipeline-'));
  const config = loadConfig({ stateDir: dir, browserEnabled: false, contactProvider: 'apollo', searchProvider: 'brave' }, {});
  const store = createStore({ mode: 'file', stateDir: dir });
  await store.init(); t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  return { config, store };
}
test('pipeline discovers from raw source, extracts named contacts and persists without agent', async t => {
  const base = await setup(t); const count = { search: 0, page: 0 }; const injected = adapters(count);
  const result = await runBatch({ ...base, ...injected, sources: [source] });
  const job = result.jobs[0];
  assert.equal(job.result.identity.status, 'confirmed');
  assert.equal(job.result.website, 'https://acme.example/');
  assert.ok(job.result.channels.emails.some(e => e.value === 'jane@acme.example'));
  assert.ok(job.result.people.some(p => p.name === 'Jane Smith' && p.email === 'jane@acme.example'));
  assert.equal(job.result.coverage.procurement_contact_verified, false);
  assert.equal(job.result.provider_status.people_search, 'not_configured');
  assert.ok(count.search > 0); assert.equal(job.status, 'completed');
  const before = { ...count };
  const repeated = await runBatch({ ...base, ...injected, sources: [source] });
  assert.equal(repeated.skipped, 1); assert.deepEqual(count, before);
});
test('fixed inputs can resume after stage crash using durable caches', async t => {
  const base = await setup(t); const count = { search: 0, page: 0 }; const injected = adapters(count);
  const id = `${source.id}:${sourceHash(source)}:${base.config.policyVersion}`;
  await base.store.acquire('seed');
  await base.store.putJob({ id, source_hash: sourceHash(source), policy_version: base.config.policyVersion, source, stage: 'resolve_company', status: 'running', usage: {}, checkpoint: { candidates: [{ url: 'https://acme.example/' }], domain_index: 0, pages: [], fetched_urls: [] }, result: { identity: { status: 'unresolved' }, website: null, channels: { emails: [], phones: [], socials: [] }, people: [], limitations: [], evidence: [], provider_status: {} } });
  await base.store.release('seed');
  const result = await runBatch({ ...base, ...injected, sources: [source] });
  assert.equal(count.search, 0); assert.equal(result.jobs[0].status, 'completed');
});
test('budget denial persists deferred state and sends no excess request', async t => {
  const base = await setup(t); const count = { search: 0, page: 0 };
  base.config.dailySearchLimit = 1;
  const injected = adapters(count);
  injected.web.search = async (query, ctx) => { await ctx.beforeRequest({ kind: 'search', key: query }); count.search++; return { status: 'ok', results: [] }; };
  const result = await runBatch({ ...base, ...injected, sources: [source] });
  const job = result.jobs[0];
  assert.equal(job.status, 'budget_wait');
  assert.equal(job.usage.search, 1); assert.equal(job.error, 'BUDGET_EXCEEDED');
  assert.equal(count.page, 0);
});
test('unconfigured search produces explicit unresolved result', async t => {
  const base = await setup(t);
  const web = { search: async () => ({ status: 'not_configured', results: [] }), fetchPage: async () => { throw new Error('must not fetch'); } };
  const contacts = { searchPeople: async () => { throw new Error('must not query'); } };
  const result = await runBatch({ ...base, sources: [source], web, contacts });
  assert.equal(result.jobs[0].status, 'unresolved');
  assert.ok(result.jobs[0].result.limitations.includes('search_not_configured'));
});
test('uncertain paid intent is not repeated on restart', async t => {
  const base = await setup(t); const id = `${source.id}:${sourceHash(source)}:${base.config.policyVersion}`;
  await base.store.acquire('seed');
  await base.store.putJob({ id, source, status: 'running', stage: 'discover_people', pending_request: { kind: 'contact_enrich', key: 'intent' }, result: { limitations: [] } });
  await base.store.release('seed');
  let calls = 0;
  const result = await runBatch({ ...base, sources: [source], web: {}, contacts: { enrichPerson: async () => { calls++; } } });
  assert.equal(calls, 0); assert.equal(result.jobs[0].status, 'partial');
  assert.ok(result.jobs[0].result.limitations.includes('provider_request_uncertain_requires_reconciliation'));
  base.config.refresh = true;
  await runBatch({ ...base, sources: [source], web: {}, contacts: { enrichPerson: async () => { calls++; } } });
  assert.equal(calls, 0);
});

test('company budget exhaustion is partial rather than an endless daily retry', async t => {
  const base = await setup(t); base.config.maxPages = 1;
  const injected = adapters({ search: 0, page: 0 });
  injected.web.search = async (query, ctx) => { await ctx.beforeRequest({ kind: 'search', key: query }); return { status: 'ok', results: ['acme.example', 'another.example'].map(host => ({ url: `https://${host}/`, title: 'Acme Glass Hardware official', snippet: source.address_raw })) }; };
  const result = await runBatch({ ...base, ...injected, sources: [source] });
  assert.equal(result.jobs[0].status, 'partial');
  assert.equal(result.jobs[0].error, 'COMPANY_BUDGET_EXCEEDED');
  assert.equal(result.jobs[0].usage.page, 1);
  assert.equal(result.jobs[0].next_attempt_at, undefined);
});

test('expired terminal jobs become eligible for refresh without a manual flag', async t => {
  const base = await setup(t); const count = { search: 0, page: 0 }; const injected = adapters(count);
  const first = await runBatch({ ...base, ...injected, sources: [source] });
  const job = first.jobs[0];
  await base.store.acquire('age'); job.refresh_after = '2000-01-01T00:00:00Z'; await base.store.putJob(job); await base.store.release('age');
  const second = await runBatch({ ...base, ...injected, sources: [source] });
  assert.equal(second.skipped, 0); assert.equal(second.jobs[0].status, 'completed');
});

test('incompatible persisted stage is rejected explicitly', async t => {
  const base = await setup(t); const id = `${source.id}:${sourceHash(source)}:${base.config.policyVersion}`;
  await base.store.acquire('seed'); await base.store.putJob({ id, stage: 'not-a-stage', status: 'running' }); await base.store.release('seed');
  await assert.rejects(runBatch({ ...base, sources: [source], web: {}, contacts: {} }), { code: 'STORE_INVALID_JOB' });
});

test('network-uncertain paid response is held, and refresh does not purchase again', async t => {
  const base = await setup(t); base.config.allowPaidEnrichment = true;
  const injected = adapters({ search: 0, page: 0 }); let unlocks = 0;
  injected.contacts.searchPeople = async (_input, ctx) => { await ctx.beforeRequest({ kind: 'people_search', key: 'person' }); return { status: 'ok', people: [{ provider_id: 'p1', name: 'Jane Smith' }] }; };
  injected.contacts.enrichPerson = async (_person, ctx) => { await ctx.beforeRequest({ kind: 'contact_enrich', key: 'unlock' }); unlocks++; return { status: 'restricted', error: { code: 'PROVIDER_NETWORK_ERROR' } }; };
  const first = await runBatch({ ...base, ...injected, sources: [source] });
  assert.equal(first.jobs[0].status, 'partial'); assert.ok(first.jobs[0].pending_request);
  base.config.refresh = true;
  await runBatch({ ...base, ...injected, sources: [source] }); assert.equal(unlocks, 1);
});

test('denied paid reservation creates no uncertain purchase intent', async t => {
  const base = await setup(t); base.config.allowPaidEnrichment = true; base.config.dailyContactLimit = 0;
  const injected = adapters({ search: 0, page: 0 }); let unlocks = 0;
  injected.contacts.searchPeople = async () => ({ status: 'ok', people: [{ provider_id: 'p1' }] });
  injected.contacts.enrichPerson = async (_person, ctx) => { await ctx.beforeRequest({ kind: 'contact_enrich', key: 'unlock' }); unlocks++; return { status: 'ok' }; };
  const result = await runBatch({ ...base, ...injected, sources: [source] });
  assert.equal(result.jobs[0].status, 'budget_wait'); assert.equal(unlocks, 0); assert.equal(result.jobs[0].pending_request, undefined);
});

test('paid cancellation preserves intent and cannot repeat purchase on continuation', async t => {
  const base = await setup(t); base.config.allowPaidEnrichment = true;
  const abort = new AbortController(); const injected = adapters({ search: 0, page: 0 }); let unlocks = 0;
  injected.contacts.searchPeople = async () => ({ status: 'ok', people: [{ provider_id: 'p1' }] });
  injected.contacts.enrichPerson = async (_person, ctx) => { await ctx.beforeRequest({ kind: 'contact_enrich', key: 'unlock' }); unlocks++; abort.abort(); return { status: 'restricted', error: { code: 'REQUEST_ABORTED' } }; };
  await assert.rejects(runBatch({ ...base, ...injected, sources: [source], signal: abort.signal }), { code: 'STOPPED' });
  const resumed = await runBatch({ ...base, ...injected, sources: [source] });
  assert.equal(unlocks, 1); assert.equal(resumed.jobs[0].status, 'partial'); assert.ok(resumed.jobs[0].pending_request);
});

test('explicit refresh consumes a new daily reservation rather than reusing a previous generation', async t => {
  const base = await setup(t); base.config.dailySearchLimit = 1; base.config.maxSearches = 1; let network = 0;
  const web = { search: async (query, ctx) => { await ctx.beforeRequest({ kind: 'search', key: query }); network++; return { status: 'ok', results: [] }; } };
  const first = await runBatch({ ...base, sources: [source], web, contacts: {} });
  base.config.refresh = true;
  const second = await runBatch({ ...base, sources: [source], web, contacts: {} });
  assert.equal(network, 1); assert.equal(second.jobs[0].status, 'budget_wait');
  assert.notEqual(first.jobs[0].run_generation, second.jobs[0].run_generation);
});

function linkedSite(onFetch = () => {}) {
  const pages = {
    'https://acme.example/': home,
    'https://acme.example/contact': '<body><a href="/purchasing/team">Purchasing team</a><a href="https://unrelated.example/contact">Partner contact</a></body>',
    'https://acme.example/purchasing/team': contact + '<a href="/purchasing/deeper">More contacts</a>',
    'https://acme.example/purchasing/deeper': '<body><a href="mailto:too-deep@acme.example">Email</a></body>',
  };
  const requests = [];
  const injected = adapters({ search: 0, page: 0 });
  injected.web.fetchPage = async (url, ctx) => {
    await ctx.beforeRequest({ kind: 'page', key: url });
    requests.push(url); await onFetch(url, ctx);
    assert.ok(pages[url], `Unexpected request: ${url}`);
    return { url, final_url: url, access_status: 'ok', method: 'http', status: 200, html: pages[url] };
  };
  return { ...injected, requests };
}

test('bounded contact queue reaches a second-level purchasing card and excludes external channels', async t => {
  const base = await setup(t); const injected = linkedSite();
  const result = await runBatch({ ...base, ...injected, sources: [source] });
  const job = result.jobs[0];
  assert.equal(job.status, 'completed');
  assert.deepEqual(injected.requests, ['https://acme.example/', 'https://acme.example/contact', 'https://acme.example/purchasing/team']);
  assert.ok(job.result.people.some(person => person.name === 'Jane Smith' && person.email === 'jane@acme.example'));
  assert.equal(job.result.channels.emails.some(email => email.value === 'too-deep@acme.example'), false);
  assert.deepEqual(job.checkpoint.site_external_candidates, ['https://unrelated.example/contact']);
  assert.equal(job.checkpoint.site_queue.every(item => item.depth <= 2), true);
  assert.equal(job.checkpoint.site_queue_index, job.checkpoint.site_queue.length);
});

test('contact queue respects the shared page budget before issuing the next page request', async t => {
  const base = await setup(t); base.config.maxPages = 2; const injected = linkedSite();
  const result = await runBatch({ ...base, ...injected, sources: [source] });
  const job = result.jobs[0];
  assert.deepEqual(injected.requests, ['https://acme.example/', 'https://acme.example/contact']);
  assert.equal(job.usage.page, 2); assert.equal(job.usage.render || 0, 0);
  assert.ok(job.result.limitations.includes('page_budget_reached'));
  assert.ok(job.checkpoint.site_queue_index < job.checkpoint.site_queue.length);
  assert.equal(job.result.people.length, 0);
});

test('contact queue resumes after cancellation without repeating completed page requests', async t => {
  const base = await setup(t); const abort = new AbortController(); let cancelled = false;
  const injected = linkedSite(url => { if (url.endsWith('/contact') && !cancelled) { cancelled = true; abort.abort(); } });
  await assert.rejects(runBatch({ ...base, ...injected, sources: [source], signal: abort.signal }), { code: 'STOPPED' });
  const id = `${source.id}:${sourceHash(source)}:${base.config.policyVersion}`;
  const saved = await base.store.getJob(id);
  assert.equal(saved.stage, 'extract_site'); assert.equal(saved.status, 'queued');
  assert.equal(saved.checkpoint.site_queue_index, 1);
  assert.equal(saved.checkpoint.site_queue[1].depth, 2);
  const result = await runBatch({ ...base, ...injected, sources: [source] });
  assert.equal(result.jobs[0].status, 'completed');
  assert.deepEqual(injected.requests, ['https://acme.example/', 'https://acme.example/contact', 'https://acme.example/purchasing/team']);
});

test('following contact pages does not confirm a same-name company at a different address', async t => {
  const base = await setup(t); const injected = linkedSite();
  const fetch = injected.web.fetchPage;
  injected.web.fetchPage = async (url, ctx) => ({ ...await fetch(url, ctx), html: (url.endsWith('/') ? home : contact).replaceAll(source.address_raw, '999 Other Street Sydney Australia') });
  injected.contacts.searchPeople = async () => { throw new Error('must not enrich an unconfirmed company'); };
  const result = await runBatch({ ...base, ...injected, sources: [source] });
  assert.equal(result.jobs[0].result.identity.status, 'candidate');
  assert.equal(result.jobs[0].status, 'partial');
  assert.equal(result.jobs[0].result.provider_status.people_search, 'identity_not_confirmed');
  assert.ok(result.jobs[0].result.channels.emails.length > 0);
  assert.equal(result.jobs[0].result.channels.emails.every(email => email.company_attribution === 'candidate_company'), true);
});

test('search tiers fall through directory-only and irrelevant results with provider-specific caches', async t => {
  const base = await setup(t);
  base.config.searchTiers = [{ provider: 'google-html', maxQueries: 2 }, { provider: 'duckduckgo-html', maxQueries: 1 }, { provider: 'bing-rss', maxQueries: 1 }];
  const injected = adapters({ search: 0, page: 0 }); const providers = [];
  injected.web.search = async (query, ctx) => {
    await ctx.beforeRequest({ kind: 'search', key: `${ctx.provider}:${query}` }); providers.push(ctx.provider);
    if (ctx.provider === 'google-html') return { status: 'ok', results: [{ url: 'https://www.linkedin.com/company/acme', title: source.company_raw, snippet: source.address_raw }] };
    if (ctx.provider === 'duckduckgo-html') return { status: 'restricted', error: 'SEARCH_IRRELEVANT_RESULTS', results: [] };
    return { status: 'ok', results: [{ url: 'https://acme.example/', title: source.company_raw, snippet: source.address_raw }] };
  };
  const result = await runBatch({ ...base, ...injected, sources: [source] }); const job = result.jobs[0];
  assert.deepEqual(providers, ['google-html', 'google-html', 'duckduckgo-html', 'bing-rss']);
  assert.equal(job.status, 'completed'); assert.equal(job.usage.search, 4);
  assert.equal(job.checkpoint.tier_index, 2);
  assert.equal(job.checkpoint.tier_history[0].fallback_reason, 'no_usable_candidates');
  assert.equal(job.checkpoint.tier_history[1].fallback_reason, 'search_restricted');
  assert.equal(job.checkpoint.tier_history[2].status, 'confirmed');
  assert.deepEqual(job.result.search_diagnostics.map(item => item.provider), providers);
});

test('an unconfirmed first-tier website advances to the next tier without relaxing identity checks', async t => {
  const base = await setup(t);
  base.config.searchTiers = [{ provider: 'google-html', maxQueries: 1 }, { provider: 'duckduckgo-html', maxQueries: 1 }, { provider: 'bing-rss', maxQueries: 1 }];
  const injected = adapters({ search: 0, page: 0 }); const providers = [];
  injected.web.search = async (query, ctx) => {
    await ctx.beforeRequest({ kind: 'search', key: `${ctx.provider}:${query}` }); providers.push(ctx.provider);
    return { status: 'ok', results: [{ url: ctx.provider === 'google-html' ? 'https://other.example/' : 'https://acme.example/', title: source.company_raw, snippet: source.address_raw }] };
  };
  const fetch = injected.web.fetchPage;
  injected.web.fetchPage = async (url, ctx) => url.includes('other.example') ? (await ctx.beforeRequest({ kind: 'page', key: url }), { url, access_status: 'ok', html: home.replaceAll(source.address_raw, '999 Other Street Sydney Australia') }) : fetch(url, ctx);
  const result = await runBatch({ ...base, ...injected, sources: [source] }); const job = result.jobs[0];
  assert.deepEqual(providers, ['google-html', 'duckduckgo-html']);
  assert.equal(job.result.website, 'https://acme.example/');
  assert.equal(job.result.identity.status, 'confirmed');
  assert.equal(job.checkpoint.tier_history[0].fallback_reason, 'identity_not_confirmed');
  assert.equal(job.checkpoint.tier_history[1].status, 'confirmed');
});

test('search tier checkpoint resumes the current provider after cancellation', async t => {
  const base = await setup(t); const abort = new AbortController(); let cancelled = false;
  base.config.searchTiers = [{ provider: 'google-html', maxQueries: 1 }, { provider: 'duckduckgo-html', maxQueries: 1 }, { provider: 'bing-rss', maxQueries: 1 }];
  const injected = adapters({ search: 0, page: 0 }); const providers = [];
  injected.web.search = async (query, ctx) => {
    await ctx.beforeRequest({ kind: 'search', key: `${ctx.provider}:${query}` }); providers.push(ctx.provider);
    if (ctx.provider === 'google-html') return { status: 'not_configured', results: [] };
    if (!cancelled) { cancelled = true; abort.abort(); throw Object.assign(new Error('cancelled'), { code: 'STOPPED' }); }
    return { status: 'ok', results: [{ url: 'https://acme.example/', title: source.company_raw, snippet: source.address_raw }] };
  };
  await assert.rejects(runBatch({ ...base, ...injected, sources: [source], signal: abort.signal }), { code: 'STOPPED' });
  const id = `${source.id}:${sourceHash(source)}:${base.config.policyVersion}`; const saved = await base.store.getJob(id);
  assert.equal(saved.checkpoint.tier_index, 1); assert.equal(saved.checkpoint.query_index, 0);
  const result = await runBatch({ ...base, ...injected, sources: [source] });
  assert.equal(result.jobs[0].status, 'completed');
  assert.deepEqual(providers, ['google-html', 'duckduckgo-html', 'duckduckgo-html']);
});

for (const outcome of ['candidate', 'restricted']) {
  test(`resume honors a durable ${outcome} search decision without another query in that tier`, async t => {
    const base = await setup(t); const abort = new AbortController(); let cancelled = false;
    base.config.searchTiers = [{ provider: 'google-html', maxQueries: 3 }, { provider: 'duckduckgo-html', maxQueries: 1 }];
    const injected = adapters({ search: 0, page: 0 }); const providers = [];
    injected.web.search = async (query, ctx) => {
      await ctx.beforeRequest({ kind: 'search', key: `${ctx.provider}:${query}` }); providers.push(ctx.provider);
      if (!cancelled) { cancelled = true; abort.abort(); }
      if (outcome === 'restricted' && ctx.provider === 'google-html') return { status: 'restricted', results: [] };
      return { status: 'ok', results: [{ url: 'https://acme.example/', title: source.company_raw, snippet: source.address_raw }] };
    };
    await assert.rejects(runBatch({ ...base, ...injected, sources: [source], signal: abort.signal }), { code: 'STOPPED' });
    const result = await runBatch({ ...base, ...injected, sources: [source] });
    assert.equal(result.jobs[0].status, 'completed');
    assert.deepEqual(providers, outcome === 'candidate' ? ['google-html'] : ['google-html', 'duckduckgo-html']);
  });
}

test('company search budget denial is not converted into provider fallback', async t => {
  const base = await setup(t); base.config.maxSearches = 1;
  base.config.searchTiers = [{ provider: 'google-html', maxQueries: 1 }, { provider: 'duckduckgo-html', maxQueries: 1 }, { provider: 'bing-rss', maxQueries: 1 }];
  const providers = [];
  const web = { search: async (query, ctx) => { await ctx.beforeRequest({ kind: 'search', key: query }); providers.push(ctx.provider); return { status: 'ok', results: [] }; } };
  const result = await runBatch({ ...base, sources: [source], web, contacts: {} });
  assert.deepEqual(providers, ['google-html']);
  assert.equal(result.jobs[0].usage.search, 1);
  assert.equal(result.jobs[0].status, 'partial');
  assert.equal(result.jobs[0].error, 'COMPANY_BUDGET_EXCEEDED');
  assert.equal(result.jobs[0].checkpoint.tier_index, 1);
  assert.equal(result.jobs[0].checkpoint.tier_history.length, 2);
  assert.deepEqual(result.jobs[0].result.search_diagnostics.map(item => item.provider), ['google-html']);
});

test('changing search tier policy invalidates a fresh terminal execution profile', async t => {
  const base = await setup(t); base.config.searchTiers = [{ provider: 'google-html', maxQueries: 1 }];
  const injected = adapters({ search: 0, page: 0 });
  const first = await runBatch({ ...base, ...injected, sources: [source] });
  base.config.searchTiers = [{ provider: 'google-html', maxQueries: 2 }];
  const second = await runBatch({ ...base, ...injected, sources: [source] });
  assert.equal(second.skipped, 0);
  assert.notEqual(first.jobs[0].execution_profile, second.jobs[0].execution_profile);
});
