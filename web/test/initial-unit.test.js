import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialUnit } from '../js/initial-unit.js';

test('initialUnit: the unit asked for in the URL, if it exists', () => {
  assert.equal(initialUnit('btc'), 'btc');
  assert.equal(initialUnit('sat'), 'sat');
  assert.equal(initialUnit('usd'), 'usd');
  assert.equal(initialUnit('BTC'), 'btc');
  assert.equal(initialUnit('btcusd'), 'btcusd');
});

test('initialUnit: USD/ without the parameter or with an unknown unit', () => {
  for (const unit of [null, '', 'eur', 'toString']) assert.equal(initialUnit(unit), 'usd');
});

test('initialUnit: a platform has no units, so the parameter is ignored', () => {
  assert.equal(initialUnit('btcusd', true), 'usd');
  assert.equal(initialUnit('sat', true), 'usd');
});
