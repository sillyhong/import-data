'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createProspeoProvider } = require('./prospeo');
const { createContactProvider } = require('./providers');

function row(id, title = 'Procurement Manager', overrides = {}) {
  return { person: { person_id: id, full_name: `Jane ${id}`, current_job_title: title,
    linkedin_url: `https://www.linkedin.com/in/jane-${id}`, mobile: { status: 'VERIFIED', revealed: false, mobile: '+1 555-***-****' },
    email: { status: 'VERIFIED', revealed: false, email: 'j***@example.com' }, ...overrides },
  company: { name: 'Example', domain: 'example.com', website: 'https://www.example.com/' } };
}
function fixture(response, overrides = {}) {
  const calls = [], hooks = [], logs = [], order = [];
  const provider = createProspeoProvider({ prospeoApiKey: 'secret-prospeo', allowContactReveal: true, allowPhoneReveal: true, ...overrides }, {
    httpClient: { request: async options => { order.push('request'); calls.push(options); return typeof response === 'function' ? response(options) : response; } },
    logger: entry => logs.push(entry),
  });
  const context = { beforeRequest: async metadata => { order.push('reserve'); hooks.push(metadata); } };
  return { provider, context, calls, hooks, logs, order };
}
const selected = { provider_id: 'p1', source_provider: 'prospeo', organization: { domain: 'example.com' } };
function enriched(overrides = {}) {
  const result = row('p1');
  result.person = { ...result.person, mobile: { status: 'VERIFIED', revealed: true, mobile: '+12125550185' },
    email: { status: 'VERIFIED', revealed: true, email: 'jane@example.com' }, ...overrides };
  return { status: 200, data: { error: false, free_enrichment: false, ...result } };
}

test('default factory selects Prospeo without falling back to Apollo credentials', async () => {
  let requests = 0;
  const provider = createContactProvider({ apolloApiKey: 'legacy-key', allowPaidEnrichment: true }, { httpClient: { request: async () => { requests++; } } });
  const found = await provider.searchPeople({ domain: 'example.com' });
  assert.equal(found.error.code, 'PROSPEO_KEY_MISSING');
  assert.equal(requests, 0);
  await provider.close();
});

test('Prospeo factory retains the separately enabled Hunter verifier', async () => {
  const calls = [];
  const provider = createContactProvider({ hunterApiKey: 'secret-hunter', allowEmailVerification: true }, {
    httpClient: { request: async options => { calls.push(options); return { status: 200, data: { data: { email: 'jane@example.com', status: 'valid' } } }; } },
  });
  const result = await provider.verifyEmail('jane@example.com');
  assert.equal(result.verification.verified, true);
  assert.equal(calls[0].url, 'https://api.hunter.io/v2/email-verifier');
  assert.equal(calls[0].headers['X-API-KEY'], 'secret-hunter');
  await provider.close();
});

test('credit-consuming search and mobile reveal are explicitly gated before reservation or network', async () => {
  const f = fixture({ status: 200, data: {} }, { allowContactReveal: false });
  assert.equal((await f.provider.searchPeople({ domain: 'example.com' }, f.context)).error.code, 'CONTACT_REVEAL_DISABLED');
  assert.equal((await f.provider.enrichPerson(selected, f.context)).error.code, 'CONTACT_REVEAL_DISABLED');
  const phoneOff = fixture({ status: 200, data: {} }, { allowPhoneReveal: false });
  assert.equal((await phoneOff.provider.enrichPerson(selected, phoneOff.context)).error.code, 'PHONE_REVEAL_DISABLED');
  assert.deepEqual(f.calls, []); assert.deepEqual(f.hooks, []);
  assert.deepEqual(phoneOff.calls, []); assert.deepEqual(phoneOff.hooks, []);
});

