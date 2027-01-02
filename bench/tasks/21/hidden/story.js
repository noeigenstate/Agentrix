// Seeded stories: an office lives through some months, and the model says what every call has to answer.
import { addDays, addMonths, lastDay, Model, monthOf } from './model.js';

const copy = (value) => JSON.parse(JSON.stringify(value));

// mulberry32
export function random(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (from, to) => from + Math.floor(next() * (to - from + 1));
  return { int, chance: (share) => next() < share, pick: (list) => list[int(0, list.length - 1)] };
}

const QUERIES = new Set(['sale', 'earnings', 'statement', 'payouts', 'ledger', 'balance', 'person', 'overview', 'preview']);
export const isWrite = ({ op }) => !QUERIES.has(op);

// The features a story may have: fx refunds corrections voids clients items caps yearly targets leads guarantees holdbacks
// leaves starts payee gaps pay reopen year late ask. Without tiers, split, clawback, order or refusals a story keeps to
// flat plans, one person a sale, any refund counting, people added in order and calls that succeed: a slip there costs
// the points about it, not every point.
class Story {
  constructor(seed, features) {
    this.rng = random(seed);
    this.has = new Set(features);
    const { pick } = this.rng;
    this.options = { home: 'EUR', digits: this.has.has('fx') ? pick([0, 2, 3]) : 2, firstMonth: this.has.has('year') ? '2025-11' : '2026-01',
      payUnit: this.has.has('payee') ? pick([1, 50, 100]) : 1 };
    this.model = new Model(this.options);
    this.calls = [];
    this.count = 0;
  }

  call(op, input = {}) {
    const entry = { op, input: copy(input) };
    try {
      entry.result = copy(this.model[op](copy(input)));
    } catch (error) {
      if (!error.code) throw error;
      Object.assign(entry, { code: error.code, missing: error.missing });
    }
    if (!entry.code || !isWrite(entry) || op === 'close' || this.has.has('refusals')) this.calls.push(entry);
    return entry;
  }

  // A month near the open one, and a day in it.
  near(offsets) { return [addMonths(this.model.open, this.rng.pick(offsets)), this.options.firstMonth].sort().at(-1); }
  day(month) { return addDays(`${month}-01`, this.rng.int(0, Number(lastDay(month).slice(8)) - 1)); }
  currency() { return this.has.has('fx') ? this.rng.pick(['EUR', 'USD', 'JPY', 'KWD']) : 'EUR'; }

  shares() {
    const { int, chance, pick } = this.rng;
    if (!this.has.has('split')) return [{ personId: pick(this.people), parts: int(1, 4) }];
    const people = this.people.filter(() => chance(0.6)).sort(() => int(0, 1) - 0.5);
    return (people.length ? people : [this.people[0]]).map((personId) => ({ personId, parts: int(1, 4) }));
  }

  plan(id, from) {
    const { int, pick } = this.rng, upTo = int(5, 300) * 100;
    this.call('setPlan', { id, from, clawbackDays: this.has.has('clawback') ? pick([null, 0, 15, 30]) : null,
      tiers: !this.has.has('tiers') ? [{ upTo: null, bps: int(100, 9000) }] : [{ upTo, bps: int(200, 3000) }, { upTo: upTo * 3, bps: int(0, 1500) }, { upTo: null, bps: int(100, 9000) }] });
  }

  rate(currency, month) { this.call('setRate', { currency, month, rate: this.rng.pick(['0.9', '1.25', '0.0075', '3.3333', '12.00000001', '0.5']) }); }

