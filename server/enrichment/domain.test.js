'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { companyDomain } = require('./domain');

test('company domains use public and private suffix boundaries rather than the last two labels', () => {
  assert.equal(companyDomain('https://US.www.Acme.co.uk./contact'), 'acme.co.uk');
  assert.equal(companyDomain('https://store.acme.com/contact'), 'acme.com');
  assert.equal(companyDomain('https://tenant.github.io/about'), 'tenant.github.io');
  for (const invalid of ['co.uk', 'localhost', '127.0.0.1', 'example.invalidtld', 'acme.example', 'file:///etc/passwd', 'https://user:pass@acme.com', 'acme .com']) assert.equal(companyDomain(invalid), undefined);
});
