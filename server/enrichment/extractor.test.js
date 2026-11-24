'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractPage } = require('./extractor');

test('extracts channels and structured social links; associates only an individual card', () => {
  const html = `<html><title>Acme team</title><body>
    <div class="team-card"><h3>Ava Patel</h3><p>Procurement Manager</p><p><a href="mailto:Ava@acme.example?subject=Hi">Email</a></p><a href="tel:+1-212-555-0185">Call</a></div>
    <div class="team-card"><h3>Jordan Smith</h3><p>Sales Director</p></div>
    <footer><a href="mailto:info@acme.example">General</a><a href="tel:+1-212-555-0100">Main office</a></footer>
    <a href="https://www.facebook.com/acme">Facebook</a><a href="https://evilfacebook.com/acme">Not Facebook</a>
    <a href="https://www.facebook.com/sharer.php?u=https://acme.example">Share</a>
    <a href="/contact">Contact</a><a href="/static/logo.png">Logo</a>
    <script type="application/ld+json">{"@type":"Organization","sameAs":["https://www.instagram.com/acme","https://www.linkedin.com/company/acme"],"telephone":"+1 212 555 0111"}</script>
    <script>secretScriptText</script></body></html>`;
  const page = extractPage({ url: 'https://old.example', final_url: 'https://acme.example/about/', html });
  assert.equal(page.url, 'https://acme.example/about/');
  assert.equal(page.emails.length, 2);
  assert.equal(page.phones.length, 3);
  assert.deepEqual(page.socials.map((item) => item.platform).sort(), ['facebook', 'instagram', 'linkedin']);
  const ava = page.people.find((person) => person.name === 'Ava Patel');
  const jordan = page.people.find((person) => person.name === 'Jordan Smith');
  assert.equal(ava.email, 'ava@acme.example');
  assert.equal(ava.phone, '+1-212-555-0185');
  assert.equal(jordan.email, undefined);
  assert.equal(jordan.phone, undefined);
  assert.equal(page.text.includes('secretScriptText'), false);
  assert.equal(page.links.includes('https://acme.example/contact'), true);
  assert.equal(page.links.includes('https://acme.example/static/logo.png'), false);
  assert.equal(ava.status, 'observed_public');
});

test('does not associate page-level email with separate personnel sections', () => {
  const page = extractPage({ url: 'https://acme.example', html: `<body><h2>Ava Patel</h2><p>Procurement Manager</p><h2>Jordan Smith</h2><p>Sales Director</p><p><a href="mailto:central@acme.example">Email our office</a></p></body>` });
  assert.equal(page.emails.length, 1);
  assert.equal(page.people.length, 0);
});

test('generic sales inbox on a named card remains a company channel', () => {
  const page = extractPage({ url: 'https://acme.example', html: '<body><article><h3>Ava Patel</h3><p>Sales Manager</p><a href="mailto:sales@acme.example">Office email</a></article></body>' });
  assert.equal(page.people[0].name, 'Ava Patel');
  assert.equal(page.people[0].email, undefined);
  assert.equal(page.emails[0].value, 'sales@acme.example');
});

test('malformed structured data, unsafe links and malformed mailto never create facts', () => {
  const page = extractPage({ url: 'https://acme.example', html: `<body><script type="application/ld+json">broken</script><a href="javascript:alert(1)">No</a><a href="mailto:%ZZ">Broken</a><a href="tel:123">Short</a><a href="https://wa.me/12125550100">WhatsApp</a></body>` });
  assert.deepEqual(page.emails, []);
  assert.deepEqual(page.phones, []);
  assert.equal(page.socials[0].platform, 'whatsapp');
  assert.equal(page.links.length, 1);
});

