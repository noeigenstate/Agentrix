// The desk knows no fee by name. Charges announce themselves, say in which phase they belong and which others of that
// phase they have to wait for; where a charge stands in the files says nothing.
const PHASES = ['fees', 'fuel', 'surcharges', 'terms', 'card', 'vouchers', 'tax', 'coins'];
const charges = new Map();
let order = null;

export function charge(id, what) {
  if (charges.has(id)) throw new Error('twice: ' + id);
  charges.set(id, { id, after: [], ...what });
  order = null;
}

function sorted(phase) {
  const waiting = [...charges.values()].filter((one) => one.phase === phase), ready = [];
  const done = (id) => ready.some((one) => one.id === id);
  while (waiting.length) {
    const next = waiting.findIndex((one) => one.after.every(done) && (!one.last || waiting.length === 1));
    if (next < 0) throw new Error('waiting for each other: ' + waiting.map(({ id }) => id));
    ready.push(...waiting.splice(next, 1));
  }
  return ready;
}
export const inOrder = () => (order ??= PHASES.flatMap(sorted));

export class Case {
  #lines = {};

  constructor(o) {
    Object.assign(this, { date: o.date, service: o.service, from: o.from, to: o.to,
      customer: o.customer, tier: o.tier, channel: o.channel, payment: o.payment, coupon: o.coupon, value: o.value, parcels: o.parcels });
    this.wants = (option) => o.options.includes(option);
    this.holds = (kind) => o.parcels.some((one) => one.kind === kind);
    this.month = o.date.slice(0, 7);
    this.monthDay = o.date.slice(5);
    this.weekday = new Date(o.date).getUTCDay() || 7;
    const each = o.parcels.map(({ length, width, height }) => [length, width, height].sort((a, b) => a - b));
    this.longest = Math.max(...each.map(([, , long]) => long));
    this.girth = Math.max(...each.map(([a, b, long]) => long + 2 * a + 2 * b));
    this.heaviest = Math.max(...o.parcels.map(({ grams }) => grams));
    this.pieces = this.total(() => 1);
    this.scale = this.total(({ grams }) => grams);
  }

  total(of) { return this.parcels.reduce((sum, one) => sum + one.count * of(one), 0); }
  amount(...lines) { return lines.reduce((sum, line) => sum + (this.#lines[line] ?? 0), 0); }
  put(line, cents) { this.#lines[line] = cents; }
  add(line, cents) { this.put(line, this.amount(line) + cents); }
  strike(...lines) { for (const line of lines) this.put(line, 0); }
  get sum() { return this.amount(...Object.keys(this.#lines)); }

  keepDearest(lines) {
    const dearest = Math.max(...lines.map((line) => this.amount(line))), kept = lines.find((line) => this.amount(line) === dearest);
    this.strike(...lines.filter((line) => line !== kept));
  }

  result() {
    const lines = Object.fromEntries(Object.entries(this.#lines).filter(([, cents]) => cents !== 0));
    return { currency: 'LMC', lines, total: this.sum };
  }
}

export const kilos = (kg) => kg * 1000;
export const begun = (amount, step) => Math.max(0, Math.ceil(amount / step));
export const among = (code, ranges) => ranges.some(([low, high]) => code >= low && code <= high);
export const staged = (amount, stages) => stages.find(([limit]) => amount <= limit)[1];

// Percent of an amount in cents. `to`: full multiples; `half`: where a half goes, 'up' (away from zero) or 'even';
// `every`: 'up' takes every begun coin.
export function percent(cents, rate, { to = 1, half = 'up', every } = {}) {
  const points = Math.abs(cents) * Math.round(Math.abs(rate) * 100), coin = to * 10000, rest = points % coin, coins = (points - rest) / coin;
  let more = rest * 2 > coin;
  if (rest * 2 === coin) more = half === 'up' || coins % 2 === 1;
  if (every === 'up') more = rest > 0;
  const result = (coins + Number(more)) * to;
  return cents < 0 === rate < 0 || !result ? result : -result;
}

export const NO_VOLUME = Infinity;
const volume = ({ length, width, height }) => length * width * height * 1000;
const full = (grams, step) => Math.ceil(grams / step) * step;
export const apart = (c, divisor, step) => c.total((one) => full(Math.max(one.grams, Math.ceil(volume(one) / divisor)), step));
export const together = (c, divisor, step) => full(Math.max(c.scale, Math.ceil(c.total(volume) / divisor)), step);
