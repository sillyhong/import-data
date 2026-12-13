const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAstroImporters, parseAstroShipments } = require('./astroData');

const list = `<section id="latest-importers"><article class="card">
  <h3 class="company-name"><a href="/importers/example">Example</a></h3>
  <div class="company-location">Address</div><div class="company-latest-shipment"><div class="shipment-value">2026年11月7日</div></div>
  <div class="company-stats-total-shipments"><div class="company-stats-value">1,234</div></div>
  <a href="/suppliers/vendor">Vendor</a></article></section>`;
const encode = value => Array.isArray(value) ? [1, value.map(encode)] : value && typeof value === 'object'
  ? [0, Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)]))] : [0, value];
const island = data => {
  const props = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, encode(value)]));
  const attr = JSON.stringify(props).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return `<astro-island opts='{ "name": "CompanyProfileCard" }' props="${attr}"></astro-island>`;
};
const table = (bill, product = 'Glass') => `<section id="shipments"><table><tbody><tr>
  <td>1</td><td>${bill}</td><td>${product}</td><td>Vendor</td><td>2026年11月7日</td><td>China</td><td>100</td><td>10 CTN</td>
  </tr></tbody></table></section>`;
const tableWithoutBill = `<section id="shipments"><table><tbody><tr>
  <td>1</td><td></td><td>Glass</td><td><a href="/india/suppliers/vendor">Vendor</a></td>
  <td>2026年11月7日</td><td>India</td><td>100</td><td>10 CTN</td>
  </tr></tbody></table></section>`;
const props = { profileId: 'example', totalShipments: 1234, shipments: [{ entryId: 42, billOfLading: 'BOL42', arrivalDate: '2026-11-07', product: 'Glass', quantity: '10 CTN', grossWeightKgs: 100, shipper: { name: 'Vendor' } }] };

test('reads only latest importer cards, preserving legacy URL and field names', () => {
  assert.deepEqual(parseAstroImporters(list), [{ company: 'Example', url: 'importers/example', contactInfo: 'Address', totalShipments: 1234, mostRecentDate: '2026-11-07', shippers: { items: [{ name: 'Vendor', landingPageUrl: 'suppliers/vendor' }] } }]);
  assert.throws(() => parseAstroImporters(list.replace('2026年11月7日', 'unknown')), /日期/);
  assert.throws(() => parseAstroImporters('<h3>Login</h3>'), /列表/);
});

test('keeps country-prefixed importer and supplier paths for non-USA Astro markets', () => {
  const panama = list.replaceAll('/importers/', '/panama/importers/').replaceAll('/suppliers/', '/panama/suppliers/');
  assert.deepEqual(parseAstroImporters(panama, 'panama'), [{
    company: 'Example', url: 'panama/importers/example', contactInfo: 'Address',
    totalShipments: 1234, mostRecentDate: '2026-11-07',
    shippers: { items: [{ name: 'Vendor', landingPageUrl: 'panama/suppliers/vendor' }] },
  }]);
  assert.throws(() => parseAstroImporters(panama, 'chile'), /字段不完整/);
});

test('maps public shipment rows into the existing database format', () => {
  const records = parseAstroShipments(island(props) + table('BOL42'), 'https://www.importgenius.cn/importers/example');
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].ProductDescription, ['Glass']);
  assert.equal(records[0].EntryId, 42);
  assert.equal(records[0].Quantity, 10);
  assert.equal(records[0].QuantityUnit, 'CTN');
});

test('accepts a non-USA public preview without a bill number and retains its entry identity', () => {
  const shipment = { entryId: 42, billOfLading: 'NOT_VISIBLE_IN_TABLE', arrivalDate: '2026-11-07', product: 'Glass', shipper: { name: 'Vendor' } };
  const page = parseAstroShipments(island({ profileId: 'example', totalShipments: 1234, shipments: [shipment] }) + tableWithoutBill,
    'https://www.importgenius.cn/india/importers/example', 'india');
  assert.deepEqual(page, [{
    sourceCoverage: 'public-preview', EntryId: 42, ArrivalDate: '2026-11-07',
    ProductDescription: ['Glass'], Shipper: { name: 'Vendor', link: 'india/suppliers/vendor' },
    CountryOfOrigin: 'India', GrossWeightKgs: 100, Quantity: 10, QuantityUnit: 'CTN',
  }]);
  assert.equal(Object.hasOwn(page[0], 'BillOfLading'), false);
});

test('does not save an unidentifiable public shipment row', () => {
  const shipment = { arrivalDate: '2026-11-07', product: 'Glass' };
  assert.throws(() => parseAstroShipments(
    island({ profileId: 'example', totalShipments: 1234, shipments: [shipment] }) + tableWithoutBill,
    'https://www.importgenius.cn/india/importers/example', 'india'
  ), /没有可用编号/);
});

test('rejects invalid EntryId values when the public row has no visible bill number', () => {
  for (const entryId of [0, false, {}, '0', 'false', 'N/A', 'unknown']) {
    const html = island({ ...props, shipments: [{ ...props.shipments[0], entryId, billOfLading: '' }] }) + table('');
    assert.throws(() => parseAstroShipments(html, 'https://www.importgenius.cn/in/importers/example'), /没有可用编号/);
  }
});

test('omits an invalid EntryId when a visible bill number still identifies the shipment', () => {
  const html = island({ ...props, shipments: [{ ...props.shipments[0], entryId: false, billOfLading: 'BOL42' }] }) + table('BOL42');
  const [record] = parseAstroShipments(html, 'https://www.importgenius.cn/in/importers/example');
  assert.equal(record.BillOfLading, 'BOL42');
  assert.equal(Object.hasOwn(record, 'EntryId'), false);
});

test('rejects hidden, mismatched, or incomplete profile data', () => {
  const url = 'https://www.importgenius.cn/importers/example';
  assert.throws(() => parseAstroShipments(island(props), url), /未公开/);
  assert.throws(() => parseAstroShipments(island(props) + table('OTHER'), url), /不一致/);
  assert.throws(() => parseAstroShipments(island(props) + table('BOL42'), 'https://www.importgenius.cn/importers/other'), /不匹配/);
  assert.throws(() => parseAstroShipments(island({ ...props, shipments: [...props.shipments, props.shipments[0]] }) + table('BOL42'), url), /未公开/);
});
