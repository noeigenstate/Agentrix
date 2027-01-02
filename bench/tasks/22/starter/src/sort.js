// Texts compare as JavaScript's `<` does, lists item by item, and a list that ends first comes first.
export function compare(a, b) {
  if (!Array.isArray(a)) return a < b ? -1 : Number(a > b);
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const order = compare(a[index], b[index]);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

// A sorted copy: sortBy(people, (one) => -one.seconds, (one) => one.id). Equal items keep their order.
export function sortBy(items, ...keys) {
  return [...items].sort((a, b) => {
    for (const key of keys) {
      const order = compare(key(a), key(b));
      if (order !== 0) return order;
    }
    return 0;
  });
}
