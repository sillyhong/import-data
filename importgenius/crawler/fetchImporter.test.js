const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const axios = require('axios');
const { scrapePage } = require('./fetchImporter');
const { fetchProfileShipments } = require('./fetchShipments');

const astroListPage = `<html><head><title>India importer list</title></head><body>
  <section id="latest-importers"><article class="card">
    <h3 class="company-name"><a href="/india/importers/india-example">India Example</a></h3>
    <div class="company-location">Mumbai</div>
    <div class="company-latest-shipment"><div class="shipment-value">2026年12月1日</div></div>
    <div class="company-stats-total-shipments"><div class="company-stats-value">321</div></div>
    <a href="/india/suppliers/vendor-example">Vendor Example</a>
  </article></section>
</body></html>`;

const encodeAstro = value => Array.isArray(value) ? [1, value.map(encodeAstro)] : value && typeof value === 'object'
  ? [0, Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encodeAstro(item)]))] : [0, value];
const shipmentProps = {
  profileId: 'india-example', totalShipments: 321,
  shipments: [{ entryId: 42, billOfLading: 'NOT_VISIBLE_IN_TABLE', product: 'Glass', arrivalDate: '2026-12-01' }],
};
const astroDetailPage = `<html><body>
  <astro-island opts='{ "name": "CompanyProfileCard" }' props="${JSON.stringify(Object.fromEntries(
    Object.entries(shipmentProps).map(([key, value]) => [key, encodeAstro(value)])
  )).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></astro-island>
  <section id="shipments"><table><tbody><tr>
    <td>1</td><td></td><td>Glass</td><td><a href="/india/suppliers/vendor-example">Vendor Example</a></td>
    <td>2026年12月1日</td><td>India</td><td>100</td><td>10 CTN</td>
  </tr></tbody></table></section>
</body></html>`;

test('non-USA list pages fall back to the public Astro cards when Nuxt data is absent', async t => {
  const previousEnvironment = process.env.TASK_ENV;
  process.env.TASK_ENV = 'local';
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'importgenius-country-list-'));
  t.after(async () => {
    if (previousEnvironment === undefined) delete process.env.TASK_ENV;
    else process.env.TASK_ENV = previousEnvironment;
    await fs.rm(dataRoot, { recursive: true, force: true });
  });
  let requestedUrl;
  t.mock.method(axios, 'get', async url => {
    requestedUrl = url;
    return { data: astroListPage, status: 200, headers: { 'content-type': 'text/html' }, config: { url } };
  });
  t.mock.method(console, 'log', () => {});

  const result = await scrapePage('india', 1, { dataRoot });
  assert.equal(requestedUrl, 'https://www.importgenius.cn/india/tradebase/importer/latest/1');
  assert.equal(result.count, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(result.filePath, 'utf8')), [{
    company: 'India Example',
    url: 'india/importers/india-example',
    contactInfo: 'Mumbai',
    totalShipments: 321,
    mostRecentDate: '2026-12-01',
    shippers: { items: [{ name: 'Vendor Example', landingPageUrl: 'india/suppliers/vendor-example' }] },
  }]);
});

test('a non-USA Astro list record can continue through its country-prefixed detail URL', async t => {
  const previousEnvironment = process.env.TASK_ENV;
  process.env.TASK_ENV = 'local';
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'importgenius-country-full-flow-'));
  t.after(async () => {
    if (previousEnvironment === undefined) delete process.env.TASK_ENV;
    else process.env.TASK_ENV = previousEnvironment;
    await fs.rm(dataRoot, { recursive: true, force: true });
  });
  const requestedUrls = [];
  const pages = [astroListPage, astroDetailPage];
  t.mock.method(axios, 'get', async url => {
    requestedUrls.push(url);
    return { data: pages.shift(), status: 200, headers: { 'content-type': 'text/html' }, config: { url } };
  });
  t.mock.method(console, 'log', () => {});

  const listed = await scrapePage('india', 1, { dataRoot });
  const records = JSON.parse(await fs.readFile(listed.filePath, 'utf8'));
  const shipments = await fetchProfileShipments('india', records[0]);

  assert.deepEqual(requestedUrls, [
    'https://www.importgenius.cn/india/tradebase/importer/latest/1',
    'https://www.importgenius.cn/india/importers/india-example',
  ]);
  assert.deepEqual(shipments, [{
    sourceCoverage: 'public-preview', EntryId: 42, ArrivalDate: '2026-12-01',
    ProductDescription: ['Glass'], Shipper: { name: 'Vendor Example', link: 'india/suppliers/vendor-example' },
    CountryOfOrigin: 'India', GrossWeightKgs: 100, Quantity: 10, QuantityUnit: 'CTN', mostRecentDate: undefined,
  }]);
});