  begin() {
    const { has, rng: { pick, chance } } = this, first = this.options.firstMonth;
    if (has.has('fx') || has.has('payee')) {
      for (const [code, digits] of [['USD', 2], ['JPY', 0], ['KWD', 3]]) this.call('addCurrency', { code, digits });
      for (const code of ['USD', 'JPY', 'KWD']) if (!has.has('gaps') || chance(0.3)) this.rate(code, first);
    }
    this.people = has.has('order') ? ['dan', 'ann', 'constructor', 'Bob'] : ['Bob', 'ann', 'constructor', 'dan'];
    for (const id of this.people) {
      this.call('addPerson', { id, name: `${id} x`, start: has.has('starts') && chance(0.5) ? this.day(pick([first, addMonths(first, 1)])) : '2025-03-10',
        ...(has.has('payee') ? { currency: pick(['EUR', 'USD', 'JPY', 'KWD']), minPayout: pick([0, 0, 300, 2000]) } : {}) });
    }
    for (const id of ['std', 'alt']) this.plan(id, first);
    if (has.has('clients')) this.agreement(first);
    for (const kind of ['caps', 'yearly', 'targets', 'leads', 'guarantees', 'holdbacks']) if (has.has(kind)) for (const id of this.people) this.term(kind, id, first);
  }

  agreement(from) { this.call('setAgreement', { clientId: 'acme', from, planId: this.rng.pick(['std', 'alt']), shares: this.shares() }); }

  term(kind, personId, from) {
    const { int, pick } = this.rng;
    if (kind === 'caps') this.call('setCap', { personId, from, monthly: pick([null, int(100, 4000)]), yearly: null });
    if (kind === 'yearly') this.call('setCap', { personId, from, monthly: pick([null, int(1000, 4000)]), yearly: int(1000, 9000) });
    if (kind === 'targets') this.call('setTarget', { personId, month: from, amount: int(1, 3000), bonus: int(1, 900) });
    if (kind === 'guarantees') this.call('setGuarantee', { personId, from, amount: int(0, 3000) });
    if (kind === 'holdbacks') this.call('setHoldback', { personId, from, bps: int(0, 4000), months: int(1, 3) });
    if (kind === 'leads') {
      const leadId = pick([null, ...this.people.filter((id) => id !== personId)]);
      this.call('setLead', { personId, from, leadId, bps: leadId ? int(1, 3000) : 0 });
    }
  }

  sale() {
    const { int, pick, chance } = this.rng, month = this.near(this.has.has('late') ? [-2, -1, 0, 0] : [0, 0, 1]), byClient = this.has.has('clients') && chance(0.7);
    this.call('addSale', { id: `s${this.count += 1}`, date: this.day(month), currency: this.currency(), amount: pick([int(1, 90), int(1000, 90000)]),
      ...(byClient ? { clientId: 'acme' } : {}), ...(byClient && chance(0.7) ? {} : { planId: pick(['std', 'alt']) }), ...(byClient && chance(0.7) ? {} : { shares: this.shares() }) });
  }

  // A later fact about some sale; now and then too early or too much, as the model then says.
  event(kind) {
    const { int, pick, chance } = this.rng, sale = pick([...this.model.sales.values()]);
    if (!sale) return;
    const date = addDays(sale.date, chance(0.06) ? -1 : pick([0, 0, 15, 30, 31, int(1, 75)]));
    if (date < `${this.options.firstMonth}-01`) return;
    if (kind === 'refunds') this.call('addRefund', { saleId: sale.id, date, amount: int(1, Math.ceil(sale.amount * 0.6)) });
    if (kind === 'voids') this.call('voidSale', { id: sale.id, date });
    if (kind === 'corrections') {
      const changes = { amount: int(Math.ceil(sale.amount / 2), sale.amount * 2), planId: pick(['std', 'alt']), shares: this.shares() }, keep = pick(Object.keys(changes));
      this.call('correctSale', { id: sale.id, date, ...Object.fromEntries(Object.entries(changes).filter(([name]) => name === keep || chance(0.3))) });
    }
  }

