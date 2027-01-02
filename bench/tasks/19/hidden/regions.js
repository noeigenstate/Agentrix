// Three points a region. hidden/rules/ is only asked which orders a rule changes; the price is what the old engine says.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { price } from './engine.js';
import { agree, asBefore, point, REGIONS } from './kit.js';
import { allSteps, changed, ordersFor, without } from './orders.js';

const read = (name) => JSON.parse(fs.readFileSync(new URL(name, import.meta.url), 'utf8'));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const TRIES = 1500, MODES = ['up', 'down', 'half-up', 'half-even'];

function study(region, r) {
  const rules = read(`./rules/${region}.json`), known = read('./overrides.json')[region].map(([name, rule]) => [name, JSON.stringify(rule)]);
  const all = [...rules.zones.special, ...rules.weight.slice(0, -1), ...rules.refuse, ...allSteps(rules)];
  const rare = known.map(([name, text]) => ({ name, rule: all.find((rule) => JSON.stringify(rule) === text) })), plainRules = without(rules, rare.map(({ rule }) => rule));
  const common = all.filter((rule) => !rare.some((one) => one.rule === rule)), makers = ordersFor(rules, r);
  // Not touched by any rare exception: those are a point of their own.
  const ordinary = (order) => same(price(rules, order), price(plainRules, order));
  return { rules, rare, common, ordinary, ...makers };
}

function regionPoint(region, title, collect) {
  point(import.meta.url, title, ({ evaluate, r, unruled }) => {
    assert.ok(!unruled.includes(region), `${region} is priced without rules/${region}.json`);
    agree(evaluate, region, collect(study(region, r), r));
  });
}

// An order with a price to it that `tells` something, if the tries give one; a refused one says nothing of zones and tables.
function priced({ rules }, make, tells = () => true) {
  let order = null;
  for (let time = 0; time < 40 && (!order || price(rules, order).refused || !tells(order)); time += 1) order = make();
  return order ? [order] : [];
}
const PLAIN = { options: [], customer: 'K9999' };

// Every price of the tables at its weight and a gram above it, and the steps beyond the last.
function tableOrders(one, r) {
  const { rules, meeting, land, inside, withValue } = one;
  return rules.base.flatMap((table) => table.zones.flatMap((zone) => {
    // An order of an earlier table says nothing of a later one, and one whose total is rounded may hide a small mistake.
    const { when, upTo, over } = table, dearer = (row) => row.map((amount) => amount + 5);
    const inPlace = (other) => ({ ...rules, base: rules.base.map((each) => (each === table ? { ...table, ...other } : each)) });
    const beyond = inPlace({ over: { ...over, prices: dearer(over.prices) } });
    const rowOf = (grams) => upTo.findIndex((limit) => grams <= limit);
    const dearerAt = (grams) => (grams > upTo.at(-1) ? beyond : inPlace({ prices: table.prices.map((row, index) => (index === rowOf(grams) ? dearer(row) : row)) }));
    const last = upTo.at(-1), places = land.filter((each) => each.zone === zone);
    return [...upTo.flatMap((limit) => [limit, limit + 1]), last + over.step, last + over.step + 1].flatMap((grams) => {
      const other = dearerAt(grams), make = () => {
        const order = meeting([when]);
        return order && withValue({ ...order, ...PLAIN, to: inside(r.pick(places)) }, 'billable', grams);
      };
      return priced(one, make, (order) => !same(price(rules, order), price(other, order)));
    });
  }));
}
// The first and the last postcode of every stretch of a zone.
const placeOrders = (one) => one.land.flatMap(({ low, high }) => [low, high].flatMap((at) => priced(one, () => ({ ...one.plain(), ...PLAIN, to: String(at).padStart(5, '0') }))));

// Weights around the steps of weighing, by the scale and by the size.
function weighedOrders({ rules, meeting, withValue }, r) {
  return rules.weight.flatMap(({ when, divisor, step, min = 0 }) => r.some(8, () => {
    const order = meeting([when]), edge = r.pick([step, min || step, step * r.int(1, 12)]);
    if (!order) return [];
    const orders = [edge, edge + 1].map((grams) => withValue(order, 'billable', grams));
    for (let time = 0; divisor && time < 4000; time += 1) {
      const [length, width, height] = r.some(3, () => r.int(5, 90)), grams = (length * width * height * 1000) / divisor;
      if (Math.floor(grams) % step || Number.isInteger(grams)) continue;
      orders.push({ ...order, parcels: [{ ...order.parcels[0], count: 1, grams: 100, length, width, height }] });
      break;
    }
    return orders;
  }).flat());
}

// An order for each way of rounding, and for each limit of an amount, that would come out differently by another.
function roundedOrders({ rules, common, telling, ordinary }) {
  return common.flatMap((rule) => {
    const { round, do: action, mode } = rule, others = [];
    if (round) others.push(...MODES.filter((one) => one !== round.mode).map((one) => ({ ...rule, round: { ...round, mode: one } })));
    if (action === 'round') others.push(...MODES.filter((one) => one !== mode).map((one) => ({ ...rule, mode: one })));
    for (const limit of ['min', 'max']) if (action && rule[limit] !== undefined) others.push({ ...rule, [limit]: undefined });
    return others.map((other) => telling(rule, changed(rules, (one) => (one === rule ? [other] : [one])), 60, ordinary)).filter(Boolean);
  });
}

for (const region of REGIONS) {
  regionPoint(region, `[1.1, 1.3, 2.1, 3.1, 3.2] ${region}: everyday orders cost what they always did, each common rule among them`, (one, r) => {
    const aimed = one.common.map((rule) => one.telling(rule, without(one.rules, [rule]), TRIES, one.ordinary)).filter(Boolean);
    return asBefore(region, [...aimed, ...r.some(1000, one.plain).filter(one.ordinary)]);
  });

  regionPoint(region, `[1.3, 1.9, 4.6, 5.3, 5.5] ${region}: at every limit and right beside it, in every cell of the tables and however it is rounded, nothing changes`, (one, r) => {
    const aimed = one.common.map((rule) => [rule, one.telling(rule, without(one.rules, [rule]), TRIES, one.ordinary)]).filter(([, order]) => order);
    const orders = [...aimed.flatMap(([rule, order]) => [...one.around(rule, order)]), ...placeOrders(one), ...tableOrders(one, r), ...weighedOrders(one, r), ...roundedOrders(one)];
    return asBefore(region, orders.filter(one.ordinary));
  });

  regionPoint(region, `[1.3, 1.5, 1.9] ${region}: the rare exceptions still hold, and only where they held`, (one) => one.rare.flatMap(({ name, rule }) => {
    const rest = without(one.rules, [rule]), orders = [1, 2, 3].map(() => one.telling(rule, rest, TRIES)).filter(Boolean);
    return asBefore(region, orders.flatMap((order) => [order, ...one.around(rule, order)]), `${name}:`);
  }));
}
