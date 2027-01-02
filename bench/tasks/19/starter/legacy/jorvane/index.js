import { CELLS } from './cells.js';
import { place, SENT_BACK, weight } from './checks.js';
import { CEILING, MAX, MIN, ROUND } from './functions.js';
import { MACROS } from './macros.js';
import { CARRIAGE } from './sheet-carriage.js';
import { CHARGES } from './sheet-charges.js';
import { CUSTOMERS } from './sheet-customers.js';
import { VOUCHERS } from './sheet-vouchers.js';

// The workbook of Jorvane without the workbook: the sheets are data, this file turns the crank.
const SERVICE = { economy: 'E', standard: 'S', priority: 'P' };
const CARD = { none: '-', bronze: 'b', silver: 's', gold: 'g' };
const CHANNEL = { web: 'w', desk: 'd', api: 'a' };
const PAYMENT = { prepaid: 'p', account: 'i', cod: 'c' };
const ZONES = ['I', 'II', 'III', 'IV', 'V'];
const VOUCHER_ROW = 188;

function entry(order) {
  const lines = new Map(), { parcels } = order, most = (f) => MAX(...parcels.map(f)), sum = (f) => parcels.reduce((a, x) => a + x.count * f(x), 0);
  return {
    ...order, month: order.date.slice(0, 7), md: order.date.slice(5), weekday: new Date(order.date).getUTCDay() || 7,
    pieces: sum(() => 1), grams: sum((x) => x.grams), volume: sum((x) => x.length * x.width * x.height),
    heaviest: most((x) => x.grams), longest: most((x) => MAX(x.length, x.width, x.height)),
    girth: most((x) => 2 * (x.length + x.width + x.height) - MAX(x.length, x.width, x.height)),
    opt: (name) => order.options.includes(name), kind: (name) => parcels.some((x) => x.kind === name),
    lines, stopped: false, H: (code) => lines.get(code) ?? 0, SUM: () => [...lines.values()].reduce((a, b) => a + b, 0),
    put(codes, cents) { for (const code of [codes].flat()) lines.set(code, cents); },
    add(code, cents) { lines.set(code, this.H(code) + cents); },
    stop() { this.stopped = true; },
  };
}

function carriage(v) {
  const top = CARRIAGE.findIndex(([service, word, last]) => word === 'until' && service === SERVICE[v.service] && v.date <= last);
  const column = ZONES.indexOf(v.zone) + 1, cents = (row) => Math.round(row[column] * 100);
  for (let i = top + 1; ; i += 1) {
    const row = CARRIAGE[i];
    if (typeof row[0] === 'string') return cents(CARRIAGE[i - 1]) + CEILING(v.weight - CARRIAGE[i - 1][0] * 1000, Number(row[0]) * 1000) * cents(row);
    if (v.weight <= row[0] * 1000) return cents(row);
  }
}

const fitsLetters = (cell, letter) => cell === '*' || cell.includes(letter);
function fits(v, [service, zone, card, channel, payment], condition) {
  return fitsLetters(service, SERVICE[v.service]) && (zone === '*' || zone.split(' ').includes(v.zone)) && fitsLetters(card, CARD[v.tier])
    && fitsLetters(channel, CHANNEL[v.channel]) && fitsLetters(payment, PAYMENT[v.payment]) && (!condition || CELLS[condition.slice(1)](v));
}

function amount(v, cell) {
  if (typeof cell === 'number') return Math.round(cell * 100);
  if (cell.startsWith('=')) return CELLS[cell.slice(1)](v);
  const [percent, ...codes] = cell.split(' ');
  return ROUND(codes.reduce((sum, code) => sum + v.H(code), 0), Number(percent.replace('%', '')));
}

function work(v, what, line, cell) {
  const codes = line.split(' ');
  if (what === '+') v.add(line, amount(v, cell));
  if (what === '=') v.put(line, amount(v, cell));
  if (what === '0') v.put(codes, 0);
  if (what === 'min') v.add(line, MAX(0, amount(v, cell) - v.SUM()));
  if (what === 'top') v.add(line, MIN(0, amount(v, cell) - v.SUM()));
  if (what === 'rnd') v.add(line, ROUND(v.SUM(), 100, cell) - v.SUM());
  if (what === 'max') {
    const dearest = MAX(...codes.map(v.H)), stays = codes.find((code) => v.H(code) === dearest);
    v.put(codes.filter((code) => code !== stays), 0);
  }
}

const rows = [
  ...CHARGES.map(([row, what, line, , e, f, g, h, i, cell, condition]) => [row, (v) => { if (fits(v, [e, f, g, h, i], condition)) work(v, what, line, cell); }]),
  ...CUSTOMERS.map(([row, customer, , what, line, f, g, h, i, j, cell, condition]) => [row, (v) => { if (v.customer === customer && fits(v, [f, g, h, i, j], condition)) work(v, what, line, cell); }]),
  ...Object.entries(MACROS).map(([row, macro]) => [Number(row), macro]),
  [VOUCHER_ROW, (v) => {
    const found = VOUCHERS.find(([, word, first, last, , , g, h, i, j, k, , condition]) => word === v.coupon && v.date >= first && (!last || v.date <= last) && fits(v, [g, h, i, j, k], condition));
    if (found) work(v, found[4], found[5], found[11]);
  }],
].sort((a, b) => a[0] - b[0]);

export function workbook(order) {
  const v = entry(order);
  v.zone = place(v);
  v.weight = weight(v);
  const back = SENT_BACK.find(([, applies]) => applies(v));
  if (back) return { refused: back[0] };
  v.add('BASE', carriage(v));
  for (const [, run] of rows) if (!v.stopped) run(v);
  return { currency: 'JRV', lines: Object.fromEntries([...v.lines].filter(([, cents]) => cents !== 0)), total: v.SUM() };
}
