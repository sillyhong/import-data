'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createContactProvider } = require('./providers');

test('explicit none disables contact search and reveal without network', async () => {
  const contacts = createContactProvider({ contactProvider: 'none' }, { httpClient: { request: async () => { throw new Error('network must not run'); } } });
  assert.equal((await contacts.searchPeople({ domain: 'acme.example' })).error.code, 'CONTACT_PROVIDER_DISABLED');
  assert.equal((await contacts.enrichPerson({ provider_id: '1' })).error.code, 'CONTACT_PROVIDER_DISABLED');
  await contacts.close();
});

function fixture(response, config = {}) {
  const calls = [];
  const hooks = [];
  const logs = [];
  const httpClient = { request: async options => { calls.push(options); return typeof response === 'function' ? response(options) : response; } };
  const provider = createContactProvider({ contactProvider: 'apollo', apolloApiKey: 'secret-apollo', hunterApiKey: 'secret-hunter', ...config },
    { httpClient, logger: event => logs.push(event), now: () => '2026-10-31T00:00:00.000Z' });
  const context = { beforeRequest: async request => { hooks.push(request); assert.equal(calls.length, 0, 'reserve before network'); } };
  return { provider, calls, hooks, logs, context };
}

test('missing keys and default paid switches produce no network traffic or budget usage', async () => {
  const { provider, calls, hooks, context } = fixture({ status: 200, data: {} });
  assert.equal((await provider.enrichPerson({ provider_id: 'a' }, context)).status, 'not_configured');
  assert.equal((await provider.verifyEmail('person@example.com', context)).status, 'not_configured');
  const unconfigured = createContactProvider({}, { httpClient: { request: () => { throw new Error('must not call'); } } });
  assert.equal((await unconfigured.searchPeople({ domain: 'example.com' }, context)).status, 'not_configured');
  assert.equal((await unconfigured.enrichPerson({ provider_id: 'a' }, context)).status, 'not_configured');
  assert.equal((await unconfigured.verifyEmail('person@example.com', context)).status, 'not_configured');
  assert.equal(calls.length, 0);
  assert.equal(hooks.length, 0);
});

