// Regions nobody has seen (1.7): two written by hand for the examples that were worked out by hand, and seeded ones.
import { factsOf } from './engine.js';
import { ordersFor, random } from './orders.js';

const KINDS = ['box', 'document', 'tube', 'pallet', 'tyre', 'plant', 'battery', 'glass'], SERVICES = ['economy', 'standard', 'express', 'saver'];
const OPTIONS = ['signature', 'saturday', 'evening', 'insured', 'fragile', 'cold', 'pickup', 'return', 'call'];
const MODES = ['up', 'down', 'half-up', 'half-even'], CODES = ['BASE', 'AA', 'BB', 'CC', 'DD', 'EE'];
const NUMBERS = ['value', 'pieces', 'grams', 'heaviest', 'longest', 'girth'], WORDS = ['service', 'customer', 'tier', 'channel', 'payment', 'coupon'];
const TEXTS = [...WORDS, 'date', 'month', 'monthDay', 'from', 'to'];

export const WEIGHED = {
  currency: 'WMK',
  zones: { special: [{ when: { customer: 'K0007', kinds: 'plant' }, zone: 'S' }], ranges: [['10000', '10999', 'N'], ['20000', '29999', 'S'], ['10500', '19999', 'S']], other: 'E' },
  weight: [{ when: { service: 'express' }, per: 'parcel', divisor: 5000, step: 500 }, { per: 'order', divisor: null, step: 1000, min: 2500 }],
  refuse: [{ when: { value: { min: 1000001 } }, reason: 'too-dear' },
    { when: { zone: 'E', kinds: { all: ['tyre', 'battery'] } }, reason: 'mixed' }, { when: { value: { min: 900000 } }, reason: 'dear' }],
  base: [
    { when: { service: ['economy', 'express'] }, zones: ['N', 'S'], upTo: [1000, 2500, 5000], prices: [[300, 400], [500, 600], [700, 800]], over: { step: 1000, prices: [50, 60] } },
    { when: { service: 'economy' }, zones: ['E'], upTo: [5000], prices: [[900]], over: { step: 2000, prices: [100] } },
  ],
  steps: [],
};

const on = (coupon) => ({ when: { coupon } }), tenth = (bps, mode, to = 1) => ({ percent: { of: ['BASE'], bps }, round: { to, mode } });
export const STEPPED = {
  currency: 'EMK',
  zones: { special: [], ranges: [], other: 'A' },
  weight: [{ per: 'order', divisor: null, step: 1 }],
  refuse: [],
  base: [{ zones: ['A'], upTo: [1000, 2000, 3000, 4000], prices: [[1000], [2010], [1370], [6000]], over: { step: 1000, prices: [10] } }],
  steps: [
    // The two examples of chapter 7.
    { do: 'add', code: 'FUEL', when: { service: { not: 'economy' } }, percent: { of: ['BASE'], bps: { by: 'month', map: { '2024-01': 1150 }, other: 1200 } }, round: { to: 5, mode: 'half-up' } },
    { do: 'add', code: 'TOLL', when: { options: 'call' }, flat: 80 },
    { do: 'first', steps: [
      { do: 'add', code: 'PROMO', when: { coupon: 'MAPLE', sum: { min: 2000 } }, percent: { of: ['BASE'], bps: -1000 }, min: -500 },
      { do: 'drop', codes: ['FUEL', 'TOLL'], when: { coupon: 'MAPLE' } },
    ] },
    ...MODES.map((mode, index) => ({ do: 'add', code: `LESS${index}`, ...on('ROUND'), ...tenth(-125, mode) })),
    ...MODES.map((mode, index) => ({ do: 'add', code: `MORE${index}`, ...on('ROUND'), ...tenth(375, mode) })),
    ...MODES.map((mode, index) => ({ do: 'add', code: `FIVE${index}`, ...on('ROUND'), ...tenth(125, mode, 5) })),
    { do: 'add', code: 'PARTS', ...on('PARTS'), flat: 10, per: { of: 'pieces', over: 2, step: 3, price: 7 }, percent: { of: 'value', bps: 50 }, round: { to: 5, mode: 'down' } },
    { do: 'add', code: 'NEXT', ...on('PARTS'), percent: { of: ['PARTS', 'NONE'], bps: 10000 }, min: 40, max: 30 },
    { do: 'set', code: 'PARTS', when: { coupon: 'PARTS', lines: 'PARTS' }, percent: { of: 'sum', bps: { by: 'pieces', upTo: [1, 6], of: [1, 1000, 2000] } } },
    { do: 'add', code: 'TWIN', ...on('CLOSE'), flat: 90 },
    { do: 'add', code: 'PAIR', ...on('CLOSE'), flat: 90 },
    { do: 'highest', codes: ['PAIR', 'GONE', 'TWIN'], ...on('CLOSE') },
    { do: 'cap', code: 'TOP', ...on('CLOSE'), amount: 1003 },
    { do: 'lift', code: 'LEAST', ...on('CLOSE'), amount: { by: 'tier', map: { gold: 1008 }, other: 900 } },
    { do: 'round', code: 'COINS', ...on('CLOSE'), to: 10, mode: 'half-up' },
    { do: 'stop', when: { coupon: 'CLOSE', tier: 'gold' } },
    { do: 'set', code: 'BASE', ...on('CLOSE'), flat: 1 },
  ],
};

