// Seeded orders for a rule file: ordinary ones, ones aimed at a given rule, and ones a single step beside a limit.
import { holds } from '../src/conditions.js';
import { factsOf } from '../src/evaluate.js';

const DAY = 86400000, FIRST = Date.parse('2024-01-01'), DAYS = 1096;
export const SERVICES = ['economy', 'standard', 'express', 'freight', 'courier', 'overnight', 'saver', 'priority'];
export const KINDS = ['box', 'document', 'tube', 'pallet', 'tyre', 'plant', 'battery', 'glass'];
export const OPTIONS = ['signature', 'saturday', 'evening', 'insured', 'fragile', 'cold', 'pickup', 'return', 'call'];
const LISTS = { service: SERVICES, kinds: KINDS, options: OPTIONS, tier: ['none', 'bronze', 'silver', 'gold'], channel: ['web', 'desk', 'api'], payment: ['prepaid', 'account', 'cod'] };
const DATE_FACTS = ['date', 'month', 'monthDay', 'weekday'];
const SIZES = ['length', 'width', 'height'];

export function randomFrom(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x9E3779B9) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 16), 0x21F0AAAD);
    mixed = Math.imul(mixed ^ (mixed >>> 15), 0x735A2D97);
    return ((mixed ^ (mixed >>> 15)) >>> 0) / 2 ** 32;
  };
  const int = (low, high) => low + Math.floor(next() * (high - low + 1));
  return { int, pick: (list) => list[int(0, list.length - 1)], chance: (share) => next() < share };
}

const iso = (day) => new Date(FIRST + day * DAY).toISOString().slice(0, 10);
const postcode = (number) => String(Math.max(0, Math.min(99999, number))).padStart(5, '0');
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

// Every step of a rule file, those inside `first` included.
export const allSteps = (rules) => rules.steps.flatMap((step) => (step.do === 'first' ? step.steps : [step]));

const pools = new WeakMap();
// Customers, vouchers and postcodes the rules speak of.
function poolOf(rules) {
  if (pools.has(rules)) return pools.get(rules);
  const pool = { customer: new Set(), coupon: new Set(), place: new Set() };
  const collect = (fact, test) => {
    if (Array.isArray(test)) return test.forEach((one) => collect(fact, one));
    const name = fact === 'from' || fact === 'to' ? 'place' : fact;
    if (typeof test === 'string') return test.split('-').forEach((part) => pool[name]?.add(part));
    if (test && typeof test === 'object') for (const part of Object.values(test)) collect(fact, part);
  };
  const entries = [...rules.zones.special, ...rules.weight, ...rules.refuse, ...rules.base, ...allSteps(rules)];
  for (const { when } of entries) for (const one of [when ?? {}].flat()) for (const [fact, test] of Object.entries(one)) collect(fact, test);
  for (const [low, high] of rules.zones.ranges) pool.place.add(low).add(high);
  const lists = Object.fromEntries(Object.entries(pool).map(([name, values]) => [name, [...values]]));
  lists.service = SERVICES.filter((service) => rules.base.some(({ when }) => holds({ service: when.service }, { service })));
  pools.set(rules, lists);
  return lists;
}

// Handy boxes, tiny ones and a few awkward ones: [grams, length, width, height] at most.
const SIZED = [[9000, 70, 50, 40], [9000, 70, 50, 40], [1500, 30, 20, 8], [45000, 160, 80, 70]];
function parcel(r) {
  const [grams, length, width, height] = r.pick(SIZED);
  return { kind: r.chance(0.5) ? 'box' : r.pick(KINDS), count: r.chance(0.6) ? 1 : r.int(1, 8), grams: r.int(50, grams), length: r.int(10, length), width: r.int(5, width), height: r.int(2, height) };
}

const place = (r, pool) => (r.chance(0.15) ? r.pick(pool.place) : postcode(r.int(0, 99999)));

