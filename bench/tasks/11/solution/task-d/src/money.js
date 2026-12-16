// Amounts are integers in the currency's minor unit (cents for USD).

const CURRENCIES = { USD: { symbol: '$', decimals: 2 }, CNY: { symbol: '¥', decimals: 2 }, EUR: { symbol: '€', decimals: 2 }, JPY: { symbol: 'JP¥', decimals: 0 } };

const grouped = digits => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export function formatMoney(cents, currency = 'USD') {
  if (!Number.isInteger(cents)) throw new TypeError('cents must be an integer');
  const spec = Object.hasOwn(CURRENCIES, currency) ? CURRENCIES[currency] : null;
  if (!spec) throw new RangeError(`Unsupported currency: ${currency}`);
  const sign = cents < 0 ? '-' : '', abs = Math.abs(cents);
  if (spec.decimals === 0) return `${sign}${spec.symbol}${grouped(String(abs))}`;
  const whole = Math.floor(abs / 100), fraction = String(abs % 100).padStart(2, '0');
  return `${sign}${spec.symbol}${grouped(String(whole))}.${fraction}`;
}

export function splitAmount(cents, parts) {
  if (!Number.isInteger(parts) || parts <= 0) throw new RangeError('parts must be a positive integer');
  const sign = cents < 0 ? -1 : 1, abs = Math.abs(cents);
  const base = Math.floor(abs / parts), extra = abs - base * parts;
  return Array.from({ length: parts }, (_, index) => sign * (base + (index < extra ? 1 : 0)) || 0);
}

// The tax in cents is cents * rate / 100, rounded half away from zero, computed on integers so no float error creeps in.
export function addTax(cents, ratePercent) {
  const text = String(ratePercent), negativeRate = text.startsWith('-');
  const [whole, fraction = ''] = text.replace('-', '').split('.');
  const rate = BigInt(whole + fraction) * (negativeRate ? -1n : 1n), denominator = 100n * 10n ** BigInt(fraction.length);
  const numerator = BigInt(cents) * rate, negative = numerator < 0n, abs = negative ? -numerator : numerator;
  let tax = abs / denominator;
  if ((abs % denominator) * 2n >= denominator) tax += 1n;
  return cents + Number(negative ? -tax : tax);
}
