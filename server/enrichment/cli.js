#!/usr/bin/env node
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { loadConfig, publicConfig, databaseSettings, boolean } = require('./config');
const { loadSources, parseIds } = require('./source');
const { summarizeJob } = require('./report');
const { createProviderGuard } = require('./budget');

function parseArguments(argv) {
  const [command = 'doctor', ...args] = argv;
  if (!['doctor', 'check', 'pilot', 'init', 'run', 'status', 'export', 'worker'].includes(command)) throw new Error('Unknown command');
  const names = { 'source-file': 'sourceFile', ids: 'sourceIds', store: 'mode', 'state-dir': 'stateDir', 'search-provider': 'searchProvider', 'search-tiers': 'searchTiers', 'contact-provider': 'contactProvider', 'max-people': 'maxPeople', 'credit-limit': 'pilotCreditLimit', 'search-limit': 'pilotSearchLimit', 'budget-scope': 'budgetScope', output: 'output', 'max-companies': 'maxCompanies', 'max-searches': 'maxSearches', 'max-pages': 'maxPages', browser: 'browserEnabled', 'poll-ms': 'pollMs', 'allow-paid': 'allowPaidEnrichment', 'verify-emails': 'allowEmailVerification', 'reveal-contacts': 'allowContactReveal', 'reveal-phones': 'allowPhoneReveal' };
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--refresh') { options.refresh = true; continue; }
    const name = names[arg.replace(/^--/, '')];
    if (!arg.startsWith('--') || !name || !args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`Invalid argument: ${arg}`);
    options[name] = args[++index];
  }
  for (const key of ['browserEnabled', 'allowPaidEnrichment', 'allowEmailVerification', 'allowContactReveal', 'allowPhoneReveal']) if (options[key] !== undefined) options[key] = boolean(options[key]);
  if (options.searchProvider && options.searchTiers) throw new Error('Choose --search-provider or --search-tiers, not both');
  if (options.sourceIds) parseIds(options.sourceIds);
  return { command, options };
}
async function writeExport(file, data) {
  const target = path.resolve(file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let handle;
  try {
    handle = await fs.open(temporary, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(data, null, 2) + '\n');
    await handle.sync(); await handle.close(); handle = null;
    await fs.rename(temporary, target);
  } finally {
    if (handle) await handle.close();
    await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}
async function execute(command, options = {}, dependencies = {}) {
  const pilotOptions = command === 'pilot' ? { ...options, contactProvider: 'prospeo',
    maxCompanies: Math.min(Number(options.maxCompanies) || 3, 3), maxPages: options.maxPages ?? (dependencies.env || process.env).LEAD_MAX_PAGES ?? 15,
    allowContactReveal: true, allowPhoneReveal: true,
    allowPaidEnrichment: false, allowEmailVerification: false } : options;
  const config = loadConfig(pilotOptions, dependencies.env || process.env);
  const log = dependencies.log || (entry => console.log(JSON.stringify(entry)));
  if (command === 'doctor') {
    const diagnosis = { ...publicConfig(config), runtime: process.version, agent_required: false, model_required: false, experimental_search: config.searchTiers.some(tier => ['google-html', 'bing-rss', 'duckduckgo-html'].includes(tier.provider)), search_ready: config.searchTiers.some(tier => tier.provider === 'serpapi' ? Boolean(config.serpapiApiKey) : tier.provider !== 'none' && (tier.provider !== 'brave' || Boolean(config.braveApiKey))), missing_credentials: [!config.serpapiApiKey && config.searchTiers.some(tier => tier.provider === 'serpapi') && 'LEAD_SERPAPI_API_KEY', !config.prospeoApiKey && config.contactProvider === 'prospeo' && 'LEAD_PROSPEO_API_KEY'].filter(Boolean) };
    log(diagnosis); return diagnosis;
  }
  if (command === 'pilot') {
    if (config.searchTiers.some(tier => tier.provider !== 'serpapi')) throw Object.assign(new Error('Pilot requires SerpAPI engines'), { code: 'PILOT_SEARCH_PROVIDER_REQUIRED' });
    if (!config.serpapiApiKey || !config.prospeoApiKey) {
      log({ event: 'configuration_required', missing_credentials: [!config.serpapiApiKey && 'LEAD_SERPAPI_API_KEY', !config.prospeoApiKey && 'LEAD_PROSPEO_API_KEY'].filter(Boolean) });
      throw Object.assign(new Error('Configure both API keys before the pilot'), { code: 'CONFIGURATION_REQUIRED' });
    }
  }
  if (command === 'check') {
    const web = dependencies.web || require('./web').createWebAdapter(config);
    const contacts = dependencies.contacts || require('./providers').createContactProvider(config);
    try {
      const guard = createProviderGuard({ config, web, contacts, signal: dependencies.abortController?.signal });
      const result = await guard.preflight({ includeContacts: true }); log(result); return result;
    } finally { await Promise.allSettled([web.close?.(), contacts.close?.()]); }
  }
  const { createStore } = dependencies.storeModule || require('./store');
  const settings = config.mode === 'mysql' || (!config.sourceFile && ['run', 'worker', 'pilot'].includes(command)) ? databaseSettings(config, dependencies.env || process.env) : undefined;
  const store = dependencies.store || createStore({ mode: config.mode, stateDir: config.stateDir, mysqlSettings: settings, leaseMs: config.leaseMs });
  let web, contacts;
  const abort = dependencies.abortController || new AbortController();
  const onStop = () => abort.abort();
  process.once('SIGINT', onStop); process.once('SIGTERM', onStop);
  try {
    if (command === 'init') { await store.init(); const result = { initialized: true, mode: config.mode }; log(result); return result; }
    // File mode is deliberately selected; mysql must be initialized via its explicit command.
    if (config.mode === 'file') await store.init();
    if (['status', 'export'].includes(command)) {
      const jobs = await store.listJobs();
      const result = { schema_version: 1, policy_version: config.policyVersion, jobs };
      if (options.output) await writeExport(options.output, result);
      log(command === 'status' ? { jobs: jobs.map(summarizeJob) } : result);
      return result;
    }
    web = dependencies.web || require('./web').createWebAdapter(config);
    contacts = dependencies.contacts || require('./providers').createContactProvider(config);
    const pilotGuard = command === 'pilot' ? createProviderGuard({ config, store, web, contacts, signal: abort.signal }) : undefined;
    if (pilotGuard) {
      const check = await pilotGuard.preflight(); log({ event: 'pilot_preflight', ...check });
      if (!check.ready) throw Object.assign(new Error('Free API accounts are not ready'), { code: 'PREFLIGHT_FAILED' });
    }
    const { runBatch } = dependencies.pipeline || require('./pipeline');
    let result;
    do {
      const sources = await (dependencies.loadSources || loadSources)(config, settings);
      if (!sources.length) throw new Error('No source companies selected');
      result = await runBatch({ sources, store, web, contacts, config, signal: abort.signal, logger: log, ...(pilotGuard ? { providerGuard: pilotGuard } : {}) });
      if (options.output) await writeExport(options.output, result);
      log({ event: 'batch_finished', companies: result.jobs.length, skipped: result.skipped, statuses: result.jobs.map(j => ({ source_id: j.source.id, status: j.status, website: j.result.website, identity: j.result.identity.status, emails: j.result.channels.emails.length, phones: j.result.channels.phones.length, socials: j.result.channels.socials.length, people: j.result.people.length })), field_reports: result.jobs.map(summarizeJob) });
      if (command !== 'worker' || abort.signal.aborted) break;
      await new Promise(resolve => { const timer = setTimeout(done, config.pollMs); function done() { clearTimeout(timer); abort.signal.removeEventListener('abort', done); resolve(); } abort.signal.addEventListener('abort', done, { once: true }); if (abort.signal.aborted) done(); });
    } while (!abort.signal.aborted);
    return result;
  } finally {
    process.removeListener('SIGINT', onStop); process.removeListener('SIGTERM', onStop);
    await Promise.allSettled([web?.close?.(), contacts?.close?.()]);
    await store.close();
  }
}
async function main(argv = process.argv.slice(2)) {
  try { const { command, options } = parseArguments(argv); const result = await execute(command, options); if (command === 'check' && !result.ready) process.exitCode = 2; }
  catch (error) {
    // Never serialize HTTP request objects, environment or provider response credentials.
    const code = error.code || 'ENRICHMENT_ERROR';
    const message = error.code ? code : String(error.message || 'Run failed').replace(/(?:Bearer\s+)[^\s]+/gi, 'Bearer [redacted]');
    console.error(JSON.stringify({ error: code, message })); process.exitCode = code === 'STOPPED' ? 130 : 1;
  }
}
if (require.main === module) main();
module.exports = { parseArguments, execute, main, writeExport };
