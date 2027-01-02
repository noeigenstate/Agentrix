// A slow second book, written from the statement alone: it keeps the plain facts and works everything out again each time.
// It takes well-formed arguments only, so it never answers INVALID. Nothing here imports the project under test.
const DAY = 86_400_000;
const stamp = (date) => Date.parse(`${date}T00:00:00Z`);

export const monthOf = (date) => date.slice(0, 7);
export const addDays = (date, count) => new Date(stamp(date) + count * DAY).toISOString().slice(0, 10);
export const daysBetween = (from, to) => (stamp(to) - stamp(from)) / DAY;
export function addMonths(month, count) {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number - 1 + count, 1)).toISOString().slice(0, 7);
}
export const lastDay = (month) => addDays(`${addMonths(month, 1)}-01`, -1);
export const byText = (a, b) => (a < b ? -1 : Number(a > b));
export const sum = (numbers) => numbers.reduce((total, number) => total + number, 0);

// Nearest whole number, an exact half away from zero.
export function nearest(above, below) {
  const size = above < 0n ? -above : above, whole = (2n * size + below) / (2n * below);
  return Number(above < 0n ? -whole : whole);
}

const ten = (power) => 10n ** BigInt(power);
const numberIn = (id) => Number(id.slice(1));
const KINDS = ['earned', 'adjust', 'override', 'guarantee', 'item', 'hold', 'release', 'writeoff'];
const COUNTER = { hold: 'held', release: 'held', writeoff: 'loss' };

function fail(code, details) {
  throw Object.assign(new Error(code), { code }, details);
}

export class Model {
  constructor({ home, digits, firstMonth, payUnit = 1 }) {
    Object.assign(this, { home, firstMonth, payUnit, currencies: new Map([[home, digits]]), terms: [], people: new Map(), sales: new Map() });
    Object.assign(this, { items: [], payments: [], rows: [], closings: [], refunds: 0, open: firstMonth, known: new Map() });
  }

  // 2 and 3: currencies, people, terms
  #has(map, id) { return map.get(id) ?? fail('NOT_FOUND'); }
  #person(id) { return this.#has(this.people, id); }
  #currency(code) { if (!this.currencies.has(code)) fail('NOT_FOUND'); }

