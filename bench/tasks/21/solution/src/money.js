// Exact money arithmetic. Results are ordinary integers; everything on the way is a BigInt.

// Nearest integer of n / d for a positive d; a half goes away from zero.
export function divideRounded(n, d) {
  const size = (2n * (n < 0n ? -n : n) + d) / (2n * d);
  return Number(n < 0n ? -size : size);
}

function fraction(rate) {
  const [whole, decimals = ''] = rate.split('.');
  return [BigInt(whole + decimals), 10n ** BigInt(decimals.length)];
}

export function toHome(amount, rate, digits, homeDigits) {
  const [top, bottom] = fraction(rate);
  return divideRounded(BigInt(amount) * top * 10n ** BigInt(homeDigits), bottom * 10n ** BigInt(digits));
}

export function fromHome(amount, rate, digits, homeDigits) {
  const [top, bottom] = fraction(rate);
  return divideRounded(BigInt(amount) * bottom * 10n ** BigInt(digits), top * 10n ** BigInt(homeDigits));
}

export const portion = (amount, bps) => divideRounded(BigInt(amount) * BigInt(bps), 10000n);
export const portionDown = (amount, bps) => Number((BigInt(amount) * BigInt(bps)) / 10000n);

// Splits a non-negative amount by weight: rounded down, then one unit each to the largest remainders, earlier first.
export function split(amount, weights) {
  const whole = BigInt(weights.reduce((sum, weight) => sum + weight, 0));
  const exact = weights.map((weight) => BigInt(amount) * BigInt(weight));
  const parts = exact.map((value) => Number(value / whole));
  const left = amount - parts.reduce((sum, part) => sum + part, 0);
  const order = exact.map((value, index) => ({ rest: value % whole, index }))
    .sort((a, b) => (a.rest === b.rest ? a.index - b.index : a.rest > b.rest ? -1 : 1));
  for (const { index } of order.slice(0, left)) parts[index] += 1;
  return parts;
}

// Minor units as a decimal text in major units.
export function majorText(amount, digits) {
  const size = String(Math.abs(amount)).padStart(digits + 1, '0');
  const split = size.length - digits;
  return `${amount < 0 ? '-' : ''}${size.slice(0, split)}${digits ? `.${size.slice(split)}` : ''}`;
}

// The minor units of a decimal text, or null when it has more decimals than the currency.
export function minorUnits(text, digits) {
  const [whole, decimals = ''] = text.split('.');
  return decimals.length > digits ? null : Number(whole + decimals.padEnd(digits, '0'));
}
