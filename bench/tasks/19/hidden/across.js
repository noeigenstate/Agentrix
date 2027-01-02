// The engine and its files: regions nobody has seen, orders and answers that stay apart, and what may stand in rules/ and src/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { price, unclear } from './engine.js';
import { agree, canonical, point, PROJECT, REGIONS } from './kit.js';
import { madeUp } from './madeup.js';
import { namesIn, ordersFor } from './orders.js';

const ORDER = {
  date: '2025-03-31', service: 'economy', from: '30000', to: '10000', customer: 'K1000', tier: 'none', channel: 'web', payment: 'prepaid', coupon: null, value: 1000, options: [],
  parcels: [{ kind: 'box', count: 1, grams: 300, length: 10, width: 10, height: 10 }],
};
const parcel = (more = {}) => ({ ...ORDER.parcels[0], ...more });
const bill = (currency, lines) => ({ currency, lines, total: Object.values(lines).reduce((sum, amount) => sum + amount, 0) });
const handmade = (list) => list.map(([note, more, expected]) => ({ note, order: { ...ORDER, ...more }, expected }));

// Seeded orders of a made-up region; the ones the statement leaves open are passed over.
function seeded(rules, r, count) {
  const { plain } = ordersFor(rules, r), cases = [];
  while (cases.length < count) {
    const order = plain(), before = unclear.times, expected = price(rules, order);
    if (unclear.times === before) cases.push({ order, expected });
  }
  return cases;
}
const seededRegions = (evaluate, seed, r, name) => Object.entries(madeUp(seed)).filter(([region]) => region.startsWith(name))
  .forEach(([region, rules]) => agree(evaluate, region, seeded(rules, r, 300)));

point(import.meta.url, '[1.7, 4.1, 4.2, 4.3, 4.4, 5.2, 5.3, 5.4, 5.5] across: a thirteenth region is zoned, weighed, refused and priced by its file alone', ({ evaluate, seed, r }) => {
  const costs = (amount) => bill('WMK', { BASE: amount }), weighing = (grams) => ({ parcels: [parcel({ grams })] });
  const express = (...parcels) => ({ service: 'express', parcels: parcels.map(parcel) });
  agree(evaluate, 'westmark', handmade([
    ['the least weight', {}, costs(500)], ['up to the next kilogram', weighing(2501), costs(700)], ['the last row', weighing(5000), costs(700)], ['one step beyond it', weighing(5001), costs(750)],
    ['the first range that fits', { to: '10999' }, costs(500)], ['between the ranges', { to: '19999' }, costs(600)], ['three steps beyond', { to: '20000', ...weighing(7001) }, costs(980)],
    ['size against weight, each piece by itself', express({ count: 2, grams: 900, length: 30, width: 20, height: 10 }), costs(700)],
    ['half a kilogram', express({ grams: 500, length: 1 }), costs(300)], ['a gram over two steps', express({ grams: 1001, length: 1 }), costs(500)],
    ['size is rounded up to the gram', express({ grams: 1, length: 36, width: 139, height: 1 }), costs(500)],
    ['the second table', { to: '30000', ...weighing(5001) }, costs(1000)], ['no table has the zone', { service: 'express', to: '30000' }, { refused: 'no-rate' }],
    ['no table has the service', { service: 'standard' }, { refused: 'no-rate' }],
    ['a zone by exception', { to: '30000', customer: 'K0007', parcels: [parcel(), parcel({ kind: 'plant' })] }, costs(600)],
    ['the first refusal', { value: 1000001 }, { refused: 'too-dear' }], ['the last one', { value: 1000000 }, { refused: 'dear' }],
    ['two kinds together', { service: 'saver', to: '30000', parcels: [parcel({ kind: 'battery' }), parcel({ kind: 'tyre' })] }, { refused: 'mixed' }],
  ]));
  seededRegions(evaluate, seed, r, 'northmark');
});