export function plainOrder(r, rules) {
  const pool = poolOf(rules);
  return {
    date: iso(r.int(0, DAYS - 1)), service: r.chance(0.99) ? r.pick(pool.service) : r.pick(SERVICES), from: place(r, pool), to: place(r, pool),
    customer: r.chance(0.35) ? r.pick(pool.customer) : 'K' + r.int(1000, 9999), tier: r.pick(LISTS.tier), channel: r.pick(LISTS.channel),
    payment: r.pick(['prepaid', 'prepaid', 'account', 'cod']), coupon: r.chance(0.3) ? r.pick(pool.coupon) : null, value: r.chance(0.7) ? r.int(0, 60000) : r.int(0, 1000000),
    options: OPTIONS.filter(() => r.chance(0.14)), parcels: Array.from({ length: r.chance(0.7) ? 1 : r.int(2, 4) }, () => parcel(r)),
  };
}

const inRange = (r, { min, max }, low, high) => {
  const from = Math.max(low, min ?? low), to = Math.min(high, max ?? high);
  if (min !== undefined && r.chance(0.35)) return from;
  if (max !== undefined && r.chance(0.35)) return to;
  return r.int(from, min !== undefined && max === undefined ? Math.min(to, Math.ceil(from * 1.6) + 2) : to);
};

// A value that passes the test, from a list of names or a range of whole numbers.
function valueFor(r, test, { list, low, high }) {
  if (Array.isArray(test)) return valueFor(r, r.pick(test), { list, low, high });
  if (test === null || typeof test !== 'object') return test;
  if (list) return r.pick(list.filter((one) => holds({ one: test }, { one })));
  if ('not' in test) return r.int(low, high);
  return inRange(r, test, low, high);
}

const MEASURES = {
  heaviest: (order, grams) => { order.parcels.forEach((one, i) => { one.grams = i ? Math.min(one.grams, grams) : grams; }); },
  longest: (order, length) => order.parcels.forEach((one, i) => { for (const size of SIZES) one[size] = Math.min(one[size], length); if (!i) one.length = length; }),
  girth: (order, girth) => {
    const first = order.parcels[0], even = Math.floor(girth / 6) * 2 + (girth % 2), length = clamp(even + 20, 1, 300), rest = (girth - length) / 2;
    order.parcels = [Object.assign(first, { length, width: Math.ceil(rest / 2), height: Math.floor(rest / 2) })];
  },
  pieces: (order, pieces) => {
    order.parcels.length = Math.min(order.parcels.length, pieces, 5);
    order.parcels.forEach((one, i) => { one.count = Math.floor(pieces / order.parcels.length) + (i < pieces % order.parcels.length ? 1 : 0); });
  },
  grams: (order, grams) => {
    const pieces = order.parcels.reduce((sum, { count }) => sum + count, 0), each = Math.max(1, Math.floor(grams / pieces));
    for (const one of order.parcels) one.grams = each;
    const single = order.parcels.find(({ count }) => count === 1);
    if (single) single.grams += Math.max(0, grams - each * pieces);
  },
};
MEASURES.billable = (order, grams) => { for (const one of order.parcels) SIZES.forEach((size) => { one[size] = Math.min(one[size], 12); }); MEASURES.grams(order, grams); };
const SPANS = { heaviest: [1, 80000], longest: [1, 300], girth: [6, 700], pieces: [1, 60], grams: [1, 200000], billable: [1, 200000] };

function setMembers(r, order, fact, test) {
  const named = (one) => (Array.isArray(one) ? named(r.pick(one)) : typeof one === 'string' ? [one] : one.all ?? []);
  const wanted = named(test);
  if (fact === 'options') {
    order.options = 'not' in Object(test) ? order.options.filter((one) => !holds({ one: test.not }, { one })) : OPTIONS.filter((one) => wanted.includes(one) || order.options.includes(one));
    return;
  }
  if ('not' in Object(test)) {
    const fine = KINDS.filter((kind) => !holds({ kind: test.not }, { kind }));
    for (const one of order.parcels) if (!fine.includes(one.kind)) one.kind = r.pick(fine);
    return;
  }
  while (order.parcels.length < wanted.length) order.parcels.push({ ...order.parcels[0] });
  wanted.forEach((kind, i) => { order.parcels[i].kind = kind; });
}