// One test of a fact, with limits taken from facts that do come up.
function testOf(r, fact, seen, deep = true) {
  const value = () => r.pick(seen)[fact], within = () => {
    const [min, max] = [value(), value()].sort((a, b) => (a < b ? -1 : 1));
    return r.pick([{ min }, { max }, { min, max }]);
  };
  const span = () => [value(), value()].sort().join('-');
  const plain = [value, within, ...(['from', 'to'].includes(fact) ? [span, span] : [])];
  if (!deep) return r.pick(plain)();
  return r.pick([...plain, () => r.some(r.int(2, 3), () => testOf(r, fact, seen, false)),
    () => ({ not: testOf(r, fact, seen, false) }), () => ({ not: r.some(2, () => testOf(r, fact, seen, false)) })])();
}
const setTest = (r, names) => r.pick([
  () => r.pick(names), () => r.some(2, () => r.pick(names)), () => ({ not: r.pick(names) }), () => ({ not: r.some(2, () => r.pick(names)) }),
  () => ({ all: r.some(2, () => r.pick(names)) }), () => ({ all: [r.pick(names), { not: r.pick(names) }] }),
])();
function conditionOf(r, seen, facts, count) {
  const one = () => Object.fromEntries(r.shuffle(facts).slice(0, r.int(...count))
    .map((fact) => [fact, { kinds: () => setTest(r, KINDS), options: () => setTest(r, OPTIONS) }[fact]?.() ?? testOf(r, fact, seen)]));
  return r.chance(0.2) ? r.some(2, one) : one();
}

// Facts of orders in a small world, where the same customers and vouchers keep coming.
function seenIn(r, rules) {
  const { plain } = ordersFor(rules, r);
  return r.some(60, () => factsOf(rules, { ...plain(), customer: r.pick(['K0100', 'K0200', 'K0300']), coupon: r.pick([null, 'AB1', 'AB2']) }));
}
function frame(r, zones, currency) {
  const ranges = r.some(12, (index) => [index * 8000 + r.int(0, 3000), index * 8000 + r.int(3001, 9000), r.pick(zones)])
    .map(([low, high, zone]) => [String(low).padStart(5, '0'), String(high).padStart(5, '0'), zone]);
  const upTo = [1000, 5000, 20000, 60000], rows = (count) => upTo.map((_, row) => r.some(count, () => (row + 1) * r.int(200, 900)));
  const table = (when, some) => ({ ...(when && { when }), zones: some, upTo, prices: rows(some.length), over: { step: r.pick([500, 1000, 3000]), prices: r.some(some.length, () => r.int(20, 90)) } });
  return {
    currency, zones: { special: [], ranges, other: r.pick(zones) }, weight: [{ per: r.pick(['parcel', 'order']), divisor: r.pick([null, 4000, 7000]), step: r.pick([1, 100, 500]) }],
    refuse: [], base: [table({ service: ['economy', 'express'] }, zones.slice(0, 2)), table({ service: SERVICES }, r.shuffle(zones))], steps: [],
  };
}

// Conditions of every kind: each step books one line of its own where its condition holds.
function conditioned(r) {
  const zones = ['P', 'Q', '3'], rules = frame(r, zones, 'CND'), seen = seenIn(r, rules), early = [...TEXTS, 'weekday', ...NUMBERS, 'kinds', 'options'];
  rules.zones.special = r.some(3, () => ({ when: conditionOf(r, seen, early, [2, 3]), zone: r.pick(zones) }));
  const weighing = () => ({ per: r.pick(['parcel', 'order']), divisor: r.pick([null, 4000, 6000]), step: r.pick([1, 250, 1000]), ...(r.chance(0.5) && { min: r.int(1, 9000) }) });
  rules.weight = [...r.some(2, () => ({ when: conditionOf(r, seen, [...early, 'zone'], [1, 2]), ...weighing() })), weighing()];
  rules.refuse = r.some(4, (index) => ({ when: conditionOf(r, seen, [...early, 'zone', 'billable'], [3, 4]), reason: `no-${index}` }));
  rules.base[1].zones = rules.base[1].zones.slice(0, 2);
  for (const list of [rules.base[1].prices, [rules.base[1].over.prices]]) list.forEach((row) => row.splice(2));
  rules.steps = r.some(60, (index) => ({ do: 'add', code: `C${index}`, when: conditionOf(r, seen, [...early, 'zone', 'billable'], [1, 2]), flat: index + 1 }));
  return rules;
}

