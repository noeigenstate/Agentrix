// Members, machines, materials and the certificates that let a member use a guarded machine.
import { isDeepStrictEqual } from 'node:util';
import * as check from '../check.js';
import { HallError } from '../errors.js';
import { balanceOf, byText, collides, isClosed, keyOf, lacksCert, occupying, sponsored, stockOf } from '../model.js';
import { requeue } from '../draft.js';

const { optional } = check;

export const FIELDS = {
  members: { id: check.personId, name: check.name, tier: optional(check.oneOf('basic', 'pro'), 'basic') },
  machines: {
    id: check.id, name: check.name, rate: check.int(0, 10_000), buffer: optional(check.buffer, 0), guarded: optional(check.flag, false),
  },
  materials: { id: check.id, name: check.name },
};

// Refuses fields someone else has changed since the version the caller was looking at.
export function guardBase(draft, table, id, fields) {
  if (!draft.base) return;
  const seen = draft.base.tables[table].get(id), current = draft.state.tables[table].get(id);
  const clashing = Object.keys(fields).filter((name) => current && !isDeepStrictEqual(current[name], fields[name])
    && !(seen && isDeepStrictEqual(seen[name], current[name])));
  if (clashing.length) throw new HallError('CONFLICT', `${id} has changed since`, { fields: clashing.sort(byText) });
}

const adder = (table) => ({
  spec: FIELDS[table],
  run(draft, input) {
    if (draft.tables[table].has(input.id)) throw new HallError('EXISTS', `${input.id} is already in ${table}`);
    draft.put(table, input.id, input);
  },
});

const patchSpec = (fields) => Object.fromEntries(Object.entries(fields)
  .map(([name, rule]) => [name, name === 'id' ? rule : { test: rule.test, optional: true }]));

export function checkPatch({ id, ...fields }) {
  if (!Object.keys(fields).length) check.invalid('nothing to change');
}

const updater = (table, afterwards = () => {}) => ({
  spec: patchSpec(FIELDS[table]),
  check: checkPatch,
  mergeable: true,
  run(draft, { id, ...fields }) {
    const before = draft.find(table, id);
    guardBase(draft, table, id, fields);
    draft.patch(table, id, fields);
    afterwards(draft, id, before, fields);
  },
});

function settleMachine(draft, id, before, { buffer, guarded }) {
  const mine = occupying(draft).filter((row) => row.machineId === id);
  if (buffer > before.buffer && mine.some((row) => collides(draft, row))) throw new HallError('BUSY', 'bookings would collide');
  if (guarded) requeue(draft, (row) => row.machineId === id && lacksCert(draft, row));
}

const remover = (table, isUsed) => ({
  spec: { id: FIELDS[table].id },
  run(draft, { id }) {
    draft.find(table, id);
    if (isUsed(draft, id)) throw new HallError('IN_USE', `${id} is in use`);
    draft.put(table, id, null);
  },
});

const anyRow = (draft, tables, matches) => tables.some((table) => [...draft.tables[table].values()].some(matches));

const certSpec = { memberId: check.personId, machineId: check.id };

function findPair(draft, { memberId, machineId }) {
  draft.find('members', memberId);
  draft.find('machines', machineId);
  return keyOf('certs', { memberId, machineId });
}

const pairSpec = { payerId: check.personId, memberId: check.personId };
const checkPair = ({ payerId, memberId }) => { if (payerId === memberId) check.invalid('members need no one to pay for themselves'); };

function setLimit(draft, input, limit) {
  draft.find('members', input.payerId);
  draft.find('members', input.memberId);
  const key = keyOf('allowances', input);
  if (limit === 0) draft.find('allowances', key);
  if (sponsored(draft, input) > limit) throw new HallError('IN_USE', 'bookings already hold more than that');
  draft.put('allowances', key, limit === 0 ? null : input);
}

const rateSpec = { machineId: check.id, from: check.slotTime };

function checkRateTime(draft, { from }) {
  if (from <= draft.now) throw new HallError('TOO_LATE', 'the rate would already hold');
}

const requeueUncertified = (draft) => requeue(draft, (row) => lacksCert(draft, row));

export const catalog = {
  addMember: adder('members'),
  addMachine: adder('machines'),
  addMaterial: adder('materials'),
  updateMember: updater('members'),
  updateMachine: updater('machines', settleMachine),
  updateMaterial: updater('materials'),
  removeMember: remover('members', (draft, id) =>
    balanceOf(draft, id) !== 0 || anyRow(draft, ['bookings', 'certs', 'topups', 'allowances'], (row) => row.memberId === id || row.payerId === id)),
  removeMachine: remover('machines', (draft, id) => anyRow(draft, ['bookings', 'certs', 'closures', 'rates'], (row) => row.machineId === id)),
  removeMaterial: remover('materials', (draft, id) =>
    stockOf(draft, id) !== 0 || anyRow(draft, ['bookings'], (row) => Object.hasOwn(row.materials, id))),

  certify: {
    spec: { ...certSpec, until: check.time },
    run(draft, input) {
      const key = findPair(draft, input);
      if (input.until <= draft.now) throw new HallError('TOO_LATE', 'the certificate has already ended');
      draft.put('certs', key, input);
      requeueUncertified(draft);
    },
  },
  uncertify: {
    spec: certSpec,
    run(draft, input) {
      const key = findPair(draft, input);
      draft.find('certs', key);
      draft.put('certs', key, null);
      requeueUncertified(draft);
    },
  },

  setRate: {
    spec: { ...rateSpec, rate: check.int(0, 10_000) },
    run(draft, input) {
      draft.find('machines', input.machineId);
      checkRateTime(draft, input);
      draft.put('rates', keyOf('rates', input), input);
    },
  },
  clearRate: {
    spec: rateSpec,
    run(draft, input) {
      const key = keyOf('rates', input);
      draft.find('machines', input.machineId);
      draft.find('rates', key);
      checkRateTime(draft, input);
      draft.put('rates', key, null);
    },
  },

  allowPayer: {
    spec: { ...pairSpec, limit: check.int(1, 1_000_000) },
    check: checkPair,
    run: (draft, input) => setLimit(draft, input, input.limit),
  },
  denyPayer: { spec: pairSpec, check: checkPair, run: (draft, input) => setLimit(draft, input, 0) },

  addClosure: {
    spec: { machineId: check.id, start: check.slotTime, end: check.slotTime, reason: optional(check.text, '') },
    check: (input) => check.checkSpan(input),
    run(draft, input) {
      draft.find('machines', input.machineId);
      if (input.end <= draft.now) throw new HallError('TOO_LATE', 'the closure is already over');
      const id = draft.newId('closure');
      const closure = draft.put('closures', id, { id, ...input });
      requeue(draft, (row) => isClosed(draft, row));
      return () => ({ closure });
    },
  },
  removeClosure: {
    spec: { id: check.numbered('C') },
    run(draft, { id }) {
      draft.find('closures', id);
      draft.put('closures', id, null);
    },
  },
};
