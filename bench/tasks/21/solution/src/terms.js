// People and the terms that decide what a month pays. Terms of a closed month stay as they are.
import * as check from './check.js';
import { monthOf } from './dates.js';
import { need, needNew, setTerm, termIn } from './state.js';

const { fail, id, int, invalid, list, month, nullable, object, optional } = check;
const LARGE = 1_000_000_000_000, MEDIUM = 1_000_000_000;

export const shareList = (value, first) => {
  const shares = list(1, 20, object({ personId: id, parts: int(1, 10000) }))(value, first);
  if (new Set(shares.map(({ personId }) => personId)).size < shares.length) invalid('a person is listed twice');
  return shares;
};

const tierList = (value, first) => {
  const tiers = list(1, 10, object({ upTo: nullable(int(1, LARGE)), bps: int(0, 10000) }))(value, first);
  tiers.forEach(({ upTo }, index) => {
    if ((upTo === null) !== (index === tiers.length - 1)) invalid('only the last tier is open');
    if (index > 0 && upTo !== null && upTo <= tiers[index - 1].upTo) invalid('tiers must rise');
  });
  return tiers;
};

function needOpen(state, ...months) {
  if (months.some((each) => each < state.firstOpen)) fail('CLOSED', 'that month is closed');
}

// A term kept per person; `table` names where.
const personTerm = (table, fields, verify = () => {}) => ({
  spec: { personId: id, from: month, ...fields },
  run(state, { personId, ...term }) {
    verify(state, personId, term);
    need(state.people, personId);
    needOpen(state, term.from);
    setTerm(state[table], personId, term);
  },
});

function verifyLead(state, personId, { leadId, bps }) {
  if (leadId === personId || (leadId === null) !== (bps === 0)) invalid('not a lead');
  if (leadId !== null) need(state.people, leadId);
}

export const terms = {
  addCurrency: {
    spec: { code: check.currency, digits: int(0, 3) },
    run(state, { code, digits }) {
      needNew(state.currencies, code);
      state.currencies.set(code, digits);
    },
  },

  setRate: {
    spec: { currency: check.currency, month, rate: check.rate },
    run(state, { currency, month: from, rate }) {
      if (currency === state.home) invalid('the home currency is always 1');
      need(state.currencies, currency);
      needOpen(state, from);
      setTerm(state.rates, currency, { from, rate });
    },
  },

  addPerson: {
    spec: { id, name: check.text, currency: optional(check.currency), minPayout: optional(int(0, MEDIUM)), start: check.anyDate },
    run(state, { id: personId, name, currency = state.home, minPayout = 0, start }) {
      needNew(state.people, personId);
      need(state.currencies, currency);
      state.people.set(personId, { id: personId, name, currency, minPayout, start, end: null });
    },
  },

  updatePerson: {
    spec: { id, name: optional(check.text), currency: optional(check.currency), minPayout: optional(int(0, MEDIUM)) },
    run(state, { id: personId, ...changes }) {
      if (Object.keys(changes).length === 0) invalid('nothing to change');
      const person = need(state.people, personId);
      if (changes.currency) need(state.currencies, changes.currency);
      Object.assign(person, changes);
    },
  },

  leave: {
    spec: { personId: id, date: nullable(check.date) },
    run(state, { personId, date }) {
      const person = need(state.people, personId);
      needOpen(state, ...[person.end, date].filter(Boolean).map(monthOf));
      if (date !== null && date < person.start) fail('EARLY', 'before the first day');
      person.end = date;
    },
  },

  setPlan: {
    spec: { id, from: month, tiers: tierList, clawbackDays: nullable(int(0, 3650)) },
    run(state, { id: planId, ...plan }) {
      needOpen(state, plan.from);
      setTerm(state.plans, planId, plan);
    },
  },

  setAgreement: {
    spec: { clientId: id, from: month, planId: id, shares: shareList },
    run(state, { clientId, ...agreement }) {
      need(state.plans, agreement.planId);
      for (const { personId } of agreement.shares) need(state.people, personId);
      needOpen(state, agreement.from);
      if (!termIn(state.plans, agreement.planId, agreement.from)) fail('NO_TERMS', 'the plan starts later');
      setTerm(state.agreements, clientId, agreement);
    },
  },

  setCap: personTerm('caps', { monthly: nullable(int(0, LARGE)), yearly: nullable(int(0, LARGE)) }),
  setLead: personTerm('leads', { leadId: nullable(id), bps: int(0, 10000) }, verifyLead),
  setGuarantee: personTerm('guarantees', { amount: int(0, MEDIUM) }),
  setHoldback: personTerm('holdbacks', { bps: int(0, 10000), months: int(1, 12) }),

  setTarget: {
    spec: { personId: id, month, amount: int(1, LARGE), bonus: int(0, MEDIUM) },
    run(state, { personId, month: target, amount, bonus }) {
      need(state.people, personId);
      needOpen(state, target);
      state.targets.set(`${personId} ${target}`, { amount, bonus });
    },
  },
};