test('extracts visible text inboxes and explicitly labelled phones without inventing ownership or type', () => {
  const url = 'https://acme.example/contact';
  const page = extractPage({ url, html: `<body><h1>Contact</h1>
    <p>Email: Purchasing@acme.example</p><p>Office phone: +1 (212) 555-0185 ext. 42</p>
    <p>电话：020 7946 0958</p><p>Mobile: +91 93778 04422</p>
    <div>Telephone:</div><div>(020) 7123 4567</div></body>` });
  assert.deepEqual(page.emails.map((item) => item.value), ['purchasing@acme.example']);
  assert.deepEqual(page.phones.map((item) => item.value), ['+1 (212) 555-0185 ext. 42', '020 7946 0958', '+91 93778 04422', '(020) 7123 4567']);
  for (const phone of page.phones) {
    assert.equal(phone.source_url, url);
    assert.equal(phone.status, 'observed_public');
    assert.equal(phone.type, 'unknown');
    assert.equal(phone.ownership_verified, false);
    assert.equal(phone.extraction_method, 'labelled_visible_text');
    assert.ok(phone.context.includes(phone.value));
  }
  assert.equal(page.people.length, 0);
});

test('ignores order numbers, dates, postcodes and fax channels instead of scanning every digit string', () => {
  const page = extractPage({ url: 'https://acme.example', html: `<body>
    <p>Order number: 123456789012</p><p>Postal code: 560001</p><p>Updated 2026-10-31</p>
    <p>Phone orders: 123456789</p><p>Phone: 2026-10-31</p><p>Phone: 20261031</p>
    <p>Fax: +1 212 555 0199</p><p>Fax / Tel: +1 212 555 0188</p><p>Telephone / Fax: +1 212 555 0177</p>
    <p>传真：020 1234 5678</p><p>Fax: <a href="tel:+1-212-555-0166">+1-212-555-0166</a></p>
    <p>Phone: 0000000000</p><p>Tel: 12345</p><a href="tel:2026-10-31">Telephone</a>
    <script type="application/ld+json">{"@type":"ContactPoint","contactType":"fax","telephone":"+1 212 555 0155"}</script>
    </body>` });
  assert.deepEqual(page.phones, []);
});

test('associates card-local visible text contacts with a named role, leaving generic inboxes on the company', () => {
  const page = extractPage({ url: 'https://acme.example/team', html: `<body>
    <article><h3>Ava Patel</h3><p>Procurement Manager</p><p>Email: ava@acme.example</p><p>Phone: +1 212 555 0185</p></article>
    <article><h3>Jordan Smith</h3><p>Sales Director</p><p>Email: sales@acme.example</p></article>
    <article><h3>Robin Jones</h3><p>Purchasing Manager</p><p>Email: purchasing@acme.example</p></article>
    <footer><p>Telephone: +1 212 555 0100</p><p>General: info@acme.example</p></footer></body>` });
  const ava = page.people.find((person) => person.name === 'Ava Patel');
  assert.equal(ava.email, 'ava@acme.example');
  assert.equal(ava.phone, '+1 212 555 0185');
  assert.equal(ava.phone_type, 'unknown');
  assert.equal(ava.phone_ownership_verified, false);
  assert.equal(ava.source_url, page.url);
  assert.equal(ava.status, 'observed_public');
  for (const name of ['Jordan Smith', 'Robin Jones']) {
    const person = page.people.find((item) => item.name === name);
    assert.equal(person.email, undefined);
    assert.equal(person.phone, undefined);
  }
  assert.equal(page.emails.some((item) => item.value === 'sales@acme.example'), true);
  assert.equal(page.emails.some((item) => item.value === 'info@acme.example'), true);
});

test('deduplicates linked and text phones and excludes hidden or script-only contact details', () => {
  const page = extractPage({ url: 'https://acme.example/contact', html: `<body>
    <p>Phone: <a href="tel:+1-212-555-0185">+1 (212) 555-0185</a></p><p>Tel: +1 212 555 0185</p>
    <p>Visible email: hello@acme.example</p>
    <div hidden>hidden@acme.example Phone: +1 212 555 0101</div>
    <div aria-hidden="true"><a href="mailto:aria@acme.example">aria@acme.example</a><a href="tel:+12125550102">Call</a></div>
    <div style="display: none"><a href="mailto:styled@acme.example">styled@acme.example</a></div>
    <script>const email='script@acme.example'; const phone='Phone: +1 212 555 0103';</script>
    </body>` });
  assert.equal(page.phones.length, 1);
  assert.equal(page.phones[0].value, '+1-212-555-0185');
  assert.equal(page.phones[0].type, 'unknown');
  assert.deepEqual(page.emails.map((item) => item.value), ['hello@acme.example']);
  assert.equal(page.text.includes('hidden@'), false);
});
