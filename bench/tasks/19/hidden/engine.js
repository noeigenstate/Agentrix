// The rule files read a second time, from the statement alone. It chooses orders that a rule really changes, and gives the
// expected prices of made-up regions; what the twelve regions charge is always asked of the old engines in legacy/.
const SET_FACTS = ['options', 'kinds', 'lines'];
const sumOf = (list, measure) => list.reduce((sum, one) => sum + measure(one), 0);
const most = (list, measure) => list.reduce((top, one) => Math.max(top, measure(one)), 0);
const sides = ({ length, width, height }) => [length, width, height].sort((a, b) => a - b);

// 4.1, all but zone, billable, sum and lines
function factsOfOrder({ parcels, ...order }) {
  return {
    ...order, coupon: order.coupon === null ? '' : order.coupon, options: order.options,
    month: order.date.slice(0, 7), monthDay: order.date.slice(5), weekday: ((Date.parse(order.date) / 86400000 + 3) % 7) + 1,
    kinds: parcels.map(({ kind }) => kind), pieces: sumOf(parcels, ({ count }) => count), grams: sumOf(parcels, ({ count, grams }) => count * grams),
    heaviest: most(parcels, ({ grams }) => grams), longest: most(parcels, (one) => sides(one)[2]),
    girth: most(parcels, (one) => { const [low, mid, high] = sides(one); return high + 2 * (low + mid); }),
  };
}

// 4.3: one value against one test
function fits(test, value) {
  if (Array.isArray(test)) return test.some((one) => fits(one, value));
  if (typeof test === 'string' && /^\d{5}-\d{5}$/.test(test)) return test.slice(0, 5) <= value && value <= test.slice(6);
  if (typeof test !== 'object') return test === value;
  if (test.not !== undefined) return !fits(test.not, value);
  return !(value < test.min) && !(value > test.max);
}
// 4.4: a set against one test
function fitsSet(test, values) {
  if (test.all) return test.all.every((one) => fitsSet(one, values));
  if (test.not !== undefined) return !values.some((value) => fits(test.not, value));
  return values.some((value) => fits(test, value));
}
export const passes = (fact, test, facts) => (SET_FACTS.includes(fact) ? fitsSet : fits)(test, facts[fact]);
export function holds(when = {}, facts) {
  return Array.isArray(when) ? when.some((one) => holds(one, facts)) : Object.keys(when).every((fact) => passes(fact, when[fact], facts));
}

// 4.5
function number(rule, facts) {
  if (typeof rule === 'number') return rule;
  const value = facts[rule.by];
  if (rule.map) return rule.map[value] ?? rule.other ?? 0;
  return rule.of[rule.upTo.filter((limit) => limit < value).length];
}

// 4.6: `amount` counts parts of 1/`parts`
const DEFAULT = { to: 1, mode: 'half-up' };
export function rounded(amount, { to, mode } = DEFAULT, parts = 1) {
  const unit = BigInt(to * parts), size = BigInt(Math.abs(amount)), whole = size / unit, left = size % unit;
  const more = { up: left > 0n, down: false, 'half-up': 2n * left >= unit, 'half-even': 2n * left > unit || (2n * left === unit && whole % 2n === 1n) }[mode];
  return Number(whole + (more ? 1n : 0n)) * to * (amount < 0 ? -1 : 1) + 0;
}

const upward = (amount, step) => Math.ceil(amount / step) * step;

// 5.2 and 5.3
export function factsOf(rules, order) {
  const facts = factsOfOrder(order), { special, ranges, other } = rules.zones;
  const named = special.find(({ when }) => holds(when, facts));
  facts.zone = named ? named.zone : (ranges.find(([low, high]) => low <= order.to && order.to <= high) ?? [0, 0, other])[2];
  const { per, divisor, step, min = 0 } = rules.weight.find(({ when }) => holds(when, facts));
  const weigh = (grams, volume) => upward(Math.max(grams, divisor === null ? 0 : Math.ceil((volume * 1000) / divisor)), step);
  const volume = (one) => one.length * one.width * one.height;
  const all = per === 'order' ? weigh(facts.grams, sumOf(order.parcels, (one) => one.count * volume(one))) : sumOf(order.parcels, (one) => one.count * weigh(one.grams, volume(one)));
  facts.billable = Math.max(all, min);
  return facts;
}

// 5.5
function carriage(tables, { zone, billable, ...facts }) {
  const table = tables.find(({ when, zones }) => zones.includes(zone) && holds(when, { zone, billable, ...facts }));
  if (!table) return null;
  const column = table.zones.indexOf(zone), row = table.upTo.findIndex((limit) => billable <= limit), last = table.upTo.length - 1;
  if (row >= 0) return table.prices[row][column];
  return table.prices[last][column] + Math.ceil((billable - table.upTo[last]) / table.over.step) * table.over.prices[column];
}

// 6.3 and 6.4
function amountOf(step, facts, bill) {
  const { flat = 0, per, percent } = step;
  let parts = number(flat, facts) * 10000;
  if (per && facts[per.of] > per.over) parts += Math.ceil((facts[per.of] - per.over) / per.step) * number(per.price, facts) * 10000;
  if (percent) parts += (Array.isArray(percent.of) ? sumOf(percent.of, (code) => bill[code] ?? 0) : facts[percent.of]) * number(percent.bps, facts);
  let amount = rounded(parts, step.round, 10000);
  if (step.min !== undefined) amount = Math.max(amount, number(step.min, facts));
  if (step.max !== undefined) amount = Math.min(amount, number(step.max, facts));
  return amount;
}

// The statement does not say whether a line of 0 is there for `highest` when the others are below 0: such an order is left out.
export const unclear = { times: 0 };
function highest(bill, codes) {
  const there = codes.filter((code) => bill[code]), top = Math.max(...there.map((code) => bill[code]));
  if (top < 0 && codes.some((code) => bill[code] === 0)) unclear.times += 1;
  const stays = there.find((code) => bill[code] === top);
  for (const code of there) if (code !== stays) delete bill[code];
}

// 6.2
function run(step, facts, bill) {
  const { code } = step, add = (amount) => { bill[code] = (bill[code] ?? 0) + amount; };
  const act = {
    add: () => add(amountOf(step, facts, bill)), set: () => { bill[code] = amountOf(step, facts, bill); },
    drop: () => step.codes.forEach((one) => { delete bill[one]; }), highest: () => highest(bill, step.codes),
    lift: () => add(Math.max(0, number(step.amount, facts) - facts.sum)), cap: () => add(Math.min(0, number(step.amount, facts) - facts.sum)),
    round: () => add(rounded(facts.sum, step) - facts.sum),
  };
  act[step.do]();
}

export function price(rules, order) {
  const facts = factsOf(rules, order), refusal = rules.refuse.find(({ when }) => holds(when, facts));
  if (refusal) return { refused: refusal.reason };
  const base = carriage(rules.base, facts);
  if (base === null) return { refused: 'no-rate' };
  const bill = { BASE: base }, booked = () => Object.keys(bill).filter((code) => bill[code]);
  for (const step of rules.steps) {
    facts.lines = booked();
    facts.sum = sumOf(facts.lines, (code) => bill[code]);
    if (!holds(step.when, facts)) continue;
    if (step.do === 'stop') break;
    const one = step.do === 'first' ? step.steps.find(({ when }) => holds(when, facts)) : step;
    if (one) run(one, facts, bill);
  }
  const lines = Object.fromEntries(booked().map((code) => [code, bill[code]]));
  return { currency: rules.currency, lines, total: sumOf(Object.values(lines), (amount) => amount) };
}