test('search binds confirmed domain and job titles, reserves budget, preserves incomplete names', async () => {
  const f = fixture({ status: 200, data: { people: [
    { id: 'p1', first_name: 'Jane', last_name_obfuscated: 'D**', title: 'Buyer', has_email: true },
    { id: 'p2', name: 'John Buyer', title: 'Purchasing Manager' },
  ] } });
  const result = await f.provider.searchPeople({ domain: 'https://www.example.com/contact', company: 'Example', limit: 1 }, f.context);
  assert.equal(result.status, 'ok');
  assert.equal(result.people.length, 1);
  assert.equal(result.people[0].name, 'Jane');
  assert.equal(result.people[0].name_incomplete, true);
  assert.equal(result.people[0].work_email, undefined);
  assert.equal(result.people[0].employment_status, 'unconfirmed');
  assert.deepEqual(f.calls[0].data.q_organization_domains_list, ['example.com']);
  assert.ok(f.calls[0].data.person_titles.includes('procurement manager'));
  assert.match(f.calls[0].url, /mixed_people\/api_search$/);
  assert.equal(f.hooks[0].kind, 'people_search');
  assert.match(f.hooks[0].key, /^apollo:search:[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(f.hooks), /secret|example\.com/);
});

test('company-name-only searches are refused to avoid unrelated contact matches', async () => {
  const f = fixture({ status: 200, data: { people: [] } });
  const result = await f.provider.searchPeople({ company: 'Common name' }, f.context);
  assert.equal(result.error.code, 'CONFIRMED_DOMAIN_REQUIRED');
  assert.equal(f.calls.length, 0);
});

test('HTTP 200 with no records is no_match for both Apollo operations', async () => {
  const f = fixture({ status: 200, data: { people: [], person: null } }, { allowPaidEnrichment: true });
  assert.equal((await f.provider.searchPeople({ domain: 'example.com' })).status, 'no_match');
  assert.equal((await f.provider.enrichPerson({ provider_id: 'p1' })).status, 'no_match');
  const confidence = fixture({ status: 200, data: { person: { id: 'p1', name: 'Jane' }, match_confidence: 'none' } }, { allowPaidEnrichment: true });
  assert.equal((await confidence.provider.enrichPerson({ provider_id: 'p1' })).status, 'no_match');
});

test('enrichment explicitly disables personal email, phone and waterfall unlocks', async () => {
  const f = fixture({ status: 200, data: { person: { id: 'p1', name: 'Jane Doe', email: 'jane@example.com',
    email_status: 'verified', phone_numbers: [{ sanitized_number: '+15555550100', type: 'mobile' }] }, match_confidence: 'high' } }, { allowPaidEnrichment: true });
  const result = await f.provider.enrichPerson({ provider_id: 'p1' }, f.context);
  assert.equal(result.status, 'ok');
  assert.equal(result.person.work_email, 'jane@example.com');
  assert.equal(result.person.email_verification, 'unverified');
  assert.equal(result.person.phone.type, 'unknown');
  assert.equal(result.person.phone.ownership_verified, false);
  assert.deepEqual(f.calls[0].data, { id: 'p1', reveal_personal_emails: false, reveal_phone_number: false,
    run_waterfall_email: false, run_waterfall_phone: false });
  assert.equal(f.hooks[0].kind, 'contact_enrich');
});

test('personal emails and free mailbox addresses never become work email', async () => {
  for (const raw of [
    { email: 'jane@gmail.com' },
    { email: 'jane@example.com', personal_emails: ['jane@example.com'] },
    { email: 'jane@example.com', email_type: 'personal' },
  ]) {
    const f = fixture({ status: 200, data: { person: { id: 'p1', name: 'Jane', ...raw } } }, { allowPaidEnrichment: true });
    assert.equal((await f.provider.enrichPerson({ provider_id: 'p1' })).person.work_email, undefined);
  }
});

test('denied request budget is propagated before network for every endpoint', async () => {
  const f = fixture({ status: 200, data: {} }, { allowPaidEnrichment: true, allowEmailVerification: true });
  const denied = Object.assign(new Error('stop'), { code: 'BUDGET_EXCEEDED' });
  const context = { beforeRequest: async () => { throw denied; } };
  await assert.rejects(f.provider.searchPeople({ domain: 'example.com' }, context), { code: 'BUDGET_EXCEEDED' });
  await assert.rejects(f.provider.enrichPerson({ provider_id: 'p1' }, context), { code: 'BUDGET_EXCEEDED' });
  await assert.rejects(f.provider.verifyEmail('jane@example.com', context), { code: 'BUDGET_EXCEEDED' });
  assert.equal(f.calls.length, 0);
});

test('HTTP restrictions and network errors expose safe structured errors only', async () => {
  const f = fixture({ status: 429, data: { error: 'secret-apollo' }, headers: { 'x-request-id': 'request-123' } });
  const limited = await f.provider.searchPeople({ domain: 'example.com' }, f.context);
  assert.equal(limited.status, 'restricted');
  assert.equal(limited.error.retryable, true);
  assert.equal(limited.request_id, 'request-123');
  const network = fixture(() => { throw new Error('secret-apollo secret-hunter https://x/?api_key=secret-hunter'); });
  const failed = await network.provider.searchPeople({ domain: 'example.com' });
  assert.equal(failed.status, 'restricted');
  assert.doesNotMatch(JSON.stringify([limited, failed, f.logs, network.logs]), /secret-apollo|secret-hunter/);
});

test('Hunter authenticates by header and preserves each verification state', async () => {
  for (const status of ['valid', 'invalid', 'accept_all', 'webmail', 'disposable', 'unknown']) {
    const f = fixture({ status: 200, data: { data: { status, email: 'jane@example.com', score: 90,
      verification: { date: '2026-10-01' } } } }, { allowEmailVerification: true });
    const result = await f.provider.verifyEmail('jane@example.com', f.context);
    assert.equal(result.status, 'ok');
    assert.equal(result.verification.status, status);
    assert.equal(result.verification.verified, status === 'valid');
    assert.equal(result.verification.provider_verified_at, '2026-10-01');
    assert.deepEqual(f.calls[0].params, { email: 'jane@example.com' });
    assert.equal(f.calls[0].headers['X-API-KEY'], 'secret-hunter');
    assert.equal(f.hooks[0].kind, 'email_verify');
    assert.doesNotMatch(JSON.stringify(f.logs), /jane@|secret/);
  }
});

test('pending, missing and mismatched Hunter responses cannot mark an email verified', async () => {
  for (const response of [
    { status: 202, data: { data: { status: 'valid' } } },
    { status: 200, data: { data: { status: 'pending' } } },
    { status: 200, data: {} },
    { status: 200, data: { data: { email: 'other@example.com', status: 'valid' } } },
  ]) {
    const f = fixture(response, { allowEmailVerification: true });
    const result = await f.provider.verifyEmail('jane@example.com');
    assert.equal(result.verification.verified, false);
    assert.ok(['pending', 'no_match'].includes(result.status));
  }
});

test('Apollo asynchronous response stays pending even if a partial person is returned', async () => {
  const f = fixture({ status: 202, data: { person: { id: 'p1', name: 'Jane' }, request_id: 'async-1' } }, { allowPaidEnrichment: true });
  const result = await f.provider.enrichPerson({ provider_id: 'p1' });
  assert.equal(result.status, 'pending');
  assert.equal(result.person, undefined);
  assert.equal(result.request_id, 'async-1');
});
