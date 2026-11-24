'use strict';

const axios = require('axios');
const { createHash } = require('node:crypto');
const { companyDomain } = require('./domain');

const BASE = 'https://api.prospeo.io';
const TITLES = ['purchasing', 'procurement', 'sourcing', 'supply chain', 'buyer', 'sales manager', 'sales director', 'account executive', 'business development'];
const PROCUREMENT = /\b(?:procurement|purchas(?:ing|e)|sourcing|supply chain|buyer)\b/i;
const SALES = /\b(?:sales|account executive|business development)\b/i;
const PRIVATE_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'live.com', 'icloud.com', 'aol.com', 'proton.me', 'protonmail.com', 'qq.com', '163.com']);
const KNOWN_ERRORS = new Set(['INVALID_FILTERS', 'PLAN_REQUIRED', 'NO_RESULTS', 'NO_MATCH', 'INSUFFICIENT_CREDITS', 'INVALID_API_KEY', 'INVALID_REQUEST', 'INVALID_DATAPOINTS', 'SERVICE_TEMPORARILY_UNAVAILABLE', 'INTERNAL_ERROR']);

function clean(value, max = 500) { return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined; }
function identifier(value) { const id = clean(value, 100); return id && /^[a-zA-Z0-9_-]+$/.test(id) ? id : undefined; }
function requestKey(operation, input) { return `prospeo:${operation}:${createHash('sha256').update(JSON.stringify(input)).digest('hex')}`; }
function safeRequestId(response) {
  const value = response?.headers?.['x-request-id'] || response?.data?.request_id;
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value) ? value : undefined;
}

function normalizePerson(raw, company, expectedDomain, withContacts = false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !company || typeof company !== 'object') return null;
  const providerId = identifier(raw.person_id);
  const primaryDomains = [companyDomain(company.domain), companyDomain(company.website)].filter(Boolean);
  const aliases = (Array.isArray(company.other_websites) ? company.other_websites : []).slice(0, 50).map(companyDomain).filter(Boolean);
  const companyDomains = [...new Set([...primaryDomains, ...aliases])];
  if (!providerId || !companyDomains.includes(expectedDomain)) return null;
  const name = clean(raw.full_name) || [clean(raw.first_name), clean(raw.last_name)].filter(Boolean).join(' ');
  const person = { provider_id: providerId, source_provider: 'prospeo', status: 'provider_reported_unverified',
    employment_status: 'unconfirmed', company_match: primaryDomains.includes(expectedDomain) ? 'provider_domain_matched' : 'provider_alias_matched',
    organization: { domain: expectedDomain }, contact_availability: {
      mobile: raw.mobile?.status === 'VERIFIED', work_email: raw.email?.status === 'VERIFIED',
    } };
  if (name) person.name = name;
  if (clean(raw.current_job_title)) person.title = clean(raw.current_job_title);
  if (clean(company.name)) person.organization.name = clean(company.name);
  if (primaryDomains[0] && primaryDomains[0] !== expectedDomain) person.organization.primary_domain = primaryDomains[0];
  const linkedIn = clean(raw.linkedin_url);
  if (linkedIn && /^https:\/\/(?:[a-z]{2,3}\.)?(?:www\.)?linkedin\.com\/in\/[a-zA-Z0-9%_-]+\/?(?:\?[^\s]*)?$/i.test(linkedIn)) person.linkedin_url = linkedIn;
  if (withContacts) {
    const email = clean(raw.email?.email, 254);
    const emailDomain = email?.split('@')[1]?.toLowerCase();
    if (raw.email?.revealed === true && raw.email?.status === 'VERIFIED' && email && /^[^\s<>@*]+@[^\s<>@*]+\.[^\s<>@*]+$/.test(email)
      && !PRIVATE_DOMAINS.has(emailDomain) && raw.email?.type !== 'personal' && raw.email?.type !== 'private'
      && companyDomains.some(domain => emailDomain === domain || emailDomain?.endsWith(`.${domain}`))) {
      person.work_email = email.toLowerCase(); person.email_verification = 'unverified'; person.provider_email_status = 'VERIFIED';
    }
    const mobile = clean(raw.mobile?.mobile, 40);
    if (raw.mobile?.revealed === true && raw.mobile?.status === 'VERIFIED' && /^\+[1-9]\d{6,14}$/.test(mobile || '')) {
      person.phone = { value: mobile, type: 'mobile', source_provider: 'prospeo', status: 'provider_reported_unverified',
        provider_verification_status: 'VERIFIED', ownership_verified: false };
    }
  }
  return person;
}