point(import.meta.url, '[1.7, 4.5, 4.6, 5.6, 6.1, 6.2, 6.3, 6.4] across: the steps of a thirteenth region are booked one after the other, to the unit', ({ evaluate, seed, r }) => {
  const costs = (lines) => bill('EMK', lines), heavy = (grams, count = 1) => ({ parcels: [parcel({ grams, count })] });
  const rounded = { LESS0: -13, LESS1: -12, LESS2: -13, LESS3: -12, MORE0: 38, MORE1: 37, MORE2: 38, MORE3: 38, FIVE0: 15, FIVE1: 10, FIVE2: 15, FIVE3: 10 };
  agree(evaluate, 'eastmark', handmade([
    ['12% to the next 5', { service: 'express', ...heavy(3000) }, costs({ BASE: 1370, FUEL: 165 })],
    ['11.5% in January', { service: 'express', date: '2024-01-31', ...heavy(3000) }, costs({ BASE: 1370, FUEL: 160 })],
    ['a tenth off', { service: 'express', coupon: 'MAPLE', options: ['call'], ...heavy(2000) }, costs({ BASE: 2010, FUEL: 240, TOLL: 80, PROMO: -201 })],
    ['500 off at most', { coupon: 'MAPLE', ...heavy(4000) }, costs({ BASE: 6000, PROMO: -500 })],
    ['under 2000 two lines go', { service: 'express', coupon: 'MAPLE', options: ['call'], ...heavy(3000) }, costs({ BASE: 1370 })],
    ['halves above and below nought', { coupon: 'ROUND' }, costs({ BASE: 1000, ...rounded })],
    // 10 + 7 + 0.5% of 2599 is 29.995, down to 25; then at least 40 and at most 30; then a tenth of 1055.
    ['parts of an amount', { coupon: 'PARTS', value: 2599, ...heavy(100, 5) }, costs({ BASE: 1000, NEXT: 30, PARTS: 106 })],
    // 1090 is capped at 1003, lifted to 1008 and rounded to 1010; the last step is never reached.
    ['the close of a bill', { coupon: 'CLOSE', tier: 'gold' }, costs({ BASE: 1000, PAIR: 90, TOP: -87, LEAST: 5, COINS: 2 })],
    ['and one that goes on', { coupon: 'CLOSE' }, costs({ BASE: 1, PAIR: 90, TOP: -87, COINS: -3 })],
  ]));
  seededRegions(evaluate, seed, r, 'southmark');
});

const frozen = (value) => {
  if (value && typeof value === 'object') Object.values(Object.freeze(value)).forEach(frozen);
  return value;
};

point(import.meta.url, '[1.1, 1.8, 3.1, 3.2] across: a region without a file is a RangeError, orders are left alone, and no answer depends on the ones before', ({ evaluate, seed, r }) => {
  const unknown = () => ['atlantis', 'legacy', 'constructor'].forEach((region) => assert.throws(() => evaluate(region, structuredClone(ORDER)), RangeError, region));
  unknown();
  const cases = Object.entries(madeUp(seed)).flatMap(([region, rules]) => seeded(rules, r, 12).map(({ order, expected }) => ({ region, order: frozen(order), expected: canonical(expected) })));
  for (let time = 0; time < 3; time += 1) {
    for (const { region, order, expected } of r.shuffle(cases)) {
      const before = JSON.stringify(order), answer = evaluate(region, order), open = structuredClone(order);
      assert.equal(canonical(answer), expected, `${region}: ${before}`);
      assert.equal(canonical(evaluate(region, open)), expected, `${region}, again: ${before}`);
      assert.equal(JSON.stringify(open), before, 'the order is as it was');
      // What the caller does with an answer is no business of the next one; a frozen answer is fine too.
      if (answer.lines) Reflect.set(answer.lines, 'BASE', -1);
      Reflect.set(answer, 'total', 0);
    }
  }
  unknown();
});

// --- files ---

const FACTS = ['date', 'service', 'from', 'to', 'customer', 'tier', 'channel', 'payment', 'value', 'coupon',
  'month', 'monthDay', 'weekday', 'options', 'kinds', 'pieces', 'grams', 'heaviest', 'longest',
  'girth', 'zone', 'billable', 'sum', 'lines'];
