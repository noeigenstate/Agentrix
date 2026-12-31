// One open data folder: every call waits its turn, brings the hall up to the present, and then does its own work.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import * as check from './check.js';
import { Draft } from './draft.js';
import { HallError } from './errors.js';
import { defaultIo } from './io.js';
import { Journal } from './journal.js';
import { byNumber, dueAt } from './model.js';
import { accounts, payTopup } from './ops/accounts.js';
import { bookings, DUE } from './ops/bookings.js';
import { catalog } from './ops/catalog.js';
import { reverse } from './ops/reverse.js';
import { reports, versionOf } from './reports.js';
import { applyChange, emptyState, replay, stateAt } from './state.js';
import { exportTable, importTable, isExportKind, isImportKind } from './transfer/csv.js';
import { exportJson, importJson } from './transfer/json.js';

const { optional } = check;
const STEPS = { ...catalog, ...accounts, ...bookings };
const stepSpec = { op: check.oneOf(...Object.keys(STEPS)), input: { test: () => true, optional: true } };

function checkSteps(steps) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 100) check.invalid('1 to 100 steps go together');
  for (const step of steps) check.shape(step, stepSpec);
}

// Runs steps as one change. An error says which step it came from.
function runSteps(draft, steps) {
  const finishers = steps.map(({ op, input }, index) => {
    try {
      return STEPS[op].run(draft, readInput(STEPS[op], structuredClone(input)));
    } catch (error) {
      if (error instanceof HallError) error.index = index;
      throw error;
    }
  });
  return () => ({ results: finishers.map((finish) => finish?.() ?? {}) });
}

const drafts = {
  saveDraft: {
    spec: { id: check.id, steps: { test: Array.isArray } },
    check: ({ steps }) => checkSteps(steps),
    run(draft, { id, steps }) {
      draft.put('drafts', id, { id, base: draft.state.rev + 1, steps: JSON.parse(JSON.stringify(steps)) });
    },
  },
  dropDraft: {
    spec: { id: check.id },
    run(draft, { id }) {
      draft.find('drafts', id);
      draft.put('drafts', id, null);
    },
  },
  applyDraft: {
    spec: { id: check.id },
    run(draft, { id }) {
      const { base: rev, steps } = draft.find('drafts', id);
      draft.base = stateAt(draft.state, rev);
      const finish = runSteps(draft, steps);
      draft.put('drafts', id, null);
      return finish;
    },
  },
};
const WRITES = { ...STEPS, ...drafts };
const optsSpec = { actor: check.personId, requestId: optional(check.requestId) };
const base = optional(check.time), dryRun = optional(check.flag, false);
const revSpec = { rev: optional(check.time) };

// A caller's value as it is now, whatever the caller does to it afterwards.
function copyOf(value) {
  try {
    return structuredClone(value);
  } catch {
    return check.invalid('the input is not plain data');
  }
}

function readInput({ spec, check: more }, value) {
  const input = check.shape(value, spec);
  more?.(input);
  return input;
}

class Hall {
  #journal;
  #clock;
  #compactEvery;
  #isReplica;
  #state;
  #tail = Promise.resolve();
  #isClosed = false;

  constructor({ journal, clock, compactEvery, isReplica, state }) {
    this.#journal = journal;
    this.#clock = clock;
    this.#compactEvery = compactEvery;
    this.#isReplica = isReplica;
    this.#state = state;
  }

