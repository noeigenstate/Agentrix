// Seeded orders, all of them legal by chapter 2: ordinary ones, ones a given rule really changes, and ones just at and just
// beside everything that rule compares with.
import { factsOf, holds, passes, price } from './engine.js';

const DAY = 86400000, FIRST = Date.parse('2024-01-01'), DAYS = 1096;
const KINDS = ['box', 'document', 'tube', 'pallet', 'tyre', 'plant', 'battery', 'glass'];
const OPTIONS = ['signature', 'saturday', 'evening', 'insured', 'fragile', 'cold', 'pickup', 'return', 'call'];
const SERVICES = ['economy', 'standard', 'express', 'freight', 'courier', 'overnight', 'saver', 'priority'];
const LISTS = { service: SERVICES, tier: ['none', 'bronze', 'silver', 'gold'], channel: ['web', 'desk', 'api'], payment: ['prepaid', 'account', 'cod'] };
const SPANS = { value: [0, 2000000], heaviest: [1, 80000], longest: [1, 300], girth: [5, 1500], pieces: [1, 60], grams: [1, 200000], billable: [1, 200000], weekday: [1, 7],
  date: ['2024-01-01', '2026-12-31'] };
const DATES = ['date', 'month', 'monthDay', 'weekday'], STEP_FACTS = ['sum', 'lines'], SIZES = ['length', 'width', 'height'];

// mulberry32
export function random(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (from, to) => from + Math.floor(next() * (to - from + 1)), pick = (list) => list[int(0, list.length - 1)];
  const some = (count, make) => Array.from({ length: count }, (_, index) => make(index));
  const shuffle = (list) => { const rest = [...list]; return list.map(() => rest.splice(int(0, rest.length - 1), 1)[0]); };
  return { int, pick, some, shuffle, chance: (share) => next() < share };
}

const clamp = (value, [low, high]) => Math.max(low, Math.min(high, value));
const iso = (day) => new Date(FIRST + clamp(day, [0, DAYS - 1]) * DAY).toISOString().slice(0, 10);
const dayOf = (date) => (Date.parse(date) - FIRST) / DAY;
const CALENDAR = Array.from({ length: DAYS }, (_, day) => {
  const date = iso(day);
  return { date, month: date.slice(0, 7), monthDay: date.slice(5), weekday: (day % 7) + 1 };
});
const postcode = (number) => String(clamp(number, [0, 99999])).padStart(5, '0');
const caseList = (when) => [when ?? {}].flat();

// Every step of a rule file, those inside `first` included.
export const allSteps = (rules) => rules.steps.flatMap((step) => (step.do === 'first' ? step.steps : [step]));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// A rule file without, or with others in place of, some of its rules.
export function changed(rules, change) {
  const each = (list) => list.flatMap((rule) => change(rule.steps ? { ...rule, steps: rule.steps.flatMap(change) } : rule));
  return { ...rules, zones: { ...rules.zones, special: each(rules.zones.special) }, weight: each(rules.weight), refuse: each(rules.refuse), steps: each(rules.steps) };
}
export const without = (rules, dropped) => changed(rules, (rule) => (dropped.includes(rule) ? [] : [rule]));

export function namesIn(rules) {
  const names = { customer: new Set(), coupon: new Set(), from: new Set(), to: new Set() };
  const collect = (fact, test) => {
    if (typeof test === 'string') test.split('-').forEach((part) => names[fact]?.add(part));
    else if (test && typeof test === 'object') Object.values(test).forEach((part) => collect(fact, part));
  };
  const rows = [...rules.zones.special, ...rules.weight, ...rules.refuse, ...rules.base, ...rules.steps, ...allSteps(rules)];
  for (const one of rows.flatMap(({ when }) => caseList(when))) Object.entries(one).forEach(([fact, test]) => collect(fact, test));
  return Object.fromEntries(Object.entries(names).map(([fact, found]) => [fact, [...found]]));
}

// The postcodes in stretches of one zone, `special` aside.
function stretches({ zones: { ranges, other } }) {
  const starts = [...new Set([0, ...ranges.flatMap(([low, high]) => [Number(low), Number(high) + 1])])].filter((at) => at < 100000).sort((a, b) => a - b);
  return starts.map((low, index) => {
    const zone = ranges.find(([from, to]) => from <= postcode(low) && postcode(low) <= to)?.[2] ?? other;
    return { low, high: (starts[index + 1] ?? 100000) - 1, zone };
  });
}

