import tariff from './edition-2026.js';
import { Query } from './query.js';
import { begun } from './tools.js';

// Last day of each price list and the year it is filed under.
const LISTS = {
  standard: [['2023-12-31', 2023], ['2024-12-31', 2024], ['2025-12-31', 2025], ['9999-12-31', 2026]],
  express: [['2023-12-31', 2023], ['2025-06-30', 2024], ['9999-12-31', 2025]],
  saver: [['2023-12-31', 2023], ['2025-12-31', 2024], ['9999-12-31', 2026]],
};

function carriage(q) {
  const [, year] = LISTS[q.service].find(([last]) => q.date <= last), { upTo, zones, beyond } = tariff.rates[q.service][year];
  const place = upTo.findIndex((grams) => q.billable <= grams), column = zones[q.zone];
  return place >= 0 ? column[place] : column.at(-1) + begun(q.billable - upTo.at(-1), beyond.step) * beyond[q.zone];
}

export function price(order) {
  if (!Object.hasOwn(LISTS, order.service)) return { refused: 'service' };
  const q = new Query(order, tariff);
  q.zone = tariff.zoneOf(q);
  q.billable = tariff.weight(q);
  const refused = tariff.refusal(q);
  if (refused) return { refused };
  q.add('BASE', carriage(q));
  for (const charge of Object.values(tariff.charges)) if (charge(q) === 'done') break;
  return q.bill();
}
