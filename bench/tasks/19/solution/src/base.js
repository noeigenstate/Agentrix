// The price of the carriage itself: the first table that fits, its row by weight and its column by zone.
import { holds } from './conditions.js';

export function basePrice(tables, facts) {
  const table = tables.find(({ when, zones }) => zones.includes(facts.zone) && holds(when, facts));
  if (!table) return null;
  const { upTo, prices, over } = table, column = table.zones.indexOf(facts.zone);
  const row = upTo.findIndex((limit) => facts.billable <= limit);
  if (row >= 0) return prices[row][column];
  return prices.at(-1)[column] + Math.ceil((facts.billable - upTo.at(-1)) / over.step) * over.prices[column];
}