  item() {
    const { int, chance, pick } = this.rng, open = this.model.items.filter(({ removed }) => !removed);
    if (open.length && chance(0.4)) {
      const { id, date } = pick(open);
      this.call('removeItem', { id, date: addDays(date, int(0, 60)) });
      return;
    }
    this.call('addItem', { personId: pick(this.people), date: this.day(this.near([-1, 0, 0, 1])), currency: this.currency(), amount: pick([-1, 1, 1]) * int(1, 3000) });
  }

  facts(count) {
    const { has, rng: { pick, chance, int } } = this, kinds = ['refunds', 'refunds', 'corrections', 'voids', 'items'].filter((kind) => has.has(kind));
    const terms = ['caps', 'yearly', 'targets', 'leads', 'guarantees', 'holdbacks'].filter((kind) => has.has(kind));
    this.sale();
    for (let nth = 0; nth < count; nth += 1) {
      const kind = pick(['sale', 'sale', ...kinds, ...(terms.length ? ['term'] : []), ...['leaves', 'payee', 'clients'].filter((name) => has.has(name))]);
      if (kind === 'sale') this.sale();
      else if (kind === 'items') this.item();
      else if (kind === 'term') this.term(pick(terms), pick(this.people), this.near([-1, 0, 0, 1]));
      else if (kind === 'clients') this.agreement(this.near([-1, 0, 0, 1]));
      else if (kind === 'leaves') this.call('leave', { personId: pick(this.people), date: chance(0.2) ? null : this.day(this.near([-1, 0, 0, 1])) });
      else if (kind === 'payee') this.call('updatePerson', { id: pick(this.people), currency: pick(['EUR', 'USD', 'JPY', 'KWD']), minPayout: int(0, 1500) });
      else this.event(kind);
    }
    if (has.has('fx') && chance(0.4)) this.rate(pick(['USD', 'JPY', 'KWD']), this.near([-1, 0, 1]));
  }

  // Closes the open month; rates it turns out to need are set on the way.
  closeMonth() {
    const month = this.model.open;
    for (let missing = this.call('close', { month }).missing; missing; missing = this.call('close', { month }).missing) {
      for (const { currency, month: from } of missing) if (from >= this.model.open) this.rate(currency, from); else this.call('reopen', { month: from, reason: 'no rate' });
      if (this.model.open !== month) return;
    }
    this.look(month);
  }

  look(month) {
    for (const personId of this.people) {
      this.call('statement', { personId, month });
      this.call('balance', { personId });
      this.call('earnings', { personId, month, asOf: month });
      this.call('earnings', { personId, month: this.options.firstMonth, asOf: month });
    }
    for (const id of this.model.sales.keys()) this.call('sale', { id, asOf: month });
  }

  // Questions before the closing, when rates may still be missing.
  ask(asOf) {
    for (const personId of this.people) this.call('earnings', { personId, month: this.near([-1, 0, 1]), asOf });
    for (const id of this.model.sales.keys()) this.call('sale', { id, asOf });
    this.call('preview');
  }

  tell() {
    const { has, rng: { pick, chance, int } } = this;
    this.begin();
    for (let turn = 0; turn < 7; turn += 1) {
      this.facts(int(3, 5));
      if (has.has('ask')) this.ask(addMonths(this.model.open, int(0, 1)));
      this.closeMonth();
      if (has.has('pay')) for (const { id } of this.model.payouts({ status: 'due' })) if (chance(0.5)) this.call('markPaid', { id, date: '2026-09-09' });
      const closed = this.model.overview().closings.filter(({ status }) => status === 'closed').map(({ month }) => month);
      if (has.has('reopen') && turn < 5 && closed.length && chance(0.45)) this.call('reopen', { month: pick(closed.slice(-3)), reason: `turn ${turn}` });
    }
    for (const query of ['payouts', 'ledger', 'overview']) this.call(query);
    for (const { month, version } of this.model.overview().closings) this.call('statement', { personId: pick(this.people), month, version });
    return { options: this.options, calls: this.calls };
  }
}

export const story = (seed, features) => new Story(seed, features).tell();
