const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig, publicConfig } = require('./config');
const { normalizeSource, parseIds, sourceHash } = require('./source');
const { parseArguments } = require('./cli');

test('credentials and paid operations are explicit, doctor hides secrets', () => {
  const config = loadConfig({}, { LEAD_APOLLO_API_KEY: 'a-secret', LEAD_BRAVE_API_KEY: 'another-secret',
    LEAD_SERPAPI_API_KEY: 'search-secret', LEAD_PROSPEO_API_KEY: 'contact-secret' });
  assert.equal(config.allowPaidEnrichment, false);
  assert.equal(config.allowEmailVerification, false);
  assert.equal(config.allowContactReveal, false);
  assert.equal(config.allowPhoneReveal, false);
  assert.equal(config.contactProvider, 'prospeo');
  assert.equal(config.requireFreePlan, true);
  assert.equal(config.mode, 'file');
  assert.doesNotMatch(JSON.stringify(publicConfig(config)), /a-secret|another-secret|search-secret|contact-secret/);
  assert.equal(publicConfig(config).credentials.serpapi, true);
  assert.equal(publicConfig(config).credentials.prospeo, true);
  assert.throws(() => loadConfig({ maxSearches: 25 }, {}));
  assert.throws(() => loadConfig({}, { LEAD_ALLOW_PAID_ENRICHMENT: 'yes' }));
  assert.throws(() => loadConfig({}, { LEAD_ALLOW_CONTACT_REVEAL: 'yes' }));
  assert.throws(() => loadConfig({}, { LEAD_ALLOW_PHONE_REVEAL: '1' }));
});
test('raw source ignores researched website and person answers', () => {
  const source = normalizeSource({ importgenius_id: 1, company_raw: 'EXAMPLE', website: 'https://answers.invalid', people: [{ name: 'Answer' }] });
  assert.equal(source.website, undefined); assert.equal(source.people, undefined);
  assert.equal(sourceHash(source), sourceHash(source));
  assert.throws(() => parseIds('1,2;DROP'));
});
test('CLI rejects unknown flags and accidental paid booleans', () => {
  const parsed = parseArguments(['run', '--ids', '1,2', '--store', 'file', '--browser', 'false']);
  assert.equal(parsed.options.browserEnabled, false);
  assert.throws(() => parseArguments(['run', '--shell', 'rm']));
  assert.throws(() => parseArguments(['run', '--allow-paid', 'yes']));
  assert.throws(() => parseArguments(['pilot', '--reveal-contacts', 'yes']));
  assert.throws(() => parseArguments(['run', '--search-provider', 'bing-rss', '--search-tiers', '[{"provider":"google-html"}]']));
});

test('search tiers are ordered, configurable, validated and preserve explicit single-engine mode', () => {
  assert.deepEqual(loadConfig({}, {}).searchTiers, [
    { provider: 'serpapi', engine: 'google', maxQueries: 3 },
    { provider: 'serpapi', engine: 'bing', maxQueries: 2 },
    { provider: 'serpapi', engine: 'duckduckgo', maxQueries: 2 },
  ]);
  const tiers = JSON.stringify([{ provider: 'brave', maxQueries: 2 }, { provider: 'duckduckgo-html', maxQueries: 4 }]);
  const configured = loadConfig({}, { LEAD_SEARCH_TIERS: tiers, LEAD_SEARCH_PROVIDER: 'bing-rss' });
  assert.equal(configured.searchProvider, 'brave');
  assert.deepEqual(configured.searchTiers, JSON.parse(tiers));
  assert.deepEqual(loadConfig({ searchProvider: 'bing-rss', maxSearches: 2 }, { LEAD_SEARCH_TIERS: tiers }).searchTiers, [{ provider: 'bing-rss', maxQueries: 2 }]);
  assert.deepEqual(loadConfig(parseArguments(['run', '--search-tiers', tiers]).options, {}).searchTiers, JSON.parse(tiers));
  for (const bad of ['not json', '{}', '[]', '[{"provider":"unknown"}]', '[{"provider":"google-html","maxQueries":0}]', '[{"provider":"brave","apiKey":"secret"}]', '[{"provider":"brave"},{"provider":"brave"}]', '[{"provider":"none"},{"provider":"bing-rss"}]', '[{"provider":"serpapi","engine":"unknown"}]', '[{"provider":"brave","engine":"google"}]', '[{"provider":"serpapi"},{"provider":"serpapi","engine":"google"}]']) {
    assert.throws(() => loadConfig({}, { LEAD_SEARCH_TIERS: bad }));
  }
});

test('free pilot controls have bounded credits, search and people without an option to waive Free-plan checks', () => {
  const defaults = loadConfig({}, {});
  assert.equal(defaults.maxPeople, 2);
  assert.equal(defaults.pilotCreditLimit, 63);
  assert.equal(defaults.pilotSearchLimit, 45);
  assert.equal(defaults.serpapiHourlyLimit, 45);
  const parsed = parseArguments(['pilot', '--max-people', '3', '--credit-limit', '93', '--search-limit', '40', '--budget-scope', 'first-three', '--reveal-contacts', 'true', '--reveal-phones', 'true']);
  const raised = loadConfig(parsed.options, {});
  assert.equal(raised.maxPeople, 3); assert.equal(raised.pilotCreditLimit, 93); assert.equal(raised.pilotSearchLimit, 40);
  assert.equal(raised.allowContactReveal, true); assert.equal(raised.allowPhoneReveal, true);
  assert.equal(raised.requireFreePlan, true); assert.equal(raised.budgetScope, 'first-three');
  assert.equal(loadConfig({ requireFreePlan: false }, { LEAD_REQUIRE_FREE_PLAN: 'false' }).requireFreePlan, true);
  for (const options of [{ maxPeople: 4 }, { maxPeople: 0 }, { pilotCreditLimit: 94 }, { pilotSearchLimit: 46 }, { budgetScope: '../other' }, { contactProvider: 'surprise' }]) assert.throws(() => loadConfig(options, {}));
  assert.throws(() => loadConfig({}, { LEAD_SERPAPI_HOURLY_LIMIT: '46' }));
});

test('SerpAPI engines can share a provider while explicit single-provider mode remains deterministic', () => {
  const tiers = [{ provider: 'serpapi', engine: 'google', maxQueries: 1 }, { provider: 'serpapi', engine: 'bing', maxQueries: 1 }];
  assert.deepEqual(loadConfig({ searchTiers: tiers }, {}).searchTiers, tiers);
  assert.deepEqual(loadConfig({ searchProvider: 'serpapi', maxSearches: 4 }, {}).searchTiers, [{ provider: 'serpapi', engine: 'google', maxQueries: 4 }]);
  assert.equal(loadConfig({ contactProvider: 'apollo' }, {}).contactProvider, 'apollo');
  assert.equal(loadConfig({ contactProvider: 'none' }, {}).contactProvider, 'none');
});
