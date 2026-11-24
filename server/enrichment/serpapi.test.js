'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWebAdapter } = require('./web');

const secret = 'test-private-api-key+/=?';
const resolve = async () => [{ address: '93.184.216.34', family: 4 }];
const success = (engine = 'google') => ({
  search_metadata: { status: 'Success', json_endpoint: `https://serpapi.com/search.json?api_key=${secret}` },
  search_parameters: { engine, q: 'Acme Hardware', api_key: secret },
  organic_results: [{ title: 'Acme Hardware', link: 'https://acme.example/contact', snippet: 'Public sales contacts' }],
});

test('SerpApi Google, Bing and DuckDuckGo use q and expose only credential-free budget metadata and result fields', async () => {
  for (const engine of ['google', 'bing', 'duckduckgo']) {
    const events = [];
    const adapter = createWebAdapter({ searchProvider: 'brave', braveApiKey: 'unrelated-brave-secret', serpapiApiKey: secret, dependencies: { resolve,
      request: async ({ url, headers }) => {
        events.push('transport');
        assert.equal(url.origin, 'https://serpapi.com');
        assert.equal(url.pathname, '/search.json');
        assert.equal(url.searchParams.get('api_key'), secret);
        assert.equal(url.searchParams.get('engine'), engine);
        assert.equal(url.searchParams.get('q'), 'Acme Hardware');
        assert.equal(url.searchParams.get('hl'), engine === 'google' ? 'en' : null);
        assert.equal(headers['X-Subscription-Token'], undefined);
        return { status: 200, body: JSON.stringify(success(engine)) };
      } } });
    const hooks = [];
    const result = await adapter.search('Acme Hardware', { provider: 'serpapi', engine, beforeRequest: async (hook) => { events.push('budget'); hooks.push(hook); } });
    assert.deepEqual(events, ['budget', 'transport']);
    assert.equal(result.status, 'ok');
    assert.equal(result.engine, engine);
    assert.deepEqual(result.results, [{ title: 'Acme Hardware', url: 'https://acme.example/contact', snippet: 'Public sales contacts' }]);
    assert.equal(hooks[0].kind, 'search');
    assert.equal(hooks[0].provider, 'serpapi');
    assert.equal(hooks[0].engine, engine);
    assert.equal(new URL(hooks[0].key).searchParams.get('api_key'), null);
    assert.equal(JSON.stringify({ hooks, result }).includes(secret), false);
    assert.equal(JSON.stringify({ hooks, result }).includes(encodeURIComponent(secret)), false);
    assert.equal('search_metadata' in result, false);
  }
});

test('SerpApi defaults Google, honors configured engine and rejects unsupported/empty requests before network', async () => {
  const engines = [];
  const create = (searchEngine) => createWebAdapter({ searchProvider: 'serpapi', searchEngine, serpapiApiKey: secret, dependencies: { resolve,
    request: async ({ url }) => { const engine = url.searchParams.get('engine'); engines.push(engine); return { status: 200, body: JSON.stringify(success(engine)) }; } } });
  assert.equal((await create().search('Acme Hardware')).engine, 'google');
  assert.equal((await create('bing').search('Acme Hardware')).engine, 'bing');
  const adapter = create();
  assert.equal((await adapter.search('Acme Hardware', { engine: 'yandex' })).error, 'SERPAPI_UNSUPPORTED_ENGINE');
  assert.equal((await adapter.search('')).error, 'SEARCH_EMPTY_QUERY');
  assert.equal((await adapter.search('x'.repeat(501), { engine: 'duckduckgo' })).error, 'SEARCH_QUERY_TOO_LONG');
  assert.deepEqual(engines, ['google', 'bing']);
});

test('missing SerpApi key never performs DNS, HTTP, browser or account calls', async () => {
  const forbidden = async () => { throw new Error('network must not run'); };
  const adapter = createWebAdapter({ searchProvider: 'serpapi', dependencies: { resolve: forbidden, request: forbidden, launchBrowser: forbidden } });
  assert.equal((await adapter.search('Acme Hardware')).status, 'not_configured');
  assert.equal((await adapter.readSearchAccount()).status, 'not_configured');
});

