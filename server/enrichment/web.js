'use strict';

const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns').promises;
const net = require('node:net');
const zlib = require('node:zlib');
const cheerio = require('cheerio');

const USER_AGENT = 'CompanyEnrichment/1.0 (+public company research; no login)';
const HOOK_ERRORS = new WeakSet();

async function beforeRequest(context, request) {
  if (!context.beforeRequest) return;
  try { await context.beforeRequest(request); } catch (error) {
    if (error && (typeof error === 'object' || typeof error === 'function')) HOOK_ERRORS.add(error);
    throw error;
  }
}

function isPublicAddress(address) {
  const value = String(address).toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(value) === 4) {
    const [a, b, c] = value.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0) || (a === 192 && b === 88 && c === 99) ||
      (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113));
  }
  // Only globally routable unicast IPv6. Embedded IPv4, link-local and multicast are excluded.
  if (net.isIP(value) !== 6) return false;
  const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  const [first, second] = canonical.split(':').map((part) => parseInt(part || '0', 16));
  return first >= 0x2000 && first <= 0x3fff && first !== 0x2002 && first !== 0x3fff &&
    !(first === 0x2001 && (second < 0x200 || second === 0xdb8));
}

function webError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function validatePublicUrl(input, resolve = (host) => dns.lookup(host, { all: true })) {
  let url;
  try { url = new URL(input); } catch { throw webError('UNSAFE_URL', 'Invalid URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      (url.port && !['80', '443'].includes(url.port))) {
    throw webError('UNSAFE_URL', 'Only public HTTP(S) URLs on standard ports are supported');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || !host.includes('.') && !net.isIP(host)) {
    throw webError('UNSAFE_URL', 'Local hosts are not allowed');
  }
  const records = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await resolve(host);
  const addresses = (Array.isArray(records) ? records : [records]).map((record) =>
    typeof record === 'string' ? { address: record, family: net.isIP(record) } : record);
  if (!addresses.length || addresses.some((record) => !isPublicAddress(record.address))) {
    throw webError('UNSAFE_URL', 'Host resolves to a private or reserved address');
  }
  url.hash = '';
  return { url, addresses };
}

function nativeRequest({ url, addresses, headers, timeoutMs, maxBytes, signal }) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    // Pin the checked DNS result to prevent a second DNS resolution/rebinding at connect time.
    const lookup = (_hostname, options, callback) => {
      if (typeof options === 'function') { callback = options; options = {}; }
      if (options.all) return callback(null, addresses);
      const chosen = addresses.find((record) => !options.family || record.family === options.family) || addresses[0];
      callback(null, chosen.address, chosen.family || net.isIP(chosen.address));
    };
    const request = client.request(url, { method: 'GET', headers, signal, lookup }, (response) => {
      const encoding = String(response.headers['content-encoding'] || '').toLowerCase();
      const decoder = encoding === 'gzip' ? zlib.createGunzip() : encoding === 'br' ? zlib.createBrotliDecompress() :
        encoding === 'deflate' ? zlib.createInflate() : null;
      const stream = decoder ? response.pipe(decoder) : response;
      const chunks = [];
      let length = 0;
      stream.on('data', (chunk) => {
        length += chunk.length;
        if (length > maxBytes) {
          const error = webError('PAGE_TOO_LARGE', 'Response exceeds configured byte limit');
          request.destroy(error);
          stream.destroy(error);
          return;
        }
        chunks.push(chunk);
      });
      stream.on('error', reject);
      response.on('error', reject);
      stream.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.setTimeout(timeoutMs, () => request.destroy(webError('REQUEST_TIMEOUT', 'Request timed out')));
    const deadline = setTimeout(() => request.destroy(webError('REQUEST_TIMEOUT', 'Request deadline reached')), timeoutMs);
    request.once('close', () => clearTimeout(deadline));
    request.on('error', reject);
    request.end();
  });
}

function cleanText(html) {
  const $ = cheerio.load(html || '');
  $('script,style,noscript,template,svg').remove();
  return $('body').text().replace(/\s+/g, ' ').trim();
}