const STEPS = {
  add: 'code flat per percent round min max', set: 'code flat per percent round min max', drop: 'codes', highest: 'codes',
  lift: 'code amount', cap: 'code amount', round: 'code to mode', first: 'steps', stop: '',
};
// Tells of every field the statement does not name.
function strangers(rules) {
  const found = [], isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const only = (place, value, names) => { if (isObject(value)) found.push(...Object.keys(value).filter((key) => !names.split(' ').includes(key)).map((key) => `${place}.${key}`)); };
  const test = (place, value) => {
    if (Array.isArray(value)) return value.forEach((one) => test(place, one));
    only(place, value, 'min max not all');
    if (isObject(value)) for (const part of ['not', 'all']) if (part in value) test(place, value[part]);
  };
  const when = (place, value) => [value ?? []].flat().forEach((one) => {
    only(`${place}.when`, one, FACTS.join(' '));
    Object.entries(one).forEach(([fact, each]) => test(`${place}.when.${fact}`, each));
  });
  const number = (place, value) => only(place, value, value?.map ? 'by map other' : 'by upTo of');
  const list = (place, entries, names, more = () => {}) =>
    entries.forEach((one, index) => { only(`${place}[${index}]`, one, names); when(`${place}[${index}]`, one.when); more(one, `${place}[${index}]`); });
  const steps = (place, entries) => list(place, entries, 'do when code codes flat per percent round min max amount to mode steps', (step, at) => {
    only(at, step, `do when ${STEPS[step.do]}`);
    for (const part of ['flat', 'min', 'max', 'amount']) number(`${at}.${part}`, step[part]);
    only(`${at}.per`, step.per, 'of over step price');
    only(`${at}.percent`, step.percent, 'of bps');
    only(`${at}.round`, step.round, 'to mode');
    number(`${at}.per.price`, step.per?.price);
    number(`${at}.percent.bps`, step.percent?.bps);
    if (step.steps) steps(`${at}.steps`, step.steps);
  });
  only('file', rules, 'currency zones weight refuse base steps');
  only('zones', rules.zones, 'special ranges other');
  list('zones.special', rules.zones.special ?? [], 'when zone');
  list('weight', rules.weight, 'when per divisor step min');
  list('refuse', rules.refuse, 'when reason');
  list('base', rules.base, 'when zones upTo prices over', (table, at) => only(`${at}.over`, table.over, 'step prices'));
  steps('steps', rules.steps);
  return found;
}

const filesUnder = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath ?? entry.path, entry.name));

point(import.meta.url, '[1.2, 1.4, 1.6] across: twelve rule files of 40 KB at most with nothing but the fields of the statement, and a small src/ that knows no region', () => {
  const sources = filesUnder(path.join(PROJECT, 'src')).map((file) => [path.relative(PROJECT, file), fs.readFileSync(file)]);
  const size = sources.reduce((sum, [, bytes]) => sum + bytes.length, 0);
  assert.ok(size <= 60 * 1024, `src/ has ${size} bytes`);
  for (const region of REGIONS) {
    const bytes = fs.readFileSync(path.join(PROJECT, 'rules', `${region}.json`)), rules = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    assert.ok(bytes.length <= 40960, `${region}.json has ${bytes.length} bytes`);
    for (const key of ['currency', 'zones', 'weight', 'refuse', 'base', 'steps']) assert.ok(key in rules, `${region}.json has no ${key}`);
    assert.deepEqual(strangers(rules), [], `fields in ${region}.json the statement does not name`);
    // Vouchers that are plain words, like SUNDAY, may be a name in the code; customers and vouchers with a number may not.
    const { customer, coupon } = namesIn(JSON.parse(fs.readFileSync(new URL(`./rules/${region}.json`, import.meta.url), 'utf8')));
    const own = new RegExp(`${region}|\\b(${[...customer, ...coupon.filter((word) => /\\d/.test(word))].join('|')})\\b`, 'i');
    for (const [name, text] of sources) assert.doesNotMatch(text.toString('utf8'), own, `${name} speaks of ${region}`);
  }
});
