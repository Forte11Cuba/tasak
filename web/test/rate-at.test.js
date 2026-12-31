import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rateAt } from '../js/rate-at.js';
import { lastTasaK, WINDOW } from '../../shared/rate.js';

test('Tasa K in force at any moment: that of the 24 h that end at the last official order', () => {
  const H = 3600;
  // The official orders
  const trades = [
    { ts: 0, price: 1000, size: 1000, ev: { id: 'a' } },
    { ts: 10 * H, price: 1100, size: 3000, ev: { id: 'b' } },
    { ts: 30 * H, price: 900, size: 1000, ev: { id: 'c' } },
  ];
  const at = rateAt(trades, WINDOW);
  assert.equal(at(-1), null, 'before the first official order');
  // An official order: the window ends at it, as before
  assert.deepEqual(at(0), { rate: 1000, to: 0 }, 'the window includes the order at its end');
  assert.deepEqual(at(10 * H), { rate: (1000 * 1000 + 1100 * 3000) / 4000, to: 10 * H });
  assert.deepEqual(at(30 * H), { rate: (1100 * 3000 + 900 * 1000) / 4000, to: 30 * H }, 'the order 24 h before is out');
  // Another order 2 h after an official one: the rate of that official one
  assert.deepEqual(at(12 * H), at(10 * H));
  // More than 24 h after the last official one: still its rate, not none
  assert.deepEqual(at(60 * H), { rate: (1100 * 3000 + 900 * 1000) / 4000, to: 30 * H });
  assert.deepEqual(at(24 * H), at(10 * H), 'not the 24 h up to the order');
  // The same as lastTasaK of shared/ at every moment
  for (const ts of [-1, 0, 5 * H, 10 * H, 12 * H, 20 * H, 33 * H, 40 * H, 60 * H]) {
    assert.equal(at(ts)?.rate ?? null, lastTasaK(trades, ts).rate, `at ${ts}`);
  }
});
