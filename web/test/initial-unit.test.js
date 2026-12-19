import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialUnit } from '../js/initial-unit.js';
import { UNITS } from '../../shared/units.js';

test('initialUnit: the unit asked for in the URL, if it exists', () => {
  assert.equal(initialUnit('btc', UNITS), 'btc');
  assert.equal(initialUnit('sat', UNITS), 'sat');
  assert.equal(initialUnit('usd', UNITS), 'usd');
  assert.equal(initialUnit('BTC', UNITS), 'btc');
});

test('initialUnit: USD/ without the parameter or with an unknown unit', () => {
  for (const unit of [null, '', 'eur', 'toString']) assert.equal(initialUnit(unit, UNITS), 'usd');
});
