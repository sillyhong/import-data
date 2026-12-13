const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeShipmentRaw } = require('./batchInsertSql');

test('a public preview updates a matching shipment without replacing its existing description', () => {
  const old = { shipments: [{ BillOfLading: 'BOL42', ProductDescription: ['Long original description'], Quantity: 1 }] };
  const updated = mergeShipmentRaw({ shipments: [{ BillOfLading: 'BOL42', ProductDescription: ['Short preview'], Quantity: 2, sourceCoverage: 'public-preview' }] }, old);
  const result = JSON.parse(updated);
  assert.deepEqual(result.shipments[0].ProductDescription, ['Long original description']);
  assert.equal(result.shipments[0].Quantity, 2);
});

test('a public preview fills a missing description', () => {
  const old = { shipments: [{ BillOfLading: 'BOL42' }] };
  const updated = mergeShipmentRaw({ shipments: [{ BillOfLading: 'BOL42', ProductDescription: ['Glass'], sourceCoverage: 'public-preview' }] }, old);
  assert.deepEqual(JSON.parse(updated).shipments[0].ProductDescription, ['Glass']);
});

test('country previews without a bill number merge by entry id instead of duplicating the shipment', () => {
  const old = { shipments: [{ EntryId: 42, ArrivalDate: '2026-12-01', ProductDescription: ['Complete description'], Quantity: 1 }] };
  const updated = mergeShipmentRaw({ shipments: [{
    EntryId: 42, ArrivalDate: '2026-12-01', ProductDescription: ['Public preview'], Quantity: 10, sourceCoverage: 'public-preview',
  }] }, old);
  const result = JSON.parse(updated);
  assert.equal(result.shipments.length, 1);
  assert.deepEqual(result.shipments[0].ProductDescription, ['Complete description']);
  assert.equal(result.shipments[0].Quantity, 10);
});

test('EntryId bridges a historical bill number and a newer public preview without one', () => {
  const oldWithBill = { shipments: [{ EntryId: 42, BillOfLading: 'BOL42', ArrivalDate: '2026-12-01', ProductDescription: ['Complete'], Quantity: 1 }] };
  const noBillPreview = { shipments: [{ EntryId: 42, ArrivalDate: '2026-12-01', ProductDescription: ['Preview'], Quantity: 10, sourceCoverage: 'public-preview' }] };
  const mergedOld = JSON.parse(mergeShipmentRaw(noBillPreview, oldWithBill));
  assert.equal(mergedOld.shipments.length, 1);
  assert.equal(mergedOld.shipments[0].BillOfLading, 'BOL42');
  assert.deepEqual(mergedOld.shipments[0].ProductDescription, ['Complete']);
  assert.equal(mergedOld.shipments[0].Quantity, 10);

  const oldPreview = { shipments: [{ EntryId: 42, ArrivalDate: '2026-12-01', ProductDescription: ['Preview'], Quantity: 10, sourceCoverage: 'public-preview' }] };
  const fullWithBill = { shipments: [{ EntryId: 42, BillOfLading: 'BOL42', ArrivalDate: '2026-12-01', ProductDescription: ['Complete'], Quantity: 10 }] };
  const mergedNew = JSON.parse(mergeShipmentRaw(fullWithBill, oldPreview));
  assert.equal(mergedNew.shipments.length, 1);
  assert.equal(mergedNew.shipments[0].BillOfLading, 'BOL42');
  assert.deepEqual(mergedNew.shipments[0].ProductDescription, ['Complete']);
});

test('conflicting bill numbers or entry ids stop instead of overwriting history', () => {
  const existing = { shipments: [{ EntryId: 42, BillOfLading: 'BOL-A' }] };
  assert.throws(() => mergeShipmentRaw({ shipments: [{ EntryId: 42, BillOfLading: 'BOL-B' }] }, existing), /标识存在冲突/);
  assert.throws(() => mergeShipmentRaw({ shipments: [{ EntryId: 43, BillOfLading: 'BOL-A' }] }, existing), /标识存在冲突/);
});

test('ambiguous historical shipment aliases stop rather than selecting an arbitrary row', () => {
  const existing = { shipments: [{ EntryId: 42, BillOfLading: 'BOL-A' }, { EntryId: 43, BillOfLading: 'BOL-A' }] };
  assert.throws(() => mergeShipmentRaw({ shipments: [{ BillOfLading: 'BOL-A' }] }, existing), /指向不同历史记录/);
});

test('date-like bill values without EntryId keep different cargo records separate', () => {
  const date = '2026-12-01';
  const existing = { shipments: [{ BillOfLading: date, ProductDescription: ['Glassware'] }] };
  const incoming = { shipments: [{ BillOfLading: date, ProductDescription: ['Door hardware'] }] };
  const result = JSON.parse(mergeShipmentRaw(incoming, existing));
  assert.equal(result.shipments.length, 2);
  assert.deepEqual(result.shipments.map(shipment => shipment.ProductDescription[0]), ['Door hardware', 'Glassware']);

  const sameBatch = JSON.parse(mergeShipmentRaw({ shipments: [
    { BillOfLading: date, ProductDescription: ['Glassware'] },
    { BillOfLading: date, ProductDescription: ['Door hardware'] },
  ] }, { shipments: [] }));
  assert.equal(sameBatch.shipments.length, 2);
});

test('invalid EntryId values never merge different cargo records', () => {
  const result = JSON.parse(mergeShipmentRaw({ shipments: [
    { EntryId: 0, ProductDescription: ['Glassware'] },
    { EntryId: 0, ProductDescription: ['Door hardware'] },
    { EntryId: false, ProductDescription: ['Electrical fittings'] },
    { EntryId: {}, ProductDescription: ['Ceramic tiles'] },
  ] }, { shipments: [] }));
  assert.equal(result.shipments.length, 4);
  assert.equal(result.shipments.every(shipment => !Object.hasOwn(shipment, 'EntryId')), true);

  const sameBill = JSON.parse(mergeShipmentRaw({ shipments: [{
    BillOfLading: 'BOL-42', EntryId: false, ProductDescription: ['Updated cargo'],
  }] }, { shipments: [{ BillOfLading: 'BOL-42', EntryId: 0, ProductDescription: ['Original cargo'] }] }));
  assert.equal(sameBill.shipments.length, 1);
  assert.deepEqual(sameBill.shipments[0].ProductDescription, ['Updated cargo']);
});

test('an invalid EntryId cannot overwrite a valid historical id or break later id-based resume', () => {
  const original = { shipments: [{ BillOfLading: 'BOL-42', EntryId: 42, ProductDescription: ['Original'] }] };
  const updated = JSON.parse(mergeShipmentRaw({ shipments: [{
    BillOfLading: 'BOL-42', EntryId: 0, ProductDescription: ['Updated'],
  }] }, original));
  assert.equal(updated.shipments.length, 1);
  assert.equal(updated.shipments[0].EntryId, 42);
  assert.deepEqual(updated.shipments[0].ProductDescription, ['Updated']);

  const resumed = JSON.parse(mergeShipmentRaw({ shipments: [{ EntryId: 42, Quantity: 10 }] }, updated));
  assert.equal(resumed.shipments.length, 1);
  assert.equal(resumed.shipments[0].EntryId, 42);
  assert.equal(resumed.shipments[0].Quantity, 10);
});
