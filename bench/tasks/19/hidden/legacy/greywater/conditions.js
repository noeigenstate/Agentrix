// Does a consignment fit an entry? Every setting that is a condition must hold; unknown settings are not conditions.
const inRange = (code, range) => (range.length === 5 ? code === range : code >= range.slice(0, 5) && code <= range.slice(6));
const MEASURES = ['kg', 'scaleKg', 'pieceKg', 'pieces', 'length', 'girth', 'worth', 'sum'];
const LISTS = { services: 'service', zones: 'zone', cards: 'card', channels: 'channel', payments: 'payment', weekdays: 'weekday', dates: 'date', yearly: 'yearDay' };
const MANY = { options: 'options', goods: 'goods' };
const upper = (word) => word[0].toUpperCase() + word.slice(1);

const conditions = {
  since: (c, day) => c.date >= day,
  until: (c, day) => c.date <= day,
  season: (c, [first, last]) => c.yearDay >= first && c.yearDay <= last,
  to: (c, ranges) => ranges.some((range) => inRange(c.to, range)),
  from: (c, ranges) => ranges.some((range) => inRange(c.from, range)),
  either: (c, sets) => sets.some((set) => fits(c, set)),
};
for (const name of MEASURES) {
  conditions[name + 'Over'] = (c, limit) => c[name] > limit;
  conditions[name + 'From'] = (c, limit) => c[name] >= limit;
  conditions[name + 'Below'] = (c, limit) => c[name] < limit;
  conditions[name + 'UpTo'] = (c, limit) => c[name] <= limit;
}
for (const [name, one] of Object.entries(LISTS)) {
  conditions[name] = (c, list) => list.includes(c[one]);
  conditions['not' + upper(name)] = (c, list) => !list.includes(c[one]);
}
for (const [name, many] of Object.entries(MANY)) {
  conditions[name] = (c, list) => list.some((x) => c[many].includes(x));
  conditions['not' + upper(name)] = (c, list) => !list.some((x) => c[many].includes(x));
  conditions['all' + upper(name)] = (c, list) => list.every((x) => c[many].includes(x));
}

export function fits(c, entry) {
  return Object.entries(entry).every(([name, setting]) => !Object.hasOwn(conditions, name) || conditions[name](c, setting));
}