function restricted(status, html) {
  const document = String(html).slice(0, 180000);
  const title = (document.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  // Ordinary contact forms frequently include reCAPTCHA. Its presence alone is not a challenge.
  return [401, 403, 407, 429].includes(Number(status)) ||
    /(?:verify (?:you are|that you)|checking your browser|access denied|unusual traffic|just a moment|captcha)/i.test(title) ||
    /(?:cf-chl-|challenge-platform)/i.test(document) && cleanText(document).length < 1000;
}

function abortIfRequired(error) {
  if (HOOK_ERRORS.has(error) || error && (error.code === 'BUDGET_EXCEEDED' || error.code === 'STOPPED' || error.name === 'AbortError' || error.code === 'ABORT_ERR')) throw error;
}

function queryWords(value) {
  const stop = new Set(['official', 'website', 'contact', 'address', 'company', 'corporation', 'limited', 'incorporated', 'ltd', 'llc', 'inc', 'corp', 'india', 'canada', 'usa']);
  return String(value || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z\p{L}0-9]+/u)
    .filter((word) => word.length >= 4 && /\p{L}/u.test(word) && !stop.has(word));
}

function searchHasQuerySignal(query, results) {
  const quotedName = (String(query).match(/"([^"]+)"/) || [])[1];
  const needles = [...new Set(queryWords(quotedName || query))];
  if (!needles.length || !results.length) return true;
  const haystack = [...new Set(results.flatMap((item) => queryWords(`${item.title} ${item.snippet} ${item.url}`)))];
  return needles.some((needle) => haystack.some((word) => {
    if (word === needle || word.startsWith(needle) && needle.length >= 6) return true;
    if (word.length !== needle.length || needle.length < 5) return false;
    const differences = [];
    for (let i = 0; i < word.length; i += 1) if (word[i] !== needle[i]) differences.push(i);
    return differences.length === 1 || differences.length === 2 && differences[1] === differences[0] + 1 &&
      word[differences[0]] === needle[differences[1]] && word[differences[1]] === needle[differences[0]];
  }));
}

function searchDestination(input, base, provider) {
  try {
    let url = new URL(input, base);
    if (provider === 'google-html' && /(^|\.)google\.[a-z.]+$/i.test(url.hostname) && url.pathname === '/url') {
      const target = url.searchParams.get('q') || url.searchParams.get('url');
      if (!target) return '';
      url = new URL(target);
    } else if (provider === 'duckduckgo-html' && /(^|\.)duckduckgo\.com$/i.test(url.hostname)) {
      const target = url.searchParams.get('uddg');
      if (!target) return '';
      url = new URL(target);
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.port && !['80', '443'].includes(url.port)) return '';
    if (url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || url.hostname.endsWith('.local') || !url.hostname.includes('.') && !net.isIP(url.hostname)) return '';
    if (net.isIP(url.hostname.replace(/^\[|\]$/g, '')) && !isPublicAddress(url.hostname)) return '';
    if (provider === 'google-html' && /(^|\.)google\.[a-z.]+$/i.test(url.hostname)) return '';
    url.hash = '';
    return url.href;
  } catch { return ''; }
}

function googleResults(html, base) {
  const $ = cheerio.load(html);
  const seen = new Set();
  const results = [];
  $('h3, .BNeawe.vvjwJb').each((_, heading) => {
    const title = $(heading).text().replace(/\s+/g, ' ').trim();
    const anchor = $(heading).closest('a');
    const href = anchor.attr('href');
    if (!title || !href) return;
    const target = searchDestination(href, base, 'google-html');
    let opaque;
    try {
      const link = new URL(href, base);
      if (link.origin === new URL(base).origin && ['www.google.com', 'www.google.com.hk'].includes(link.hostname) && link.pathname === '/goto' && link.searchParams.has('url')) opaque = link.href;
    } catch { /* Invalid destinations never enter the result set. */ }
    const key = target || opaque;
    if (!key || seen.has(key)) return;
    seen.add(key);
    let card = anchor.parent();
    for (let depth = 0; depth < 6 && card.parent().length; depth += 1) {
      const parent = card.parent();
      if (parent.find('h3, .BNeawe.vvjwJb').length > 1) break;
      card = parent;
      if (card.is('.g, .MjjYud, .Gx5Zad, .ezO2md')) break;
    }
    const snippet = card.find('.VwiC3b, .IsZvec, .BNeawe.s3v9rd, [data-sncf]').map((__, node) => $(node).text().trim()).get().join(' ').replace(/\s+/g, ' ').trim();
    const searchHint = card.find('cite, .VuuXrf, .tjvcx').text().replace(/\s+/g, ' ').trim();
    results.push({ url: target, title, snippet, ...(opaque ? { opaque_url: opaque, search_hint: searchHint } : {}) });
  });
  return results.slice(0, 20);
}

