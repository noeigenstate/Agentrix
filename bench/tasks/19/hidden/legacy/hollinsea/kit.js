// The words the rules are written in.
export const kg = (kilos) => kilos * 1000;

export class Job {
  lines = {};
  ended = false;

  constructor(order) {
    Object.assign(this, order);
    const { parcels } = order, across = ({ length, width, height }) => [length, width, height].sort((a, b) => b - a);
    this.sender = order.from;
    this.card = order.tier;
    this.voucher = order.coupon;
    this.worth = order.value;
    this.day = new Date(order.date).getUTCDay() || 7;
    this.contents = parcels.map(({ kind }) => kind);
    this.pieces = parcels.reduce((sum, { count }) => sum + count, 0);
    this.scale = parcels.reduce((sum, { count, grams }) => sum + count * grams, 0);
    this.heaviest = Math.max(...parcels.map(({ grams }) => grams));
    this.longest = Math.max(...parcels.map((parcel) => across(parcel)[0]));
    this.girth = Math.max(...parcels.map((parcel) => across(parcel).reduce((sum, side, i) => sum + side * (i ? 2 : 1), 0)));
  }

  line(code) { return this.lines[code] ?? 0; }
  write(code, cents) { this.lines[code] = cents; }
  get soFar() { return Object.values(this.lines).reduce((a, b) => a + b, 0); }

  bill() {
    const lines = Object.fromEntries(Object.entries(this.lines).filter(([, cents]) => cents));
    return { currency: 'HSP', lines, total: this.soFar };
  }
}

// --- conditions: functions of a job
const among = (read) => (...values) => Object.assign((job) => values.includes(read(job)), {});
const naming = (read) => { const condition = among(read); condition.read = read; return condition; };
export const service = naming((job) => job.service);
export const zone = naming((job) => job.zone);
export const card = naming((job) => job.card);
export const channel = naming((job) => job.channel);
export const payment = naming((job) => job.payment);
export const customer = naming((job) => job.customer);
export const voucher = naming((job) => job.voucher);
export const weekday = naming((job) => job.day);
export const on = naming((job) => job.date);
export const yearly = naming((job) => job.date.slice(5));

export const wants = (...options) => (job) => options.some((option) => job.options.includes(option));
export const wantsAll = (...options) => (job) => options.every((option) => job.options.includes(option));
export const contains = (...kinds) => (job) => kinds.some((kind) => job.contents.includes(kind));
export const containsAll = (...kinds) => (job) => kinds.every((kind) => job.contents.includes(kind));
export const booked = (code) => (job) => job.line(code) !== 0;

const lies = (code, range) => code >= range.slice(0, 5) && code <= range.slice(-5);
export const area = (...ranges) => (job) => ranges.some((range) => lies(job.to, range));
export const sender = (...ranges) => (job) => ranges.some((range) => lies(job.sender, range));

export const since = (day) => (job) => job.date >= day;
export const until = (day) => (job) => job.date <= day;
export const between = (first, last) => (job) => job.date >= first && job.date <= last;
export const season = (first, last) => (job) => job.date.slice(5) >= first && job.date.slice(5) <= last;

export const no = (condition) => (job) => !condition(job);
export const all = (...conditions) => (job) => conditions.every((condition) => condition(job));
export const either = (...conditions) => (job) => conditions.some((condition) => condition(job));

// over and under leave the limit itself out, from and upTo take it in
const measure = (read) => ({
  read,
  over: (limit) => (job) => read(job) > limit,
  from: (limit) => (job) => read(job) >= limit,
  under: (limit) => (job) => read(job) < limit,
  upTo: (limit) => (job) => read(job) <= limit,
});
export const billed = measure((job) => job.billed);
export const heaviest = measure((job) => job.heaviest);
export const scale = measure((job) => job.scale);
export const pieces = measure((job) => job.pieces);
export const longest = measure((job) => job.longest);
export const girth = measure((job) => job.girth);
export const worth = measure((job) => job.worth);
export const soFar = measure((job) => job.soFar);

// --- amounts: numbers, or functions of a job that give one
const value = (amount, job) => (typeof amount === 'function' ? amount(job) : amount);
export const by = (word, table, otherwise) => (job) => table[word.read(job)] ?? otherwise;
export const steps = (word, limits, above) => (job) => (limits.find(([limit]) => word.read(job) <= limit) ?? [0, above])[1];
export const cents = (amount) => (job) => value(amount, job);
export const each = (word, size, free = 0) => ({ costs: (amount) => (job) => Math.ceil(Math.max(0, word.read(job) - free) / size) * value(amount, job) });

function rounded(hundredths, coin, way) {
  const unit = coin * 10000, size = Math.abs(hundredths), down = Math.floor(size / unit), rest = size % unit;
  const more = { down: false, up: rest > 0, 'half-up': rest * 2 >= unit, 'half-even': rest * 2 > unit || (rest * 2 === unit && down % 2 === 1) }[way];
  return (Math.sign(hundredths) * (down + Number(more)) * coin) || 0;
}
export const percent = (rate) => ({
  of(...what) {
    const base = (job) => (what[0].read ? what[0].read(job) : what.reduce((sum, code) => sum + job.line(code), 0));
    const amount = (coin, way) => (job) => rounded(base(job) * Math.round(value(rate, job) * 100), coin, way);
    return Object.assign(amount(1, 'half-up'), { to: amount });
  },
});

// --- rules
class Rule {
  conditions = [];
  low = -Infinity;
  high = Infinity;
  act = () => {};

  constructor(codes) { this.codes = codes; }
  when(...conditions) { this.conditions = conditions; return this; }
  atLeast(limit) { this.low = limit; return this; }
  atMost(limit) { this.high = limit; return this; }
  amount(job, parts) { return Math.min(this.high, Math.max(this.low, parts.reduce((sum, part) => sum + part(job), 0))); }
  fits(job) { return this.conditions.every((condition) => condition(job)); }
  run(job) { if (this.fits(job)) this.act(job); }

  does(act) { this.act = act; return this; }
  more(job, cents) { job.write(this.codes[0], job.line(this.codes[0]) + cents); }
  costs(...parts) { return this.does((job) => this.more(job, this.amount(job, parts))); }
  becomes(...parts) { return this.does((job) => job.write(this.codes[0], this.amount(job, parts))); }
  isFree() { return this.does((job) => this.codes.forEach((code) => job.write(code, 0))); }
  fillsUpTo(cents) { return this.does((job) => this.more(job, Math.max(0, value(cents, job) - job.soFar))); }
  cutsDownTo(cents) { return this.does((job) => this.more(job, Math.min(0, value(cents, job) - job.soFar))); }
  roundsTheBillTo(coin, way) { return this.does((job) => this.more(job, rounded(job.soFar * 10000, coin, way) - job.soFar)); }
  endsTheBill() { return this.does((job) => { job.ended = true; }); }

  onlyTheDearest() {
    return this.does((job) => {
      const top = Math.max(...this.codes.map((code) => job.line(code))), kept = this.codes.find((code) => job.line(code) === top);
      this.codes.filter((code) => code !== kept).forEach((code) => job.write(code, 0));
    });
  }
}
export const rule = (...codes) => new Rule(codes);
export const oneOf = (rules) => ({ run: (job) => rules.find((one) => one.fits(job))?.run(job) });
