// One order and the bill that grows on it.
export class Query {
  constructor(order, edition) {
    Object.assign(this, order);
    this.edition = edition;
    this.fee = edition.fees;
    this.month = order.date.slice(0, 7);
    this.monthDay = order.date.slice(5);
    this.weekday = new Date(order.date).getUTCDay() || 7;
    this.kinds = order.parcels.map((parcel) => parcel.kind);
    this.pieces = 0;
    this.grams = 0;
    for (const { count, grams } of order.parcels) {
      this.pieces += count;
      this.grams += count * grams;
    }
    this.heaviest = Math.max(...order.parcels.map(({ grams }) => grams));
    this.longest = Math.max(...order.parcels.flatMap(({ length, width, height }) => [length, width, height]));
    this.girth = Math.max(...order.parcels.map(({ length, width, height }) => {
      const [a, b, c] = [length, width, height].sort((x, y) => y - x);
      return a + 2 * b + 2 * c;
    }));
    this.items = {};
  }

  of(...codes) { return codes.reduce((sum, code) => sum + (this.items[code] ?? 0), 0); }
  has(code) { return this.of(code) !== 0; }
  set(code, amount) { this.items[code] = amount; }
  add(code, amount) { this.set(code, this.of(code) + amount); }
  drop(...codes) { codes.forEach((code) => this.set(code, 0)); }
  sum() { return this.of(...Object.keys(this.items)); }

  keepDearest(...codes) {
    const top = Math.max(...codes.map((code) => this.of(code)));
    const winner = codes.find((code) => this.of(code) === top);
    this.drop(...codes.filter((code) => code !== winner));
  }

  bill() {
    const lines = Object.entries(this.items).filter(([, amount]) => amount !== 0);
    return { currency: 'ESM', lines: Object.fromEntries(lines), total: this.sum() };
  }
}