test('account preflight uses the free endpoint and returns only known plan, balance and renewal fields', async () => {
  const f = fixture({ status: 200, data: { error: false, response: { current_plan: 'FREE', remaining_credits: 100,
    used_credits: 0, current_team_members: 1, next_quota_renewal_days: 25,
    next_quota_renewal_date: '2026-11-25 20:52:28+00:00', api_key: 'secret-prospeo', email: 'private@example.com' } } }, { allowContactReveal: false });
  const result = await f.provider.readAccount(f.context);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.account, { current_plan: 'FREE', remaining_credits: 100, used_credits: 0, current_team_members: 1,
    next_quota_renewal_days: 25, next_quota_renewal_date: '2026-11-25 20:52:28+00:00' });
  assert.equal(f.calls[0].method, 'GET');
  assert.equal(f.calls[0].url, 'https://api.prospeo.io/account-information');
  assert.equal(f.calls[0].data, undefined);
  assert.equal(f.hooks[0].kind, 'account_check'); assert.equal(f.hooks[0].creditCost, 0);
  assert.deepEqual(f.order, ['reserve', 'request']);
  assert.doesNotMatch(JSON.stringify([result, f.logs, f.hooks]), /secret-prospeo|private@example/);
  for (const response of [{ current_plan: 'FREE' }, { current_plan: 'FREE', remaining_credits: '100' }, { current_plan: 'surprise', remaining_credits: 100 }]) {
    const invalid = fixture({ status: 200, data: { error: false, response } });
    assert.equal((await invalid.provider.readAccount()).error.code, 'PROVIDER_ACCOUNT_RESPONSE_INVALID');
  }
});

test('one domain-and-role search page selects procurement before sales and keeps previews masked', async () => {
  const wrongCompany = row('wrong'); wrongCompany.company.domain = 'unrelated.test'; wrongCompany.company.website = 'https://unrelated.test';
  const unknownCompany = { person: row('unknown').person, company: null };
  const f = fixture({ status: 200, data: { error: false, free: false, results: [
    row('sales', 'Sales Manager'), wrongCompany, row('buyer', 'Buyer'), row('supply', 'Supply Chain Manager'), row('buyer', 'Sales Manager'), unknownCompany, row('engineer', 'Software Engineer'),
  ] } });
  const result = await f.provider.searchPeople({ domain: 'https://www.example.com/contact', limit: 2 }, f.context);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].data.filters.company, { websites: { include: ['example.com'] } });
  assert.equal(f.calls[0].data.page, 1);
  assert.equal(f.calls[0].data.filters.person_job_title.match_mode, 'CONTAINS');
  assert.ok(f.calls[0].data.filters.person_job_title.include.includes('procurement'));
  assert.deepEqual(result.people.map(person => person.provider_id), ['buyer', 'supply']);
  assert.equal(result.people[0].title, 'Buyer', 'a later sales record cannot overwrite the same person\'s procurement role');
  assert.equal(result.people[0].name, 'Jane buyer');
  assert.equal(result.people[0].linkedin_url, 'https://www.linkedin.com/in/jane-buyer');
  assert.equal(result.people[0].employment_status, 'unconfirmed');
  assert.equal(result.people[0].status, 'provider_reported_unverified');
  assert.equal(result.people[0].phone, undefined); assert.equal(result.people[0].work_email, undefined);
  assert.deepEqual(f.order, ['reserve', 'request']);
  assert.deepEqual({ kind: f.hooks[0].kind, provider: f.hooks[0].provider, creditCost: f.hooks[0].creditCost }, { kind: 'people_search', provider: 'prospeo', creditCost: 1 });
  assert.match(f.hooks[0].key, /^prospeo:search:[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify([result, f.logs, f.hooks]), /secret-prospeo|555-\*|j\*\*\*/);
});

