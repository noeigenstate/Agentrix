// Main sends the whole workspace on every change, as new objects. Keeping the previous object wherever the new one holds
// the same data lets a card whose project did not change skip its render, and an unchanged state skip the window's.
// Arrays whose items all carry an id (projects, terminals) are matched by id, so a reorder keeps each item's object.
type Plain = Record<string, unknown>;

const plain = (value: unknown): value is Plain => !!value && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

const byId = (items: unknown[]) => items.every(item => plain(item) && typeof item.id === 'string')
  ? new Map(items.map(item => [(item as Plain).id, item])) : null;

function keepArray(previous: unknown[], next: unknown[]) {
  const earlier = byId(previous), matched = earlier && byId(next) ? earlier : null;
  const items = next.map((item, index) => keepUnchanged(matched ? matched.get((item as Plain).id) : previous[index], item));
  return items.length === previous.length && items.every((item, index) => item === previous[index]) ? previous : items;
}

function keepObject(previous: Plain, next: Plain) {
  const keys = Object.keys(next), kept: Plain = {};
  let same = keys.length === Object.keys(previous).length;
  for (const key of keys) {
    kept[key] = keepUnchanged(previous[key], next[key]);
    same &&= Object.hasOwn(previous, key) && kept[key] === previous[key];
  }
  return same ? previous : kept;
}

// Only plain data (what main sends) is compared; anything else is taken as new.
export function keepUnchanged<T>(previous: unknown, next: T): T {
  if (Object.is(previous, next)) return next;
  if (Array.isArray(previous) && Array.isArray(next)) return keepArray(previous, next) as T;
  return plain(previous) && plain(next) ? keepObject(previous, next) as T : next;
}
