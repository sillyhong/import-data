const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { parseCombinedLine, validateCombinedLogFiles, combinedLogHasHostField, activeLogHasHostField, collectNewVisitorHashes } = require('./nginx-access');

const mobile = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
const timestamp = '[06/Dec/2026:12:00:00 +0800]';

function line(request, { host = 'xyglassaccessories.com:443', status = 200, userAgent = mobile, clientAddress = '203.0.113.8' } = {}) {
  const suffix = host === null ? '' : ` "${host}"`;
  return `${clientAddress} - - ${timestamp} "${request}" ${status} 123 "https://search.example/path?q=private" "${userAgent}"${suffix}`;
}

test('history mode accepts shared combined records and groups public locale routes', () => {
  const event = parseCombinedLine(line('GET /spanish/portfolio?email=private@example.com HTTP/1.1'), { mode: 'history' });
  assert.equal(event.pagePath, '/spanish/portfolio');
  assert.equal(event.deviceType, 'mobile');
  assert.equal(event.responseStatus, 200);
  assert.equal(event.referrerDomain, 'search.example');
  assert.equal(Object.hasOwn(event, 'rawLine'), false);
});

test('immediate geo lookup queues only newly inserted visitors, not revisits to pending IPs', () => {
  const existingPendingHash = Buffer.alloc(32, 1);
  const newHash = Buffer.alloc(32, 2);
  const queued = collectNewVisitorHashes([
    [existingPendingHash, '8.8.8.8', '2026-12-06 12:00:00', '2026-12-06 12:00:00'],
    [newHash, '1.1.1.1', '2026-12-06 12:01:00', '2026-12-06 12:01:00'],
    [newHash, '1.1.1.1', '2026-12-06 12:02:00', '2026-12-06 12:02:00'],
  ], [existingPendingHash]);

  assert.equal(queued.length, 1);
  assert.equal(queued[0].toString('hex'), newHash.toString('hex'));
});

test('live mode counts full document loads and client route beacons', () => {
  const documentRequest = line('GET /zh/home HTTP/1.1');
  assert.equal(parseCombinedLine(documentRequest, { mode: 'live' }).pagePath, '/zh/home');

  const beacon = line('GET /api/analytics/page-view?path=%2Fzh%2Fabout HTTP/1.1', { status: 204 });
  const event = parseCombinedLine(beacon, { mode: 'live' });
  assert.equal(event.pagePath, '/zh/about');
});


test('cached document responses count as visits, while Next.js assets do not', () => {
  const cachedDocument = line('GET /zh/about HTTP/1.1', { status: 304 });
  const imageOptimizer = line('GET /_next/image?url=%2Fhero.png&w=1920&q=75 HTTP/1.1');
  const nextData = line('GET /_next/data/build-id/zh/about.json?locale=zh HTTP/1.1');
  const headRequest = line('HEAD /zh/about HTTP/1.1');
  assert.equal(parseCombinedLine(cachedDocument, { mode: 'live' }).pagePath, '/zh/about');
  assert.equal(parseCombinedLine(imageOptimizer, { mode: 'live' }), null);
  assert.equal(parseCombinedLine(nextData, { mode: 'live' }), null);
  assert.equal(parseCombinedLine(headRequest, { mode: 'live' }), null);
});

test('domain matching accepts ports and rejects unrelated hosts', () => {
  const allowed = parseCombinedLine(line('GET /about HTTP/1.1', { host: 'www.xyglassaccessories.com:80' }), { mode: 'history' });
  const rejected = parseCombinedLine(line('GET /about HTTP/1.1', { host: 'other.example:443' }), { mode: 'history' });
  assert.equal(allowed.pagePath, '/about');
  assert.equal(rejected, null);
});

test('historical shared logs without Host remain parseable, while beacons are not backfilled', () => {
  const sharedLog = line('GET / HTTP/1.1', { host: null });
  const beacon = line('GET /analytics/page-view?path=%2Fapp%2Fimportgenius HTTP/1.1', { host: null, status: 204 });
  assert.equal(parseCombinedLine(sharedLog, { mode: 'history' }).pagePath, '/');
  assert.equal(parseCombinedLine(sharedLog, { mode: 'live' }), null);
  assert.equal(combinedLogHasHostField(sharedLog), false);
  assert.equal(combinedLogHasHostField(line('GET / HTTP/1.1')), true);
  assert.equal(parseCombinedLine(beacon, { mode: 'history' }), null);
});

test('live readiness follows the last complete record and reports a missing Host field', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nginx-analytics-host-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const accessLog = path.join(directory, 'access.log');
  fs.writeFileSync(accessLog, `${line('GET / HTTP/1.1', { host: null })}\n`);
  assert.deepEqual(await activeLogHasHostField(accessLog), { present: true, hasRecords: true, hasHost: false });

  fs.writeFileSync(accessLog, `${line('GET / HTTP/1.1')}\n`);
  assert.deepEqual(await activeLogHasHostField(accessLog), { present: true, hasRecords: true, hasHost: true });
  fs.appendFileSync(accessLog, 'partial');
  assert.deepEqual(await activeLogHasHostField(accessLog), { present: true, hasRecords: true, hasHost: true });
});

test('common crawler requests are excluded', () => {
  const crawler = line('GET /about HTTP/1.1', { userAgent: 'Googlebot/2.1' });
  assert.equal(parseCombinedLine(crawler, { mode: 'history' }), null);
});

test('loopback health checks are excluded from page views', () => {
  const localAddresses = [
    '127.0.0.1',
    '127.23.45.67',
    '::1',
    '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '0:0:0:0:0:ffff:7f00:1',
  ];
  for (const mode of ['live', 'history']) {
    for (const clientAddress of localAddresses) {
      assert.equal(parseCombinedLine(line('GET /app/analytics HTTP/1.1', { clientAddress }), { mode }), null);
    }
  }
  assert.equal(parseCombinedLine(line('GET /app/analytics HTTP/1.1'), { mode: 'live' }).pagePath, '/app/analytics');
  const mappedPublicAddress = parseCombinedLine(line('GET /about HTTP/1.1', { clientAddress: '::ffff:c000:201' }), { mode: 'live' });
  assert.equal(mappedPublicAddress.ip, '192.0.2.1');
});


test('history preflight propagates gzip read errors and accepts valid gzip logs', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nginx-analytics-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const validPath = path.join(directory, 'access.log-20261206.gz');
  fs.writeFileSync(validPath, zlib.gzipSync(`${line('GET /about HTTP/1.1')}\n`));
  assert.equal(await validateCombinedLogFiles([{ path: validPath, compressed: true }]), true);

  const corruptPath = path.join(directory, 'access.log-20261205.gz');
  fs.writeFileSync(corruptPath, Buffer.from('not a gzip stream'));
  await assert.rejects(validateCombinedLogFiles([{ path: corruptPath, compressed: true }]));
});
