import test from 'node:test';
import assert from 'node:assert/strict';
import { parseColor, compositeOver, contrastRatio, meetsWcag } from '../src/color.js';

test('parses hex, rgb and hsl colours', () => {
  assert.deepEqual(parseColor('#336699'), { r: 51, g: 102, b: 153, a: 1 });
  assert.deepEqual(parseColor('rgba(10, 20, 30, 0.25)'), { r: 10, g: 20, b: 30, a: 0.25 });
  assert.deepEqual(parseColor('hsl(120, 100%, 25%)'), { r: 0, g: 128, b: 0, a: 1 });
});

test('composites a translucent colour over an opaque one', () => {
  assert.deepEqual(compositeOver('rgba(0, 0, 0, 0.25)', '#ffffff'), { r: 191, g: 191, b: 191, a: 1 });
});

test('black on white has the full 21:1 contrast', () => {
  assert.equal(contrastRatio('#000', '#fff'), 21);
  assert.equal(meetsWcag('#000', '#fff', { level: 'AAA' }), true);
  assert.equal(meetsWcag('#ccc', '#fff'), false);
});
