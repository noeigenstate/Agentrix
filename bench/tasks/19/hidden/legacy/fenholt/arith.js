// Whole numbers only, as on the old machine.
export const full = (x, step) => Math.trunc((x + step - 1) / step) * step;
export const litres = (volume, divisor) => Math.trunc((volume * 1000 + divisor - 1) / divisor);

// rate in hundredths of a percent, coin in cents
export function pct(amount, rate, coin = 1, way = 'H') {
  const unit = 10000 * coin, size = Math.abs(amount * rate), whole = Math.trunc(size / unit), rest = size - whole * unit;
  let up = 0;
  if (way === 'U') up = rest > 0 ? 1 : 0;
  if (way === 'H') up = 2 * rest >= unit ? 1 : 0;
  if (way === 'E') up = 2 * rest > unit || (2 * rest === unit && whole % 2 === 1) ? 1 : 0;
  const result = (whole + up) * coin;
  return amount * rate < 0 && result ? -result : result;
}
