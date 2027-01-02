// Arithmetic the three programmes agree on.
export const KG = 1000;
export const begun = (amount, step) => (amount > 0 ? Math.ceil(amount / step) : 0);
export const inside = (code, ranges) => ranges.some((range) => code >= range[0] && code <= range[1]);
export const graded = (amount, steps) => steps.find((step) => amount <= step[0])[1];

export const at = (bill, code) => bill[code] ?? 0;
export function put(bill, code, amount) { bill[code] = at(bill, code) + amount; }
export const total = (bill) => Object.values(bill).reduce((sum, amount) => sum + amount, 0);

// Percent, in full multiples of `coin`; a minus is set aside while rounding.
export function percent(amount, rate, coin = 1, mode = 'half-up') {
  const parts = Math.abs(amount) * Math.round(Math.abs(rate) * 100), unit = 10000 * coin;
  const coins = mode === 'up' ? Math.ceil(parts / unit) : Math.floor((parts * 2 + unit) / (unit * 2));
  return (amount < 0) !== (rate < 0) && coins ? -coins * coin : coins * coin;
}

export function dearestOf(bill, codes) {
  let best = null;
  for (const code of codes) if (at(bill, code) > 0 && (best === null || bill[code] > bill[best])) best = code;
  for (const code of codes) if (code !== best) bill[code] = 0;
}

const size = (parcel) => parcel.length * parcel.width * parcel.height;
const rounded = (grams, cm3, divisor, step) => Math.ceil(Math.max(grams, divisor ? Math.ceil(cm3 * 1000 / divisor) : 0) / step) * step;
export const oneByOne = (parcels, divisor, step) => parcels.reduce((sum, one) => sum + one.count * rounded(one.grams, size(one), divisor, step), 0);
export function lot(parcels, divisor, step) {
  let grams = 0, cm3 = 0;
  for (const one of parcels) {
    grams += one.count * one.grams;
    cm3 += one.count * size(one);
  }
  return rounded(grams, cm3, divisor, step);
}

// The last row of a list is for every further step; the first number of a row is the weight in grams.
export function carriage(rates, zone, weight) {
  const row = rates.slice(0, -1).find(([limit]) => weight <= limit);
  if (row) return row[zone];
  const [last, further] = rates.slice(-2);
  return last[zone] + begun(weight - last[0], further[0]) * further[zone];
}

export function facts(o) {
  const { parcels } = o, sides = parcels.map((one) => [one.length, one.width, one.height]);
  return {
    parcels, options: o.options, kinds: parcels.map((one) => one.kind),
    month: o.date.slice(0, 7), day: o.date.slice(5), weekday: new Date(o.date).getUTCDay() || 7,
    pieces: parcels.reduce((sum, one) => sum + one.count, 0), grams: parcels.reduce((sum, one) => sum + one.count * one.grams, 0),
    heaviest: Math.max(...parcels.map((one) => one.grams)), longest: Math.max(...sides.flat()),
    girth: Math.max(...sides.map((side) => 2 * (side[0] + side[1] + side[2]) - Math.max(...side))),
  };
}
