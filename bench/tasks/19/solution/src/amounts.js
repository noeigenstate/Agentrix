// Amounts of a step. Everything is an integer; rounding works on the magnitude and keeps the sign.
const BPS = 10000;

const ROUNDINGS = {
  up: (whole, rest) => whole + (rest > 0 ? 1 : 0),
  down: (whole) => whole,
  'half-up': (whole, rest, unit) => whole + (rest * 2 >= unit ? 1 : 0),
  'half-even': (whole, rest, unit) => whole + (rest * 2 > unit || (rest * 2 === unit && whole % 2 === 1) ? 1 : 0),
};

// `amount` is counted in parts of 1/`scale`; the result is a multiple of `to`.
export function rounded(amount, { to = 1, mode = 'half-up' } = {}, scale = 1) {
  const unit = to * scale, size = Math.abs(amount), rest = size % unit;
  const result = ROUNDINGS[mode]((size - rest) / unit, rest, unit) * to;
  return amount < 0 && result !== 0 ? -result : result;
}

export function numberFor(number, facts) {
  if (typeof number === 'number') return number;
  const value = facts[number.by];
  if (number.map) return Object.hasOwn(number.map, value) ? number.map[value] : number.other ?? 0;
  const place = number.upTo.findIndex((limit) => value <= limit);
  return number.of[place < 0 ? number.upTo.length : place];
}

function share(of, facts, lines) {
  if (of === 'sum' || of === 'value') return facts[of];
  return of.reduce((sum, code) => sum + (lines.get(code) ?? 0), 0);
}

export function amountOf({ flat = 0, per, percent, round, min, max }, facts, lines) {
  let amount = numberFor(flat, facts) * BPS;
  if (per) amount += Math.ceil(Math.max(0, facts[per.of] - per.over) / per.step) * numberFor(per.price, facts) * BPS;
  if (percent) amount += share(percent.of, facts, lines) * numberFor(percent.bps, facts);
  amount = rounded(amount, round, BPS);
  if (min !== undefined) amount = Math.max(amount, numberFor(min, facts));
  if (max !== undefined) amount = Math.min(amount, numberFor(max, facts));
  return amount;
}
