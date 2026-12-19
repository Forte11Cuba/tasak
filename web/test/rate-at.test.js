import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rateAt } from '../js/rate-at.js';
import { tasaK, WINDOW } from '../../shared/rate.js';

test('Tasa K at any moment: weighted price of the 24 h that end there', () => {
  const H = 3600;
  const trades = [
    { ts: 0, price: 1000, size: 1000, ev: { id: 'a' } },
    { ts: 10 * H, price: 1100, size: 3000, ev: { id: 'b' } },
    { ts: 30 * H, price: 900, size: 1000, ev: { id: 'c' } },
  ];
  const at = rateAt(trades, WINDOW);
  assert.equal(at(-1), null, 'before any order');
  assert.equal(at(0), 1000, 'the window includes the order at its end');
  assert.equal(at(10 * H), (1000 * 1000 + 1100 * 3000) / 4000);
  assert.equal(at(24 * H), 1100, 'the order 24 h before is out');
  assert.equal(at(30 * H), (1100 * 3000 + 900 * 1000) / 4000);
  assert.equal(at(60 * H), null, 'no orders in the last 24 h');
  // The same as the Tasa K of shared/ at every moment
  for (const ts of [5 * H, 20 * H, 33 * H, 40 * H]) assert.equal(at(ts), tasaK(trades, ts).rate, `at ${ts}`);
});
