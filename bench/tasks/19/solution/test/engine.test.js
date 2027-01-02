// The engine on a small made-up rule file: what the twelve regions happen not to combine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { price } from '../src/evaluate.js';
import { evaluate } from '../src/index.js';

const ORDER = {
  date: '2025-03-31', service: 'standard', from: '10000', to: '20000', customer: 'K1000', tier: 'none', channel: 'web', payment: 'prepaid', coupon: null, value: 1000,
  options: ['call'], parcels: [{ kind: 'box', count: 2, grams: 900, length: 30, width: 20, height: 10 }],
};
const rules = (steps, more = {}) => ({
  currency: 'TST', zones: { special: [], ranges: [['20000', '29999', 'A']], other: 'B' }, weight: [{ per: 'parcel', divisor: 5000, step: 500 }], refuse: [],
  base: [{ when: { service: 'standard' }, zones: ['A'], upTo: [1000, 2000], prices: [[500], [725]], over: { step: 1000, prices: [90] } }], steps, ...more,
});
const lines = (...steps) => price(rules(steps), ORDER).lines;
const add = (code, amount, when) => ({ do: 'add', code, ...(when && { when }), ...amount });

test('weight by piece or by lot, prices beyond the table, and no price at all', () => {
  const costs = (weight, parcel = {}, order = {}) => price(rules([], { weight: [weight] }), { ...ORDER, ...order, parcels: [{ ...ORDER.parcels[0], ...parcel }] });
  assert.equal(costs({ per: 'parcel', divisor: 5000, step: 500 }).total, 725 + 90);
  assert.equal(costs({ per: 'order', divisor: null, step: 500 }).total, 725);
  assert.equal(costs({ per: 'order', divisor: null, step: 500, min: 4001 }).total, 725 + 3 * 90);
  assert.deepEqual(costs({ per: 'order', divisor: null, step: 500 }, {}, { to: '30000' }), { refused: 'no-rate' });
});

test('rounding works on the magnitude', () => {
  const share = (bps, mode, to = 1) => lines(add('BASE', { flat: -810 }), add('X', { percent: { of: ['BASE'], bps }, round: { to, mode } })).X;
  assert.deepEqual(['half-up', 'half-even', 'up', 'down'].map((mode) => share(5000, mode)), [3, 2, 3, 2]);
  assert.deepEqual(['half-up', 'half-even', 'up', 'down'].map((mode) => share(-5000, mode)), [-3, -2, -3, -2]);
  assert.equal(share(-15000, 'up', 5), -10);
});

test('parts of an amount are rounded together and limited afterwards', () => {
  assert.equal(lines(add('X', { flat: 100, per: { of: 'grams', over: 1000, step: 500, price: 10 }, percent: { of: 'value', bps: 125 }, round: { to: 5, mode: 'half-up' } })).X, 135);
  assert.equal(lines(add('X', { flat: 100, min: 120, max: { by: 'zone', map: { A: 110 } } })).X, 110);
});

test('steps see the bill as it stands, and nothing is left of a line that came to zero', () => {
  const gone = add('SEEN', { flat: 7 }, { lines: 'X' });
  assert.deepEqual(lines(add('X', { flat: 5 }), gone, add('X', { flat: -5 }), add('LATE', { flat: 1 }, { lines: 'X' })), { BASE: 815, SEEN: 7 });
  assert.deepEqual(lines({ do: 'first', steps: [add('A', { flat: 1 }, { sum: { min: 816 } }), add('B', { flat: 2 }), add('C', { flat: 3 })] }), { BASE: 815, B: 2 });
  assert.deepEqual(lines(add('A', { flat: 9 }), add('B', { flat: 9 }), { do: 'highest', codes: ['B', 'A', 'NONE'] }), { BASE: 815, B: 9 });
  const closing = lines({ do: 'cap', code: 'CAP', amount: 800 }, { do: 'lift', code: 'MIN', amount: 803 },
    { do: 'round', code: 'R', to: 10, mode: 'down' }, { do: 'stop', when: { options: 'call' } }, add('X', { flat: 1 }));
  assert.deepEqual(closing, { BASE: 815, CAP: -15, MIN: 3, R: -3 });
});

test('conditions: several sets, all of, none of, spans', () => {
  const holds = (when) => lines(add('X', { flat: 1 }, when)).X === 1;
  assert.ok(holds([{ service: 'express' }, { monthDay: ['03-30', '03-31'], weekday: 1, month: '2025-03' }]));
  assert.ok(holds({ options: { all: ['call'] }, kinds: { not: ['glass', 'tube'] }, to: ['10000', '20000-20009'], coupon: '' }));
  assert.ok(!holds({ options: { all: ['call', 'cold'] } }) && !holds({ to: { not: '20000-20009' } }) && !holds({ girth: { min: 91 } }) && holds({ girth: { min: 90, max: 90 } }));
});

test('a region without a rule file, and an order that stays as it was', () => {
  for (const region of ['atlantis', '../rules/ardenfell', '', undefined]) assert.throws(() => evaluate(region, ORDER), RangeError);
  const before = structuredClone(ORDER);
  evaluate('ardenfell', ORDER);
  assert.deepEqual(ORDER, before);
});
