import { fits } from './conditions.js';

// Weights are kilograms here, as in the files; only what comes from the scale is divided, once.
export class Consignment {
  lines = {};
  closed = false;

  constructor(o) {
    const sizes = o.parcels.map((x) => [x.length, x.width, x.height].sort((a, b) => a - b));
    Object.assign(this, { date: o.date, service: o.service, from: o.from, to: o.to,
      customer: o.customer, card: o.tier, channel: o.channel, payment: o.payment, voucher: o.coupon, worth: o.value, options: o.options, parcels: o.parcels });
    this.month = o.date.slice(0, 7);
    this.yearDay = o.date.slice(5);
    this.weekday = (new Date(o.date).getUTCDay() + 6) % 7 + 1;
    this.goods = o.parcels.map((x) => x.kind);
    this.pieces = o.parcels.reduce((n, x) => n + x.count, 0);
    this.scaleKg = o.parcels.reduce((n, x) => n + x.count * x.grams, 0) / 1000;
    this.pieceKg = Math.max(...o.parcels.map((x) => x.grams)) / 1000;
    this.length = Math.max(...sizes.map((size) => size[2]));
    this.girth = Math.max(...sizes.map(([a, b, c]) => c + 2 * (a + b)));
  }

  line(name) { return this.lines[name] ?? 0; }
  book(name, cents) { this.lines[name] = this.line(name) + cents; }
  get sum() { return Object.values(this.lines).reduce((a, b) => a + b, 0); }

  answer() {
    const lines = Object.fromEntries(Object.entries(this.lines).filter(([, cents]) => cents !== 0));
    return { currency: 'GWD', lines, total: this.sum };
  }
}

export const begun = (amount, step) => Math.max(0, Math.ceil(amount / step));

const WAYS = {
  up: (whole, rest) => rest > 0, down: () => false, 'half-up': (whole, rest) => rest >= 0.5, 'half-even': (whole, rest) => rest > 0.5 || (rest === 0.5 && whole % 2 === 1),
};
export function percent(cents, rate, to = 1, way = 'half-up') {
  const size = Math.abs(cents * Math.round(rate * 100)) / (10000 * to), whole = Math.floor(size), result = (whole + (WAYS[way](whole, size - whole) ? 1 : 0)) * to;
  return cents * rate < 0 ? 0 - result : result;
}

export function weigh(c, { together, cm3PerKg, stepKg, leastKg }) {
  const size = (x) => x.length * x.width * x.height;
  const full = (kg, cm3) => begun(Math.max(kg * 1000, cm3PerKg ? Math.ceil(cm3 * 1000 / cm3PerKg) : 0), stepKg * 1000) * stepKg;
  const kg = together ? full(c.scaleKg, c.parcels.reduce((n, x) => n + x.count * size(x), 0)) : c.parcels.reduce((n, x) => n + x.count * full(x.grams / 1000, size(x)), 0);
  return Math.max(leastKg, kg);
}

// A setting is a number or { by, ... }: by month or by steps.
function figure(c, setting) {
  if (typeof setting !== 'object') return setting ?? 0;
  if (setting.steps) return setting.steps.find(([limit]) => limit === null || c[setting.by] <= limit)[1];
  return setting[c[setting.by]] ?? setting.later;
}

export function charge(c, entry, name) {
  if (!fits(c, entry)) return;
  const line = entry.line ?? name;
  if (entry.do === 'waive') { for (const one of entry.lines) delete c.lines[one]; return; }
  if (entry.do === 'keepDearest') {
    const most = Math.max(...entry.lines.map((one) => c.line(one))), kept = entry.lines.find((one) => c.line(one) === most);
    for (const one of entry.lines) if (one !== kept) delete c.lines[one];
    return;
  }
  let cents = figure(c, entry.cents);
  if (entry.do === 'least') { c.book(line, Math.max(0, cents - c.sum)); return; }
  if (entry.do === 'most') { c.book(line, Math.min(0, cents - c.sum)); return; }
  if (entry.each) cents += begun(c[entry.each] - entry.eachOver, entry.eachStep) * figure(c, entry.eachCents);
  if (entry.percent !== undefined) {
    const of = entry.of === 'sum' ? c.sum : entry.of === 'value' ? c.worth : entry.of.reduce((n, one) => n + c.line(one), 0);
    cents += percent(of, figure(c, entry.percent), ...(entry.round ?? []));
  }
  if (entry.atLeast !== undefined) cents = Math.max(cents, entry.atLeast);
  if (entry.atMost !== undefined) cents = Math.min(cents, entry.atMost);
  if (entry.do === 'fix') c.lines[line] = cents;
  else c.book(line, cents);
}
