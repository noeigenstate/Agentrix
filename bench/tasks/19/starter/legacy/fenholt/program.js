// FH-TARIFF. Moved over from the big machine paragraph by paragraph; the decks came along unchanged (cards/CARDS.txt).
import fs from 'node:fs';
import { full, litres, pct } from './arith.js';
import { exits, refusalExit, weightExit, zoneExit } from './exits.js';

const SVC = { economy: 'E', standard: 'S', courier: 'C' };
const TIR = { none: 'N', bronze: 'B', silver: 'S', gold: 'G' };
const CHN = { web: 'W', desk: 'D', api: 'A' };
const PAY = { prepaid: 'P', account: 'A', cod: 'C' };
const GDS = { box: 'BX', document: 'DO', tube: 'TU', pallet: 'PA', tyre: 'TY', plant: 'PL', battery: 'BA', glass: 'GL' };
const OPT = { signature: 'SI', saturday: 'SA', evening: 'EV', insured: 'IN', fragile: 'FR', cold: 'CO', pickup: 'PU', return: 'RT', call: 'CA' };
const NUMERIC = new Set(['DAY', 'WGT', 'PCE', 'SCL', 'CNT', 'LEN', 'GIR', 'VAL', 'SUM']);

const deck = (name) => fs.readFileSync(new URL(`./cards/${name}.dat`, import.meta.url), 'utf8').split(/\r?\n/)
  .filter((card) => card && card[0] !== '*').map((card) => card.split(';')[0].trim().split(/ +/));
const cents = (text) => (text.endsWith('-') ? -Number(text.slice(0, -1)) : Number(text));

// p100: cards to rules. A rule keeps its condition sets and its amount cards as they are and is worked out when asked.
function p100(cards, heads) {
  const rules = [];
  for (const card of cards) {
    const rule = rules.at(-1), [kind, ...rest] = card;
    if (heads.includes(kind)) rules.push({ kind, head: rest, sets: [[]], amounts: [] });
    else if (kind === 'O') rule.sets.push([]);
    else if (kind === 'C' && rest[1] === '++') rule.sets.at(-1).at(-1).push(...rest.slice(2));
    else if (kind === 'C') rule.sets.at(-1).push(rest);
    else if (kind === 'A') rule.amounts.push(rest);
  }
  return rules;
}

// p200: does one condition card hold?
function p200(w, [field, op, ...values]) {
  const x = w[field], at = (text) => (NUMERIC.has(field) ? Number(text) : text);
  const among = (text) => (Array.isArray(x) ? x.includes(text) : x === at(text));
  switch (op) {
    case 'EQ': return values.some(among);
    case 'NE': return !values.some(among);
    case 'AL': return values.every(among);
    case 'GT': return x > at(values[0]);
    case 'GE': return x >= at(values[0]);
    case 'LT': return x < at(values[0]);
    case 'LE': return x <= at(values[0]);
    case 'BT': return values.some((low, i) => i % 2 === 0 && x >= at(low) && x <= at(values[i + 1]));
    default: throw new Error('card: ' + op);
  }
}
const p210 = (w, sets) => sets.some((set) => set.every((card) => p200(w, card)));

// p300: a plain amount, or one out of a TAB or STP list
function p300(w, [first, field, ...list]) {
  if (first !== 'TAB' && first !== 'STP') return cents(first);
  const fits = (key) => key === '**' || (first === 'TAB' ? String(w[field]) === key : w[field] <= Number(key));
  return cents(list.map((one) => one.split('=')).find(([key]) => fits(key))[1]);
}

// p310: the amount of a rule
function p310(w, amounts) {
  const coin = amounts.find(([kind]) => kind === 'RND'), index = amounts.filter(([kind]) => kind === 'IDX').flatMap((card) => card.slice(1)).map((one) => one.split('='));
  let sum = 0;
  for (const [kind, ...card] of amounts) {
    if (kind === 'FLT') sum += p300(w, card);
    if (kind === 'PER') sum += Math.trunc((Math.max(0, w[card[0]] - Number(card[1])) + Number(card[2]) - 1) / Number(card[2])) * p300(w, card.slice(3));
    if (kind === 'PCT') {
      const of = card.slice(card[0] === 'FIX' ? 1 : card.indexOf('OF') + 1);
      const rate = card[0] === 'FIX' ? cents(index.find(([month]) => month === w.MON || month === '****')[1]) : p300(w, card);
      const base = of[0] === 'VAL' ? w.VAL : of[0] === 'SUM' ? w.SUM : of.reduce((a, code) => a + w.amount(code), 0);
      sum += pct(base, rate, coin ? Number(coin[1]) : 1, coin?.[2]);
    }
    if (kind === 'MIN') sum = Math.max(sum, cents(card[0]));
    if (kind === 'MAX') sum = Math.min(sum, cents(card[0]));
  }
  return sum;
}