function createProspeoProvider(config = {}, dependencies = {}) {
  const http = dependencies.httpClient || axios;
  const key = clean(config.prospeoApiKey, 1000);
  const timeout = Number.isFinite(config.requestTimeoutMs) ? Math.max(1000, config.requestTimeoutMs) : 15000;
  const log = dependencies.logger || (() => {});
  function emit(operation, result, status) {
    try { log({ event: 'contact_provider_response', provider: 'prospeo', operation, status: result.status,
      ...(Number.isInteger(status) ? { http_status: status } : {}) }); } catch { /* Logging must not change billing behavior. */ }
  }
  function failure(code, httpStatus, extra = {}) {
    return { status: 'restricted', provider: 'prospeo', error: { code,
      ...(Number.isInteger(httpStatus) ? { http_status: httpStatus } : {}), retryable: false, ...extra } };
  }
  async function request(operation, kind, creditCost, input, context = {}) {
    // Even Search spends credits. Never send or retry before the caller durably reserves them.
    await context.beforeRequest?.({ kind, provider: 'prospeo', creditCost, key: requestKey(operation, input) });
    let response;
    try {
      response = await http.request({ method: operation === 'account' ? 'GET' : 'POST',
        url: `${BASE}/${operation === 'account' ? 'account-information' : operation === 'search' ? 'search-person' : 'enrich-person'}`,
        headers: { 'X-KEY': key, 'Content-Type': 'application/json' }, ...(operation === 'account' ? {} : { data: input }),
        timeout, signal: context.signal, maxRedirects: 0, maxContentLength: 2 * 1024 * 1024, validateStatus: () => true });
    } catch (error) {
      const aborted = context.signal?.aborted || error?.code === 'ERR_CANCELED' || error?.name === 'AbortError';
      const result = failure(aborted ? 'REQUEST_ABORTED' : 'PROVIDER_NETWORK_ERROR', undefined, { request_uncertain: true });
      emit(operation, result); return { result };
    }
    const body = response.data;
    const request_id = safeRequestId(response);
    let result;
    if (response.status === 202) result = { status: 'pending', provider: 'prospeo' };
    else if (response.status === 429) result = failure('PROVIDER_RATE_LIMITED', 429, { retryable: true });
    else if (response.status >= 500) result = failure('PROVIDER_HTTP_ERROR', response.status, { request_uncertain: true });
    else if (body?.error === true) {
      const providerCode = KNOWN_ERRORS.has(body.error_code) ? body.error_code : 'UNKNOWN_PROVIDER_ERROR';
      if (['NO_MATCH', 'NO_RESULTS'].includes(providerCode)) result = { status: 'no_match', provider: 'prospeo', error: { code: providerCode } };
      else result = failure(`PROSPEO_${providerCode}`, response.status, { provider_code: providerCode,
        request_uncertain: ['INTERNAL_ERROR', 'SERVICE_TEMPORARILY_UNAVAILABLE', 'UNKNOWN_PROVIDER_ERROR'].includes(providerCode) });
    } else if (response.status < 200 || response.status >= 300) result = failure('PROVIDER_HTTP_ERROR', response.status, { request_uncertain: response.status >= 500 });
    else if (body?.error !== false) result = failure('PROVIDER_RESPONSE_INVALID', response.status, { request_uncertain: true });
    if (result) {
      if (request_id) result.request_id = request_id;
      emit(operation, result, response.status); return { result };
    }
    return { body, httpStatus: response.status, ...(request_id ? { request_id } : {}) };
  }
  function notConfigured(code) { return { status: 'not_configured', provider: 'prospeo', error: { code } }; }
  function enabled() {
    if (!key) return notConfigured('PROSPEO_KEY_MISSING');
    if (config.allowContactReveal !== true) return notConfigured('CONTACT_REVEAL_DISABLED');
    return null;
  }
  async function readAccount(context = {}) {
    if (!key) return notConfigured('PROSPEO_KEY_MISSING');
    const outcome = await request('account', 'account_check', 0, {}, context);
    if (outcome.result) return outcome.result;
    const raw = outcome.body.response;
    const plans = ['FREE', 'STARTER', 'GROWTH', 'PRO'];
    if (!raw || !plans.includes(raw.current_plan) || !Number.isSafeInteger(raw.remaining_credits) || raw.remaining_credits < 0) return failure('PROVIDER_ACCOUNT_RESPONSE_INVALID', outcome.httpStatus);
    const account = { current_plan: raw.current_plan, remaining_credits: raw.remaining_credits };
    for (const field of ['used_credits', 'current_team_members', 'next_quota_renewal_days']) if (Number.isSafeInteger(raw[field]) && raw[field] >= 0) account[field] = raw[field];
    if (typeof raw.next_quota_renewal_date === 'string' && /^\d{4}-\d{2}-\d{2}[ T][\d:.+Z -]{5,35}$/.test(raw.next_quota_renewal_date)) account.next_quota_renewal_date = raw.next_quota_renewal_date;
    const result = { status: 'ok', provider: 'prospeo', account };
    emit('account', result, outcome.httpStatus); return result;
  }
  async function searchPeople({ domain, limit = 2 } = {}, context = {}) {
    const disabled = enabled(); if (disabled) return { ...disabled, people: [] };
    const expectedDomain = companyDomain(domain);
    if (!expectedDomain) return { status: 'no_match', provider: 'prospeo', people: [], error: { code: 'CONFIRMED_DOMAIN_REQUIRED' } };
    const count = Number.isInteger(limit) ? Math.min(3, Math.max(1, limit)) : 2;
    const input = { page: 1, filters: { company: { websites: { include: [expectedDomain] } }, person_job_title: { include: TITLES, match_mode: 'CONTAINS' } } };
    const outcome = await request('search', 'people_search', 1, input, context);
    if (outcome.result) return { ...outcome.result, people: [] };
    if (!Array.isArray(outcome.body.results)) return { ...failure('PROVIDER_RESPONSE_INVALID', outcome.httpStatus, { request_uncertain: true }), people: [] };
    const normalized = outcome.body.results.slice(0, 25).map(row => normalizePerson(row?.person, row?.company, expectedDomain)).filter(person => person && (PROCUREMENT.test(person.title || '') || SALES.test(person.title || '')));
    const rank = person => (PROCUREMENT.test(person.title || '') ? 0 : 10) + (person.contact_availability.mobile ? 0 : 1);
    const seen = new Set();
    const people = normalized.sort((a, b) => rank(a) - rank(b) || a.provider_id.localeCompare(b.provider_id)).filter(person => {
      if (seen.has(person.provider_id)) return false;
      seen.add(person.provider_id); return true;
    }).slice(0, count);
    const result = { status: people.length ? 'ok' : 'no_match', provider: 'prospeo', people, free: outcome.body.free === true,
      ...(outcome.request_id ? { request_id: outcome.request_id } : {}) };
    emit('search', result, outcome.httpStatus); return result;
  }
  async function enrichPerson(person = {}, context = {}) {
    const disabled = enabled(); if (disabled) return disabled;
    if (config.allowPhoneReveal !== true) return notConfigured('PHONE_REVEAL_DISABLED');
    const id = identifier(person.provider_id);
    const domain = companyDomain(person.organization?.domain);
    if (person.source_provider !== 'prospeo' || !id || !domain) return { status: 'no_match', provider: 'prospeo', error: { code: 'PROSPEO_PERSON_AND_DOMAIN_REQUIRED' } };
    const input = { only_verified_mobile: true, data: { person_id: id } };
    const outcome = await request('enrich', 'contact_enrich', 10, input, context);
    if (outcome.result) return outcome.result;
    const found = normalizePerson(outcome.body.person, outcome.body.company, domain, true);
    if (!found || found.provider_id !== id || !found.phone) return failure('PROVIDER_ENRICHMENT_RESPONSE_MISMATCH', outcome.httpStatus, { request_uncertain: true });
    const result = { status: 'ok', provider: 'prospeo', person: found, free_enrichment: outcome.body.free_enrichment === true,
      ...(outcome.request_id ? { request_id: outcome.request_id } : {}) };
    emit('enrich', result, outcome.httpStatus); return result;
  }
  return { searchPeople, enrichPerson, readAccount, close: async () => {} };
}

module.exports = { createProspeoProvider };