  #term(kind, key, month) {
    return this.terms.filter((term) => term.kind === kind && term.key === key && term.from <= month).sort((a, b) => byText(a.from, b.from)).at(-1);
  }

  #setTerm(kind, key, from, value) {
    if (from < this.open) fail('CLOSED');
    if (kind === 'agreement' && !this.#term('plan', value.planId, from)) fail('NO_TERMS');
    this.#changed();
    this.terms = [...this.terms.filter((term) => !(term.kind === kind && term.key === key && term.from === from)), { kind, key, from, value }];
    return {};
  }

  #changed() { this.known.clear(); }

  addCurrency({ code, digits }) {
    if (this.currencies.has(code)) fail('EXISTS');
    this.currencies.set(code, digits);
    return {};
  }

  setRate({ currency, month, rate }) {
    this.#currency(currency);
    return this.#setTerm('rate', currency, month, rate);
  }

  addPerson({ id, name, currency = this.home, minPayout = 0, start }) {
    if (this.people.has(id)) fail('EXISTS');
    this.#currency(currency);
    this.people.set(id, { id, name, currency, minPayout, start, end: null });
    return {};
  }

  updatePerson({ id, ...changes }) {
    const person = this.#person(id);
    if (changes.currency !== undefined) this.#currency(changes.currency);
    Object.assign(person, changes);
    return {};
  }

  leave({ personId, date }) {
    const person = this.#person(personId);
    if ([date, person.end].some((day) => day && monthOf(day) < this.open)) fail('CLOSED');
    if (date && date < person.start) fail('EARLY');
    this.#changed();
    person.end = date;
    return {};
  }

  setPlan({ id, from, ...plan }) { return this.#setTerm('plan', id, from, plan); }

  setAgreement({ clientId, from, planId, shares }) {
    this.#checkNamed({ planId, shares });
    return this.#setTerm('agreement', clientId, from, { planId, shares });
  }

  #setFor(kind, { personId, from, month = from, ...value }) {
    this.#person(personId);
    return this.#setTerm(kind, personId, month, value);
  }

  setCap(input) { return this.#setFor('cap', input); }
  setTarget(input) { return this.#setFor('target', input); }
  setGuarantee(input) { return this.#setFor('guarantee', input); }
  setHoldback(input) { return this.#setFor('holdback', input); }
  setLead(input) {
    if (input.leadId !== null) this.#person(input.leadId);
    return this.#setFor('lead', input);
  }

  // 4: sales, refunds, corrections, items
  #checkNamed({ planId, shares = [] }) {
    for (const { personId } of shares) this.#person(personId);
    if (planId !== undefined && !this.terms.some(({ kind, key }) => kind === 'plan' && key === planId)) fail('NOT_FOUND');
  }

  addSale({ currency = this.home, ...sale }) {
    if (this.sales.has(sale.id)) fail('EXISTS');
    this.#currency(currency);
    this.#checkNamed(sale);
    const month = monthOf(sale.date);
    if ((!sale.planId || !sale.shares) && !this.#term('agreement', sale.clientId, month)) fail('NO_TERMS');
    if (sale.planId && !this.#term('plan', sale.planId, month)) fail('NO_TERMS');
    this.#changed();
    this.sales.set(sale.id, { ...sale, currency, events: [], voided: null });
    return { id: sale.id };
  }

  #eventful(id, date) {
    const sale = this.#has(this.sales, id);
    if (sale.voided) fail('STATE');
    if (date < sale.date) fail('EARLY');
    return sale;
  }

  #addEvent(sale, event) {
    const events = [...sale.events, event].sort((a, b) => byText(a.date, b.date));
    let { amount } = sale, refunded = 0;
    for (const { refund = 0, changes } of events) {
      amount = changes?.amount ?? amount;
      refunded += refund;
      if (refunded > amount) fail('EXCEEDS');
    }
    this.#changed();
    sale.events = events;
  }

  addRefund({ saleId, date, amount }) {
    this.#addEvent(this.#eventful(saleId, date), { date, refund: amount });
    return { id: `R${this.refunds += 1}` };
  }

  correctSale({ id, date, ...changes }) {
    const { date: sold } = this.#has(this.sales, id);
    this.#checkNamed(changes);
    const sale = this.#eventful(id, date);
    if (changes.planId && !this.#term('plan', changes.planId, monthOf(sold))) fail('NO_TERMS');
    this.#addEvent(sale, { date, changes });
    return {};
  }

  voidSale({ id, date }) {
    this.#eventful(id, date).voided = date;
    this.#changed();
    return {};
  }

  addItem({ personId, date, currency = this.home, amount }) {
    this.#person(personId);
    this.#currency(currency);
    this.items.push({ id: `I${this.items.length + 1}`, personId, date, currency, amount, removed: null });
    return { id: this.items.at(-1).id };
  }

  removeItem({ id, date }) {
    const item = this.items.find((one) => one.id === id) ?? fail('NOT_FOUND');
    if (item.removed) fail('STATE');
    if (date < item.date) fail('EARLY');
    item.removed = date;
    return {};
  }

  // 2.3 to 2.8: a rate is [how many, out of]
  #rate(currency, month) {
    if (currency === this.home) return [1n, 1n];
    const rate = this.#term('rate', currency, month)?.value;
    if (!rate) return null;
    const [whole, part = ''] = rate.split('.');
    return [BigInt(whole + part), ten(part.length)];
  }

  #toHome(amount, currency, month) {
    const [many, of] = this.#rate(currency, month);
    return nearest(BigInt(amount) * many * ten(this.currencies.get(this.home)), of * ten(this.currencies.get(currency)));
  }

  #fromHome(amount, currency, month) {
    const [many, of] = this.#rate(currency, month);
    return nearest(BigInt(amount) * of * ten(this.currencies.get(currency)), many * ten(this.currencies.get(this.home)));
  }

  #needRates(wanted) {
    const missing = wanted.filter(({ currency, month }) => !this.#rate(currency, month)).map(({ currency, month }) => `${month} ${currency}`);
    if (missing.length) fail('NO_RATE', { missing: [...new Set(missing)].sort(byText).map((text) => ({ currency: text.slice(8), month: text.slice(0, 7) })) });
  }

  #until(facts, asOf) {
    return [...facts].filter(({ date }) => monthOf(date) <= asOf).map(({ currency, date }) => ({ currency, month: monthOf(date) }));
  }

  // 5: one month's figures as of another
  #working(person, date) { return person.start <= date && (!person.end || date <= person.end); }

  #split(commission, shares) {
    const all = sum(shares.map(({ parts }) => parts)), exact = shares.map(({ parts }) => BigInt(commission) * BigInt(parts));
    const given = exact.map((share) => Number(share / BigInt(all))), rest = exact.map((share) => Number(share % BigInt(all)));
    const order = rest.map((_, index) => index).sort((a, b) => rest[b] - rest[a] || a - b);
    for (const index of order.slice(0, all ? commission - sum(given) : 0)) given[index] += 1;
    return shares.map(({ personId }, index) => ({ personId, amount: given[index] }));
  }

  #view(sale, asOf) {
    const key = `${sale.id} ${asOf}`;
    if (!this.known.has(key)) this.known.set(key, this.#workOut(sale, asOf));
    return this.known.get(key);
  }

  #workOut(sale, asOf) {
    const { id, date, currency } = sale, month = monthOf(date), events = sale.events.filter((event) => monthOf(event.date) <= asOf);
    const now = { ...this.#term('agreement', sale.clientId, month)?.value, amount: sale.amount };
    for (const changes of [sale, ...events.map((event) => event.changes ?? {})]) {
      for (const name of ['amount', 'planId', 'shares']) if (changes[name] !== undefined) now[name] = changes[name];
    }
    const { tiers, clawbackDays } = this.#term('plan', now.planId, month).value, refunds = events.filter(({ refund }) => refund);
    const counted = refunds.filter((event) => clawbackDays === null || daysBetween(date, event.date) <= clawbackDays);
    const voided = sale.voided !== null && monthOf(sale.voided) <= asOf, net = voided ? 0 : now.amount - sum(counted.map(({ refund }) => refund));
    const home = this.#toHome(net, currency, month);
    let parts = 0n, from = 0;
    for (const { upTo, bps } of tiers) {
      parts += BigInt(Math.max(0, Math.min(home, upTo ?? home) - from)) * BigInt(bps);
      from = upTo;
    }
    const commission = nearest(parts, 10000n), shares = now.shares.filter(({ personId }) => this.#working(this.people.get(personId), date));
    return { id, date, currency, amount: now.amount, refunded: sum(refunds.map(({ refund }) => refund)), net, home, planId: now.planId, commission,
      shares: this.#split(commission, shares), voided };
  }

  #month(personId, month, asOf) {
    const key = `${personId} ${month} ${asOf} month`;
    if (!this.known.has(key)) this.known.set(key, this.#workOutMonth(personId, month, asOf));
    return this.known.get(key);
  }

  #workOutMonth(personId, month, asOf) {
    const sales = [...this.sales.values()].filter(({ date }) => monthOf(date) === month), target = this.#term('target', personId, month);
    const gross = sum(sales.flatMap((sale) => this.#view(sale, asOf).shares).filter((share) => share.personId === personId).map(({ amount }) => amount));
    const bonus = target?.from === month && gross >= target.value.amount ? target.value.bonus : 0;
    const { monthly = null, yearly = null } = this.#term('cap', personId, month)?.value ?? {};
    let allowed = Math.min(gross + bonus, monthly ?? Infinity);
    if (yearly !== null) {
      let before = 0;
      for (let at = `${month.slice(0, 4)}-01`; at < month; at = addMonths(at, 1)) before += this.#month(personId, at, asOf).allowed;
      allowed = Math.max(0, Math.min(allowed, yearly - before));
    }
    return { gross, bonus, allowed };
  }

  #overrides(personId, month, asOf) {
    if (!this.#working(this.people.get(personId), lastDay(month))) return [];
    return [...this.people.keys()].sort(byText).flatMap((id) => {
      const lead = this.#term('lead', id, month)?.value;
      if (lead?.leadId !== personId) return [];
      return [{ personId: id, amount: nearest(BigInt(this.#month(id, month, asOf).allowed) * BigInt(lead.bps), 10000n) }];
    }).filter(({ amount }) => amount);
  }

  #guarantee(personId, month, asOf) {
    const person = this.people.get(personId), full = this.#term('guarantee', personId, month)?.value.amount ?? 0, days = Number(lastDay(month).slice(8));
    const worked = Array.from({ length: days }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`).filter((date) => this.#working(person, date)).length;
    const got = this.#month(personId, month, asOf).allowed + sum(this.#overrides(personId, month, asOf).map(({ amount }) => amount));
    return Math.max(0, nearest(BigInt(full) * BigInt(worked), BigInt(days)) - got);
  }

  // 6: closing
  #standing() { return this.closings.filter(({ status }) => status === 'closed'); }

  #booked(personId, kinds, origin, ref = null) {
    const lines = this.#standing().flatMap(({ statements }) => statements).filter((one) => one.personId === personId).flatMap((one) => one.lines);
    return sum(lines.filter((line) => kinds.includes(line.kind) && line.origin === origin && line.ref === ref).map(({ amount }) => amount));
  }

  #lines(person, month) {
    const { id } = person, gone = person.end !== null && monthOf(person.end) <= month, lines = [];
    const put = (kind, origin, ref, amount) => { if (amount) lines.push({ kind, origin, ref, amount }); };
    for (let origin = this.firstMonth; origin <= month; origin = addMonths(origin, 1)) {
      const late = origin < month;
      put(late ? 'adjust' : 'earned', origin, null, this.#month(id, origin, month).allowed - this.#booked(id, ['earned', 'adjust'], origin));
      const overrides = new Map(this.#overrides(id, origin, month).map(({ personId, amount }) => [personId, amount]));
      for (const ref of this.people.keys()) put('override', origin, ref, (overrides.get(ref) ?? 0) - this.#booked(id, ['override'], origin, ref));
      put('guarantee', origin, null, this.#guarantee(id, origin, month) - this.#booked(id, ['guarantee'], origin));
    }
    for (const item of this.items) {
      if (item.personId !== id || monthOf(item.date) > month) continue;
      const origin = monthOf(item.date), worth = item.removed && monthOf(item.removed) <= month ? 0 : this.#toHome(item.amount, item.currency, origin);
      put('item', origin, item.id, worth - this.#booked(id, ['item'], origin, item.id));
    }
    const fresh = sum(lines.filter(({ kind }) => kind === 'earned' || kind === 'adjust').map(({ amount }) => amount));
    const bps = gone ? 0 : this.#term('holdback', id, month)?.value.bps ?? 0;
    if (fresh > 0) put('hold', month, null, -Number((BigInt(fresh) * BigInt(bps)) / 10000n));
    for (let origin = this.firstMonth; origin < month; origin = addMonths(origin, 1)) {
      const left = this.#booked(id, ['hold', 'release'], origin);
      if (left && (gone || addMonths(origin, this.#term('holdback', id, origin).value.months) === month)) put('release', origin, null, -left);
    }
    return lines.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || byText(a.origin, b.origin)
      || (a.kind === 'item' ? numberIn(a.ref) - numberIn(b.ref) : byText(a.ref, b.ref)));
  }

  #draft() {
    const month = this.open, version = this.closings.filter((one) => one.month === month).length + 1, payouts = [];
    this.#needRates([...this.#until(this.sales.values(), month), ...this.#until(this.items, month)]);
    const before = this.#standing().at(-1)?.statements ?? [], people = [...this.people.values()].sort((a, b) => byText(a.id, b.id));
    const statements = people.map((person) => {
      const { id: personId, minPayout } = person, gone = person.end !== null && monthOf(person.end) <= month, lines = this.#lines(person, month);
      const opening = before.find((one) => one.personId === personId)?.carry ?? 0;
      const paid = sum(this.payments.filter((one) => one.personId === personId && one.month === month && one.status === 'paid').map(({ amount }) => amount));
      let total = opening + sum(lines.map(({ amount }) => amount)) - paid;
      if (gone && total < 0) {
        lines.push({ kind: 'writeoff', origin: month, ref: null, amount: -total });
        total = 0;
      }
      let payable = Math.max(0, total);
      if (!gone) payable -= payable % this.payUnit;
      if (!gone && payable < minPayout) payable = 0;
      if (payable) payouts.push({ id: `T${this.payments.length + payouts.length + 1}`, month, version, personId, amount: payable, currency: person.currency });
      return { month, version, personId, opening, lines, paid, total, payable, payoutId: payable ? payouts.at(-1).id : null, carry: total - payable };
    });
    this.#needRates(payouts.map(({ currency }) => ({ currency, month })));
    return { month, version, statements,
      payouts: payouts.map((one) => ({ ...one, payAmount: this.#fromHome(one.amount, one.currency, month), status: 'due', paidOn: null })) };
  }

  #post({ amount, ...row }, account) {
    for (const [name, value] of [['owed', amount], [account, -amount]]) this.rows.push({ ...row, seq: this.rows.length + 1, account: name, amount: value });
  }

  preview() { return this.#draft(); }

  close({ month }) {
    if (month !== this.open) fail('ORDER');
    const closing = this.#draft(), { version, statements, payouts } = closing;
    this.closings.push({ month, version, status: 'closed', reason: null, statements });
    this.payments.push(...payouts.map((one) => ({ ...one })));
    for (const { personId, lines } of statements) {
      for (const line of lines) this.#post({ month, version, personId, ...line }, COUNTER[line.kind] ?? 'expense');
    }
    this.open = addMonths(month, 1);
    return closing;
  }

  // 7: payments and reopening
  markPaid({ id, date }) {
    const payment = this.payments.find((one) => one.id === id) ?? fail('NOT_FOUND');
    if (payment.status !== 'due') fail('STATE');
    Object.assign(payment, { status: 'paid', paidOn: date });
    const { month, version, personId, amount } = payment;
    this.#post({ month, version, personId, kind: 'payment', origin: month, ref: id, amount: -amount }, 'cash');
    return payment;
  }

  reopen({ month, reason }) {
    if (month < this.firstMonth || month >= this.open) fail('STATE');
    const undone = this.#standing().filter((one) => one.month >= month).reverse(), dropped = [];
    for (const closing of undone) {
      const own = this.rows.filter((row) => row.month === closing.month && row.version === closing.version && row.kind !== 'payment');
      for (const row of own) this.rows.push({ ...row, seq: this.rows.length + 1, kind: 'reversal', amount: -row.amount });
      Object.assign(closing, { status: 'reopened', reason });
    }
    for (const payment of this.payments) {
      if (payment.month < month || payment.status !== 'due') continue;
      payment.status = 'dropped';
      dropped.push(payment.id);
    }
    this.open = month;
    this.#changed();
    return { reopened: undone.map((one) => one.month), dropped };
  }

  // 10: queries
  sale({ id, asOf }) {
    const sale = this.#has(this.sales, id);
    if (asOf < monthOf(sale.date)) fail('EARLY');
    this.#needRates(this.#until([sale], asOf));
    return this.#view(sale, asOf);
  }

  earnings({ personId, month, asOf }) {
    this.#person(personId);
    if (asOf < month) fail('EARLY');
    this.#needRates(this.#until(this.sales.values(), asOf));
    return { personId, month, ...this.#month(personId, month, asOf), overrides: this.#overrides(personId, month, asOf), guarantee: this.#guarantee(personId, month, asOf) };
  }

  statement({ personId, month, version }) {
    this.#person(personId);
    const all = this.closings.filter((one) => one.month === month);
    const closing = version === undefined ? all.find(({ status }) => status === 'closed') ?? fail('STATE') : all[version - 1] ?? fail('NOT_FOUND');
    return closing.statements.find((one) => one.personId === personId) ?? fail('NOT_FOUND');
  }

  payouts(wanted = {}) { return this.payments.filter((one) => Object.entries(wanted).every(([name, value]) => one[name] === value)); }
  ledger(wanted = {}) { return this.rows.filter((one) => Object.entries(wanted).every(([name, value]) => one[name] === value)); }

  balance({ personId }) {
    this.#person(personId);
    const total = (rows) => sum(rows.map(({ amount }) => amount)), last = this.#standing().at(-1)?.statements ?? [];
    return { owed: total(this.ledger({ personId, account: 'owed' })), due: total(this.payouts({ personId, status: 'due' })),
      carry: last.find((one) => one.personId === personId)?.carry ?? 0 };
  }

  person({ personId }) { return this.#person(personId); }

  overview() {
    return { home: this.home, firstOpen: this.open, closings: this.closings.map(({ month, version, status, reason }) => ({ month, version, status, reason })) };
  }
}