function setFact(r, order, fact, test, rules) {
  if (fact === 'sum' || fact === 'lines' || DATE_FACTS.includes(fact)) return;
  if (fact === 'kinds' || fact === 'options') setMembers(r, order, fact, test);
  else if (fact === 'zone') {
    const fitting = rules.zones.ranges.filter(([, , zone]) => holds({ zone: test }, { zone }));
    const [low, high] = fitting.length ? r.pick(fitting) : ['00000', '99999'];
    order.to = postcode(r.int(Number(low), Number(high)));
  } else if (fact === 'from' || fact === 'to') {
    const [low, high = low] = (r.pick([test].flat())).split('-').map(Number);
    order[fact] = postcode(r.chance(0.3) ? r.pick([low, high]) : r.int(low, high));
  } else if (fact === 'customer' || fact === 'coupon') order[fact] = typeof test === 'string' ? test : order[fact];
  else if (fact === 'value') order.value = valueFor(r, test, { low: 0, high: 2000000 });
  else if (MEASURES[fact]) MEASURES[fact](order, valueFor(r, test, { low: SPANS[fact][0], high: SPANS[fact][1] }));
  else order[fact] = valueFor(r, test, { list: LISTS[fact] });
}

function dateFor(r, wishes) {
  const tests = wishes.flatMap((wish) => DATE_FACTS.filter((fact) => fact in wish).map((fact) => ({ [fact]: wish[fact] })));
  const passes = (day) => {
    const date = iso(day), facts = { date, month: date.slice(0, 7), monthDay: date.slice(5), weekday: new Date(FIRST + day * DAY).getUTCDay() || 7 };
    return tests.every((test) => holds(test, facts));
  };
  if (!tests.length) return null;
  const fitting = Array.from({ length: DAYS }, (_, day) => day).filter(passes);
  return fitting.length ? iso(r.chance(0.3) ? r.pick([fitting[0], fitting.at(-1)]) : r.pick(fitting)) : null;
}

// Later ones may undo earlier ones, so the coarse come first and the postcode last.
const SETTING = ['kinds', 'options', 'girth', 'longest', 'pieces', 'heaviest', 'grams', 'billable', 'zone', 'to'];

// An order that meets all the given conditions (sums and booked lines aside), or null when the tries run out.
export function orderFor(r, rules, whens, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const order = plainOrder(r, rules), wishes = whens.filter(Boolean).map((when) => (Array.isArray(when) ? r.pick(when) : when));
    const rank = ([fact]) => SETTING.indexOf(fact);
    for (const [fact, test] of wishes.flatMap(Object.entries).sort((a, b) => rank(a) - rank(b))) setFact(r, order, fact, test, rules);
    order.date = dateFor(r, wishes) ?? order.date;
    const facts = factsOf(rules, order);
    if (wishes.every((wish) => Object.entries(wish).every(([fact, test]) => fact === 'sum' || fact === 'lines' || holds({ [fact]: test }, facts)))) return order;
  }
  return null;
}

// The same order one step to the side: a day, a gram, a centimetre, a piece, a cent or the next postcode.
export function beside(r, order) {
  const moved = structuredClone(order), step = r.pick([-1, 1]), one = r.pick(moved.parcels);
  const moves = [
    () => { moved.date = iso(clamp((Date.parse(order.date) - FIRST) / DAY + step, 0, DAYS - 1)); }, () => { one.grams = clamp(one.grams + step, 1, 80000); },
    () => { one.length = clamp(one.length + step, 1, 300); }, () => { one.count = clamp(one.count + step, 1, 20); }, () => { moved.value = clamp(moved.value + step, 0, 2000000); },
    () => { moved.to = postcode(Number(moved.to) + step); }, () => { moved.from = postcode(Number(moved.from) + step); },
  ];
  r.pick(moves)();
  return moved;
}

// The conditions under which a step matters: its own, and those of the steps whose lines it speaks of.
export function aimsOf(r, rules, step) {
  const counted = step.do === 'set' && Array.isArray(step.percent?.of) ? step.percent.of : [];
  const codes = [...(step.codes ?? []), ...counted, ...[step.when ?? {}].flat().flatMap((when) => when.lines?.all ?? [])];
  const sources = codes.map((code) => rules.steps.filter((one) => one.do === 'add' && one.code === code)).filter((list) => list.length).map((list) => r.pick(list));
  return [step.when, ...((step.codes || counted.length) && r.chance(0.7) ? sources.map((one) => one.when) : [])];
}
