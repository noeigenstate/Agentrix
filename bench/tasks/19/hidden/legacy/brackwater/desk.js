// Reads the text files once and keeps them as lists.
import fs from 'node:fs';
import './exceptions.js';

const lines = (name) => fs.readFileSync(new URL('./tables/' + name, import.meta.url), 'utf8').split(/\r?\n/).filter((line) => line.trim() && !line.startsWith('#'));
const cells = (line) => line.split('|').map((cell) => cell.trim());
const cents = (text) => Math.round(Number(text) * 100);
const IN_KILOS = new Set(['kg', 'piecekg', 'scalekg']), IN_MONEY = new Set(['worth', 'sum']), IN_NUMBERS = new Set(['day', 'pcs', 'long', 'girth']);
const read = (word, text) => (IN_KILOS.has(word) ? Math.round(Number(text) * 1000) : IN_MONEY.has(word) ? cents(text) : IN_NUMBERS.has(word) ? Number(text) : text);
const fact = (q, word) => (word === 'sum' ? q.sum() : q[word]);

export const upTo = (x, step) => Math.ceil(x / step) * step;

// A share in percent, to full multiples of `to` cents. Everything in hundredths of a percent, no fractions of cents.
export function percent(amount, share, to = 1, way = '') {
  const unit = to * 10000, whole = Math.abs(amount * Math.round(share * 100)), rest = whole % unit, n = (whole - rest) / unit;
  const more = way === '^' ? rest > 0 : way === 'v' ? false : way === '=' ? rest * 2 > unit || (rest * 2 === unit && n % 2 === 1) : rest * 2 >= unit;
  return Math.sign(amount * share) * (n + (more ? 1 : 0)) * to || 0;
}

function part(text) {
  const [, word, sign, rest] = /^(\w+)(!=|>=|<=|=|>|<)(.*)$/.exec(text.trim());
  const value = (q) => fact(q, word);
  if (sign === '>') return (q) => value(q) > read(word, rest);
  if (sign === '<') return (q) => value(q) < read(word, rest);
  if (sign === '>=') return (q) => value(q) >= read(word, rest);
  if (sign === '<=') return (q) => value(q) <= read(word, rest);
  if (rest.includes('+')) return (q) => rest.split('+').every((x) => value(q).has(x));
  const tests = rest.split(',').map((one) => {
    const [low, high] = one.split('..');
    if (high === undefined) return (x) => (x instanceof Set ? x.has(one) : x === read(word, one));
    return (x) => (!low || x >= read(word, low)) && (!high || x <= read(word, high));
  });
  return (q) => tests.some((test) => test(value(q))) === (sign === '=');
}

function condition(text) {
  if (!text || text === '-') return () => true;
  const sets = text.split(' or ').map((set) => set.split(';').map(part));
  return (q) => sets.some((set) => set.every((holds) => holds(q)));
}

// 4.50   or   zone{1:4.50 *:3.00}   or   worth{100.00:2.90 *:4.00}
function figure(text, unit) {
  const list = /^(\w+)\{(.*)\}$/.exec(text);
  if (!list) return () => unit(text);
  const word = list[1], steps = list[2].split(' ').map((one) => one.split(':'));
  const limits = IN_KILOS.has(word) || IN_MONEY.has(word) || IN_NUMBERS.has(word) || word === 'date';
  return (q) => unit(steps.find(([key]) => key === '*' || (limits ? fact(q, word) <= read(word, key) : fact(q, word) === key))[1]);
}

const FIGURE = String.raw`-?[\d.]+|\w+\{[^}]*\}`;
function amount(text) {
  const share = new RegExp(`(${FIGURE})%([\\w+]+)`).exec(text), per = new RegExp(`\\+(${FIGURE})/([\\d.]+)([a-z]+)>([\\d.]+)`).exec(text);
  const flat = new RegExp(`^(${FIGURE})(?= |$)`).exec(text), round = /~(\d+)([v^=]?)/.exec(text), least = /min(-?[\d.]+)/.exec(text), most = /max(-?[\d.]+)/.exec(text);
  const flatOf = flat && figure(flat[1], cents), perOf = per && figure(per[1], cents), shareOf = share && figure(share[1], Number);
  return (q) => {
    let sum = flatOf ? flatOf(q) : 0;
    if (per) sum += Math.ceil(Math.max(0, fact(q, per[3]) - read(per[3], per[4])) / read(per[3], per[2])) * perOf(q);
    if (share) {
      const of = share[2] === 'worth' ? q.worth : share[2] === 'sum' ? q.sum() : share[2].split('+').reduce((a, code) => a + q.amount(code), 0);
      sum += percent(of, shareOf(q), round ? Number(round[1]) : 1, round?.[2] ?? '');
    }
    if (least) sum = Math.max(sum, cents(least[1]));
    return most ? Math.min(sum, cents(most[1])) : sum;
  };
}

