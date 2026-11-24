'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWebAdapter, validatePublicUrl, isPublicAddress } = require('./web');

const resolve = async () => [{ address: '93.184.216.34', family: 4 }];
const longHtml = '<html><title>Acme Contact</title><body>' + 'Acme hardware supplies. '.repeat(20) + '</body></html>';

test('blocks private, local, encoded IPs, mixed DNS and restricted schemes/ports', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '172.31.9.9', '192.168.0.1', '169.254.169.254', '100.100.100.200', '0.0.0.0', '::1', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1', '2001:db8::1']) assert.equal(isPublicAddress(address), false, address);
  for (const input of ['http://2130706433', 'http://0x7f000001', 'http://127.1', 'http://[::1]', 'http://localhost', 'http://test.local', 'file:///etc/passwd', 'http://u:p@example.com', 'https://example.com:8443']) {
    await assert.rejects(validatePublicUrl(input, resolve), { code: 'UNSAFE_URL' }, input);
  }
  await assert.rejects(validatePublicUrl('https://example.com', async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }]), { code: 'UNSAFE_URL' });
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
});

test('checks redirect target before issuing a second request and cannot browser-retry it', async () => {
  const calls = [];
  const adapter = createWebAdapter({ browserEnabled: true, dependencies: { resolve,
    request: async ({ url }) => { calls.push(url.href); return { status: 302, headers: { location: 'http://127.0.0.1/secret' }, body: '' }; },
    render: async () => { throw new Error('must not render unsafe URL'); } } });
  const result = await adapter.fetchPage('https://example.com');
  assert.equal(result.error, 'UNSAFE_URL');
  assert.deepEqual(calls, ['https://example.com/']);
});

test('Bing RSS search parses results and calls budget before transport', async () => {
  const events = [];
  const adapter = createWebAdapter({ searchProvider: 'bing-rss', dependencies: { resolve,
    request: async ({ url, addresses }) => {
      events.push('request');
      assert.equal(url.searchParams.get('q'), 'Acme company');
      assert.equal(addresses[0].address, '93.184.216.34');
      return { status: 200, body: '<rss><channel><item><title>Acme &amp; Co</title><link>https://acme.example/contact</link><description>Official supplies</description></item></channel></rss>' };
    } } });
  const result = await adapter.search('Acme company', { beforeRequest: async ({ kind }) => { events.push(kind); } });
  assert.deepEqual(events, ['search', 'request']);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.results, [{ title: 'Acme & Co', url: 'https://acme.example/contact', snippet: 'Official supplies' }]);
});

test('Brave key is sent only as header; no key gives explicit not_configured', async () => {
  assert.equal((await createWebAdapter({}).search('test')).status, 'not_configured');
  const adapter = createWebAdapter({ searchProvider: 'brave', braveApiKey: 'private-key', dependencies: { resolve,
    request: async ({ headers, url }) => {
      assert.equal(headers['X-Subscription-Token'], 'private-key');
      assert.equal(url.href.includes('private-key'), false);
      return { status: 200, body: JSON.stringify({ web: { results: [{ url: 'https://acme.example', title: 'Acme', description: 'Maker' }] } }) };
    } } });
  assert.equal((await adapter.search('Acme')).results.length, 1);
});

test('Bing distinguishes query mismatch and wholly irrelevant HTTP 200 result sets', async () => {
  const query = 'Acme Hardware';
  let body = '<rss><channel><link>https://www.bing.com/search?q=Other</link><item><title>Acme Hardware</title><link>https://acme.example</link></item></channel></rss>';
  const adapter = createWebAdapter({ searchProvider: 'bing-rss', dependencies: { resolve, request: async () => ({ status: 200, body }) } });
  assert.equal((await adapter.search(query)).error, 'SEARCH_QUERY_MISMATCH');
  body = '<rss><channel><link>https://www.bing.com/search?q=Acme+Hardware</link><item><title>Lake Tourism</title><link>https://travel.example/lake</link><description>Visit a lake</description></item></channel></rss>';
  const irrelevant = await adapter.search(query);
  assert.equal(irrelevant.status, 'restricted');
  assert.equal(irrelevant.error, 'SEARCH_IRRELEVANT_RESULTS');
  assert.deepEqual(irrelevant.results, []);
  assert.deepEqual(irrelevant.diagnostics, { retrieved_count: 1, query_echo_match: true });
  body = '<rss><channel><link>https://www.bing.com/search?q=Acme+Hardware</link><item><title>Hardware Maker</title><link>https://acme.example</link></item></channel></rss>';
  assert.equal((await adapter.search(query)).status, 'ok');
});

