// What the editions are written with.
const ROUND = {
  up: (x) => Math.ceil(x),
  down: (x) => Math.floor(x),
  'half-up': (x) => Math.floor(x + 0.5),
};

// The size is rounded and the sign put back, so money off is rounded like money on.
export function percent(amount, rate, to = 1, mode = 'half-up') {
  const size = Math.abs(amount) * Math.round(Math.abs(rate) * 100) / (10000 * to);
  return ROUND[mode](size) * to * Math.sign(amount) * Math.sign(rate) || 0;
}

export const begun = (amount, step) => Math.ceil(Math.max(0, amount) / step);
export const isIn = (code, ranges) => ranges.some(([first, last]) => code >= first && code <= last);
export const graded = (amount, steps) => steps.find(([limit]) => amount <= limit)[1];

export function weigh(q, { divisor, step, together = false }) {
  const volume = ({ length, width, height }) => length * width * height;
  const full = (grams, size) => begun(Math.max(grams, divisor ? Math.ceil(size * 1000 / divisor) : 0), step) * step;
  if (together) return full(q.grams, q.parcels.reduce((sum, one) => sum + one.count * volume(one), 0));
  return q.parcels.reduce((sum, one) => sum + one.count * full(one.grams, volume(one)), 0);
}

// A new price list from an old one: times factor in thousandths, plus so many cents, to full `to`. The price for what is
// beyond the list rises too, in fives. `except` has the prices set by hand, under zone and grams.
export function raise(list, factor, more, to, except = {}) {
  const zones = {}, beyond = { step: list.beyond.step };
  for (const [zone, prices] of Object.entries(list.zones)) {
    zones[zone] = prices.map((price, i) => except[`${zone} ${list.upTo[i]}`] ?? Math.round((price * factor / 1000 + more) / to) * to);
    beyond[zone] = Math.round(list.beyond[zone] * factor / 1000 / 5) * 5;
  }
  return { upTo: list.upTo, zones, beyond };
}

// Editing the list of charges. Each of these takes the list as it is by then, one after the other.
export const after = (name, added, charge) => (list) => list.flatMap((one) => (one[0] === name ? [one, [added, charge]] : [one]));
export const before = (name, added, charge) => (list) => list.flatMap((one) => (one[0] === name ? [[added, charge], one] : [one]));
export const instead = (name, charge) => (list) => list.map((one) => (one[0] === name ? [name, charge] : one));
export const edit = (charges, changes) => Object.fromEntries(changes.reduce((list, change) => change(list), Object.entries(charges)));
