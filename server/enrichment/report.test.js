'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeJob } = require('./report');

test('company switchboard and a sales contact do not count as a procurement phone', () => {
  const report = summarizeJob({ source: { id: '1', company_raw: 'Acme' }, status: 'completed', result: {
    identity: { status: 'confirmed' }, website: 'https://acme.example',
    channels: { phones: [{ value: '+1 212 555 0100', source_url: 'https://acme.example/contact', status: 'observed_public' }] },
    people: [{ name: 'Ava Patel', title: 'Sales Manager', phone: '+1 212 555 0111' }],
  } });
  assert.equal(report.coverage.public_phones, 1);
  assert.equal(report.fields.sales_people.length, 1);
  assert.equal(report.coverage.procurement_people, 0);
  assert.equal(report.coverage.procurement_phone_observations, 0);
  assert.ok(report.missing_reasons.includes('no_procurement_person_phone_observed'));
});

test('named purchasing role and phone remain an observed association with source, not verified ownership', () => {
  const report = summarizeJob({ result: {
    identity: { status: 'candidate' }, channels: {},
    people: [{ name: 'Jordan Smith', title: 'Purchasing Manager', phone: '+1 212 555 0122', source_url: 'https://acme.example/team', status: 'observed_public' }],
  } });
  assert.equal(report.coverage.procurement_people, 1);
  assert.equal(report.coverage.procurement_phone_observations, 1);
  assert.equal(report.coverage.procurement_contact_verified, false);
  assert.equal(report.fields.procurement_phone_observations[0].phone.ownership_verified, false);
  assert.equal(report.fields.procurement_phone_observations[0].source_url, 'https://acme.example/team');
  assert.ok(report.missing_reasons.includes('company_website_not_confirmed'));
});

test('summary exposes only allowed business fields, including provider blockers', () => {
  const report = summarizeJob({ private_key: 'DO_NOT_EXPOSE', source: { id: '1', company_raw: 'Acme', product_samples: ['PRIVATE_TRADE'] }, result: {
    provider_status: { people_search: 'not_configured' },
    people: [{ name: 'Ava Patel', title: 'Buyer', api_key: 'DO_NOT_EXPOSE', company_match: 'provider_alias_matched', organization: { name: 'Acme Parent', domain: 'brand.com', primary_domain: 'parent.com', api_key: 'DO_NOT_EXPOSE' }, phone: { value: '+12125550100', type: 'unknown', ownership_verified: false, raw_response: 'DO_NOT_EXPOSE' } }],
  } });
  assert.ok(report.missing_reasons.includes('people_provider_not_configured'));
  assert.equal(report.fields.people[0].company_match, 'provider_alias_matched');
  assert.deepEqual(report.fields.people[0].organization, { name: 'Acme Parent', domain: 'brand.com', primary_domain: 'parent.com' });
  assert.doesNotMatch(JSON.stringify(report), /DO_NOT_EXPOSE|PRIVATE_TRADE/);
});

test('incomplete names and sales of procurement software are not counted as named buyers', () => {
  const report = summarizeJob({ result: { people: [
    { provider_id: 'p1', title: 'Purchasing Manager', phone: '+12125550100' },
    { name: 'Ava', name_incomplete: true, title: 'Buyer', phone: '+12125550101' },
    { name: 'Jordan Smith', title: 'Sales Director, Procurement Software', phone: '+12125550102' },
  ] } });
  assert.equal(report.coverage.procurement_people, 0);
  assert.equal(report.coverage.procurement_phone_observations, 0);
  assert.equal(report.fields.people.length, 3);
  assert.equal(report.fields.people[1].name_incomplete, true);
  assert.equal(report.fields.sales_people.length, 1);
  assert.ok(report.missing_reasons.includes('no_named_procurement_person_found'));
});
