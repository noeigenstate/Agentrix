// Dunmarrow prices a consignment by passing it along a chain. Every department hangs its own links into the chain with a
// number; the lowest number is asked first, whatever file it stands in. A link that does not call next() ends the chain.
const links = [];
let sorted = false;

export function use(number, link) {
  links.push({ number, link });
  sorted = false;
}

export function run(q) {
  if (!sorted) links.sort((a, b) => a.number - b.number);
  sorted = true;
  const pass = (i) => links[i]?.link(q, () => pass(i + 1));
  pass(0);
}

// m`4.50` is 450 cents. The office thinks in marks, the machine in cents.
export const m = ([text]) => Number(text.replace('.', ''));
export const started = (amount, step) => Math.max(0, Math.ceil(amount / step));
export const inside = (code, stretches) => stretches.some(([first, last]) => first <= code && code <= last);
export const step = (amount, steps) => steps.find(([limit]) => amount <= limit)[1];

// Bankers' rounding is the house rule; agreements with customers and most fees go the way a shopkeeper rounds.
export const commercially = { mode: 'half-up' };
export function percent(cents, rate, { to = 1, mode = 'half-even' } = {}) {
  const exact = BigInt(cents) * BigInt(Math.round(rate * 100)), coin = BigInt(to) * 10000n, size = exact < 0n ? -exact : exact;
  let coins = size / coin;
  const twice = (size % coin) * 2n;
  if (mode === 'up' ? twice > 0n : twice > coin || (twice === coin && (mode === 'half-up' || coins % 2n === 1n))) coins += 1n;
  return Number(exact < 0n ? -coins : coins) * to;
}

export class Query {
  lines = new Map();
  refusal = null;

  constructor({ date, service, from, to, customer, tier, channel, payment, coupon, value, options, parcels }) {
    Object.assign(this, { date, service, customer, channel, payment, value, parcels, sender: from, receiver: to, card: tier, voucher: coupon });
    this.month = date.slice(0, 7);
    this.season = date.slice(5);
    this.weekday = [7, 1, 2, 3, 4, 5, 6][new Date(date).getUTCDay()];
    this.wishes = new Set(options);
    this.goods = new Set(parcels.map(({ kind }) => kind));
    this.pieces = parcels.reduce((sum, { count }) => sum + count, 0);
    this.scale = parcels.reduce((sum, { count, grams }) => sum + count * grams, 0) / 1000; // kg, like every weight here
    this.heaviest = Math.max(...parcels.map(({ grams }) => grams)) / 1000;
    this.longest = Math.max(...parcels.map(({ length, width, height }) => Math.max(length, width, height)));
    // once along the longest side, twice along each of the others
    this.girth = Math.max(...parcels.map(({ length, width, height }) => 2 * (length + width + height) - Math.max(length, width, height)));
  }

  amount(code) { return this.lines.get(code) ?? 0; }
  amounts(...codes) { return codes.reduce((sum, code) => sum + this.amount(code), 0); }
  has(code) { return this.amount(code) !== 0; }
  put(code, cents) { this.lines.set(code, cents); }
  charge(code, cents) { this.put(code, this.amount(code) + cents); }
  get sum() { return this.amounts(...this.lines.keys()); }
  refuse(reason) { this.refusal = reason; }

  onlyDearest(...codes) {
    const dearest = Math.max(...codes.map((code) => this.amount(code))), kept = codes.find((code) => this.amount(code) === dearest);
    for (const code of codes) if (code !== kept) this.put(code, 0);
  }

  answer() {
    if (this.refusal) return { refused: this.refusal };
    return { currency: 'DMK', lines: Object.fromEntries([...this.lines].filter(([, cents]) => cents !== 0)), total: this.sum };
  }
}
