// One consignment under the names the text files use. Weights in grams, money in cents.
export class Consignment {
  closed = false;
  bill = new Map();

  constructor(order) {
    const { parcels } = order;
    Object.assign(this, { svc: order.service, from: order.from, to: order.to, cust: order.customer, card: order.tier, via: order.channel, pay: order.payment });
    this.word = order.coupon ?? '';
    this.worth = order.value;
    this.date = order.date;
    this.month = order.date.slice(0, 7);
    this.season = order.date.slice(5);
    this.day = (new Date(order.date).getUTCDay() + 6) % 7 + 1;
    this.opt = new Set(order.options);
    this.kind = new Set(parcels.map((x) => x.kind));
    this.parcels = parcels;
    this.pcs = parcels.reduce((n, x) => n + x.count, 0);
    this.scalekg = parcels.reduce((n, x) => n + x.count * x.grams, 0);
    this.litres = parcels.reduce((n, x) => n + x.count * x.length * x.width * x.height, 0);
    this.piecekg = Math.max(...parcels.map((x) => x.grams));
    this.long = Math.max(...parcels.flatMap((x) => [x.length, x.width, x.height]));
    // longest side plus twice round the other two
    this.girth = Math.max(...parcels.map(({ length: a, width: b, height: c }) => 2 * (a + b + c) - Math.max(a, b, c)));
  }

  amount(code) { return this.bill.get(code) ?? 0; }
  book(code, cents) { this.bill.set(code, this.amount(code) + cents); }
  sum() { return [...this.bill.values()].reduce((a, b) => a + b, 0); }
}
