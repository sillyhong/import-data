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