export function ordersFor(rules, r) {
  const names = namesIn(rules), places = [...names.from, ...names.to], land = stretches(rules);
  const services = SERVICES.filter((service) => rules.base.some(({ when }) => caseList(when).some((one) => !one.service || passes('service', one.service, { service }))));
  const inside = ({ low, high }) => postcode(r.chance(0.3) ? r.pick([low, high]) : r.int(low, high));
  const place = () => (places.length && r.chance(0.2) ? r.pick(places) : postcode(r.int(0, 99999)));

  function parcel() {
    const [grams, ...sizes] = r.pick([[9000, 70, 50, 40], [9000, 70, 50, 40], [1500, 30, 20, 8], [1500, 30, 20, 8], [45000, 160, 80, 70], [80000, 300, 300, 300]]);
    const [length, width, height] = r.shuffle(sizes.map((most) => r.int(1, most)));
    return { kind: r.chance(0.5) ? 'box' : r.pick(KINDS), count: r.chance(0.6) ? 1 : r.int(1, r.chance(0.9) ? 8 : 60), grams: r.int(1, grams), length, width, height };
  }
  const plain = () => ({
    date: iso(r.int(0, DAYS - 1)), service: r.chance(0.99) ? r.pick(services) : r.pick(SERVICES), from: place(), to: place(),
    customer: names.customer.length && r.chance(0.35) ? r.pick(names.customer) : `K${r.int(1000, 9999)}`,
    tier: r.pick(LISTS.tier), channel: r.pick(LISTS.channel), payment: r.pick(['prepaid', 'prepaid', 'account', 'cod']),
    coupon: names.coupon.length && r.chance(0.3) ? r.pick(names.coupon) : r.pick([null, null, null, 'NOSUCH1']), value: r.int(0, r.pick([60000, 60000, 1000000, 2000000])),
    options: r.shuffle(OPTIONS.filter(() => r.chance(0.14))), parcels: r.some(r.chance(0.7) ? 1 : r.int(2, 5), parcel),
  });

  // --- one fact given a value ---

  const withKind = (order, kind, index = 0) => { if (!order.parcels.some((one) => one.kind === kind)) order.parcels[index].kind = kind; };
  const put = {
    date: (order, date) => { order.date = date; },
    month: (order, month) => { order.date = r.pick(CALENDAR.filter((day) => day.month === month))?.date ?? order.date; },
    monthDay: (order, monthDay) => { order.date = r.pick(CALENDAR.filter((day) => day.monthDay === monthDay))?.date ?? order.date; },
    weekday: (order, weekday) => { order.date = CALENDAR.slice(Math.min(dayOf(order.date), DAYS - 7)).find((day) => day.weekday === weekday).date; },
    coupon: (order, coupon) => { order.coupon = coupon === '' ? null : coupon; },
    options: (order, option) => { if (!order.options.includes(option)) order.options.push(option); },
    kinds: withKind,
    zone: (order, zone) => { order.to = inside(r.pick(land.filter((one) => one.zone === zone)) ?? { low: 0, high: 99999 }); },
    heaviest: (order, grams) => order.parcels.forEach((one, index) => { one.grams = index ? Math.min(one.grams, grams) : grams; }),
    longest: (order, length) => order.parcels.forEach((one, index) => {
      for (const size of SIZES) one[size] = Math.min(one[size], length);
      if (!index) one[r.pick(SIZES)] = length;
    }),
    // The longest side takes what makes the rest even; the other parcels shrink out of the way.
    girth: (order, girth) => {
      const longest = clamp(Math.floor(girth / 6) * 2 + (girth % 2) + 20, [1, 300]), length = longest > girth - 4 ? girth - 4 : longest, rest = (girth - length) / 2;
      if (length < 1 || rest % 1 || rest > 2 * length) return;
      order.parcels.forEach((one) => Object.assign(one, { length: 1, width: 1, height: 1 }));
      Object.assign(order.parcels[0], { length, width: Math.ceil(rest / 2), height: Math.floor(rest / 2) });
    },
    pieces: (order, pieces) => {
      order.parcels.length = Math.min(order.parcels.length, pieces);
      const each = Math.floor(pieces / order.parcels.length);
      order.parcels.forEach((one, index) => { one.count = Math.min(60, each + (index < pieces % order.parcels.length ? 1 : 0)); });
    },
    grams: (order, grams) => {
      const pieces = order.parcels.reduce((sum, { count }) => sum + count, 0), each = clamp(Math.floor(grams / pieces), [1, 80000]), more = grams - each * pieces;
      order.parcels.forEach((one) => { one.grams = each; });
      if (more <= 0 || each + more > 80000) return;
      if (!order.parcels.some(({ count }) => count === 1) && order.parcels.length < 5) {
        order.parcels[0].count -= 1;
        order.parcels.push({ ...order.parcels[0], count: 1 });
      }
      const single = order.parcels.find(({ count }) => count === 1);
      if (single) single.grams += more;
    },
    billable: (order, grams) => {
      order.parcels.forEach((one) => SIZES.forEach((size) => { one[size] = Math.min(one[size], 10); }));
      put.grams(order, grams);
    },
  };
  const give = (order, fact, value) => {
    if (STEP_FACTS.includes(fact)) return;
    if (SPANS[fact] && !(value >= SPANS[fact][0] && value <= SPANS[fact][1])) return;
    if (put[fact]) put[fact](order, value);
    else order[fact] = value;
  };

  // --- orders that meet conditions ---

  function valueFor(fact, test) {
    if (Array.isArray(test)) return valueFor(fact, r.pick(test));
    if (typeof test === 'string' && /^\d{5}-\d{5}$/.test(test)) return inside({ low: Number(test.slice(0, 5)), high: Number(test.slice(6)) });
    if (typeof test !== 'object') return test;
    const list = LISTS[fact] ?? (fact === 'zone' && land.map(({ zone }) => zone));
    if (list) return r.pick(list.filter((one) => passes(fact, test, { [fact]: one })));
    if (typeof SPANS[fact]?.[0] !== 'number') return undefined;
    if (test.not !== undefined) return r.int(...SPANS[fact]);
    const low = Math.max(SPANS[fact][0], test.min ?? 0), high = Math.min(SPANS[fact][1], test.max ?? Math.ceil(low * 1.6) + 2);
    return r.chance(0.3) ? r.pick([test.min ?? test.max, test.max ?? test.min]) : r.int(low, high);
  }
  function meetSet(order, fact, test) {
    if (test.not !== undefined) {
      const fine = (one) => passes(fact, test, { [fact]: [one] });
      if (fact === 'options') order.options = order.options.filter(fine);
      else order.parcels.filter(({ kind }) => !fine(kind)).forEach((one) => { one.kind = r.pick(KINDS.filter(fine)); });
      return;
    }
    const wanted = test.all ?? [Array.isArray(test) ? r.pick(test) : test];
    if (fact === 'options') return wanted.forEach((one) => put.options(order, one));
    while (order.parcels.length < wanted.length) order.parcels.push(parcel());
    if (!passes(fact, test, { kinds: order.parcels.map(({ kind }) => kind) })) wanted.forEach((kind, index) => { order.parcels[index].kind = kind; });
  }
  // Coarse facts first: later ones may undo earlier ones.
  const TURN = ['kinds', 'options', 'girth', 'longest', 'pieces', 'heaviest', 'grams', 'billable', 'zone', 'to'];
  function meeting(whens, tries = 6) {
    for (let time = 0; time < tries; time += 1) {
      const order = plain(), wishes = whens.map((when) => r.pick(caseList(when)));
      for (const [fact, test] of wishes.flatMap(Object.entries).sort(([a], [b]) => TURN.indexOf(a) - TURN.indexOf(b))) {
        if (DATES.includes(fact) || STEP_FACTS.includes(fact)) continue;
        if (fact === 'kinds' || fact === 'options') meetSet(order, fact, test);
        else {
          const value = valueFor(fact, test);
          if (value !== undefined) give(order, fact, value);
        }
      }
      const dated = wishes.flatMap((wish) => Object.entries(wish).filter(([fact]) => DATES.includes(fact)));
      const days = dated.length ? CALENDAR.filter((day) => dated.every(([fact, test]) => passes(fact, test, day))) : [];
      if (days.length) order.date = (r.chance(0.3) ? r.pick([days[0], days.at(-1)]) : r.pick(days)).date;
      const facts = factsOf(rules, order);
      if (wishes.every((wish) => Object.entries(wish).every(([fact, test]) => STEP_FACTS.includes(fact) || passes(fact, test, facts)))) return order;
    }
    return null;
  }

  // What a step needs besides its own condition: that the lines it speaks of are there.
  function aims(rule) {
    const codes = [...(rule.codes ?? []), ...(rule.do === 'set' && Array.isArray(rule.percent?.of) ? rule.percent.of : []), ...caseList(rule.when).flatMap(({ lines }) => lines?.all ?? [])];
    const sources = codes.map((code) => rules.steps.filter((one) => one.do === 'add' && one.code === code)).filter((list) => list.length);
    return [rule.when, ...(r.chance(0.7) ? sources.map((list) => r.pick(list).when) : [])];
  }
  // An order priced differently by `other`, a changed rule file, or null.
  function telling(rule, other, tries, fine = () => true) {
    for (let time = 0; time < tries; time += 1) {
      const order = meeting(aims(rule)) ?? plain();
      if (!same(price(rules, order), price(other, order)) && fine(order)) return order;
    }
    return null;
  }

  // --- at and beside the limits ---

  const nextDay = (date, step) => iso(dayOf(date) + step);
  // Gives `yield`ed values of the fact: every limit of the test with its neighbour outside.
  function* limits(fact, test, order) {
    if (Array.isArray(test)) for (const one of test) yield* limits(fact, one, order);
    else if (test !== null && typeof test === 'object') {
      for (const part of ['not', 'all']) if (test[part] !== undefined) yield* limits(fact, test[part], order);
      for (const [limit, step] of [[test.min, -1], [test.max, 1]]) {
        if (typeof limit === 'number') yield* [limit, limit + step];
        else if (fact === 'date' && limit) yield* [limit, nextDay(limit, step)];
        else if (fact === 'monthDay' && limit) yield* [limit, nextDay(`${r.pick([2024, 2025])}-${limit}`, step).slice(5)];
        else if (limit !== undefined) yield limit;
      }
    } else if (fact === 'from' || fact === 'to') {
      const [low, high = low] = test.split('-').map(Number);
      yield* [low, low - 1, high, high + 1].map(postcode);
    } else yield test;
  }
  const others = { ...LISTS, options: OPTIONS, kinds: KINDS, weekday: [1, 2, 3, 4, 5, 6, 7], zone: [...new Set(land.map(({ zone }) => zone))] };
  // A value that fails the test, if one comes up.
  function outside(fact, test, order) {
    if (fact === 'customer') return 'K9999';
    if (fact === 'coupon') return 'NOSUCH1';
    if (fact === 'from' || fact === 'to') return postcode(r.int(0, 99999));
    if (fact === 'date') return nextDay(order.date, r.pick([-400, -30, 30, 400]));
    const list = others[fact]?.filter((one) => !passes(fact, test, { [fact]: ['options', 'kinds'].includes(fact) ? [one] : one }));
    return list?.length ? r.pick(list) : undefined;
  }
  const withValue = (order, fact, value) => {
    const moved = structuredClone(order);
    give(moved, fact, value);
    return moved;
  };
  function withoutFact(order, fact, test) {
    const moved = structuredClone(order), value = outside(fact, test, order);
    const named = [test.all ?? test].flat().filter((one) => typeof one === 'string');
    if (fact === 'options' && named.length) moved.options = moved.options.filter((one) => one !== r.pick(named.filter((each) => order.options.includes(each))));
    else if (fact === 'kinds' && named.length) {
      const gone = r.pick(named), fine = KINDS.filter((kind) => !named.includes(kind));
      moved.parcels.filter(({ kind }) => kind === gone).forEach((one) => { one.kind = r.pick(fine); });
    } else if (value !== undefined) give(moved, fact, value);
    return moved;
  }
  function* around(rule, order) {
    for (const one of caseList(rule.when)) {
      for (const [fact, test] of Object.entries(one)) {
        if (STEP_FACTS.includes(fact)) continue;
        for (const value of limits(fact, test, order)) yield withValue(order, fact, value);
        yield withoutFact(order, fact, test);
      }
    }
    for (const table of [rule.flat, rule.per?.price, rule.percent?.bps, rule.min, rule.max, rule.amount]) {
      const numeric = (key) => (typeof SPANS[table.by]?.[0] === 'number' ? Number(key) : key);
      if (table?.map) for (const key of Object.keys(table.map)) yield withValue(order, table.by, numeric(key));
      if (table?.upTo) for (const limit of table.upTo) yield* [limit, table.by === 'date' ? nextDay(limit, 1) : limit + 1].map((value) => withValue(order, table.by, value));
    }
    const { of: fact, over, step } = rule.per ?? {};
    if (rule.per) yield* [over, over + 1, over + step, over + step + 1].map((value) => withValue(order, fact, value));
  }

  return { plain, meeting, telling, around, land, inside, withValue };
}
