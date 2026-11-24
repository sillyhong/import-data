'use strict';

function failure(code, provider, reason, retryAfterMs) {
  return Object.assign(new Error(code), { code, provider, reason,
    ...(Number.isFinite(retryAfterMs) ? { retry_after_ms: Math.max(1, retryAfterMs) } : {}) });
}
function stopped(signal) {
  if (signal?.aborted) throw Object.assign(new Error('Run stopped'), { code: 'STOPPED' });
}
async function delay(ms, signal) {
  stopped(signal);
  await new Promise((resolve, reject) => {
    const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); resolve(); };
    const cancel = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); reject(Object.assign(new Error('Run stopped'), { code: 'STOPPED' })); };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}
function nonnegative(value) { return Number.isSafeInteger(value) && value >= 0; }

function createProviderGuard({ config, store, web, contacts, signal, nowMs = Date.now, wait = delay }) {
  const checks = new Map();
  const available = new Map();
  const accountContext = { signal, beforeRequest: async () => stopped(signal) };
  let prospeoNotBefore = 0;

  async function inspect(provider) {
    stopped(signal);
    let response;
    if (provider === 'serpapi') {
      if (!config.serpapiApiKey) return { provider, status: 'not_configured', reason: 'SERPAPI_KEY_MISSING' };
      if (typeof web.readSearchAccount !== 'function') return { provider, status: 'blocked', reason: 'ACCOUNT_CHECK_UNAVAILABLE' };
      response = await web.readSearchAccount(accountContext);
    } else {
      if (!config.prospeoApiKey) return { provider, status: 'not_configured', reason: 'PROSPEO_KEY_MISSING' };
      if (typeof contacts.readAccount !== 'function') return { provider, status: 'blocked', reason: 'ACCOUNT_CHECK_UNAVAILABLE' };
      response = await contacts.readAccount(accountContext);
      prospeoNotBefore = nowMs() + 1100;
    }
    if (response?.status !== 'ok') return { provider, status: response?.status === 'not_configured' ? 'not_configured' : 'blocked', reason: 'ACCOUNT_CHECK_FAILED' };
    const account = response.account || response;
    if (provider === 'serpapi') {
      const free = /^free(?:\s+plan)?$/i.test(account.plan_name || '') && account.plan_monthly_price === 0 &&
        nonnegative(account.searches_per_month) && account.searches_per_month > 0 && account.searches_per_month <= 250 &&
        nonnegative(account.total_searches_left) &&
        (!account.account_status || /^active$/i.test(account.account_status));
      if (!free) return { provider, status: 'blocked', reason: 'FREE_PLAN_NOT_CONFIRMED' };
      const hourUsage = Math.max(nonnegative(account.this_hour_searches) ? account.this_hour_searches : 0,
        nonnegative(account.last_hour_searches) ? account.last_hour_searches : 0);
      const hourLimit = nonnegative(account.account_rate_limit_per_hour) ? account.account_rate_limit_per_hour : 50;
      available.set(provider, { remaining: account.total_searches_left, hourRemaining: Math.max(0, hourLimit - hourUsage) });
      return { provider, status: 'ready', plan: account.plan_name, remaining: account.total_searches_left,
        hourly_remaining: Math.max(0, hourLimit - hourUsage), trial_limit: config.pilotSearchLimit };
    }
    if (!/^free$/i.test(account.current_plan || '') || !nonnegative(account.remaining_credits)) return { provider, status: 'blocked', reason: 'FREE_PLAN_NOT_CONFIRMED' };
    available.set(provider, { remaining: account.remaining_credits });
    return { provider, status: 'ready', plan: account.current_plan, remaining_credits: account.remaining_credits,
      trial_credit_limit: config.pilotCreditLimit };
  }

  async function ensure(provider) {
    const cached = checks.get(provider);
    if (cached && nowMs() - cached.at < 60000) return cached.value;
    const value = await inspect(provider);
    checks.set(provider, { value, at: nowMs() });
    return value;
  }

  async function preflight({ includeContacts = config.contactProvider === 'prospeo' && config.allowContactReveal } = {}) {
    const result = {};
    if (config.searchTiers.some(tier => tier.provider === 'serpapi')) result.serpapi = await ensure('serpapi');
    if (includeContacts && config.contactProvider === 'prospeo') result.prospeo = await ensure('prospeo');
    return { ready: Object.values(result).every(check => check.status === 'ready'), accounts: result,
      cash_budget_usd: 0, automatically_purchase: false };
  }

  function cost(metadata) {
    if (metadata.provider === 'serpapi' && metadata.kind === 'search') return 1;
    if (metadata.provider === 'prospeo' && metadata.kind === 'people_search') return 1;
    if (metadata.provider === 'prospeo' && metadata.kind === 'contact_enrich') return 10;
    return 0;
  }

  async function prepare(metadata) {
    const amount = cost(metadata);
    if (!amount) return;
    const check = await ensure(metadata.provider);
    if (check.status !== 'ready') throw failure('PROVIDER_ACCOUNT_NOT_READY', metadata.provider, check.reason);
    const room = available.get(metadata.provider);
    if (room.remaining < amount) throw failure('PROVIDER_BALANCE_INSUFFICIENT', metadata.provider, 'ACCOUNT_BALANCE_INSUFFICIENT');
    if (metadata.provider === 'serpapi' && room.hourRemaining < 1) throw failure('BUDGET_EXCEEDED', metadata.provider, 'ACCOUNT_HOURLY_QUOTA', 3600000);
    if (metadata.provider === 'prospeo' && prospeoNotBefore > nowMs()) await wait(prospeoNotBefore - nowMs(), signal);
    stopped(signal);
  }

  async function reserve(metadata, operation = {}) {
    const amount = cost(metadata);
    if (!amount) return;
    await prepare(metadata);
    if (typeof store.reserveBudget !== 'function') throw failure('STORE_BUDGET_UNAVAILABLE', metadata.provider, 'ATOMIC_BUDGET_REQUIRED');
    const scope = config.budgetScope;
    const limits = metadata.provider === 'serpapi' ? [
      { bucket: `${scope}:serpapi_searches`, amount: 1, limit: config.pilotSearchLimit },
      { bucket: 'serpapi:rolling_hour', amount: 1, limit: config.serpapiHourlyLimit, windowMs: 3600000 },
    ] : [
      { bucket: `${scope}:prospeo_credits`, amount, limit: config.pilotCreditLimit },
      { bucket: `${scope}:prospeo_search_pages`, amount: metadata.kind === 'people_search' ? 1 : 0, limit: 3 },
      { bucket: 'prospeo:spacing', amount: 1, limit: 1, windowMs: 1100 },
      { bucket: `prospeo:${metadata.kind}:minute`, amount: 1, limit: 20, windowMs: 60000 },
      { bucket: `prospeo:${metadata.kind}:day`, amount: 1, limit: 50, windowMs: 86400000 },
    ].filter(limit => limit.amount > 0);
    const reservation = {
      key: operation.request_key, nowMs: nowMs(), limits,
      ...(metadata.provider === 'prospeo' ? { intentKey: operation.intent_key,
        intent: { kind: metadata.kind, provider: metadata.provider, job_id: operation.job_id, cache_key: operation.cache_key } } : {}),
    };
    if (!reservation.key || metadata.provider === 'prospeo' && !reservation.intentKey) throw failure('STORE_INVALID_USAGE', metadata.provider, 'STABLE_REQUEST_INTENT_REQUIRED');
    for (;;) {
      stopped(signal);
      reservation.nowMs = nowMs();
      const result = await store.reserveBudget(reservation);
      if (result.allowed) {
        if (!result.reused) {
          const room = available.get(metadata.provider);
          room.remaining -= amount;
          if (metadata.provider === 'serpapi') room.hourRemaining -= 1;
        }
        return;
      }
      if (result.reason === 'provider_pending') throw failure('PROVIDER_REQUEST_UNCERTAIN', metadata.provider, 'EXISTING_PROVIDER_INTENT');
      if (result.retry_after_ms > 0 && result.retry_after_ms <= 2000) {
        await wait(result.retry_after_ms, signal);
        continue;
      }
      throw failure(result.retry_after_ms ? 'BUDGET_EXCEEDED' : 'PILOT_BUDGET_EXHAUSTED', metadata.provider, 'PERSISTED_PROVIDER_BUDGET', result.retry_after_ms);
    }
  }

  return { preflight, prepare, reserve };
}

module.exports = { createProviderGuard };
