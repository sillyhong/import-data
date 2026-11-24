'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildQueries, rankCandidates, matchCompany, chooseLinks } = require('./discovery');

const source = { company_raw: 'Acme Hardware LLC', address_raw: '123 Copper Road, Toronto, Canada', source_country: 'usa', product_samples: ['glass hardware'] };

test('queries derive only from raw source and remain finite', () => {
  const queries = buildQueries(source);
  assert.equal(queries.length <= 5, true);
  assert.equal(queries.every((query) => query.includes('Acme Hardware LLC')), true);
  assert.equal(queries.some((query) => query.includes('123 Copper Road')), true);
  assert.equal(queries[0], 'Acme Hardware LLC');
  assert.equal(buildQueries({ ...source, product_samples: [{ product_description: ['SHOWER HINGE', 'GLASS CLAMP'] }] }).some((query) => /SHOWER HINGE|GLASS CLAMP/.test(query)), false);
  assert.deepEqual(buildQueries({}), []);
  assert.equal(buildQueries({ company_raw: 'Another Ltd' }).some((query) => /acme/i.test(query)), false);
});

test('ranks plausible official website above trade directory and social profiles', () => {
  const candidates = rankCandidates(source, [
    { url: 'https://www.importgenius.com/acme', title: 'Acme Hardware LLC', snippet: source.address_raw },
    { url: 'https://acmehardware.example', title: 'Acme Hardware | Official Website', snippet: source.address_raw },
    { url: 'https://www.linkedin.com/company/acme', title: 'Acme Hardware', snippet: '' },
    { url: 'javascript:alert(1)' },
  ]);
  assert.equal(candidates[0].url, 'https://acmehardware.example/');
  assert.equal(candidates[0].score > 0, true);
  assert.equal(candidates.length, 1);
});

test('keeps the strongest landing page per normalized host before the domain limit', () => {
  const candidates = rankCandidates(source, [
    { url: 'https://acme.example/contact', title: 'Acme Hardware official', snippet: source.address_raw },
    { url: 'https://WWW.acme.example/about', title: 'Acme Hardware', snippet: '' },
    { url: 'https://acme.example./team', title: 'Acme Hardware', snippet: '' },
    { url: 'https://another.example/', title: 'Acme Hardware', snippet: '' },
    { url: 'https://third.example/', title: 'Acme Hardware', snippet: '' },
    { url: 'https://branch.acme.example/', title: 'Acme Hardware', snippet: '' },
  ]);
  assert.equal(candidates[0].url, 'https://acme.example/contact');
  assert.equal(candidates.length, 4);
  assert.equal(candidates.filter(item => /^(?:www\.)?acme\.example\.?$/.test(new URL(item.url).hostname)).length, 1);
  assert.ok(candidates.some(item => new URL(item.url).hostname === 'branch.acme.example'));
  assert.equal(new Set(candidates.slice(0, 3).map(item => new URL(item.url).hostname)).size, 3);
});

test('confirms name plus independently matched address, ignores trade country tag', () => {
  const match = matchCompany(source, [{ title: 'Acme Hardware', text: 'Acme Hardware LLC makes glass hardware. Contact: 123 Copper Road, Toronto, Canada.' }]);
  assert.equal(match.status, 'confirmed');
  assert.equal(match.resolved_country, 'CA');
  assert.equal(match.reasons.includes('name_and_address_cross_checked'), true);
});

test('a name alone remains candidate; a different company remains unresolved', () => {
  assert.equal(matchCompany(source, [{ title: 'Acme Hardware', text: 'Quality hardware worldwide' }]).status, 'candidate');
  assert.equal(matchCompany(source, [{ title: 'Copper Components', text: 'Furniture parts specialist' }]).status, 'unresolved');
  assert.equal(matchCompany(source, []).status, 'unresolved');
});

test('supports small name transcription errors without silently confirming another address', () => {
  const altered = { ...source, company_raw: 'Acem Hardware LLC' };
  assert.equal(matchCompany(altered, [{ title: 'Acme Hardware', text: 'Acme Hardware LLC 123 Copper Road Toronto Canada' }]).status, 'confirmed');
  assert.equal(matchCompany(source, [{ title: 'Acme Hardware', text: 'Acme Hardware LLC Sydney Australia 20 Other Street' }]).status, 'candidate');
});

test('link selection prioritizes same-domain relevant pages and handles broken paths', () => {
  const selected = chooseLinks('https://acme.example', [{ url: 'https://acme.example', links: [
    'https://acme.example/products', 'https://group.example/about', 'https://acme.example/about',
    'https://acme.example/contact', 'https://acme.example/team', 'https://www.facebook.com/acme',
    'https://acme.example/%ZZ', 'https://acme.example/team.pdf',
  ] }], 3);
  assert.deepEqual(selected, ['https://acme.example/contact', 'https://acme.example/team', 'https://acme.example/about']);
});

test('link selection includes purchasing and branch contact paths without crawling products', () => {
  const selected = chooseLinks('https://acme.example/', [{ url: 'https://acme.example/', links: [
    '/products/hinges', '/locations', '/offices/austin', '/branches/texas',
    '/procurement', '/purchasing/team', '/sourcing', '/supply-chain',
  ] }], 10);
  assert.equal(selected.length, 7);
  assert.equal(selected[0], 'https://acme.example/procurement');
  assert.ok(selected.includes('https://acme.example/locations'));
  assert.ok(selected.includes('https://acme.example/offices/austin'));
  assert.ok(selected.includes('https://acme.example/branches/texas'));
  assert.ok(!selected.includes('https://acme.example/products/hinges'));
});
