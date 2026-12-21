'use strict';
const test = require('node:test'); const assert = require('node:assert');
const FV = require('../scripts/lib/fairvalue');

const sale = (ovr, age, pos, price, daysAgo = 1, type = 'SALE') => ({ ovr, age, pos, price, ts: Date.now() - daysAgo * 864e5, type, fwdYears: undefined });

test('weighted median', () => {
  assert.strictEqual(FV.weightedMedian([{ price: 1, w: 1 }, { price: 5, w: 1 }, { price: 9, w: 1 }]), 5);
});

test('filterSales drops wallet transfers and far-below-group prices', () => {
  const s = [sale(60, 22, 'CB', 0.01), ...Array.from({ length: 12 }, () => sale(60, 22, 'CB', 10)), sale(60, 22, 'CB', 1)];
  const r = FV.filterSales(s);
  assert.strictEqual(r.dropped.atOrBelowMin, 1);
  assert.strictEqual(r.dropped.belowRelFloor, 1);
});

test('table lookup: position group first, then broad', () => {
  const now = Date.now();
  const s = [...Array.from({ length: 6 }, () => sale(70, 22, 'CB', 20)), ...Array.from({ length: 10 }, () => sale(70, 22, 'ST', 30))];
  const t = FV.buildTable(s, now);
  assert.strictEqual(FV.lookup(t, { ovr: 70, age: 22, pos: 'CB' }).basis, 'position');
  assert.strictEqual(FV.lookup(t, { ovr: 70, age: 22, pos: 'CAM' }).basis, 'broad');
  assert.strictEqual(FV.lookup(t, { ovr: 71, age: 22, pos: 'CB' }), null);
});

test('age smoothing: value never rises with age', () => {
  const s = [...Array.from({ length: 10 }, () => sale(70, 22, 'CB', 20)), ...Array.from({ length: 10 }, () => sale(70, 23, 'CB', 40))];
  const t = FV.buildTable(s, Date.now()); FV.enforceAgeMonotonic(t);
  assert.ok(FV.lookup(t, { ovr: 70, age: 23, pos: 'CB' }).fairValue <= FV.lookup(t, { ovr: 70, age: 22, pos: 'CB' }).fairValue);
});

test('model grid only fills gaps', () => {
  const t = FV.buildTable(Array.from({ length: 6 }, () => sale(70, 22, 'CB', 20)), Date.now());
  const grid = { '70|22|CB': 99, '88|25|CB': 150, '50|R1|ST': 2 };
  assert.strictEqual(FV.lookupWithModel(t, grid, { ovr: 70, age: 22, pos: 'CB' }).fairValue, 20);
  assert.deepStrictEqual(FV.lookupWithModel(t, grid, { ovr: 88, age: 25, pos: 'CB' }), { fairValue: 150, basis: 'model', n: 0, unreliable: false });
  assert.strictEqual(FV.lookupWithModel(t, grid, { ovr: 50, age: 33, pos: 'ST', fwdYears: 1 }).fairValue, 2);
  assert.strictEqual(FV.lookupWithModel(t, null, { ovr: 88, age: 25, pos: 'CB' }), null);
});

test('range brackets the value and is wider for model values', () => {
  const [lo, hi] = FV.range(20, 72, 'position'); assert.ok(lo < 20 && hi > 20);
  const [mlo, mhi] = FV.range(20, 72, 'model'); assert.ok(mlo < lo && mhi > hi);
  assert.strictEqual(FV.range(null, 72), null);
});

test('retirement buckets', () => {
  assert.strictEqual(FV.retireBucket(3), 2); assert.strictEqual(FV.retireBucket(2), 1); assert.strictEqual(FV.retireBucket(1), null); assert.strictEqual(FV.retireBucket(null), undefined);
  assert.strictEqual(FV.currentRetireBucket(3), 2); assert.strictEqual(FV.currentRetireBucket(1), 1);
});
