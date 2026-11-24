const crypto = require('crypto');
const { normalizeSource, sourceHash } = require('./source');
const { buildQueries, rankCandidates, matchCompany, chooseLinks } = require('./discovery');
const { extractPage } = require('./extractor');
const { createProviderGuard } = require('./budget');
const { companyDomain } = require('./domain');

const TERMINAL = new Set(['completed', 'partial', 'unresolved', 'failed']);
const STAGES = new Set(['discover_domain', 'resolve_company', 'extract_site', 'discover_people', 'validate', 'complete']);
const STATUSES = new Set(['queued', 'running', 'retry_wait', 'budget_wait', 'completed', 'partial', 'unresolved', 'failed']);
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const unique = (values, key) => [...new Map(values.map(v => [key(v), v])).values()];
function stopped(signal) { if (signal?.aborted) throw Object.assign(new Error('Run stopped'), { code: 'STOPPED' }); }
function safeError(error) {
  const allowed = ['BUDGET_EXCEEDED', 'PILOT_BUDGET_EXHAUSTED', 'PROVIDER_BALANCE_INSUFFICIENT', 'COMPANY_BUDGET_EXCEEDED', 'PROVIDER_ACCOUNT_NOT_READY', 'PROVIDER_REQUEST_UNCERTAIN', 'STOPPED', 'STORE_LOCKED', 'STORE_NOT_LOCKED', 'STORE_LEASE_LOST', 'ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED'];
  return allowed.includes(error.code) ? error.code : 'REQUEST_FAILED';
}
function withoutText(page) {
  return { ...page, text: String(page.text || '').slice(0, 100000) };
}
function upsertProviderPerson(people, person, provider) {
  const index = person.provider_id ? people.findIndex(existing => existing.provider_id === person.provider_id &&
    (existing.source_provider || provider) === (person.source_provider || provider)) : -1;
  if (index < 0) people.push(person); else people[index] = person;
}
function resultValue(result) {
  return (result?.people || []).reduce((sum, person) => sum + 1 + (person.phone ? 2 : 0) + (person.work_email ? 1 : 0), 0) +
    Object.values(result?.channels || {}).reduce((sum, values) => sum + values.length, 0);
}
async function runBatch({ sources, store, web, contacts, config, signal, logger = () => {}, now = () => new Date(), providerGuard, providerWait }) {
  const owner = `${process.pid}-${crypto.randomUUID()}`;
  const searchTiers = Array.isArray(config.searchTiers) && config.searchTiers.length ? config.searchTiers : [{ provider: config.searchProvider, maxQueries: config.maxSearches }];
  const executionProfile = hash(JSON.stringify({ search: config.searchProvider, search_tiers: searchTiers, browser: config.browserEnabled, search_ready: Boolean(config.braveApiKey), serpapi_key: hash(config.serpapiApiKey || ''), prospeo_key: hash(config.prospeoApiKey || ''), contacts: config.contactProvider, max_people: config.maxPeople, reveal: config.allowContactReveal, phone: config.allowPhoneReveal, credit_limit: config.pilotCreditLimit, search_limit: config.pilotSearchLimit, budget_scope: config.budgetScope, apollo_ready: Boolean(config.apolloApiKey), hunter_ready: Boolean(config.hunterApiKey), paid: config.allowPaidEnrichment, verify: config.allowEmailVerification, searches: config.maxSearches, pages: config.maxPages }));
  const summary = { mode: 'live', policy_version: config.policyVersion, started_at: now().toISOString(), jobs: [], skipped: 0 };
  await store.acquire(owner);
  const guard = providerGuard || createProviderGuard({ config, store, web, contacts, signal, nowMs: () => now().getTime(), ...(providerWait ? { wait: providerWait } : {}) });
  let leaseError;
  const timer = setInterval(() => { store.heartbeat(owner).catch(error => { leaseError = error; }); }, Math.min(30000, config.leaseMs / 3 || 30000));
  timer.unref?.();
  try {
    for (const raw of sources.slice(0, config.maxCompanies)) {
      stopped(signal);
      if (leaseError) throw leaseError;
      const source = normalizeSource(raw);
      const id = `${source.id}:${sourceHash(source)}:${config.policyVersion}`;
      let job = await store.getJob(id);
      if (job?.pending_request?.intent_key && typeof store.getProviderIntent === 'function') {
        const intent = await store.getProviderIntent(job.pending_request.intent_key);
        if (intent?.status === 'resolved') { delete job.pending_request; await store.putJob(job); }
      }
      // Explicit refresh cannot erase an unresolved external purchase intent.
      if (job?.pending_request) {
        job.status = 'partial';
        job.result.limitations ||= [];
        if (!job.result.limitations.includes('provider_request_uncertain_requires_reconciliation')) job.result.limitations.push('provider_request_uncertain_requires_reconciliation');
        await store.putJob(job); summary.jobs.push(job); continue;
      }
      if (job && (!STAGES.has(job.stage) || !STATUSES.has(job.status) || !job.usage || !job.checkpoint || !job.result?.channels || !Array.isArray(job.result.people))) {
        throw Object.assign(new Error('Persisted job has an incompatible structure'), { code: 'STORE_INVALID_JOB' });
      }
      const profileChanged = job?.execution_profile && job.execution_profile !== executionProfile;
      if (job?.resume_requires_configuration && !profileChanged && !config.refresh) {
        summary.jobs.push(job); summary.skipped += 1; continue;
      }
      const fresh = job && !profileChanged && (job.refresh_after ? Date.parse(job.refresh_after) > now().getTime() : !TERMINAL.has(job.status));
      if (job && TERMINAL.has(job.status) && fresh && !config.refresh) {
        summary.jobs.push(job); summary.skipped += 1;
        logger({ source_id: source.id, status: 'cached', stage: job.stage });
        continue;
      }
      if (!profileChanged && job?.next_attempt_at && Date.parse(job.next_attempt_at) > now().getTime() && !config.refresh) {
        summary.jobs.push(job); summary.skipped += 1; continue;
      }
      const previous = job;
      const retryFromStart = job?.retry_from_start;
      job = job && !config.refresh && fresh && !retryFromStart ? job : {
        id, source_hash: sourceHash(source), policy_version: config.policyVersion, execution_profile: executionProfile, source,
        created_at: now().toISOString(), stage: 'discover_domain', status: 'queued',
        usage: {}, checkpoint: { query_index: 0, search_results: [], pages: [], fetched_urls: [], domain_index: 0 },
        result: { source_id: source.id, company_raw: source.company_raw, identity: { status: 'unresolved' }, website: null, channels: { emails: [], phones: [], socials: [] }, people: [], provider_status: {}, limitations: [], evidence: [] },
      };
      if (previous && previous !== job) {
        const observed = { result: previous.result, updated_at: previous.updated_at, run_generation: previous.run_generation };
        const retained = previous.previous_result;
        const snapshot = resultValue(retained?.result) > resultValue(observed.result) ? retained : observed;
        if (resultValue(snapshot.result)) job.previous_result = snapshot;
      }
      if (retryFromStart && !config.refresh) { job.usage = previous.usage; job.attempts = previous.attempts; }
      job.run_generation ||= crypto.randomUUID();
      const save = async () => {
        stopped(signal); if (leaseError) throw leaseError;
        job.updated_at = now().toISOString(); await store.putJob(job);
      };
      const note = reason => { if (!job.result.limitations.includes(reason)) job.result.limitations.push(reason); };
      let budgetTail = Promise.resolve();
      let activeOperation;
      const reserveRequest = async metadata => {
        let { kind, key, resourceType } = metadata;
        stopped(signal); if (leaseError) throw leaseError;
        if (kind === 'render' && resourceType === 'asset') kind = 'render_asset';
        const day = now().toISOString().slice(0, 10);
        const count = job.usage[kind] || 0;
        const companyLimit = kind === 'search' ? config.maxSearches : ['page', 'render'].includes(kind) ? config.maxPages : kind === 'render_asset' ? 150 : kind === 'people_search' ? 1 : 3;
        const companyCount = ['page', 'render'].includes(kind) ? (job.usage.page || 0) + (job.usage.render || 0) : count;
        if (companyCount >= companyLimit) throw Object.assign(new Error('Company request budget reached'), { code: 'COMPANY_BUDGET_EXCEEDED' });
        const dailyLimit = ({ search: config.dailySearchLimit, page: config.dailyPageLimit, render: config.dailyPageLimit, render_asset: 3000, people_search: config.dailyPeopleSearchLimit, contact_enrich: config.dailyContactLimit, email_verify: config.dailyVerificationLimit })[kind] ?? 0;
        // A request intent is durable before the external operation. A new attempt consumes a new slot.
        const intent = `${id}:${job.run_generation}:${kind}:${count}:${hash(key || '')}`;
        await guard.prepare({ ...metadata, kind });
        const reservation = await store.reserveUsage({ day, kind: kind === 'render' ? 'page' : kind, key: intent, limit: dailyLimit });
        if (!reservation.allowed) throw Object.assign(new Error('Daily request budget reached'), { code: 'BUDGET_EXCEEDED' });
        await guard.reserve({ ...metadata, kind }, { request_key: intent, intent_key: activeOperation?.intent_key, cache_key: activeOperation?.key, job_id: id });
        job.usage[kind] = count + 1;
        if (metadata.provider === 'prospeo') job.usage.prospeo_credit_reservations = (job.usage.prospeo_credit_reservations || 0) + (kind === 'people_search' ? 1 : kind === 'contact_enrich' ? 10 : 0);
        if (activeOperation && (['contact_enrich', 'email_verify'].includes(kind) || metadata.provider === 'prospeo' && kind === 'people_search')) {
          job.pending_request = { ...activeOperation, created_at: now().toISOString() };
        }
        await save();
      };
      const beforeRequest = metadata => {
        const reservation = budgetTail.then(() => reserveRequest(metadata));
        budgetTail = reservation.catch(() => {});
        return reservation;
      };
      const context = { beforeRequest, signal };
      const recordProvider = (kind, response) => {
        job.result.provider_status[kind] = response.status;
        job.result.provider_diagnostics ||= {};
        job.result.provider_diagnostics[kind] = { status: response.status, observed_at: now().toISOString(),
          ...(/^[A-Z0-9_]{1,100}$/.test(response.error?.code || '') ? { error: response.error.code } : {}),
          ...(Number.isInteger(response.error?.http_status) ? { http_status: response.error.http_status } : {}) };
      };
      const cached = async (kind, value, execute, ttlMs = 86400000) => {
        stopped(signal);
        const key = `${config.policyVersion}:${kind}:${hash(JSON.stringify(value))}`;
        const providerIntent = kind === 'contact_enrich' ? { person_id: value?.person_id, only_verified_mobile: true } : value;
        const intentKey = value?.provider === 'prospeo' && ['people_search', 'contact_enrich'].includes(kind) ? `prospeo:${kind}:${hash(JSON.stringify(providerIntent))}` : undefined;
        if (intentKey && typeof store.getProviderIntent === 'function') {
          const previousIntent = await store.getProviderIntent(intentKey);
          if (previousIntent?.status === 'pending') {
            job.pending_request = { kind, key, intent_key: intentKey, created_at: now().toISOString() };
            throw Object.assign(new Error('Provider request needs reconciliation'), { code: 'PROVIDER_REQUEST_UNCERTAIN' });
          }
        }
        const stored = !config.refresh && await store.getCache(key);
        if (stored) return stored;
        // Paid operations are never repeated after an uncertain request merely because a cache is empty.
        if (job.pending_request) throw Object.assign(new Error('Provider request needs reconciliation'), { code: 'PROVIDER_REQUEST_UNCERTAIN' });
        const operation = { kind, key, ...(intentKey ? { intent_key: intentKey } : {}) };
        activeOperation = operation;
        let result;
        try { result = await execute(); } finally { activeOperation = undefined; }
        if (job.pending_request && (result?.status === 'pending' || result?.error?.request_uncertain || ['PROVIDER_NETWORK_ERROR', 'REQUEST_ABORTED'].includes(result?.error?.code) || result?.error?.http_status >= 500)) {
          job.pending_request.request_id = result.request_id || null;
          await save();
          throw Object.assign(new Error('Provider request needs reconciliation'), { code: 'PROVIDER_REQUEST_UNCERTAIN' });
        }
        const cacheable = kind === 'page' ? result?.access_status === 'ok' : ['ok', 'no_match'].includes(result?.status);
        if (cacheable) await store.putCache(key, result, { ttlMs });
        if (intentKey && typeof store.settleProviderIntent === 'function') await store.settleProviderIntent(intentKey, { status: 'resolved', nowMs: now().getTime(), ...(result?.request_id ? { request_id: result.request_id } : {}) });
        if (job.pending_request?.key === key) { delete job.pending_request; await save(); }
        return result;
      };
      const fetchExtract = async url => {
        const page = await cached('page', url, () => web.fetchPage(url, context));
        if (page.access_status !== 'ok') {
          note(`${page.access_status}:${url}`);
          job.result.evidence.push({ source_url: url, observed_at: now().toISOString(), access_status: page.access_status, method: page.method, http_status: page.status });
          return null;
        }
        const extracted = withoutText(extractPage(page));
        extracted.observed_at = now().toISOString();
        job.result.evidence.push({ source_url: extracted.url || url, observed_at: extracted.observed_at, access_status: 'ok', method: page.method, http_status: page.status });
        return extracted;
      };
      job.checkpoint.tier_index ||= 0;
      job.checkpoint.tier_history ||= [];
      const tierHistory = () => {
        const index = job.checkpoint.tier_index;
        return job.checkpoint.tier_history[index] ||= { provider: searchTiers[index].provider, ...(searchTiers[index].engine ? { engine: searchTiers[index].engine } : {}), max_queries: searchTiers[index].maxQueries, queries: 0, status: 'running' };
      };
      try {
        job.status = 'running'; job.attempts = (job.attempts || 0) + 1; await save();
        logger({ source_id: source.id, status: 'running', stage: job.stage });
        while (job.stage === 'discover_domain' || job.stage === 'resolve_company') {
          if (job.stage === 'discover_domain') {
            // Trade products, suppliers, shipment counts and dates stay local. Public search
            // receives only the company name/address and source-country hint.
            const tierIndex = job.checkpoint.tier_index;
            const tier = searchTiers[tierIndex];
            const history = tierHistory();
            const tierCandidates = () => rankCandidates(source, job.checkpoint.search_results.filter(item => (item.search_tier || 0) === tierIndex));
            const queries = buildQueries({ ...source, product_samples: [] }).slice(0, Math.min(tier.maxQueries, config.maxSearches));
            for (let i = job.checkpoint.query_index; i < queries.length && !history.fallback_reason && !tierCandidates().length; i += 1) {
              const found = await cached('search', { provider: tier.provider, ...(tier.engine ? { engine: tier.engine } : {}), query: queries[i] }, () => web.search(queries[i], { ...context, provider: tier.provider, ...(tier.engine ? { engine: tier.engine } : {}) }), 7 * 86400000);
              job.checkpoint.query_index = i + 1;
              history.queries = i + 1;
              if (found.status !== 'ok') note(`search_${found.status}`);
              if (found.error) note(`search_error:${String(found.error).slice(0, 100)}`);
              job.result.search_diagnostics ||= [];
              job.result.search_diagnostics.push({ provider: tier.provider, ...(tier.engine ? { engine: tier.engine } : {}), tier_index: tierIndex, status: found.status, error: found.error || null, diagnostics: found.diagnostics || null, returned_results: (found.results || []).length });
              if (found.status === 'ok') job.checkpoint.search_results.push(...(found.results || []).map(r => ({ ...r, search_query: queries[i], search_provider: tier.provider, ...(tier.engine ? { search_engine: tier.engine } : {}), search_tier: tierIndex })));
              if (found.status === 'not_configured' || found.status === 'restricted') history.fallback_reason = `search_${found.status}`;
              await save();
              if (found.status === 'not_configured' || found.status === 'restricted') break;
              if (tierCandidates().length) break;
            }
            job.checkpoint.candidates = tierCandidates().slice(0, 3);
            history.domain_candidates = job.checkpoint.candidates.length;
            history.status = job.checkpoint.candidates.length ? 'candidates_found' : 'no_usable_candidates';
            if (!job.checkpoint.candidates.length) { note('no_source_matching_search_results'); history.fallback_reason ||= 'no_usable_candidates'; }
            job.checkpoint.domain_index = 0;
            job.stage = 'resolve_company'; await save();
          }
          if (job.stage === 'resolve_company') {
            for (let i = job.checkpoint.domain_index || 0; i < job.checkpoint.candidates.length; i += 1) {
              const candidate = job.checkpoint.candidates[i];
              if (!job.checkpoint.fetched_urls.includes(candidate.url)) {
                const extracted = await fetchExtract(candidate.url);
                if (extracted) job.checkpoint.pages.push(extracted);
                job.checkpoint.fetched_urls.push(candidate.url);
              }
              job.checkpoint.domain_index = i + 1; await save();
            }
            let best;
            const matches = [];
            for (const page of job.checkpoint.pages) {
              const match = matchCompany(source, [page]);
              matches.push({ page, match });
              if (!best || match.score > best.match.score) best = { page, match };
            }
            const competing = best && matches.some(item => !sameHost(item.page.url, best.page.url) && item.match.status === 'confirmed' && best.match.score - item.match.score < 15);
            job.checkpoint.domain_ambiguous = Boolean(competing);
            if (competing) { best.match = { ...best.match, status: 'candidate', reasons: [...best.match.reasons, 'competing_domain_candidates'] }; }
            job.result.identity = best?.match || { status: 'unresolved', score: 0, reasons: ['No usable website candidate'] };
            job.result.website = best?.page.url || null;
            const history = tierHistory();
            history.identity_status = job.result.identity.status;
            if (job.result.identity.status === 'confirmed') {
              history.status = 'confirmed';
            } else {
              history.status = 'unconfirmed';
              history.fallback_reason ||= 'identity_not_confirmed';
              if (job.checkpoint.tier_index + 1 < searchTiers.length) {
                job.checkpoint.tier_index += 1;
                job.checkpoint.query_index = 0;
                job.checkpoint.domain_index = 0;
                job.checkpoint.candidates = [];
                job.stage = 'discover_domain'; await save();
                continue;
              }
            }
            job.stage = 'extract_site'; await save();
          }
        }
        if (job.stage === 'extract_site') {
          const best = job.result.website;
          if (best) {
            // The queue is durable before requests so a stopped run can continue
            // from the same page. Only observed same-host links are expanded,
            // at most two edges beyond the selected search landing page.
            const queueLimit = config.maxPages * 3;
            const enqueueLinks = (page, depth) => {
              if (depth >= 2 || !sameHost(page.url, best)) return;
              for (const url of chooseLinks(best, [page], queueLimit)) {
                if (!sameHost(url, best)) {
                  if (!job.checkpoint.site_external_candidates.includes(url) && job.checkpoint.site_external_candidates.length < queueLimit) job.checkpoint.site_external_candidates.push(url);
                  continue;
                }
                if (job.checkpoint.site_queue.length >= queueLimit) break;
                if (job.checkpoint.fetched_urls.includes(url) || job.checkpoint.pages.some(p => p.url === url) || job.checkpoint.site_queue.some(item => item.url === url)) continue;
                job.checkpoint.site_queue.push({ url, depth: depth + 1, parent_url: page.url });
              }
            };
            if (!Array.isArray(job.checkpoint.site_queue)) {
              job.checkpoint.site_queue = [];
              job.checkpoint.site_queue_index = 0;
              job.checkpoint.site_external_candidates = [];
              for (const page of job.checkpoint.pages.filter(p => sameHost(p.url, best))) enqueueLinks(page, 0);
              await save();
            }
            job.checkpoint.site_external_candidates ||= [];
            for (let i = job.checkpoint.site_queue_index || 0; i < job.checkpoint.site_queue.length; i += 1) {
              const item = job.checkpoint.site_queue[i];
              const url = item.url;
              if (job.checkpoint.fetched_urls.includes(url)) { job.checkpoint.site_queue_index = i + 1; await save(); continue; }
              if ((job.usage.page || 0) + (job.usage.render || 0) >= config.maxPages) { note('page_budget_reached'); break; }
              const extracted = await fetchExtract(url);
              if (extracted) { job.checkpoint.pages.push(extracted); enqueueLinks(extracted, item.depth); }
              job.checkpoint.fetched_urls.push(url);
              job.checkpoint.site_queue_index = i + 1; await save();
            }
            const officialPages = job.checkpoint.pages.filter(p => sameHost(p.url, best));
            job.result.identity = matchCompany(source, officialPages);
            if (job.checkpoint.domain_ambiguous) { job.result.identity.status = 'candidate'; job.result.identity.reasons.push('competing_domain_candidates'); }
            const confirmed = job.result.identity.status === 'confirmed';
            const attach = item => ({ ...item, company_attribution: confirmed ? 'matched_company' : 'candidate_company', observed_at: now().toISOString(), verification: 'not_verified' });
            job.result.channels = {
              emails: unique(officialPages.flatMap(p => p.emails || []).map(attach), x => x.value.toLowerCase()),
              phones: unique(officialPages.flatMap(p => p.phones || []).map(attach), x => x.value),
              socials: unique(officialPages.flatMap(p => p.socials || []).map(attach), x => x.url),
            };
            job.result.people = unique(officialPages.flatMap(p => p.people || []).map(attach), x => `${x.name}:${x.email || ''}`).slice(0, 20);
          }
          job.stage = 'discover_people'; await save();
        }
        if (job.stage === 'discover_people') {
          if (job.result.identity.status === 'confirmed' && job.result.website) {
            const provider = config.contactProvider || 'apollo';
            const host = new URL(job.result.website).hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
            const domain = provider === 'prospeo' ? companyDomain(host) : host;
            if (!domain) note('contact_domain_not_eligible');
            const found = await cached('people_search', { provider, domain, limit: 3 }, () => contacts.searchPeople({ domain, company: source.company_raw, limit: 3 }, context));
            recordProvider('people_search', found);
            for (const person of (found.people || []).slice(0, config.maxPeople || 3)) {
              const reveal = provider === 'prospeo' ? config.allowContactReveal && config.allowPhoneReveal : config.allowPaidEnrichment;
              if (!reveal) { upsertProviderPerson(job.result.people, person, provider); continue; }
              const input = provider === 'prospeo' ? { provider, domain, person_id: person.provider_id, mobile: true } : { provider, domain, person };
              const enriched = await cached('contact_enrich', input, () => contacts.enrichPerson(person, context));
              recordProvider('contact_enrich', enriched);
              upsertProviderPerson(job.result.people, enriched.person || person, provider);
            }
          } else { job.result.provider_status.people_search = 'identity_not_confirmed'; }
          job.stage = 'validate'; await save();
        }
        if (job.stage === 'validate') {
          if (config.allowEmailVerification && job.result.identity.status === 'confirmed') {
            const emails = unique([...job.result.channels.emails.map(e => e.value), ...job.result.people.map(p => p.work_email || p.email).filter(Boolean)], x => x).slice(0, 3);
            for (const email of emails) {
              const verified = await cached('email_verify', email, () => contacts.verifyEmail(email, context), 7 * 86400000);
              recordProvider('email_verify', verified);
              job.result.verifications ||= [];
              job.result.verifications.push({ email, ...verified });
            }
          } else { job.result.provider_status.email_verify = 'disabled'; }
          job.stage = 'complete';
          const hasChannels = Object.values(job.result.channels).some(v => v.length);
          job.status = job.result.identity.status === 'unresolved' ? 'unresolved' : job.result.identity.status === 'confirmed' && hasChannels ? 'completed' : 'partial';
          if (job.result.provider_status.people_search !== 'ok') note('procurement_contact_enrichment_not_completed');
          note('Public channels and website-listed roles are not deliverability, current-employment or phone-ownership verification');
          job.result.coverage = { company_identity: job.result.identity.status, public_channels: hasChannels, procurement_contact_verified: false, email_deliverability_verified: (job.result.verifications || []).some(v => v.verification?.status === 'valid') };
          job.finished_at = now().toISOString(); await save();
          job.refresh_after = new Date(now().getTime() + (job.status === 'completed' ? 30 : 7) * 86400000).toISOString();
          const transient = job.result.limitations.some(reason => /^(?:search_restricted|failed:|thin:)/.test(reason));
          if (transient && !hasChannels && job.attempts < 3) {
            job.status = 'retry_wait'; job.retry_from_start = true;
            job.next_attempt_at = new Date(now().getTime() + 60000 * job.attempts).toISOString();
          }
          await save();
        }
      } catch (error) {
        if (error.code === 'STOPPED' || signal?.aborted) { job.status = 'queued'; job.updated_at = now().toISOString(); await store.putJob(job); throw Object.assign(new Error('Run stopped'), { code: 'STOPPED' }); }
        if (error.code?.startsWith('STORE_')) throw error;
        if (job.checkpoint.pages.length && !job.result.website) {
          const best = job.checkpoint.pages.map(page => ({ page, match: matchCompany(source, [page]) })).sort((a, b) => b.match.score - a.match.score)[0];
          job.result.website = best.page.url; job.result.identity = best.match;
        }
        if (job.result.website && !Object.values(job.result.channels).some(values => values.length)) {
          const pages = job.checkpoint.pages.filter(page => sameHost(page.url, job.result.website));
          for (const kind of ['emails', 'phones', 'socials']) job.result.channels[kind] = unique(pages.flatMap(page => page[kind] || []).map(value => ({ ...value, company_attribution: job.result.identity.status === 'confirmed' ? 'matched_company' : 'candidate_company', verification: 'not_verified' })), value => value.value || value.url);
          job.result.people = pages.flatMap(page => page.people || []);
        }
        job.error = safeError(error);
        note(job.error);
        if (['PROVIDER_BALANCE_INSUFFICIENT', 'PILOT_BUDGET_EXHAUSTED'].includes(error.code)) job.resume_requires_configuration = true;
        if (job.pending_request) { job.status = 'partial'; note('provider_request_uncertain_requires_reconciliation'); }
        else if (['COMPANY_BUDGET_EXCEEDED', 'PROVIDER_ACCOUNT_NOT_READY', 'PROVIDER_BALANCE_INSUFFICIENT', 'PILOT_BUDGET_EXHAUSTED'].includes(error.code)) { job.status = 'partial'; job.refresh_after = new Date(now().getTime() + 7 * 86400000).toISOString(); }
        else if (job.attempts >= 3 && error.code !== 'BUDGET_EXCEEDED') { job.status = 'failed'; job.refresh_after = new Date(now().getTime() + 7 * 86400000).toISOString(); }
        else { job.status = error.code === 'BUDGET_EXCEEDED' ? 'budget_wait' : 'retry_wait'; job.next_attempt_at = new Date(now().getTime() + (error.code === 'BUDGET_EXCEEDED' ? error.retry_after_ms || 86400000 : 60000)).toISOString(); }
        await save();
      }
      summary.jobs.push(job); logger({ source_id: source.id, status: job.status, stage: job.stage, usage: job.usage });
    }
  } finally { clearInterval(timer); await store.release(owner); }
  summary.finished_at = now().toISOString();
  return summary;
}
function sameHost(left, right) { try { const host = value => new URL(value).hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, ''); return host(left) === host(right); } catch (_) { return false; } }
module.exports = { runBatch, sameHost, safeError };