function action(code, text) {
  const codes = code.split('+'), [first, ...rest] = text.split(' '), value = ['free', 'dearest'].includes(first) ? null : amount(['=', 'least', 'most'].includes(first) ? rest.join(' ') : text);
  if (first === '=') return (q) => q.bill.set(code, value(q));
  if (first === 'free') return (q) => codes.forEach((one) => q.bill.delete(one));
  if (first === 'least') return (q) => q.book(code, Math.max(0, value(q) - q.sum()));
  if (first === 'most') return (q) => q.book(code, Math.min(0, value(q) - q.sum()));
  if (first !== 'dearest') return (q) => q.book(code, value(q));
  return (q) => {
    const there = codes.filter((one) => q.amount(one)), best = Math.max(...there.map((one) => q.amount(one)));
    there.filter((one) => one !== there.find((x) => q.amount(x) === best)).forEach((one) => q.bill.delete(one));
  };
}

const AREAS = lines('areas.txt').map(cells).reverse();
export const zone = (code) => AREAS.find(([first, last]) => code >= first && code <= last)?.[2] ?? '5';

const WEIGHING = lines('weighing.txt').map(cells).map(([when, how, litres, step, least]) => ({
  when: condition(when), how, cubic: Number(litres) || 0, step: Number(step) * 1000, least: Number(least) * 1000 || 0,
}));
export function weigh(q) {
  const { how, cubic, step, least } = WEIGHING.find(({ when }) => when(q));
  const one = (grams, size) => upTo(Math.max(grams, cubic ? Math.ceil(size * 1000 / cubic) : 0), step);
  return Math.max(least, how === 'lot' ? one(q.scalekg, q.litres) : q.parcels.reduce((sum, x) => sum + x.count * one(x.grams, x.length * x.width * x.height), 0));
}

const REFUSALS = lines('refusals.txt').map(cells).map(([reason, when]) => ({ reason, when: condition(when) }));
export const refusal = (q) => REFUSALS.find(({ when }) => when(q))?.reason;

const LISTS = [];
for (const line of lines('rates.txt')) {
  const head = /^\[(\w+)(?: until (.*))?\]$/.exec(line);
  if (head) LISTS.push({ svc: head[1], until: head[2] ?? '9999', rows: [] });
  else LISTS.at(-1).rows.push(cells(line));
}
export function carriage(q) {
  const { rows } = LISTS.find(({ svc, until }) => svc === q.svc && q.date <= until), column = Number(q.zone);
  const row = rows.find(([kg]) => !kg.startsWith('+') && q.kg <= Number(kg) * 1000);
  if (row) return cents(row[column]);
  const last = rows.at(-2), further = rows.at(-1);
  return cents(last[column]) + Math.ceil((q.kg - Number(last[0]) * 1000) / (Number(further[0]) * 1000)) * cents(further[column]);
}

const turns = [];
// exceptions.js is loaded before the rest of this file has run, hence the function with its own list
export function at(number, run) { (at.list ??= []).push({ number, run }); }
const turn = (number, when, run) => turns.push({ number: Number(number), run: (q) => { if (when(q)) run(q); } });
for (const [number, code, , when, text] of lines('rules.txt').map(cells)) turn(number, condition(when), action(code, text));
let customer = '';
for (const line of lines('agreements.txt')) {
  if (!line.startsWith(' ')) { customer = line.split(' ')[0]; continue; }
  if (line.trim().startsWith(';')) continue;
  const [number, code, when, text] = cells(line), id = customer, holds = condition(when);
  turn(number, (q) => q.cust === id && holds(q), action(code, text));
}
const VOUCHERS = lines('vouchers.txt').map(cells).map(([word, when, code, text]) => ({ word, when: condition(when), run: action(code, text) }));
turns.push({ number: 1585, run: (q) => VOUCHERS.find(({ word, when }) => word === q.word && when(q))?.run(q) });

export function settle(q) {
  settle.order ??= [...turns, ...(at.list ?? [])].sort((a, b) => a.number - b.number);
  for (const { run } of settle.order) { if (q.closed) return; run(q); }
}