test('search never paginates automatically, caps selected people at three and inspects only the first 25', async () => {
  const rows = Array.from({ length: 25 }, (_, index) => row(`s${index}`, 'Sales Director'));
  rows.push(row('late-buyer', 'Purchasing Manager'));
  const f = fixture({ status: 200, data: { error: false, results: rows, pagination: { total_page: 100 } } });
  const result = await f.provider.searchPeople({ domain: 'example.com', limit: 50 });
  assert.equal(f.calls.length, 1); assert.equal(result.people.length, 3);
  assert.equal(result.people.some(person => person.provider_id === 'late-buyer'), false);
});

test('subdomain searches use the registrable domain and exact provider aliases retain their corporate email', async () => {
  const candidate = row('p1');
  candidate.company = { domain: 'parent.co.uk', website: 'https://parent.co.uk', other_websites: ['https://brand.co.uk'] };
  const f = fixture({ status: 200, data: { error: false, results: [candidate] } });
  const search = await f.provider.searchPeople({ domain: 'https://shop.brand.co.uk/contact' });
  assert.deepEqual(f.calls[0].data.filters.company.websites.include, ['brand.co.uk']);
  assert.equal(search.people.length, 1);
  assert.equal(search.people[0].company_match, 'provider_alias_matched');
  assert.equal(search.people[0].organization.primary_domain, 'parent.co.uk');
  candidate.person.mobile = { status: 'VERIFIED', revealed: true, mobile: '+442079460018' };
  candidate.person.email = { status: 'VERIFIED', revealed: true, email: 'jane@parent.co.uk' };
  const reveal = fixture({ status: 200, data: { error: false, ...candidate } });
  const found = await reveal.provider.enrichPerson(search.people[0]);
  assert.equal(found.person.work_email, 'jane@parent.co.uk');
  assert.equal(found.person.employment_status, 'unconfirmed');
  candidate.company.other_websites = ['unrelated.co.uk'];
  assert.equal((await f.provider.searchPeople({ domain: 'brand.co.uk' })).people.length, 0);
});

test('mobile reveal reserves ten credits and sends only the selected provider ID with strict mobile option', async () => {
  const f = fixture(enriched());
  const result = await f.provider.enrichPerson(selected, f.context);
  assert.deepEqual(f.calls[0].data, { only_verified_mobile: true, data: { person_id: 'p1' } });
  assert.equal(f.calls[0].headers['X-KEY'], 'secret-prospeo');
  assert.equal(f.calls[0].maxRedirects, 0);
  assert.deepEqual({ kind: f.hooks[0].kind, provider: f.hooks[0].provider, creditCost: f.hooks[0].creditCost }, { kind: 'contact_enrich', provider: 'prospeo', creditCost: 10 });
  assert.deepEqual(f.order, ['reserve', 'request']);
  assert.equal(result.person.work_email, 'jane@example.com');
  assert.equal(result.person.phone.value, '+12125550185');
  assert.equal(result.person.phone.type, 'mobile');
  assert.equal(result.person.phone.provider_verification_status, 'VERIFIED');
  assert.equal(result.person.phone.ownership_verified, false);
  assert.equal(result.person.employment_status, 'unconfirmed');
});

test('invalid, foreign-provider or unbound identifiers cannot trigger a charged reveal', async () => {
  const f = fixture(enriched());
  for (const person of [{ provider_id: 'p1' }, { ...selected, source_provider: 'apollo' }, { ...selected, provider_id: 'bad id' }, { ...selected, organization: null }]) {
    assert.equal((await f.provider.enrichPerson(person, f.context)).status, 'no_match');
  }
  assert.equal((await f.provider.searchPeople({ company: 'Example' }, f.context)).error.code, 'CONFIRMED_DOMAIN_REQUIRED');
  assert.equal(f.calls.length, 0); assert.equal(f.hooks.length, 0);
});