test('thin HTTP pages use rendering; challenge pages stop without bypass', async () => {
  let renders = 0;
  const kinds = [];
  const adapter = createWebAdapter({ browserEnabled: true, dependencies: { resolve,
    request: async ({ url }) => ({ status: 200, body: url.pathname === '/challenge' ? '<title>Verify you are human</title><body>Blocked</body>' : '<body><div id="app"></div><script src="app.js"></script></body>' }),
    render: async (url) => { renders += 1; return { final_url: url, status: 200, html: longHtml }; } } });
  const result = await adapter.fetchPage('https://acme.example', { beforeRequest: async ({ kind }) => kinds.push(kind) });
  assert.equal(result.access_status, 'ok');
  assert.equal(result.method, 'browser');
  assert.deepEqual(kinds, ['page', 'render']);
  const blocked = await adapter.fetchPage('https://acme.example/challenge');
  assert.equal(blocked.access_status, 'restricted');
  assert.equal(renders, 1);
});

test('contact-form reCAPTCHA does not mislabel public contact information', async () => {
  const adapter = createWebAdapter({ dependencies: { resolve, request: async () => ({ status: 200, body: longHtml + '<script src="https://www.google.com/recaptcha/api.js"></script>' }) } });
  assert.equal((await adapter.fetchPage('https://acme.example')).access_status, 'ok');
});

test('budget and abort errors propagate rather than masquerading as an unavailable source', async () => {
  const adapter = createWebAdapter({ searchProvider: 'bing-rss', browserEnabled: true, dependencies: { resolve,
    request: async () => ({ status: 200, body: '<body></body>' }), render: async () => ({ html: longHtml }) } });
  const error = Object.assign(new Error('budget'), { code: 'BUDGET_EXCEEDED' });
  const blocked = { beforeRequest: async () => { throw error; } };
  await assert.rejects(adapter.search('Acme', blocked), { code: 'BUDGET_EXCEEDED' });
  await assert.rejects(adapter.fetchPage('https://acme.example', blocked), { code: 'BUDGET_EXCEEDED' });
  await assert.rejects(adapter.fetchPage('https://acme.example', { beforeRequest: async ({ kind }) => { if (kind === 'render') throw error; } }), { code: 'BUDGET_EXCEEDED' });
  const leaseError = Object.assign(new Error('lost lease'), { code: 'STORE_LEASE_LOST' });
  await assert.rejects(adapter.search('Acme', { beforeRequest: async () => { throw leaseError; } }), { code: 'STORE_LEASE_LOST' });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(adapter.fetchPage('https://acme.example', { signal: controller.signal }), { name: 'AbortError' });
});

test('HTTP errors, size limits and failed rendering retain explicit status', async () => {
  const adapter = createWebAdapter({ maxPageBytes: 20, dependencies: { resolve, request: async () => ({ status: 200, body: longHtml }) } });
  assert.equal((await adapter.fetchPage('https://acme.example')).error, 'PAGE_TOO_LARGE');
  const failing = createWebAdapter({ browserEnabled: true, dependencies: { resolve,
    request: async () => ({ status: 200, body: '<body></body>' }), render: async () => { throw new Error('no executable'); } } });
  const result = await failing.fetchPage('https://acme.example');
  assert.equal(result.access_status, 'thin');
  assert.equal(result.error, 'BROWSER_NAVIGATION_FAILED');
  assert.equal(result.render_error, 'BROWSER_NAVIGATION_FAILED');
  const failedBoth = createWebAdapter({ browserEnabled: true, dependencies: { resolve,
    request: async () => { throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); },
    render: async () => { throw Object.assign(new Error('missing browser module'), { code: 'MODULE_NOT_FOUND' }); } } });
  const failed = await failedBoth.fetchPage('https://acme.example');
  assert.equal(failed.error, 'ECONNRESET');
  assert.equal(failed.render_error, 'BROWSER_UNAVAILABLE');
});