test('Account API returns only white-listed plan and quota fields without api key, account identifiers, email or raw URL', async () => {
  const hooks = [];
  const adapter = createWebAdapter({ serpapiApiKey: secret, dependencies: { resolve,
    request: async ({ url }) => {
      assert.equal(url.origin, 'https://serpapi.com');
      assert.equal(url.pathname, '/account.json');
      assert.deepEqual([...url.searchParams.keys()], ['api_key']);
      return { status: 200, body: JSON.stringify({
        api_key: secret, account_id: 'private-account-id', account_email: 'account-private@example.com', raw_url: url.href,
        account_status: 'Active', plan_id: 'free', plan_name: 'Free Plan', plan_monthly_price: 0,
        searches_per_month: 250, plan_searches_left: 248, extra_credits: 0, total_searches_left: 248,
        this_month_usage: 2, this_hour_searches: 2, last_hour_searches: 0, account_rate_limit_per_hour: 50,
        plan_renewal_date: '2026-11-30', arbitrary: { api_key: secret },
      }) };
    } } });
  const result = await adapter.readSearchAccount({ beforeRequest: async (hook) => hooks.push(hook) });
  assert.deepEqual(result, { provider: 'serpapi', status: 'ok', account_status: 'Active', plan_id: 'free', plan_name: 'Free Plan', plan_monthly_price: 0,
    searches_per_month: 250, plan_searches_left: 248, total_searches_left: 248, extra_credits: 0, this_month_usage: 2,
    this_hour_searches: 2, last_hour_searches: 0, account_rate_limit_per_hour: 50, plan_renewal_date: '2026-11-30' });
  assert.deepEqual(hooks, [{ kind: 'account_check', key: 'https://serpapi.com/account.json', provider: 'serpapi' }]);
  for (const privateValue of [secret, encodeURIComponent(secret), 'private-account-id', 'account-private@example.com', 'api_key']) assert.equal(JSON.stringify({ hooks, result }).includes(privateValue), false);
});

test('account parsing leaves absent or invalid quota/renewal fields unknown and never infers a free plan', async () => {
  let body = { plan_name: 'Unknown Plan', plan_searches_left: 0, plan_monthly_price: '0', account_rate_limit_per_hour: -1, plan_renewal_date: null };
  const adapter = createWebAdapter({ serpapiApiKey: secret, dependencies: { resolve, request: async () => ({ status: 200, body: JSON.stringify(body) }) } });
  const result = await adapter.readSearchAccount();
  assert.equal(result.status, 'ok');
  assert.equal(result.plan_id, null);
  assert.equal(result.plan_monthly_price, null);
  assert.equal(result.total_searches_left, null);
  assert.equal(result.this_hour_searches, null);
  assert.equal(result.account_rate_limit_per_hour, null);
  assert.equal(result.plan_renewal_date, null);
  assert.equal('is_free' in result, false);
  body = { api_key: secret, account_email: 'private@example.com' };
  assert.equal((await adapter.readSearchAccount()).error, 'SERPAPI_UNSUPPORTED_ACCOUNT');
});

test('SerpApi refuses every API redirect, including same origin, without forwarding the key or exposing Location', async () => {
  for (const location of ['https://other.example/collect', 'http://169.254.169.254/latest', 'https://serpapi.com/other']) {
    let calls = 0;
    const adapter = createWebAdapter({ searchProvider: 'serpapi', serpapiApiKey: secret, dependencies: { resolve,
      request: async () => { calls += 1; return { status: 302, headers: { location: `${location}?api_key=${encodeURIComponent(secret)}` }, body: '' }; } } });
    const search = await adapter.search('Acme Hardware');
    const account = await adapter.readSearchAccount();
    assert.equal(search.error, 'SERPAPI_REDIRECT_REJECTED');
    assert.equal(account.error, 'SERPAPI_REDIRECT_REJECTED');
    assert.equal(calls, 2);
    assert.equal(JSON.stringify({ search, account }).includes(secret), false);
    assert.equal(JSON.stringify({ search, account }).includes(location), false);
  }
});

