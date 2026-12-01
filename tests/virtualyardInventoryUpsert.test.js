const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Types } = require('mongoose');
const { makePlan } = require('../scripts/virtualyard/upsert-inventory');

const site = 'BYD Nunawading';
const vin = 'LGXCE4CB0P0123456';

function listing(fields = {}) {
  return {
    id: '1001', stock: 'ST-1001', site, title: '2026 BYD SEAL Premium', vin,
    status: 'Sold', statusCode: 'S', badge: 'SOLD', condition: '', rego: '',
    listedPrice: '', amount: null, priceBasis: '', photo: '', build: '', body: '', odometer: 0,
    specs: { year: 2026, make: 'BYD', model: 'SEAL', badge: 'Premium' },
    ...fields,
  };
}

test('distinct Virtual Yard listings for one VIN keep their separate stock identities', () => {
  const known = { _id: new Types.ObjectId(), platform: 'virtualyard', identifier: '1001',
    stock: 'ST-1001', location: site, registration: { vin }, status: 'Available' };
  const olderShirley = { _id: new Types.ObjectId(), platform: 'shirley', stock: 'OLD-ST',
    location: site, registration: { vin }, status: 'Delivered' };
  const rows = [listing(), listing({ id: '1002', stock: 'ST-1002', status: 'In Stock', statusCode: 'I' })];

  const plan = makePlan(rows, [known, olderShirley]);

  assert.equal(plan.updated, 1);
  assert.equal(plan.inserted, 1);
  assert.equal(plan.writes[0].operation.updateOne.update.$set.status, 'Sold');
  assert.equal(plan.writes[1].operation.updateOne.update.$setOnInsert.virtualyardVehicleId, '1002');
});

test('a yard transfer requires the same Virtual Yard vehicle ID and stock number', () => {
  const otherSite = { _id: new Types.ObjectId(), platform: 'virtualyard', identifier: '1001',
    stock: 'ST-1001', location: 'BYD Fairfield', registration: { vin } };

  const transfer = makePlan([listing()], [otherSite]);
  assert.equal(transfer.yardTransfers, 1);
  assert.equal(transfer.writes[0].operation.updateOne.update.$set.location, site);

  const conflict = makePlan([listing({ stock: 'DIFFERENT-ST' })], [otherSite]);
  assert.equal(conflict.writes.length, 0);
  assert.deepEqual(conflict.skipped, { vehicleIdAtAnotherSite: 1 });
});

test('a partial export cannot replace a different legacy Virtual Yard listing with the same VIN', () => {
  const previous = { _id: new Types.ObjectId(), platform: 'virtualyard', identifier: '9000',
    stock: 'OLD-ST', location: site, registration: { vin }, status: 'Sold' };

  const plan = makePlan([listing()], [previous]);

  assert.equal(plan.inserted, 1);
  assert.equal(plan.updated, 0);
});

test('a scoped VIN match keeps a delivery status and the existing platform identity', () => {
  const delivered = { _id: new Types.ObjectId(), platform: 'shirley', identifier: 'existing-id',
    stock: 'EXISTING-ST', location: site, registration: { vin }, status: 'Delivered' };

  const plan = makePlan([listing()], [delivered]);
  const { updateOne } = plan.writes[0].operation;

  assert.equal(plan.inserted, 0);
  assert.equal(plan.updated, 1);
  assert.equal(updateOne.filter._id, delivered._id);
  assert.equal(updateOne.update.$set['virtualyard.status'], 'Sold');
  assert.equal(updateOne.update.$set.virtualyardVehicleId, '1001');
  for (const field of ['status', 'platform', 'identifier', 'stock']) {
    assert.equal(Object.hasOwn(updateOne.update.$set, field), false);
  }
});
