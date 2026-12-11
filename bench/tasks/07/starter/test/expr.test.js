import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, evaluateSheet } from '../src/expr.js';

test('evaluates arithmetic with parentheses and variables', () => {
  assert.equal(evaluate('(1 + 2) * 3 - 4 / 2'), 7);
  assert.equal(evaluate('price * qty', { price: 2.5, qty: 4 }), 10);
});

test('evaluates comparisons and the conditional operator', () => {
  assert.equal(evaluate('3 >= 2'), true);
  assert.equal(evaluate('n > 10 ? 1 : 2', { n: 5 }), 2);
});

test('evaluates a sheet of two cells', () => {
  assert.deepEqual(evaluateSheet({ total: 'sub + 1', sub: 'x * 2' }, { x: 3 }), { total: 7, sub: 6 });
});