test('SerpApi HTTP auth, rate, quota and upstream errors stay restricted with no response-body secrets', async () => {
  for (const [status, error] of [[401, 'SERPAPI_AUTH_ERROR'], [403, 'SERPAPI_AUTH_ERROR'], [402, 'SERPAPI_QUOTA_EXCEEDED'], [429, 'SERPAPI_RATE_LIMITED'], [500, 'SERPAPI_HTTP_500']]) {
    const adapter = createWebAdapter({ searchProvider: 'serpapi', serpapiApiKey: secret, dependencies: { resolve,
      request: async () => ({ status, body: JSON.stringify({ error: `Rejected key ${secret}` }) }) } });
    const result = await adapter.search('Acme Hardware');
    assert.equal(result.status, 'restricted');
    assert.equal(result.error, error);
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
  for (const [body, error] of [
    [{ error: `Invalid API key: ${secret}` }, 'SERPAPI_AUTH_ERROR'],
    [{ error: `Your account has run out of searches: ${secret}` }, 'SERPAPI_QUOTA_EXCEEDED'],
    [{ error: `Too many requests: ${secret}` }, 'SERPAPI_RATE_LIMITED'],
    [{ error: secret }, 'SERPAPI_UPSTREAM_ERROR'],
    [{ search_metadata: { status: 'Processing' } }, 'SERPAPI_PENDING'],
    [{ search_metadata: { status: 'Error' } }, 'SERPAPI_UPSTREAM_ERROR'],
    [{ unrelated: secret }, 'SERPAPI_UNSUPPORTED_RESPONSE'],
  ]) {
    const adapter = createWebAdapter({ searchProvider: 'serpapi', serpapiApiKey: secret, dependencies: { resolve, request: async () => ({ status: 200, body: JSON.stringify(body) }) } });
    const result = await adapter.search('Acme Hardware');
    assert.equal(result.error, error);
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
  const invalid = createWebAdapter({ searchProvider: 'serpapi', serpapiApiKey: secret, dependencies: { resolve, request: async () => ({ status: 200, body: `not JSON ${secret}` }) } });
  assert.equal((await invalid.search('Acme Hardware')).error, 'SERPAPI_INVALID_RESPONSE');
});

test('SerpApi checks query/engine identity and relevance while preserving genuine empty results', async () => {
  let body = { organic_results: [] };
  const adapter = createWebAdapter({ searchProvider: 'serpapi', serpapiApiKey: secret, dependencies: { resolve, request: async () => ({ status: 200, body: JSON.stringify(body) }) } });
  assert.equal((await adapter.search('Acme Hardware')).status, 'ok');
  body = { search_information: { organic_results_state: 'Fully empty' } };
  assert.equal((await adapter.search('Acme Hardware')).status, 'ok');
  body = { ...success(), search_parameters: { q: 'Other Company', engine: 'google' } };
  assert.equal((await adapter.search('Acme Hardware')).error, 'SEARCH_QUERY_MISMATCH');
  body = { ...success(), search_parameters: { q: 'Acme Hardware', engine: 'bing' } };
  assert.equal((await adapter.search('Acme Hardware')).error, 'SEARCH_ENGINE_MISMATCH');
  body = { organic_results: [{ title: 'Lake tourism', link: 'https://travel.example/lake', snippet: 'Holiday destinations' }] };
  assert.equal((await adapter.search('Acme Hardware')).error, 'SEARCH_IRRELEVANT_RESULTS');
});

test('SerpApi ignores metadata, unsafe/credential-bearing destinations and duplicate links; returned text is redacted', async () => {
  const lookedUp = [];
  const links = ['javascript:alert(1)', 'file:///secret', 'http://localhost/private', 'http://127.0.0.1/private', 'https://user:password@acme.example',
    `https://serpapi.com/search.json?api_key=${encodeURIComponent(secret)}`, `https://acme.example/leak?key=${encodeURIComponent(secret)}`];
  const adapter = createWebAdapter({ searchProvider: 'serpapi', serpapiApiKey: secret, dependencies: { resolve: async (host) => { lookedUp.push(host); return resolve(); },
    request: async () => ({ status: 200, body: JSON.stringify({ api_key: secret, organic_results: [
      ...links.map((link) => ({ title: 'Acme invalid', link })),
      { title: `Acme ${secret}`, snippet: `Public contact ${encodeURIComponent(secret)}`, link: 'https://acme.example/' },
      { title: 'Duplicate Acme', link: 'https://acme.example/' },
    ] }) }) } });
  const result = await adapter.search('Acme Hardware');
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.results, [{ url: 'https://acme.example/', title: 'Acme [redacted]', snippet: 'Public contact [redacted]' }]);
  assert.deepEqual(lookedUp, ['serpapi.com']);
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(JSON.stringify(result).includes(encodeURIComponent(secret)), false);
});

test('SerpApi preserves DNS pin/SSRF, fatal budget hooks and cancellation while sanitizing transport failures', async () => {
  let calls = 0;
  const adapter = createWebAdapter({ searchProvider: 'serpapi', serpapiApiKey: secret, dependencies: { resolve,
    request: async () => { calls += 1; throw Object.assign(new Error(`GET https://serpapi.com/?api_key=${secret}`), { code: 'ECONNRESET' }); } } });
  const budget = Object.assign(new Error('cap reached'), { code: 'BUDGET_EXCEEDED' });
  for (const invoke of [() => adapter.search('Acme Hardware', { beforeRequest: async () => { throw budget; } }),
    () => adapter.readSearchAccount({ beforeRequest: async () => { throw budget; } })]) await assert.rejects(invoke(), { code: 'BUDGET_EXCEEDED' });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(adapter.search('Acme Hardware', { signal: controller.signal }), { name: 'AbortError' });
  await assert.rejects(adapter.readSearchAccount({ signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls, 0);
  const result = await adapter.search('Acme Hardware');
  assert.equal(result.error, 'ECONNRESET');
  assert.equal(JSON.stringify(result).includes(secret), false);
  const unsafe = createWebAdapter({ searchProvider: 'serpapi', serpapiApiKey: secret, dependencies: {
    resolve: async () => [{ address: '10.0.0.1', family: 4 }], request: async () => { throw new Error('must not reach private address'); } } });
  assert.equal((await unsafe.search('Acme Hardware')).error, 'UNSAFE_URL');
  assert.equal((await unsafe.readSearchAccount()).error, 'UNSAFE_URL');
  const arbitrary = createWebAdapter({ searchProvider: 'serpapi', serpapiApiKey: secret, dependencies: { resolve,
    request: async () => { throw Object.assign(new Error(secret), { code: secret }); } } });
  assert.equal((await arbitrary.search('Acme Hardware')).error, 'SERPAPI_REQUEST_FAILED');
});
