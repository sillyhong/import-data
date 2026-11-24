'use strict';

const axios = require('axios');
const { createHash } = require('node:crypto');

const APOLLO_SEARCH = 'https://api.apollo.io/api/v1/mixed_people/api_search';
const APOLLO_ENRICH = 'https://api.apollo.io/api/v1/people/match';
const HUNTER_VERIFY = 'https://api.hunter.io/v2/email-verifier';
const TARGET_TITLES = ['purchasing manager', 'procurement manager', 'sourcing manager',
  'supply chain manager', 'buyer', 'category manager', 'owner', 'managing director', 'sales manager'];
const PRIVATE_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'outlook.com',
  'hotmail.com', 'live.com', 'icloud.com', 'aol.com', 'proton.me', 'protonmail.com', 'qq.com', '163.com']);
const HUNTER_STATUSES = new Set(['valid', 'invalid', 'accept_all', 'webmail', 'disposable', 'unknown']);

function clean(value, max = 500) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
}

function domainOf(value) {
  const input = clean(value);
  if (!input || /[\s@]/.test(input)) return undefined;
  try {
    const url = new URL(input.includes('://') ? input : `https://${input}`);
    const hostname = url.hostname.toLowerCase().replace(/^www\./, '');
    return /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(hostname) ? hostname : undefined;
  } catch { return undefined; }
}

function emailOf(value) {
  const email = clean(value, 254);
  return email && /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email) ? email : undefined;
}

function safeRequestId(response) {
  const candidate = response?.data?.request_id || response?.headers?.['x-request-id'];
  return typeof candidate === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(candidate) ? candidate : undefined;
}

function requestKey(provider, operation, input) {
  return `${provider}:${operation}:${createHash('sha256').update(JSON.stringify(input)).digest('hex')}`;
}

