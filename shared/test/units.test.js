import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialUnit } from '../units.js';

test('initialUnit: the unit asked for in the URL, if it exists', () => {
  assert.equal(initialUnit('btc'), 'btc');
  assert.equal(initialUnit('sat'), 'sat');
  assert.equal(initialUnit('usd'), 'usd');
  assert.equal(initialUnit('BTC'), 'btc');
});

test('initialUnit: USD/ without the parameter or with an unknown unit', () => {
  assert.equal(initialUnit(null), 'usd');
  assert.equal(initialUnit(''), 'usd');
  assert.equal(initialUnit('eur'), 'usd');
  assert.equal(initialUnit('toString'), 'usd');
});