// p400: carry out a rule
function p400(w, { head: [verb, ...codes], amounts }) {
  const [code] = codes;
  if (verb === 'ADD') w.add(code, p310(w, amounts));
  if (verb === 'SET') w.LIN.set(code, p310(w, amounts));
  if (verb === 'DEL') codes.forEach((one) => w.LIN.delete(one));
  if (verb === 'LOW') w.add(code, Math.max(0, p310(w, amounts) - w.SUM));
  if (verb === 'CAP') w.add(code, Math.min(0, p310(w, amounts) - w.SUM));
  if (verb === 'RND') w.add(code, pct(w.SUM, 10000, Number(amounts[0][1]), amounts[0][2]) - w.SUM);
  if (verb === 'TOP') {
    const dearest = Math.max(...codes.map((one) => w.amount(one))), keep = codes.find((one) => w.amount(one) === dearest);
    codes.filter((one) => one !== keep).forEach((one) => w.LIN.delete(one));
  }
}

// p500: working storage for one consignment
function p500(o) {
  const cubic = (x) => x.length * x.width * x.height, count = (f) => o.parcels.reduce((a, x) => a + x.count * f(x), 0), most = (f) => Math.max(...o.parcels.map(f));
  return {
    SVC: SVC[o.service], TIR: TIR[o.tier], CHN: CHN[o.channel], PAY: PAY[o.payment], CUS: o.customer, CPN: o.coupon ?? '', DST: o.to, ORG: o.from,
    DAT: o.date.slice(2).replaceAll('-', ''), SEA: o.date.slice(5).replace('-', ''), MON: o.date.slice(2, 7).replace('-', ''), DAY: new Date(o.date).getUTCDay() || 7,
    OPT: o.options.map((x) => OPT[x]), GDS: o.parcels.map((x) => GDS[x.kind]), VAL: o.value, CNT: count(() => 1), SCL: count((x) => x.grams), VOL: count(cubic),
    PCE: most((x) => x.grams), LEN: most((x) => Math.max(x.length, x.width, x.height)), GIR: most((x) => 2 * (x.length + x.width + x.height) - Math.max(x.length, x.width, x.height)),
    LIN: new Map(), end: false,
    amount(code) { return this.LIN.get(code) ?? 0; },
    add(code, x) { this.LIN.set(code, this.amount(code) + x); },
    get SUM() { let sum = 0; for (const x of this.LIN.values()) sum += x; return sum; },
  };
}

const zones = deck('zones'), refusals = p100(deck('refusals'), ['N']), vouchers = p100(deck('vouchers'), ['V']), lists = [];
for (const [kind, ...card] of deck('rates')) {
  if (kind === 'L') lists.push({ service: card[0], last: card[1], rows: [] });
  else lists.at(-1).rows.push([kind, ...card.map(Number)]);
}

// p600: weight. Courier goes piece by piece in hundreds of grams, everything else over the big scale by the kilo.
function p600(w, o) {
  if (w.SVC !== 'C') return full(Math.max(w.SCL, litres(w.VOL, 6000)), 1000);
  return o.parcels.reduce((sum, x) => sum + x.count * full(Math.max(x.grams, litres(x.length * x.width * x.height, 5000), 100), 100), 0);
}

// p700: carriage
function p700(w) {
  const { rows } = lists.find(({ service, last }) => service === w.SVC && w.DAT <= last), column = Number(w.ZON) / 10 + 1;
  const row = rows.find(([kind, limit]) => kind === 'W' && w.WGT <= limit);
  if (row) return row[column];
  const last = rows.at(-2), further = rows.at(-1);
  return last[column] + full(w.WGT - last[1], further[1]) / further[1] * further[column];
}

// p800: every rule in its turn
const turns = p100(deck('fees'), ['R']).map((rule) => [Number(rule.head.shift()), (w) => { if (p210(w, rule.sets)) p400(w, rule); }]);
let customer = '';
const customers = [];
for (const card of deck('customers')) {
  if (card[0] === 'K') customer = card[1];
  else if (card[0] === 'R') customers.push([...card.slice(0, 2), customer, ...card.slice(2)]);
  else customers.push(card);
}
for (const rule of p100(customers, ['R'])) {
  const number = Number(rule.head.shift()), owner = rule.head.shift();
  turns.push([number, (w) => { if (w.CUS === owner && p210(w, rule.sets)) p400(w, rule); }]);
}
turns.push([2595, (w) => {
  const rule = vouchers.find(({ head, sets }) => head[0] === w.CPN && p210(w, sets));
  if (rule) p400(w, { head: rule.head.slice(1), amounts: rule.amounts });
}]);
turns.push(...exits);
turns.sort((a, b) => a[0] - b[0]);

export function main(order) {
  const w = p500(order);
  if (!w.SVC) return { refused: 'service' };
  w.ZON = zoneExit(w) || (zones.find(([, low, high]) => w.DST >= low && w.DST <= high)?.[3] ?? '60');
  w.WGT = weightExit(w) || p600(w, order);
  const reason = refusals.find(({ sets }) => p210(w, sets))?.head[0] || refusalExit(w);
  if (reason) return { refused: reason };
  w.LIN.set('BASE', p700(w));
  for (const [, run] of turns) if (!w.end) run(w);
  return { currency: 'FHL', lines: Object.fromEntries([...w.LIN].filter(([, x]) => x !== 0)), total: w.SUM };
}
