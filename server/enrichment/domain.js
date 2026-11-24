'use strict';

const psl = require('psl');

// Public Suffix List includes suffixes such as co.uk and private hosting suffixes.
// Prospeo requires a registrable domain, rather than a language/store subdomain.
function companyDomain(value) {
  if (typeof value !== 'string' || !value.trim() || /[\s@]/.test(value)) return undefined;
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(host)) return undefined;
    const parsed = psl.parse(host);
    return !parsed.error && parsed.listed && parsed.domain || undefined;
  } catch { return undefined; }
}

module.exports = { companyDomain };