  static {
    for (const [op, step] of Object.entries(WRITES)) {
      Hall.prototype[op] = function write(input, opts) {
        const extra = step.mergeable ? { base } : {};
        return this.#write(op, { spec: { ...optsSpec, ...extra }, opts, args: [input], prepare: ([value]) => {
          const ready = readInput(step, value);
          return (draft) => step.run(draft, structuredClone(ready));
        } });
      };
    }
    for (const [name, report] of Object.entries(reports)) {
      Hall.prototype[name] = function read(input = {}) {
        return this.#call(() => {
          const ready = readInput(report, copyOf(input));
          return () => structuredClone(report.run(this.#state, ready, this.#now()));
        });
      };
    }
  }

  batch(steps, opts) {
    return this.#write('batch', { spec: { ...optsSpec, base, dryRun }, opts, args: [steps], prepare: ([list]) => {
      checkSteps(list);
      return (draft) => runSteps(draft, list);
    } });
  }

  undo(opts) {
    return this.#write('undo', { spec: { ...optsSpec, rev: optional(check.int(1)) }, opts, args: [], prepare: (_, { rev }) => (draft) => reverse(draft, rev) });
  }

  redo(opts) {
    return this.#write('redo', { spec: optsSpec, opts, args: [], prepare: () => (draft) => reverse(draft) });
  }

  importData(text, opts) {
    return this.#write('importData', { spec: { ...optsSpec, dryRun }, opts, args: [text], prepare: ([source]) => {
      if (typeof source !== 'string') check.invalid('the file is a text');
      return (draft) => importJson(draft, source);
    } });
  }

  importCsv(kind, text, opts) {
    return this.#write('importCsv', { spec: { ...optsSpec, dryRun }, opts, args: [kind, text], prepare: ([table, source]) => {
      if (!isImportKind(table) || typeof source !== 'string') check.invalid('this table cannot be read');
      return (draft) => importTable(draft, table, source);
    } });
  }

  exportData(options = {}) {
    return this.#call(() => {
      const { rev } = check.shape(copyOf(options), revSpec);
      return () => exportJson(versionOf(this.#state, rev));
    });
  }

  exportCsv(kind, options = {}) {
    return this.#call(() => {
      const { rev } = check.shape(copyOf(options), revSpec);
      if (!isExportKind(kind)) check.invalid('there is no such table');
      return () => exportTable(versionOf(this.#state, rev), kind);
    });
  }

  compact() {
    return this.#call(() => async () => {
      await this.#journal.compact(this.#state.changes);
      return { rev: this.#state.rev };
    });
  }

  apply(changes) {
    return this.#queue(() => {
      if (!this.#isReplica) throw new HallError('NOT_REPLICA', 'this hall is not a replica');
      const given = copyOf(changes);
      if (!Array.isArray(given) || !given.every((change) => check.isObject(change) && check.isInt(change.rev, 1))
        || given.some((change, index) => change.rev !== given[0].rev + index)) check.invalid('not a run of changes');
      return () => this.#merge(given);
    });
  }

  close() {
    this.#isClosed = true;
    return this.#tail.then(() => {});
  }

  #now() { return Math.max(this.#clock.now(), this.#state.at); }

  // Checks run at once, so a wrong or closed call never waits; the work itself runs in the order of the calls.
  #queue(prepare) {
    try {
      if (this.#isClosed) throw new HallError('CLOSED', 'the hall is closed');
      const run = prepare(), result = this.#tail.then(run);
      this.#tail = result.catch(() => {});
      return result;
    } catch (error) {
      return Promise.reject(error);
    }
  }

  #call(prepare) {
    return this.#queue(() => {
      const run = prepare();
      return async () => {
        await this.#catchUp();
        return run();
      };
    });
  }

  // Records everything whose time has come, one change at a time, each at its own moment.
  async #catchUp() {
    while (!this.#isReplica) {
      const now = this.#now();
      const { topups, bookings: booked } = this.#state.tables;
      const [next] = [...topups.values(), ...booked.values()].filter((row) => dueAt(row) <= now)
        .sort((a, b) => dueAt(a) - dueAt(b) || (a.nextAt === undefined) - (b.nextAt === undefined) || byNumber(a, b));
      if (!next) return;
      const { op, run } = next.nextAt === undefined ? DUE[next.status] : { op: 'topup', run: payTopup };
      const draft = new Draft(this.#state, { now: Math.max(dueAt(next), this.#state.at), actor: 'system', op });
      run(draft, next);
      await this.#commit([draft.finish()]);
    }
  }

  async #commit(changes) {
    await this.#journal.append(changes);
    for (const change of changes) applyChange(this.#state, change);
    if (this.#journal.count >= this.#compactEvery) await this.#journal.compact(this.#state.changes).catch(() => {});
  }

  #write(op, { spec, opts, args, prepare }) {
    return this.#call(() => {
      if (this.#isReplica) throw new HallError('READ_ONLY', 'a replica only follows its source');
      const { dryRun: isDry = false, ...options } = check.shape(copyOf(opts), spec);
      const given = copyOf(args), run = prepare(given, options);
      return () => this.#perform(op, { run, isDry, options, given });
    });
  }

  async #perform(op, { run, isDry, options, given }) {
    const { actor, requestId, base: baseRev } = options, state = this.#state;
    // The JSON form is what is stored, so a repeated call compares the same before and after a restart.
    const asked = JSON.parse(JSON.stringify({ op, given, options }));
    const earlier = requestId !== undefined && !isDry && state.requests.get(requestId);
    if (earlier) {
      if (!isDeepStrictEqual(earlier.asked, asked)) throw new HallError('REQUEST_REUSED', `${requestId} was used for something else`);
      return structuredClone(earlier.result);
    }
    if (baseRev > state.rev) check.invalid('base is a version that does not exist yet');
    const draft = new Draft(state, { now: this.#now(), actor, op, base: baseRev === undefined ? null : stateAt(state, baseRev) });
    const finish = run(draft), change = draft.finish();
    const result = structuredClone({ rev: change?.rev ?? state.rev, changed: change !== null, ...finish?.() });
    if (change && !isDry) {
      if (requestId !== undefined) change.request = { id: requestId, asked, result };
      await this.#commit([structuredClone(change)]);
    }
    return structuredClone(result);
  }

  async #merge(given) {
    const known = given.filter((change) => change.rev <= this.#state.rev), fresh = given.slice(known.length);
    if (known.some((change) => !isDeepStrictEqual(change, this.#state.changes[change.rev - 1]))) throw new HallError('DIVERGED', 'the two halls differ');
    if (fresh.length && fresh[0].rev !== this.#state.rev + 1) throw new HallError('GAP', 'changes are missing before these');
    if (fresh.length) await this.#commit(fresh);
    return { applied: fresh.length, skipped: known.length, rev: this.#state.rev };
  }
}

const hallSpec = {
  dir: { test: (value) => typeof value === 'string' && path.isAbsolute(value) },
  clock: optional({ test: (value) => typeof value?.now === 'function' }),
  io: optional({ test: (value) => ['append', 'write', 'rename', 'truncate'].every((name) => typeof value?.[name] === 'function') }),
  compactEvery: optional(check.int(1, 100_000), 500),
  replica: dryRun,
};

export async function openHall(options) {
  const { dir, clock = Date, io = defaultIo, compactEvery, replica } = check.shape(options, hallSpec);
  const journal = new Journal(dir, io);
  try {
    await fsp.mkdir(dir, { recursive: true });
  } catch (error) {
    throw new HallError('STORAGE', error.message);
  }
  const changes = await journal.load();
  return new Hall({ journal, clock, compactEvery, isReplica: replica, state: changes.length ? replay(changes) : emptyState() });
}
