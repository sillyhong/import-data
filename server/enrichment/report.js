'use strict';

const PROCUREMENT = /\b(?:procurement|purchas(?:ing|e)|buyer|sourcing|supply chain)\b/i;
const SALES = /\b(?:sales|account executive|business development)\b/i;

function channelView(channel = {}) {
  const result = {};
  for (const key of ['value', 'url', 'platform', 'source_url', 'source_provider', 'status', 'company_attribution', 'verification', 'context', 'type', 'ownership_verified', 'provider_verification_status']) {
    if (channel[key] !== undefined) result[key] = channel[key];
  }
  return result;
}

function personView(person = {}) {
  const result = {};
  for (const key of ['name', 'name_incomplete', 'title', 'work_email', 'email', 'linkedin_url', 'source_url', 'source_provider', 'provider_id', 'status', 'employment_status', 'company_attribution', 'company_match', 'email_verification', 'provider_email_status']) {
    if (person[key] !== undefined) result[key] = person[key];
  }
  if (person.organization && typeof person.organization === 'object') {
    result.organization = {};
    for (const key of ['name', 'domain', 'primary_domain']) if (person.organization[key] !== undefined) result.organization[key] = person.organization[key];
  }
  if (person.phone) {
    result.phone = typeof person.phone === 'string'
      ? { value: person.phone, type: 'unknown', ownership_verified: false }
      : channelView(person.phone);
  }
  return result;
}

function summarizeJob(job = {}) {
  const result = job.result || {};
  const channels = result.channels || {};
  const people = (result.people || []).map(personView);
  // A sales title mentioning a procurement product is not evidence of buying responsibility.
  // Mixed sales/buying roles remain visible in people, but are not counted as confirmed role scope.
  const procurement = people.filter(person => typeof person.name === 'string' && person.name.trim() &&
    !person.name_incomplete && !/[*•]/.test(person.name) &&
    PROCUREMENT.test(person.title || '') && !SALES.test(person.title || ''));
  const procurementPhones = procurement.filter(person => person.phone?.value).map(person => ({
    name: person.name, title: person.title, phone: person.phone,
    source_url: person.source_url, source_provider: person.source_provider,
    status: 'role_phone_association_unverified',
  }));
  const emails = (channels.emails || []).map(channelView);
  const phones = (channels.phones || []).map(channelView);
  const socials = (channels.socials || []).map(channelView);
  const missing = [];
  if (result.identity?.status !== 'confirmed') missing.push('company_website_not_confirmed');
  if (!phones.length) missing.push('no_public_company_phone_found');
  if (!procurement.length) missing.push('no_named_procurement_person_found');
  if (!procurementPhones.length) missing.push('no_procurement_person_phone_observed');
  if (result.provider_status?.people_search === 'not_configured') missing.push('people_provider_not_configured');
  if (result.provider_status?.people_search === 'identity_not_confirmed') missing.push('people_search_blocked_by_unconfirmed_company');
  return {
    id: job.id, source_id: job.source?.id, company: job.source?.company_raw,
    status: job.status, stage: job.stage, usage: job.usage, updated_at: job.updated_at,
    ...(job.error ? { error: job.error } : {}), ...(job.resume_requires_configuration ? { resume_requires_configuration: true } : {}),
    previous_result_available: Boolean(job.previous_result),
    website: result.website || null, identity: result.identity || { status: 'unresolved' },
    fields: {
      public_emails: emails, public_phones: phones, socials,
      procurement_people: procurement, procurement_phone_observations: procurementPhones,
      sales_people: people.filter(person => SALES.test(person.title || '')), people,
    },
    coverage: {
      website_confirmed: result.identity?.status === 'confirmed', public_emails: emails.length,
      public_phones: phones.length, socials: socials.length,
      procurement_people: procurement.length, procurement_phone_observations: procurementPhones.length,
      procurement_contact_verified: result.coverage?.procurement_contact_verified === true,
    },
    missing_reasons: missing, provider_status: result.provider_status || {}, provider_diagnostics: result.provider_diagnostics || {},
    limitations: result.limitations || [], search_tiers: job.checkpoint?.tier_history || [],
  };
}

module.exports = { summarizeJob };