function numberOf(r, seen, low, high) {
  const make = () => r.int(low, high);
  return r.pick([make, make, () => {
    const by = r.pick([...WORDS, 'zone', 'month', 'weekday']), keys = [...new Set(r.some(3, () => String(r.pick(seen)[by])))];
    return { by, map: Object.fromEntries(keys.map((key) => [key, make()])), ...(r.chance(0.6) && { other: make() }) };
  }, () => {
    const by = r.pick([...NUMBERS, 'billable', 'sum', 'date', 'monthDay', 'to']),
      limits = [...new Set(r.some(3, () => (by === 'sum' ? r.int(0, 6000) : r.pick(seen)[by])))].sort((a, b) => (a < b ? -1 : 1));
    return { by, upTo: limits, of: r.some(limits.length + 1, make) };
  }])();
}
function amountIn(r, seen) {
  const codes = () => r.shuffle(CODES).slice(0, r.int(1, 3)), round = () => ({ to: r.pick([1, 5, 10, 25]), mode: r.pick(MODES) });
  const parts = {
    flat: () => numberOf(r, seen, -400, 900),
    per: () => { const of = r.pick([...NUMBERS, 'billable']), top = r.pick(seen)[of];
      return { of, over: r.int(0, top), step: Math.ceil((top + 1) / r.int(2, 9)), price: numberOf(r, seen, -40, 90) }; },
    percent: () => ({ of: r.pick(['sum', 'value', codes(), codes()]), bps: numberOf(r, seen, -3000, 4000) }),
  };
  const chosen = r.shuffle(Object.keys(parts)).slice(0, r.pick([1, 1, 2, 3])), made = Object.fromEntries(chosen.map((part) => [part, parts[part]()]));
  return { ...made, ...(r.chance(0.6) && { round: round() }), ...(r.chance(0.3) && { min: numberOf(r, seen, -200, 300) }), ...(r.chance(0.3) && { max: numberOf(r, seen, 100, 2000) }) };
}
// Steps of every kind, each seeing the bill the others left.
function stepped(r) {
  const rules = frame(r, ['P', 'Q', '3'], 'STP'), seen = seenIn(r, rules), limit = () => r.int(0, 6000);
  const conditions = [() => ({ sum: r.pick([{ min: limit() }, { max: limit() }, { not: { max: limit() } }]) }), () => ({ lines: setTest(r, CODES) }),
    () => conditionOf(r, seen, [...WORDS, ...NUMBERS, 'zone'], [1, 1])];
  const maybe = (share) => r.chance(share) && { when: r.pick(conditions)() }, code = () => r.pick(CODES), codes = () => r.shuffle(CODES).slice(0, r.int(2, 4));
  const make = {
    add: () => ({ code: code(), ...amountIn(r, seen) }), set: () => ({ code: code(), ...amountIn(r, seen) }), drop: () => ({ codes: codes().slice(0, 2) }), highest: () => ({ codes: codes() }),
    lift: () => ({ code: code(), amount: numberOf(r, seen, 500, 5000) }), cap: () => ({ code: code(), amount: numberOf(r, seen, 2000, 9000) }),
    round: () => ({ code: code(), to: r.pick([5, 10, 50, 100]), mode: r.pick(MODES) }),
  };
  const step = (share) => { const action = r.pick(['add', 'add', 'add', 'set', ...Object.keys(make)]); return { do: action, ...maybe(share), ...make[action]() }; };
  rules.steps = r.some(16, () => (r.chance(0.2) ? { do: 'first', ...maybe(0.3), steps: r.some(r.int(2, 4), () => step(0.9)) } : step(0.5)));
  rules.steps.splice(r.int(8, 14), 0, { do: 'stop', when: { lines: setTest(r, CODES), ...conditionOf(r, seen, ['tier', 'zone', 'channel'], [1, 1]) } });
  return rules;
}

const LETTERS = 'abcdef';
export function madeUp(seed) {
  const r = random(seed ^ 0x7a71ff), made = (name, make) => Object.fromEntries([...LETTERS].map((letter) => [name + letter, make(r)]));
  return { westmark: WEIGHED, eastmark: STEPPED, ...made('northmark', conditioned), ...made('southmark', stepped) };
}