test('personal, masked, unverified and foreign-domain emails cannot become work email', async () => {
  for (const email of [
    { status: 'VERIFIED', revealed: true, email: 'jane@gmail.com' },
    { status: 'VERIFIED', revealed: true, email: 'jane@example.com', type: 'private' },
    { status: 'VERIFIED', revealed: true, email: 'jane@elsewhere.test' },
    { status: 'VERIFIED', revealed: false, email: 'j***@example.com' },
    { status: 'UNAVAILABLE', revealed: true, email: 'jane@example.com' },
  ]) {
    const f = fixture(enriched({ email }));
    const result = await f.provider.enrichPerson(selected);
    assert.equal(result.status, 'ok'); assert.equal(result.person.work_email, undefined);
  }
});

test('official no-result, plan, invalid-key, insufficient-credit and rate errors remain distinct without retries', async () => {
  for (const [code, expected] of [['NO_RESULTS', 'no_match'], ['NO_MATCH', 'no_match'], ['PLAN_REQUIRED', 'restricted'], ['INVALID_API_KEY', 'restricted'], ['INSUFFICIENT_CREDITS', 'restricted']]) {
    const f = fixture({ status: 400, data: { error: true, error_code: code, filter_error: 'secret-prospeo' } });
    const result = await f.provider.searchPeople({ domain: 'example.com' }, f.context);
    assert.equal(result.status, expected); assert.equal(f.calls.length, 1);
    assert.equal(result.error.code, expected === 'no_match' ? code : `PROSPEO_${code}`);
    assert.doesNotMatch(JSON.stringify([result, f.logs]), /secret-prospeo/);
  }
  const rate = fixture({ status: 429, data: { error_code: 'Rate limit exceeded' } });
  const result = await rate.provider.enrichPerson(selected);
  assert.equal(result.error.code, 'PROVIDER_RATE_LIMITED'); assert.equal(result.error.retryable, true);
  assert.equal(rate.calls.length, 1);
});

test('uncertain responses are protected, including malformed successes and mismatched person or company', async () => {
  const wrongId = enriched({ person_id: 'someone-else' });
  const wrongCompany = enriched(); wrongCompany.data.company = { domain: 'foreign.test' };
  for (const response of [
    { status: 200, data: {} }, { status: 500, data: { error: true, error_code: 'NO_MATCH' } },
    { status: 400, data: { error: true, error_code: 'INTERNAL_ERROR' } }, wrongId, wrongCompany,
    enriched({ mobile: { status: 'VERIFIED', revealed: false, mobile: '+12125550185' } }),
  ]) {
    const f = fixture(response);
    const result = await f.provider.enrichPerson(selected);
    assert.equal(result.status, 'restricted'); assert.equal(result.error.request_uncertain, true);
    assert.equal(result.person, undefined); assert.equal(f.calls.length, 1);
  }
  const pending = fixture({ status: 202, data: { request_id: 'r1' } });
  assert.equal((await pending.provider.enrichPerson(selected)).status, 'pending');
});

test('budget errors propagate before every network request; network errors never expose secret payloads', async () => {
  const f = fixture(enriched());
  const denied = { beforeRequest: async () => { throw Object.assign(new Error('denied'), { code: 'BUDGET_EXCEEDED' }); } };
  await assert.rejects(f.provider.searchPeople({ domain: 'example.com' }, denied), { code: 'BUDGET_EXCEEDED' });
  await assert.rejects(f.provider.enrichPerson(selected, denied), { code: 'BUDGET_EXCEEDED' });
  await assert.rejects(f.provider.readAccount(denied), { code: 'BUDGET_EXCEEDED' });
  assert.equal(f.calls.length, 0);
  const network = fixture(() => { throw new Error('secret-prospeo https://api.prospeo.io/?key=secret-prospeo'); });
  const result = await network.provider.searchPeople({ domain: 'example.com' }, network.context);
  assert.equal(result.error.code, 'PROVIDER_NETWORK_ERROR'); assert.equal(result.error.request_uncertain, true);
  assert.equal(network.calls.length, 1);
  assert.doesNotMatch(JSON.stringify([result, network.logs, network.hooks]), /secret-prospeo/);
});