test('browser subresources share pinned SSRF transport, metadata and bounded requests', async () => {
  let routeHandler;
  let closed = false;
  const fulfilled = [];
  const blocked = [];
  const hooks = [];
  const transports = [];
  const routeRequest = async (url, resourceType) => routeHandler({
    request: () => ({ url: () => url, method: () => 'GET', resourceType: () => resourceType }),
    fulfill: async (response) => fulfilled.push({ url, response }),
    abort: async () => blocked.push(url),
  });
  const context = {
    route: async (_, handler) => { routeHandler = handler; },
    routeWebSocket: async () => {},
    close: async () => { closed = true; },
    newPage: async () => ({
      goto: async () => {
        await routeRequest('https://acme.example/', 'document');
        await routeRequest('https://acme.example/app.js', 'script');
        await routeRequest('http://169.254.169.254/latest', 'fetch');
        await routeRequest('https://acme.example/photo.jpg', 'image');
        for (let i = 0; i < 55; i += 1) await routeRequest(`https://acme.example/asset${i}.js`, 'script');
        return { status: () => 200 };
      },
      waitForLoadState: async () => {}, url: () => 'https://acme.example/', content: async () => longHtml,
    }),
  };
  const adapter = createWebAdapter({ browserEnabled: true, dependencies: { resolve,
    launchBrowser: async () => ({ newContext: async () => context, close: async () => {} }),
    request: async ({ url }) => { transports.push(url.href); return { status: 200, headers: { 'content-type': 'text/html' }, body: '<body><div id="root"></div></body>' }; } } });
  const result = await adapter.fetchPage('https://acme.example/', { beforeRequest: async (hook) => hooks.push(hook) });
  assert.equal(result.method, 'browser');
  assert.equal(result.access_status, 'ok');
  assert.equal(closed, true);
  assert.equal(transports.some((url) => url.includes('169.254')), false);
  assert.equal(blocked.includes('http://169.254.169.254/latest'), true);
  assert.equal(blocked.includes('https://acme.example/photo.jpg'), true);
  assert.equal(hooks.some((hook) => hook.kind === 'render' && hook.resourceType === 'asset'), true);
  assert.equal(fulfilled.length <= 51, true);
  await adapter.close();
});

test('context selects Google and parses direct and standard redirect destinations without leaking API keys', async () => {
  const adapter = createWebAdapter({ searchProvider: 'brave', braveApiKey: 'secret-brave-key', dependencies: { resolve,
    request: async ({ url, headers }) => {
      assert.equal(url.hostname, 'www.google.com');
      assert.equal(url.searchParams.get('q'), 'Acme Hardware');
      assert.equal(headers['X-Subscription-Token'], undefined);
      return { status: 200, body: `<div class="g"><a href="/url?q=https%3A%2F%2Facme.example%2Fcontact"><h3>Acme Hardware</h3></a><div class="VwiC3b">Our public sales contacts</div></div>
        <div class="g"><a href="https://acme.example/about"><h3>About Acme</h3></a><div class="VwiC3b">Acme team</div></div>
        <a href="/url?q=javascript%3Aalert(1)"><h3>Bad link</h3></a><a href="/search?q=Acme"><h3>Search again</h3></a>` };
    } } });
  const result = await adapter.search('Acme Hardware', { provider: 'google-html' });
  assert.equal(result.provider, 'google-html');
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.results, [
    { url: 'https://acme.example/contact', title: 'Acme Hardware', snippet: 'Our public sales contacts' },
    { url: 'https://acme.example/about', title: 'About Acme', snippet: 'Acme team' },
  ]);
});

test('Google opaque links are resolved only on the search origin and actual destinations stay SSRF checked', async () => {
  const calls = [];
  const kinds = [];
  const body = Array.from({ length: 5 }, (_, i) => `<div class="g"><a href="/goto?url=opaque${i}"><h3>Acme result ${i}</h3></a></div>`).join('') +
    '<a href="https://www.google.attacker.example/goto?url=x"><h3>Acme evil redirect</h3></a><a href="https://www.google.com.hk/goto?url=x"><h3>Acme other search origin</h3></a>';
  const adapter = createWebAdapter({ searchProvider: 'google-html', dependencies: { resolve,
    request: async ({ url }) => {
      calls.push(url.href);
      return url.pathname === '/search' ? { status: 200, body } :
        { status: 302, headers: { location: `https://acme.example/${url.searchParams.get('url')}` }, body: '' };
    } } });
  const result = await adapter.search('Acme', { beforeRequest: async ({ kind }) => kinds.push(kind) });
  assert.equal(result.status, 'ok');
  assert.equal(result.results.length, 3);
  assert.equal(calls.length, 4);
  assert.equal(calls.every((url) => new URL(url).hostname === 'www.google.com'), true);
  assert.deepEqual(kinds, ['search', 'search', 'search', 'search']);
  assert.equal(result.results.some((item) => 'opaque_url' in item), false);
  const unsafe = createWebAdapter({ searchProvider: 'google-html', dependencies: { resolve: async (host) => host === 'internal.example' ? [{ address: '10.0.0.1', family: 4 }] : resolve(),
    request: async ({ url }) => url.pathname === '/search' ? { status: 200, body: '<a href="/goto?url=x"><h3>Acme</h3></a>' } :
      { status: 302, headers: { location: 'https://internal.example/latest' }, body: '' } } });
  assert.equal((await unsafe.search('Acme')).error, 'UNSAFE_URL');
});