function normalizePerson(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const person = {
    source_provider: 'apollo',
    status: 'provider_reported_unverified',
    employment_status: 'unconfirmed',
  };
  const name = clean(raw.name) || [clean(raw.first_name), clean(raw.last_name)].filter(Boolean).join(' ') || undefined;
  if (name) person.name = name;
  // Search may return last_name_obfuscated. It must never be presented as a full surname.
  if (!raw.name && !raw.last_name && raw.last_name_obfuscated) person.name_incomplete = true;
  if (clean(raw.title)) person.title = clean(raw.title);
  if (clean(raw.id || raw.person_id)) person.provider_id = clean(raw.id || raw.person_id);
  const linkedIn = clean(raw.linkedin_url);
  if (linkedIn && /^https:\/\/(?:[a-z]{2,3}\.)?(?:www\.)?linkedin\.com\/in\//i.test(linkedIn)) person.linkedin_url = linkedIn;
  const email = emailOf(raw.email);
  const personal = new Set((Array.isArray(raw.personal_emails) ? raw.personal_emails : []).map(v => String(v).toLowerCase()));
  if (email && !PRIVATE_DOMAINS.has(email.split('@')[1].toLowerCase()) && !personal.has(email.toLowerCase()) && raw.email_type !== 'personal') {
    person.work_email = email;
    person.email_verification = 'unverified';
    if (clean(raw.email_status)) person.provider_email_status = clean(raw.email_status);
  }
  const phone = (Array.isArray(raw.phone_numbers) ? raw.phone_numbers : [])
    .map(p => typeof p === 'string' ? p : p?.sanitized_number || p?.raw_number).find(v => clean(v));
  if (phone) person.phone = { value: clean(phone, 100), type: 'unknown', status: 'provider_reported_unverified', ownership_verified: false };
  const organization = raw.organization;
  if (organization && typeof organization === 'object') {
    person.organization = {};
    if (clean(organization.name)) person.organization.name = clean(organization.name);
    if (domainOf(organization.primary_domain)) person.organization.domain = domainOf(organization.primary_domain);
    if (!Object.keys(person.organization).length) delete person.organization;
  }
  return person.name || person.provider_id ? person : null;
}

function createApolloProvider(config = {}, dependencies = {}) {
  const http = dependencies.httpClient || axios;
  const log = dependencies.logger || (() => {});
  const now = dependencies.now || (() => new Date().toISOString());
  const timeout = Number.isFinite(config.requestTimeoutMs) ? Math.max(1000, config.requestTimeoutMs) : 30000;
  const apolloKey = clean(config.apolloApiKey, 1000);
  const hunterKey = clean(config.hunterApiKey, 1000);

  function emit(provider, operation, status, httpStatus) {
    // Whitelisted fields only: no API key, URL/query, email, person, or raw Axios error.
    try { log({ event: 'contact_provider_response', provider, operation, status,
      ...(Number.isInteger(httpStatus) ? { http_status: httpStatus } : {}), at: now() }); } catch { /* logging cannot alter the job */ }
  }

  async function request(provider, operation, kind, input, options, context = {}) {
    if (typeof context.beforeRequest === 'function') {
      // Reservation failures deliberately propagate: no request may escape a denied budget.
      await context.beforeRequest({ kind, key: requestKey(provider, operation, input) });
    }
    try {
      const response = await http.request({ ...options, timeout, signal: context.signal,
        maxRedirects: 0, maxContentLength: 2 * 1024 * 1024,
        validateStatus: () => true });
      const request_id = safeRequestId(response);
      if (response.status >= 200 && response.status < 300) return { response, ...(request_id ? { request_id } : {}) };
      const result = { status: 'restricted', error: { code: 'PROVIDER_HTTP_ERROR', http_status: response.status,
        retryable: response.status === 429 || response.status >= 500 }, ...(request_id ? { request_id } : {}) };
      emit(provider, operation, result.status, response.status);
      return { result };
    } catch (error) {
      if (error?.code === 'BUDGET_EXCEEDED') throw error;
      const cancelled = context.signal?.aborted || error?.code === 'ERR_CANCELED' || error?.name === 'AbortError';
      const result = { status: 'restricted', error: { code: cancelled ? 'REQUEST_ABORTED' : 'PROVIDER_NETWORK_ERROR', retryable: !cancelled } };
      emit(provider, operation, result.status);
      return { result };
    }
  }

  async function searchPeople({ domain, limit = 3 } = {}, context = {}) {
    if (!apolloKey) return { status: 'not_configured', people: [], error: { code: 'APOLLO_KEY_MISSING' } };
    const normalizedDomain = domainOf(domain);
    if (!normalizedDomain) return { status: 'no_match', people: [], error: { code: 'CONFIRMED_DOMAIN_REQUIRED' } };
    const count = Number.isInteger(limit) ? Math.min(10, Math.max(1, limit)) : 3;
    const input = { q_organization_domains_list: [normalizedDomain], person_titles: TARGET_TITLES,
      include_similar_titles: true, page: 1, per_page: count };
    const outcome = await request('apollo', 'search', 'people_search', input,
      { method: 'POST', url: APOLLO_SEARCH, headers: { 'x-api-key': apolloKey, 'Content-Type': 'application/json' }, data: input }, context);
    if (outcome.result) return { ...outcome.result, people: [] };
    const body = outcome.response.data;
    const people = (Array.isArray(body?.people) ? body.people : []).map(normalizePerson).filter(Boolean).slice(0, count);
    const result = { status: outcome.response.status === 202 ? 'pending' : people.length ? 'ok' : 'no_match',
      people, ...(outcome.request_id ? { request_id: outcome.request_id } : {}) };
    if (body?.error || body?.errors) { result.status = 'restricted'; result.people = []; result.error = { code: 'PROVIDER_REPORTED_ERROR' }; }
    emit('apollo', 'search', result.status, outcome.response.status);
    return result;
  }

  async function enrichPerson(person = {}, context = {}) {
    if (!apolloKey) return { status: 'not_configured', error: { code: 'APOLLO_KEY_MISSING' } };
    if (config.allowPaidEnrichment !== true) return { status: 'not_configured', error: { code: 'PAID_ENRICHMENT_DISABLED' } };
    const input = { reveal_personal_emails: false, reveal_phone_number: false,
      run_waterfall_email: false, run_waterfall_phone: false };
    const id = clean(person.provider_id);
    const domain = domainOf(person.domain || person.organization?.domain);
    if (id) input.id = id;
    else if (clean(person.linkedin_url) && /^https:\/\/(?:[a-z]{2,3}\.)?(?:www\.)?linkedin\.com\/in\//i.test(person.linkedin_url)) input.linkedin_url = person.linkedin_url;
    else if (clean(person.name) && domain && !person.name_incomplete) { input.name = clean(person.name); input.domain = domain; }
    else return { status: 'no_match', error: { code: 'PERSON_IDENTIFIER_REQUIRED' } };
    const outcome = await request('apollo', 'enrich', 'contact_enrich', input,
      { method: 'POST', url: APOLLO_ENRICH, headers: { 'x-api-key': apolloKey, 'Content-Type': 'application/json' }, data: input }, context);
    if (outcome.result) return outcome.result;
    const body = outcome.response.data;
    const normalized = normalizePerson(body?.person);
    let status = outcome.response.status === 202 ? 'pending' : body?.match_confidence === 'none' || !normalized ? 'no_match' : 'ok';
    if (body?.error || body?.errors) status = 'restricted';
    const result = { status, ...(status === 'ok' && normalized ? { person: normalized } : {}),
      ...(outcome.request_id ? { request_id: outcome.request_id } : {}),
      ...(['high', 'medium', 'low', 'none'].includes(body?.match_confidence) ? { match_confidence: body.match_confidence } : {}),
      ...(status === 'restricted' ? { error: { code: 'PROVIDER_REPORTED_ERROR' } } : {}) };
    emit('apollo', 'enrich', status, outcome.response.status);
    return result;
  }

  async function verifyEmail(value, context = {}) {
    if (!hunterKey) return { status: 'not_configured', error: { code: 'HUNTER_KEY_MISSING' } };
    if (config.allowEmailVerification !== true) return { status: 'not_configured', error: { code: 'EMAIL_VERIFICATION_DISABLED' } };
    const email = emailOf(value);
    if (!email) return { status: 'no_match', error: { code: 'INVALID_EMAIL_INPUT' } };
    const outcome = await request('hunter', 'verify', 'email_verify', { email: email.toLowerCase() },
      { method: 'GET', url: HUNTER_VERIFY, headers: { 'X-API-KEY': hunterKey }, params: { email } }, context);
    if (outcome.result) return outcome.result;
    const body = outcome.response.data;
    const raw = body?.data;
    if (emailOf(raw?.email) && raw.email.toLowerCase() !== email.toLowerCase()) {
      emit('hunter', 'verify', 'no_match', outcome.response.status);
      return { status: 'no_match', error: { code: 'EMAIL_RESPONSE_MISMATCH' },
        verification: { email, source_provider: 'hunter', status: 'unknown', verified: false, observed_at: now() } };
    }
    const verificationStatus = clean(raw?.status);
    const pending = outcome.response.status === 202 || verificationStatus === 'pending';
    const known = HUNTER_STATUSES.has(verificationStatus);
    const verification = { email, source_provider: 'hunter', status: pending ? 'pending' : known ? verificationStatus : 'unknown',
      verified: !pending && verificationStatus === 'valid', observed_at: now() };
    if (typeof raw?.score === 'number') verification.score = raw.score;
    if (clean(raw?.verification?.date)) verification.provider_verified_at = clean(raw.verification.date);
    let status = pending ? 'pending' : raw && known ? 'ok' : 'no_match';
    if (body?.errors || body?.error) status = 'restricted';
    const result = { status, verification, ...(outcome.request_id ? { request_id: outcome.request_id } : {}),
      ...(status === 'restricted' ? { error: { code: 'PROVIDER_REPORTED_ERROR' } } : {}) };
    emit('hunter', 'verify', status, outcome.response.status);
    return result;
  }

  return { searchPeople, enrichPerson, verifyEmail, close: async () => {} };
}

function createContactProvider(config = {}, dependencies = {}) {
  const provider = config.contactProvider || 'prospeo';
  const legacy = createApolloProvider(config, dependencies);
  if (provider === 'apollo') return legacy;
  if (provider === 'none') return {
    searchPeople: async () => ({ status: 'not_configured', people: [], error: { code: 'CONTACT_PROVIDER_DISABLED' } }),
    enrichPerson: async () => ({ status: 'not_configured', error: { code: 'CONTACT_PROVIDER_DISABLED' } }),
    verifyEmail: legacy.verifyEmail, close: legacy.close,
  };
  if (provider !== 'prospeo') throw new Error('Unsupported contact provider');
  const prospeo = require('./prospeo').createProspeoProvider(config, dependencies);
  return { ...prospeo, verifyEmail: legacy.verifyEmail,
    close: async () => { await Promise.all([prospeo.close(), legacy.close()]); } };
}

module.exports = { createContactProvider };