function publicSearchRestriction(provider, status, html, finalUrl) {
  if (restricted(status, html) || status >= 400) return `HTTP ${status}`;
  if (provider === 'duckduckgo-html' && (status === 202 || /anomaly-modal|challenge-form|anomaly\.js/i.test(html))) return 'SEARCH_CHALLENGE';
  if (provider === 'google-html') {
    if (/\/sorry\/|unusual traffic|g-recaptcha|recaptcha\/api2/i.test(html) || /\/sorry\//.test(finalUrl || '')) return 'SEARCH_CHALLENGE';
    if (/before you continue to google/i.test(cleanText(html)) || /consent\.google\./.test(finalUrl || '')) return 'SEARCH_CONSENT_REQUIRED';
  }
  return null;
}

function createWebAdapter(config = {}) {
  const dependencies = config.dependencies || {};
  const resolve = dependencies.resolve || ((host) => dns.lookup(host, { all: true }));
  const request = dependencies.request || nativeRequest;
  const timeoutMs = config.requestTimeoutMs || 15000;
  const maxBytes = config.maxPageBytes || 2 * 1024 * 1024;
  let browser;
  let browserPromise;

  async function safeRequest(input, context = {}, kind = 'page', extraHeaders = {}, metadata = {}) {
    let current = input;
    const forwardedHeaders = { ...extraHeaders };
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      const checked = await validatePublicUrl(current, resolve);
      if (context.signal) context.signal.throwIfAborted();
      await beforeRequest(context, { kind, key: metadata.budgetKey || checked.url.href,
        ...(metadata.provider ? { provider: metadata.provider } : {}),
        ...(metadata.engine ? { engine: metadata.engine } : {}),
        ...(metadata.resourceType ? { resourceType: metadata.resourceType } : {}) });
      const response = await request({ url: checked.url, addresses: checked.addresses,
        headers: { 'user-agent': USER_AGENT, 'accept-encoding': 'identity', ...forwardedHeaders },
        timeoutMs, maxBytes, signal: context.signal });
      const headers = Object.fromEntries(Object.entries(response.headers || {}).map(([key, value]) => [key.toLowerCase(), value]));
      if (metadata.followRedirects !== false && [301, 302, 303, 307, 308].includes(Number(response.status)) && headers.location) {
        const next = new URL(headers.location, checked.url);
        if (next.origin !== checked.url.origin) {
          for (const key of Object.keys(forwardedHeaders)) if (/authorization|cookie|token|api.?key/i.test(key)) delete forwardedHeaders[key];
        }
        current = next.href;
        continue;
      }
      const body = Buffer.isBuffer(response.body) ? response.body : Buffer.from(String(response.body || ''));
      if (body.length > maxBytes) throw webError('PAGE_TOO_LARGE', 'Response exceeds configured byte limit');
      return { status: response.status, headers, body, final_url: checked.url.href };
    }
    throw webError('TOO_MANY_REDIRECTS', 'Too many redirects');
  }

  function redactSerpApi(value) {
    let text = String(value ?? '');
    const key = config.serpapiApiKey;
    if (key) for (const secret of new Set([key, encodeURIComponent(key)])) text = text.split(secret).join('[redacted]');
    return text;
  }

  function serpApiFailure(error) {
    // Never return upstream messages, request URLs, response bodies or arbitrary codes:
    // SerpApi authenticates in a query parameter which those values may contain.
    const code = String(error && error.code || '');
    return ['UNSAFE_URL', 'PAGE_TOO_LARGE', 'REQUEST_TIMEOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(code) ? code : 'SERPAPI_REQUEST_FAILED';
  }

  async function serpApiRequest(pathname, parameters, context, kind, engine) {
    const url = new URL(pathname, 'https://serpapi.com');
    for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, value);
    // Construct budget metadata before adding the credential. The API never redirects,
    // even to the same origin; the key is sent only in this one checked HTTPS request.
    const budgetKey = redactSerpApi(url.href);
    url.searchParams.set('api_key', config.serpapiApiKey);
    const response = await safeRequest(url.href, context, kind, { accept: 'application/json' },
      { followRedirects: false, budgetKey, provider: 'serpapi', ...(engine ? { engine } : {}) });
    if (response.status >= 300 && response.status < 400) return { error: 'SERPAPI_REDIRECT_REJECTED' };
    if (response.status === 429) return { error: 'SERPAPI_RATE_LIMITED' };
    if ([401, 403].includes(Number(response.status))) return { error: 'SERPAPI_AUTH_ERROR' };
    if (response.status === 402) return { error: 'SERPAPI_QUOTA_EXCEEDED' };
    if (response.status >= 400 || response.status < 200) return { error: `SERPAPI_HTTP_${Number(response.status) || 0}` };
    let data;
    try { data = JSON.parse(response.body.toString('utf8')); } catch { return { error: 'SERPAPI_INVALID_RESPONSE' }; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'SERPAPI_INVALID_RESPONSE' };
    if (data.error || data.search_metadata && data.search_metadata.status === 'Error') {
      const message = String(data.error || '');
      return { error: /invalid.*(?:api.?key|key)|authentication|unauthorized/i.test(message) ? 'SERPAPI_AUTH_ERROR' :
        /(?:run out|out of|exhaust|insufficient|balance|quota|search limit)/i.test(message) ? 'SERPAPI_QUOTA_EXCEEDED' :
          /too many|rate.?limit|throughput/i.test(message) ? 'SERPAPI_RATE_LIMITED' : 'SERPAPI_UPSTREAM_ERROR' };
    }
    if (data.search_metadata && data.search_metadata.status === 'Processing') return { error: 'SERPAPI_PENDING' };
    return { data };
  }

  async function searchSerpApi(query, context) {
    const engine = context.engine || config.searchEngine || 'google';
    const result = { provider: 'serpapi', engine, query: redactSerpApi(query), results: [] };
    if (!config.serpapiApiKey) return { ...result, status: 'not_configured' };
    if (!['google', 'bing', 'duckduckgo'].includes(engine)) return { ...result, engine: 'unsupported', status: 'restricted', error: 'SERPAPI_UNSUPPORTED_ENGINE' };
    if (!String(query || '').trim()) return { ...result, status: 'restricted', error: 'SEARCH_EMPTY_QUERY' };
    if (engine === 'duckduckgo' && String(query).length > 500) return { ...result, status: 'restricted', error: 'SEARCH_QUERY_TOO_LONG' };
    try {
      const response = await serpApiRequest('/search.json', { engine, q: String(query), ...(engine === 'google' ? { hl: 'en' } : {}) }, context, 'search', engine);
      if (response.error) return { ...result, status: 'restricted', error: response.error };
      const data = response.data;
      if (data.search_parameters && typeof data.search_parameters.q === 'string' && data.search_parameters.q.trim().replace(/\s+/g, ' ') !== String(query).trim().replace(/\s+/g, ' ')) {
        return { ...result, status: 'restricted', error: 'SEARCH_QUERY_MISMATCH' };
      }
      if (data.search_parameters && data.search_parameters.engine && data.search_parameters.engine !== engine) return { ...result, status: 'restricted', error: 'SEARCH_ENGINE_MISMATCH' };
      const empty = data.search_information && (data.search_information.total_results === 0 || /(?:fully empty|no results|no matching)/i.test(String(data.search_information.organic_results_state || '')));
      if (!Array.isArray(data.organic_results) && !empty) return { ...result, status: 'restricted', error: 'SERPAPI_UNSUPPORTED_RESPONSE' };
      const seen = new Set();
      const results = (data.organic_results || []).filter((item) => item && typeof item === 'object').map((item) => {
        const link = typeof item.link === 'string' ? item.link : '';
        const url = searchDestination(link, 'https://serpapi.com', 'serpapi');
        if (!url || url.startsWith('https://serpapi.com/') || redactSerpApi(url) !== url || seen.has(url)) return null;
        seen.add(url);
        return { url, title: redactSerpApi(item.title || '').slice(0, 1000), snippet: redactSerpApi(item.snippet || '').slice(0, 4000) };
      }).filter(Boolean).slice(0, 20);
      if (!results.length && data.organic_results && data.organic_results.length && !empty) return { ...result, status: 'restricted', error: 'SERPAPI_INVALID_RESULTS' };
      if (!searchHasQuerySignal(query, results)) return { ...result, status: 'restricted', error: 'SEARCH_IRRELEVANT_RESULTS', diagnostics: { retrieved_count: results.length } };
      return { ...result, results, status: 'ok' };
    } catch (error) {
      abortIfRequired(error);
      return { ...result, status: 'restricted', error: serpApiFailure(error) };
    }
  }

  async function readSearchAccount(context = {}) {
    const result = { provider: 'serpapi' };
    if (!config.serpapiApiKey) return { ...result, status: 'not_configured' };
    try {
      const response = await serpApiRequest('/account.json', {}, context, 'account_check');
      if (response.error) return { ...result, status: 'restricted', error: response.error };
      const data = response.data;
      // The official Account API echoes api_key and account_email. Do not spread it.
      const text = (name) => typeof data[name] === 'string' ? redactSerpApi(data[name]).slice(0, 100) : null;
      const count = (name) => Number.isSafeInteger(data[name]) && data[name] >= 0 ? data[name] : null;
      if ((!text('plan_id') && !text('plan_name')) || count('total_searches_left') === null && count('plan_searches_left') === null) return { ...result, status: 'restricted', error: 'SERPAPI_UNSUPPORTED_ACCOUNT' };
      const account = {
        account_status: text('account_status'), plan_id: text('plan_id'), plan_name: text('plan_name'),
        plan_monthly_price: typeof data.plan_monthly_price === 'number' && Number.isFinite(data.plan_monthly_price) && data.plan_monthly_price >= 0 ? data.plan_monthly_price : null,
        searches_per_month: count('searches_per_month'), plan_searches_left: count('plan_searches_left'), total_searches_left: count('total_searches_left'),
        extra_credits: count('extra_credits'), this_month_usage: count('this_month_usage'), this_hour_searches: count('this_hour_searches'),
        last_hour_searches: count('last_hour_searches'), account_rate_limit_per_hour: count('account_rate_limit_per_hour'),
        plan_renewal_date: typeof data.plan_renewal_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.plan_renewal_date) ? data.plan_renewal_date : null,
      };
      return { ...result, status: 'ok', ...account };
    } catch (error) {
      abortIfRequired(error);
      return { ...result, status: 'restricted', error: serpApiFailure(error) };
    }
  }

  async function search(query, context = {}) {
    const provider = context.provider || config.searchProvider || 'brave';
    if (provider === 'serpapi') return searchSerpApi(query, context);
    if (provider === 'brave' && !config.braveApiKey) return { provider, query, results: [], status: 'not_configured' };
    const supported = ['brave', 'google-html', 'bing-rss', 'duckduckgo-html'];
    if (!supported.includes(provider)) return { provider, query, results: [], status: 'not_configured', error: 'Unsupported search provider' };
    try {
      const endpoint = provider === 'brave' ? 'https://api.search.brave.com/res/v1/web/search' :
        provider === 'google-html' ? 'https://www.google.com/search' : provider === 'bing-rss' ? 'https://www.bing.com/search' : 'https://html.duckduckgo.com/html/';
      const url = new URL(endpoint);
      url.searchParams.set('q', query);
      if (provider === 'bing-rss') url.searchParams.set('format', 'rss');
      if (provider === 'brave') url.searchParams.set('count', '10');
      if (provider === 'google-html') {
        url.searchParams.set('num', '10');
        url.searchParams.set('hl', 'en');
        url.searchParams.set('udm', '14');
      }
      const response = await safeRequest(url.href, context, 'search', provider === 'brave' ?
        { 'X-Subscription-Token': config.braveApiKey, accept: 'application/json' } : {});
      let html = response.body.toString('utf8');
      let finalUrl = response.final_url;
      let method = 'http';
      let searchCookieHeader = '';
      let blocked = publicSearchRestriction(provider, response.status, html, finalUrl);
      if (blocked) return { provider, query, results: [], status: 'restricted', error: blocked };
      // A normal JS-only search page may be rendered. Captchas, consent screens and HTTP
      // restrictions above are terminal; no login, challenge solver or stealth mode is used.
      if (provider === 'google-html' && /\/httpservice\/retry\/enablejs|enable javascript to use google search/i.test(html)) {
        if (!config.browserEnabled) return { provider, query, results: [], status: 'restricted', error: 'SEARCH_JS_REQUIRED' };
        const rendered = await render(finalUrl, context, 'search');
        html = rendered.html;
        finalUrl = rendered.final_url;
        searchCookieHeader = rendered.search_cookie_header || '';
        method = 'browser';
        blocked = publicSearchRestriction(provider, rendered.status, html, finalUrl);
        if (blocked) return { provider, query, results: [], status: 'restricted', error: blocked };
      }
      let results;
      let queryEchoMatch;
      if (provider === 'brave') {
        results = ((JSON.parse(html).web || {}).results || []).map((item) => ({ url: item.url, title: item.title || '', snippet: item.description || '' }));
      } else if (provider === 'bing-rss') {
        const $ = cheerio.load(html, { xmlMode: true });
        if (!$('rss').length) return { provider, query, results: [], status: 'restricted', error: 'Public search returned an unexpected document' };
        try {
          const echo = new URL($('channel > link').first().text()).searchParams.get('q');
          if (echo !== null) {
            queryEchoMatch = echo.trim().replace(/\s+/g, ' ') === String(query).trim().replace(/\s+/g, ' ');
            if (!queryEchoMatch) return { provider, query, results: [], status: 'restricted', error: 'SEARCH_QUERY_MISMATCH', diagnostics: { query_echo_match: false } };
          }
        } catch { /* Some RSS sources omit a channel link. Results can still be checked for relevance. */ }
        results = $('item').map((_, item) => ({ url: $(item).find('link').first().text().trim(), title: $(item).find('title').first().text().trim(), snippet: $(item).find('description').first().text().trim() })).get();
      } else if (provider === 'google-html') {
        results = googleResults(html, finalUrl || endpoint);
        let decoded = 0;
        // Visible site names/citations only rank redirect resolution. They never become
        // destinations: each accepted URL still comes from a checked real link/Location.
        const directoryHint = (item) => /(?:linkedin|facebook|instagram|importgenius|panjiva|volza|trademo|zoominfo|rocketreach|glassdoor|mapquest|bloomberg)/i.test(`${item.title} ${item.search_hint || ''}`) ? 1 : 0;
        const resolutionOrder = [...results].sort((a, b) => directoryHint(a) - directoryHint(b));
        for (const item of resolutionOrder) {
          if (!item.opaque_url || item.url || decoded >= 3) continue;
          decoded += 1;
          const redirect = await safeRequest(item.opaque_url, context, 'search', searchCookieHeader ? { cookie: searchCookieHeader } : {}, { followRedirects: false });
          if ([301, 302, 303, 307, 308].includes(Number(redirect.status)) && redirect.headers.location) {
            const target = searchDestination(redirect.headers.location, item.opaque_url, provider);
            if (target) {
              await validatePublicUrl(target, resolve);
              item.url = target;
            }
          }
        }
        results = results.filter((item) => item.url).map(({ opaque_url, search_hint, ...item }) => item);
        if (!results.length && !/did not match any documents|no results found|沒有符合|没有找到|找不到符合/i.test(cleanText(html))) {
          return { provider, query, results: [], status: 'restricted', error: /\/httpservice\/retry\/enablejs/i.test(html) ? 'SEARCH_JS_REQUIRED' : 'SEARCH_UNEXPECTED_DOCUMENT' };
        }
      } else {
        const $ = cheerio.load(html);
        results = $('.result').map((_, item) => {
          const link = $(item).find('a.result__a').first();
          const href = searchDestination(link.attr('href') || '', finalUrl || endpoint, provider);
          return { url: href, title: link.text().trim(), snippet: $(item).find('.result__snippet').text().trim() };
        }).get();
        if (!results.length && !/no results|No more results/i.test(html)) return { provider, query, results: [], status: 'restricted', error: 'Public search returned no parseable results' };
      }
      results = results.filter((item) => /^https?:\/\//i.test(item.url)).slice(0, 20);
      if (!searchHasQuerySignal(query, results)) {
        return { provider, query, results: [], status: 'restricted', error: 'SEARCH_IRRELEVANT_RESULTS',
          diagnostics: { retrieved_count: results.length, query_echo_match: queryEchoMatch ?? null } };
      }
      return { provider, query, results, status: 'ok', ...(provider === 'google-html' ? { method } : {}) };
    } catch (error) {
      abortIfRequired(error);
      return { provider, query, results: [], status: 'restricted', error: error.code || (error.name === 'TimeoutError' ? 'SEARCH_TIMEOUT' : 'SEARCH_FAILED') };
    }
  }

  async function getBrowser() {
    if (!browserPromise) browserPromise = (async () => {
      const launchBrowser = dependencies.launchBrowser || (async (options) => require('playwright-core').chromium.launch(options));
      browser = await launchBrowser({ headless: true, executablePath: config.browserExecutable || undefined,
        args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] });
      return browser;
    })().catch((error) => { browserPromise = null; throw error; });
    return browserPromise;
  }

  async function render(input, context = {}, documentKind = 'render') {
    await validatePublicUrl(input, resolve);
    if (dependencies.render) {
      await beforeRequest(context, { kind: documentKind, key: input, resourceType: 'document' });
      const result = await dependencies.render(input, context);
      const final = result.final_url || result.url || input;
      await validatePublicUrl(final, resolve);
      return { ...result, url: input, final_url: final, method: 'browser' };
    }
    const instance = await getBrowser();
    // Search engines' JS-only pages need the browser's ordinary UA to match their
    // runtime. This is a new empty context, with no personal profile or login state.
    const browserContext = await instance.newContext({ ...(documentKind === 'search' ? {} : { userAgent: USER_AGENT }), serviceWorkers: 'block', acceptDownloads: false });
    const searchOrigin = documentKind === 'search' ? new URL(input).origin : null;
    let terminalError;
    let assetRequests = 0;
    let assetBytes = 0;
    try {
      // All browser HTTP requests are fulfilled by the same pinned, checked transport. The browser
      // cannot make a second DNS lookup or follow an unchecked redirect (including subresources).
      await browserContext.route('**/*', async (route) => {
        try {
          const req = route.request();
          if (!['GET', 'HEAD'].includes(req.method())) return route.abort('blockedbyclient');
          const resourceType = req.resourceType() === 'document' ? 'document' : 'asset';
          if (['image', 'media', 'font'].includes(req.resourceType())) return route.abort('blockedbyclient');
          if (resourceType === 'asset' && ++assetRequests > 50) return route.abort('blockedbyclient');
          const sameSearchOrigin = searchOrigin && new URL(req.url()).origin === searchOrigin;
          const browserHeaders = {};
          if (documentKind === 'search' && typeof req.headers === 'function') {
            const original = req.headers();
            for (const name of ['user-agent', 'accept', 'accept-language']) if (original[name]) browserHeaders[name] = original[name];
            // Only anonymous cookies from this newly created context can be forwarded,
            // and only back to the same search origin that issued them.
            if (sameSearchOrigin && original.cookie) browserHeaders.cookie = original.cookie;
          }
          const response = await safeRequest(req.url(), context, resourceType === 'document' ? documentKind : 'render', browserHeaders, { resourceType, followRedirects: false });
          assetBytes += response.body.length;
          if (assetBytes > 10 * 1024 * 1024) return route.abort('blockedbyclient');
          const headers = { ...response.headers };
          for (const key of ['content-encoding', 'content-length', 'transfer-encoding', 'connection']) delete headers[key];
          if (!sameSearchOrigin) delete headers['set-cookie'];
          else if (Array.isArray(headers['set-cookie'])) headers['set-cookie'] = headers['set-cookie'].join('\n');
          await route.fulfill({ status: Number(response.status), headers, body: response.body });
        } catch (error) {
          if (HOOK_ERRORS.has(error) || error.code === 'BUDGET_EXCEEDED' || error.code === 'STOPPED' || error.name === 'AbortError' || error.code === 'ABORT_ERR') terminalError = error;
          await route.abort('blockedbyclient').catch(() => {});
        }
      });
      if (browserContext.routeWebSocket) await browserContext.routeWebSocket('**/*', (socket) => socket.close());
      const page = await browserContext.newPage();
      const aborted = () => page.close().catch(() => {});
      if (context.signal) {
        context.signal.throwIfAborted();
        context.signal.addEventListener('abort', aborted, { once: true });
      }
      try {
        const response = await page.goto(input, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
        await page.waitForLoadState('networkidle', { timeout: Math.min(4000, timeoutMs) }).catch(() => {});
        if (terminalError) throw terminalError;
        if (context.signal) context.signal.throwIfAborted();
        const final = page.url();
        await validatePublicUrl(final, resolve);
        const html = await page.content();
        if (Buffer.byteLength(html) > maxBytes) throw webError('PAGE_TOO_LARGE', 'Rendered page exceeds byte limit');
        const cookies = searchOrigin && new URL(final).origin === searchOrigin && typeof browserContext.cookies === 'function' ? await browserContext.cookies(final) : [];
        return { url: input, final_url: final, status: response ? response.status() : 0, html, method: 'browser',
          ...(cookies.length ? { search_cookie_header: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ') } : {}) };
      } catch (error) {
        if (terminalError) throw terminalError;
        if (context.signal) context.signal.throwIfAborted();
        throw error;
      } finally {
        if (context.signal) context.signal.removeEventListener('abort', aborted);
      }
    } finally { await browserContext.close(); }
  }

  async function fetchPage(url, context = {}) {
    let first;
    try {
      const response = await safeRequest(url, context, 'page');
      const contentType = String(response.headers['content-type'] || '').toLowerCase();
      if (contentType && !/^(?:text\/(?:html|plain|xml)|application\/(?:xhtml\+xml|xml))\b/.test(contentType)) {
        return { url, final_url: response.final_url, status: response.status, html: '', method: 'http', access_status: 'failed', error: 'UNSUPPORTED_CONTENT_TYPE' };
      }
      const html = response.body.toString('utf8');
      const text = cleanText(html);
      first = { url, final_url: response.final_url, status: response.status, html, text, method: 'http',
        access_status: restricted(response.status, html) ? 'restricted' : response.status >= 400 ? 'failed' : text.length < 150 ? 'thin' : 'ok' };
      if (first.access_status !== 'thin' || !config.browserEnabled) return first;
    } catch (error) {
      abortIfRequired(error);
      // Unsafe URLs must never be retried through a browser.
      first = { url, final_url: url, status: 0, html: '', method: 'http', access_status: 'failed', error: error.code || 'FETCH_FAILED' };
      if (error.code === 'UNSAFE_URL' || error.code === 'PAGE_TOO_LARGE' || !config.browserEnabled) return first;
    }
    try {
      const page = await render(first.final_url || url, context);
      const text = cleanText(page.html);
      return { ...page, url, text, access_status: restricted(page.status, page.html) ? 'restricted' : page.status >= 400 ? 'failed' : text.length < 150 ? 'thin' : 'ok' };
    } catch (error) {
      abortIfRequired(error);
      const renderError = ['MODULE_NOT_FOUND', 'ENOENT'].includes(error.code) ? 'BROWSER_UNAVAILABLE' :
        error.name === 'TimeoutError' ? 'BROWSER_TIMEOUT' : error.code || 'BROWSER_NAVIGATION_FAILED';
      return { ...first, error: first.error || renderError, render_error: renderError };
    }
  }

  async function close() {
    if (browserPromise) await browserPromise.catch(() => {});
    if (browser) await browser.close();
    browser = undefined;
    browserPromise = undefined;
  }

  return { search, readSearchAccount, fetchPage, close };
}

module.exports = { createWebAdapter, isPublicAddress, validatePublicUrl };