test('Google JS-only pages render normally with search budgets while challenges and consent do not render', async () => {
  let body = '<title>Google Search</title><meta http-equiv="refresh" content="0;url=/httpservice/retry/enablejs">';
  let renders = 0;
  const events = [];
  const adapter = createWebAdapter({ searchProvider: 'google-html', browserEnabled: true, dependencies: { resolve,
    request: async () => ({ status: 200, body }),
    render: async (url) => { renders += 1; return { final_url: url, status: 200, html: '<div class="g"><a href="https://acme.example"><h3>Acme Hardware</h3></a></div>' }; } } });
  const result = await adapter.search('Acme Hardware', { beforeRequest: async ({ kind, resourceType }) => events.push([kind, resourceType]) });
  assert.equal(result.status, 'ok');
  assert.equal(result.method, 'browser');
  assert.deepEqual(events, [['search', undefined], ['search', 'document']]);
  body = '<title>Google Search</title><form action="/sorry/"><div class="g-recaptcha"></div></form>';
  assert.equal((await adapter.search('Acme')).error, 'SEARCH_CHALLENGE');
  body = '<title>Before you continue to Google</title><body>Before you continue to Google</body>';
  assert.equal((await adapter.search('Acme')).error, 'SEARCH_CONSENT_REQUIRED');
  assert.equal(renders, 1);
  const noBrowser = createWebAdapter({ searchProvider: 'google-html', browserEnabled: false, dependencies: { resolve,
    request: async () => ({ status: 200, body: '<meta content="/httpservice/retry/enablejs">' }) } });
  assert.equal((await noBrowser.search('Acme')).error, 'SEARCH_JS_REQUIRED');
});

test('opaque resolution uses citation hints for ordering without treating citations as destinations', async () => {
  const resolved = [];
  const adapter = createWebAdapter({ searchProvider: 'google-html', dependencies: { resolve,
    request: async ({ url }) => {
      if (url.pathname === '/search') return { status: 200, body: [
        '<div class="g"><a href="/goto?url=0"><h3>Acme Hardware</h3></a><cite>https://www.importgenius.com</cite></div>',
        '<div class="g"><a href="/goto?url=1"><h3>Acme Hardware</h3></a><cite>https://www.panjiva.com</cite></div>',
        '<div class="g"><a href="/goto?url=2"><h3>Acme Hardware</h3></a><cite>https://www.volza.com</cite></div>',
        '<div class="g"><a href="/goto?url=3"><h3>Acme Hardware official</h3></a><cite>https://display-only.example/...</cite></div>',
      ].join('') };
      resolved.push(url.searchParams.get('url'));
      return { status: 302, headers: { location: 'https://acme.example/' + url.searchParams.get('url') }, body: '' };
    } } });
  const result = await adapter.search('Acme Hardware');
  assert.deepEqual(resolved, ['3', '0', '1']);
  assert.equal(result.results.some((item) => item.url === 'https://acme.example/3'), true);
  assert.equal(JSON.stringify(result).includes('display-only.example'), false);
});

test('all search providers reject unrelated results and DuckDuckGo challenge is terminal', async () => {
  for (const provider of ['brave', 'google-html', 'duckduckgo-html']) {
    const body = provider === 'brave' ? JSON.stringify({ web: { results: [{ url: 'https://travel.example', title: 'Lake tourism', description: 'Holiday' }] } }) :
      provider === 'google-html' ? '<div class="g"><a href="https://travel.example"><h3>Lake tourism</h3></a></div>' :
        '<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Ftravel.example">Lake tourism</a><div class="result__snippet">Holiday</div></div>';
    const adapter = createWebAdapter({ searchProvider: provider, braveApiKey: 'key', dependencies: { resolve, request: async () => ({ status: 200, body }) } });
    const result = await adapter.search('Acme Hardware');
    assert.equal(result.error, 'SEARCH_IRRELEVANT_RESULTS', provider);
    assert.equal(result.results.length, 0);
  }
  const ddg = createWebAdapter({ searchProvider: 'duckduckgo-html', dependencies: { resolve,
    request: async () => ({ status: 202, body: '<title>DuckDuckGo</title><div class="anomaly-modal">Pick images</div>' }) } });
  assert.equal((await ddg.search('Acme')).error, 'SEARCH_CHALLENGE');
  const decoded = createWebAdapter({ searchProvider: 'duckduckgo-html', dependencies: { resolve,
    request: async () => ({ status: 200, body: '<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Facme.example%2Fcontact">Acme</a><div class="result__snippet">Public contact</div></div>' }) } });
  assert.equal((await decoded.search('Acme')).results[0].url, 'https://acme.example/contact');
});

