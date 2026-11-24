const fs = require('fs');
const path = require('path');

const POLICY_VERSION = 'lead-rules-v3';
const SEARCH_PROVIDERS = ['serpapi', 'google-html', 'duckduckgo-html', 'bing-rss', 'brave', 'none'];
const DEFAULT_SEARCH_TIERS = [
  { provider: 'serpapi', engine: 'google', maxQueries: 3 },
  { provider: 'serpapi', engine: 'bing', maxQueries: 2 },
  { provider: 'serpapi', engine: 'duckduckgo', maxQueries: 2 },
];
function integer(value, fallback, min, max, label) {
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error(`Invalid ${label}`);
  return number;
}
function boolean(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new Error('Boolean configuration must be true or false');
}
function searchTiers(overrides, env, maxSearches) {
  const raw = overrides.searchTiers ?? (overrides.searchProvider ? undefined : env.LEAD_SEARCH_TIERS);
  let entries;
  if (raw !== undefined && raw !== '') {
    try { entries = typeof raw === 'string' ? JSON.parse(raw) : raw; }
    catch { throw new Error('LEAD_SEARCH_TIERS must be a JSON array'); }
  } else {
    const single = overrides.searchProvider || env.LEAD_SEARCH_PROVIDER;
    entries = single ? [{ provider: single, maxQueries: maxSearches }] : DEFAULT_SEARCH_TIERS;
  }
  if (!Array.isArray(entries) || !entries.length || entries.length > 6) throw new Error('Search tiers must contain 1 to 6 entries');
  const seen = new Set();
  return entries.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => !['provider', 'engine', 'maxQueries'].includes(key))) throw new Error('Each search tier requires provider and optional engine/maxQueries');
    const engine = entry.provider === 'serpapi' ? entry.engine || 'google' : undefined;
    if (entry.provider === 'serpapi' ? !['google', 'bing', 'duckduckgo'].includes(engine) : entry.engine !== undefined) throw new Error('Unsupported search engine');
    const identity = `${entry.provider}:${engine || ''}`;
    if (!SEARCH_PROVIDERS.includes(entry.provider) || seen.has(identity) || entry.provider === 'none' && entries.length !== 1) throw new Error('Unsupported or duplicate search tier provider/engine');
    seen.add(identity);
    return { provider: entry.provider, ...(engine ? { engine } : {}), maxQueries: integer(entry.maxQueries, 3, 1, 24, 'tier max queries') };
  });
}
function loadConfig(overrides = {}, env = process.env) {
  const mode = overrides.mode || env.LEAD_STORE_MODE || 'file';
  if (!['file', 'mysql'].includes(mode)) throw new Error('Unsupported store mode');
  const maxSearches = integer(overrides.maxSearches ?? env.LEAD_MAX_SEARCHES, 24, 1, 24, 'max searches');
  const tiers = searchTiers(overrides, env, maxSearches);
  const contactProvider = overrides.contactProvider || env.LEAD_CONTACT_PROVIDER || 'prospeo';
  if (!['prospeo', 'apollo', 'none'].includes(contactProvider)) throw new Error('Unsupported contact provider');
  const budgetScope = overrides.budgetScope || env.LEAD_BUDGET_SCOPE || 'three-company-pilot';
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(budgetScope)) throw new Error('Invalid budget scope');
  const config = {
    policyVersion: POLICY_VERSION, mode, searchProvider: tiers[0].provider, searchTiers: tiers,
    stateDir: path.resolve(overrides.stateDir || env.LEAD_STATE_DIR || path.join(process.cwd(), 'data', 'enrichment')),
    sourceFile: overrides.sourceFile || env.LEAD_SOURCE_FILE || null,
    sourceIds: overrides.sourceIds || env.LEAD_SOURCE_IDS || '',
    braveApiKey: env.LEAD_BRAVE_API_KEY || env.BRAVE_API_KEY || '',
    serpapiApiKey: env.LEAD_SERPAPI_API_KEY || env.SERPAPI_API_KEY || '',
    prospeoApiKey: env.LEAD_PROSPEO_API_KEY || env.PROSPEO_API_KEY || '',
    contactProvider, budgetScope, requireFreePlan: true,
    pilotSearchLimit: integer(overrides.pilotSearchLimit ?? env.LEAD_PILOT_SEARCH_LIMIT, 45, 1, 45, 'pilot searches'),
    pilotCreditLimit: integer(overrides.pilotCreditLimit ?? env.LEAD_PILOT_CREDIT_LIMIT, 63, 1, 93, 'pilot contact credits'),
    serpapiHourlyLimit: integer(env.LEAD_SERPAPI_HOURLY_LIMIT, 45, 1, 45, 'hourly searches'),
    maxPeople: integer(overrides.maxPeople ?? env.LEAD_MAX_PEOPLE, 2, 1, 3, 'people per company'),
    apolloApiKey: env.LEAD_APOLLO_API_KEY || env.APOLLO_API_KEY || '',
    hunterApiKey: env.LEAD_HUNTER_API_KEY || env.HUNTER_API_KEY || '',
    browserEnabled: boolean(overrides.browserEnabled ?? env.LEAD_BROWSER_ENABLED, true),
    browserExecutable: env.LEAD_BROWSER_EXECUTABLE || '',
    allowPaidEnrichment: boolean(overrides.allowPaidEnrichment ?? env.LEAD_ALLOW_PAID_ENRICHMENT),
    allowEmailVerification: boolean(overrides.allowEmailVerification ?? env.LEAD_ALLOW_EMAIL_VERIFICATION),
    allowContactReveal: boolean(overrides.allowContactReveal ?? env.LEAD_ALLOW_CONTACT_REVEAL),
    allowPhoneReveal: boolean(overrides.allowPhoneReveal ?? env.LEAD_ALLOW_PHONE_REVEAL),
    maxCompanies: integer(overrides.maxCompanies ?? env.LEAD_MAX_COMPANIES, 3, 1, 100, 'max companies'),
    maxSearches,
    maxPages: integer(overrides.maxPages ?? env.LEAD_MAX_PAGES, 8, 1, 15, 'max pages'),
    dailySearchLimit: integer(env.LEAD_DAILY_SEARCH_LIMIT, 1000, 1, 100000, 'daily search limit'),
    dailyPageLimit: integer(env.LEAD_DAILY_PAGE_LIMIT, 2000, 1, 100000, 'daily page limit'),
    dailyPeopleSearchLimit: integer(env.LEAD_DAILY_PEOPLE_SEARCH_LIMIT, 100, 0, 100000, 'people search limit'),
    dailyContactLimit: integer(env.LEAD_DAILY_CONTACT_LIMIT, 60, 0, 10000, 'contact limit'),
    dailyVerificationLimit: integer(env.LEAD_DAILY_VERIFICATION_LIMIT, 60, 0, 10000, 'verification limit'),
    requestTimeoutMs: integer(env.LEAD_REQUEST_TIMEOUT_MS, 15000, 1000, 60000, 'request timeout'),
    maxPageBytes: 2_000_000,
    leaseMs: 120000,
    pollMs: integer(overrides.pollMs ?? env.LEAD_POLL_MS, 60000, 1000, 86400000, 'poll interval'),
    refresh: overrides.refresh === true,
  };
  if (env.LEAD_DB_HOST || env.LEAD_DB_NAME || env.LEAD_DB_USER) {
    if (!env.LEAD_DB_HOST || !env.LEAD_DB_NAME || !env.LEAD_DB_USER) throw new Error('LEAD_DB_HOST, LEAD_DB_USER and LEAD_DB_NAME are required together');
    config.mysqlSettings = { host: env.LEAD_DB_HOST, port: integer(env.LEAD_DB_PORT, 3306, 1, 65535, 'database port'), user: env.LEAD_DB_USER, password: env.LEAD_DB_PASSWORD || '', database: env.LEAD_DB_NAME, connectTimeout: 10000, dateStrings: true, timezone: 'Z' };
  }
  return config;
}
function databaseSettings(config, env = process.env) {
  if (config.mysqlSettings) return config.mysqlSettings;
  if (!['local', 'production'].includes(env.TASK_ENV)) throw new Error('Set LEAD_DB_* or explicitly select TASK_ENV=local|production');
  // Existing app config is optional when this directory is packaged independently.
  const file = path.resolve(__dirname, '../../config/environment.js');
  if (!fs.existsSync(file)) throw new Error('Standalone deployment requires LEAD_DB_* settings');
  return { ...require(file).getDatabaseSettings('importgenius', env.TASK_ENV), connectTimeout: 10000, dateStrings: true, timezone: 'Z' };
}
function publicConfig(config) {
  return {
    policyVersion: config.policyVersion, mode: config.mode, searchProvider: config.searchProvider, searchTiers: config.searchTiers,
    sourceConfigured: Boolean(config.sourceFile || config.sourceIds), browserEnabled: config.browserEnabled,
    credentials: { serpapi: Boolean(config.serpapiApiKey), prospeo: Boolean(config.prospeoApiKey), brave: Boolean(config.braveApiKey), apollo: Boolean(config.apolloApiKey), hunter: Boolean(config.hunterApiKey) },
    contactProvider: config.contactProvider, allowContactReveal: config.allowContactReveal, allowPhoneReveal: config.allowPhoneReveal,
    requireFreePlan: config.requireFreePlan, budgetScope: config.budgetScope,
    pilotSearchLimit: config.pilotSearchLimit, pilotCreditLimit: config.pilotCreditLimit,
    serpapiHourlyLimit: config.serpapiHourlyLimit, maxPeople: config.maxPeople,
    allowPaidEnrichment: config.allowPaidEnrichment, allowEmailVerification: config.allowEmailVerification,
    maxCompanies: config.maxCompanies, maxSearches: config.maxSearches, maxPages: config.maxPages,
  };
}
module.exports = { loadConfig, databaseSettings, publicConfig, boolean, POLICY_VERSION, SEARCH_PROVIDERS };
