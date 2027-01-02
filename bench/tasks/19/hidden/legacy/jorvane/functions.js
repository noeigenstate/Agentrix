// Workbook functions, as far as the sheets use them. Amounts are whole cents.
export const MAX = Math.max;
export const MIN = Math.min;
export const INLIST = (code, list) => list.some(([first, last]) => code >= first && code <= last);
export const LOOKUP = (amount, list) => list.find(([limit]) => amount <= limit)[1];

// begun steps, never fewer than none
export const CEILING = (amount, step) => MAX(0, Math.ceil(amount / step));
export const FULL = (grams, step) => Math.ceil(grams / step) * step;
export const LITRES = (cm3, perKilo) => Math.ceil(cm3 * 1000 / perKilo);

// So many percent of an amount, in full coins. The workbook rounds half away from zero, and so does this.
const coins = (amount, percent, coin, more) => {
  const hundredths = Math.abs(amount * Math.round(percent * 100)), unit = coin * 10000, count = Math.floor(hundredths / unit);
  return (Math.sign(amount * percent) * (count + (more(hundredths - count * unit, unit) ? 1 : 0)) * coin) || 0;
};
export const ROUND = (amount, percent, coin = 1) => coins(amount, percent, coin, (rest, unit) => rest * 2 >= unit);
export const ROUNDUP = (amount, percent, coin = 1) => coins(amount, percent, coin, (rest) => rest > 0);
