import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seriesColor } from '../src/lib/colors.ts';

test('a log level keeps its colour whatever its place, other series take the palette in order', () => {
  assert.equal(seriesColor('ERROR', 0), 'var(--color-danger)');
  assert.equal(seriesColor('error', 3), 'var(--color-danger)');
  assert.equal(seriesColor('Warning', 1), 'var(--color-warning-mark)');
  assert.equal(seriesColor('checkout', 0), 'var(--color-series-1)');
  assert.equal(seriesColor('error-service', 8), 'var(--color-series-1)');
});
