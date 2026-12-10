// Amounts are integers in the currency's minor unit (cents for USD).

const SYMBOLS = { USD: '$', CNY: '¥', EUR: '€' };

export function formatMoney(cents, currency = 'USD') {
  return SYMBOLS[currency] + (cents / 100).toFixed(2);
}

export function splitAmount(cents, parts) {
  const share = Math.floor(cents / parts);
  const result = Array(parts).fill(share);
  result[parts - 1] += cents - share * parts;
  return result;
}

export function addTax(cents, ratePercent) {
  return Math.round(cents * (1 + ratePercent / 100));
}