test('Google normal empty search differs from unexpected markup and search hooks remain fatal', async () => {
  let body = '<title>Google</title><body>Your search did not match any documents.</body>';
  const adapter = createWebAdapter({ searchProvider: 'google-html', browserEnabled: true, dependencies: { resolve,
    request: async () => ({ status: 200, body }), render: async () => ({ status: 200, html: '<body>unrecognized</body>' }) } });
  assert.equal((await adapter.search('Acme')).status, 'ok');
  body = '<title>Google</title><body>unrecognized</body>';
  assert.equal((await adapter.search('Acme')).error, 'SEARCH_UNEXPECTED_DOCUMENT');
  body = '<meta content="/httpservice/retry/enablejs">';
  await assert.rejects(adapter.search('Acme', { beforeRequest: async ({ resourceType }) => {
    if (resourceType === 'document') throw Object.assign(new Error('daily budget'), { code: 'BUDGET_EXCEEDED' });
  } }), { code: 'BUDGET_EXCEEDED' });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(adapter.search('Acme', { signal: controller.signal }), { name: 'AbortError' });
});

test('search rendering isolates anonymous cookies to a fresh context and the issuing origin', async () => {
  const transports = [];
  const fulfilled = [];
  let contexts = 0;
  let closed = 0;
  let handler;
  const routeRequest = (url, resourceType) => handler({ request: () => ({ url: () => url, method: () => 'GET', resourceType: () => resourceType,
    headers: () => ({ 'user-agent': 'Ordinary browser UA', accept: 'text/html', cookie: 'anonymous=this-context', authorization: 'never-forward' }) }),
    fulfill: async (result) => fulfilled.push({ url, result }), abort: async () => {} });
  const adapter = createWebAdapter({ searchProvider: 'google-html', browserEnabled: true, dependencies: { resolve,
    launchBrowser: async () => ({ newContext: async (options) => {
      contexts += 1;
      assert.equal(options.storageState, undefined);
      assert.equal(options.userAgent, undefined);
      return { route: async (_, callback) => { handler = callback; }, routeWebSocket: async () => {}, close: async () => { closed += 1; },
        cookies: async () => [{ name: 'anonymous', value: 'this-context' }],
        newPage: async () => ({ goto: async () => { await routeRequest('https://www.google.com/search?q=Acme', 'document'); await routeRequest('https://other.example/script.js', 'script'); return { status: () => 200 }; },
          waitForLoadState: async () => {}, url: () => 'https://www.google.com/search?q=Acme', content: async () => '<div class="g"><a href="https://acme.example"><h3>Acme</h3></a></div>' }) };
    }, close: async () => {} }),
    request: async ({ url, headers }) => {
      transports.push({ url: url.href, headers });
      if (!headers.cookie && url.pathname === '/search') return { status: 200, body: '<meta content="/httpservice/retry/enablejs">' };
      return { status: 200, headers: { 'set-cookie': ['anonymous=this-context; Secure; Path=/'] }, body: '<body>script or search</body>' };
    } } });
  for (let i = 0; i < 2; i += 1) {
    const result = await adapter.search('Acme');
    assert.equal(result.status, 'ok');
    assert.equal(JSON.stringify(result).includes('this-context'), false);
  }
  assert.equal(contexts, 2);
  assert.equal(closed, 2);
  for (const item of transports.filter((item) => item.headers['user-agent'] === 'Ordinary browser UA')) {
    assert.equal(item.headers.authorization, undefined);
    assert.equal(item.headers.cookie, new URL(item.url).hostname === 'www.google.com' ? 'anonymous=this-context' : undefined);
  }
  assert.equal(fulfilled.find((item) => item.url.includes('other.example')).result.headers['set-cookie'], undefined);
  assert.equal(fulfilled.find((item) => item.url.includes('www.google.com')).result.headers['set-cookie'], 'anonymous=this-context; Secure; Path=/');
  await adapter.close();
});
