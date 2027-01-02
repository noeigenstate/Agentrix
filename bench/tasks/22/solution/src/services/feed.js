// The board's shared facts as numbered changes: readers fetch what is new since the number they know.
import { BoardError } from '../errors.js';
import { flag, id, int, invalid, list, nullOr, oneOf, optional, record, take, text, time } from '../input.js';
import { sortBy } from '../sort.js';

const MAX_FIELDS = 30, WEEK = 604_800;
const key = (value) => (typeof value === 'string' && /^[a-z0-9][a-z0-9/-]{0,79}$/.test(value) ? value : invalid('expected a key'));
const prefix = optional(text(0, 80), ''), number = int(0, Number.MAX_SAFE_INTEGER), limit = optional(int(1, 1000), 100);
const readNumber = int(-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), readText = text(0, 200);
const scalar = (value) => ({ string: readText, boolean: flag }[typeof value] ?? readNumber)(value);
const ttl = nullOr(int(1, WEEK)), expect = optional(number);
const STEPS = {
  put: { key, value: record(scalar, 0, MAX_FIELDS), ttl: optional(ttl, null), expect },
  patch: { key, fields: record(nullOr(scalar), 1, MAX_FIELDS), ttl: optional(ttl), expect },
  remove: { key, expect },
};

// A step of a batch names its operation; the rest of it reads like the call of that name.
function step(input) {
  const op = oneOf(...Object.keys(STEPS))(input?.op), { op: _, ...rest } = input;
  return { op, ...take(rest, STEPS[op]) };
}

const picture = (value) => value && JSON.stringify(sortBy(Object.entries(value), ([name]) => name));
const same = (a, b) => picture(a) === picture(b);

export function createFeed(options) {
  const { keep } = take(options, { keep: int(1, 10_000) });
  // `facts` holds each key's changes as { rev, value }, a null value for a key that went away, and when it runs out.
  let state = { now: 0, rev: 0, facts: new Map(), readers: new Map() };

  const last = (name) => state.facts.get(name)?.changes.at(-1) ?? { rev: 0, value: null };
  const entryAt = (fact, rev) => fact.changes.findLast((change) => change.rev <= rev) ?? { rev: 0, value: null };
  const named = (start) => sortBy([...state.facts].filter(([name]) => name.startsWith(start)), ([name]) => name);

  // Stores the outcome of one call or one moment: every key whose value is another one gets the same new number.
  function commit(outcome) {
    const changed = sortBy([...outcome].filter(([name, { value }]) => !same(value, last(name).value)).map(([name]) => name), (name) => name);
    if (changed.length > 0) state.rev += 1;
    for (const [name, { value, until }] of outcome) {
      if (!state.facts.has(name)) state.facts.set(name, { changes: [], until: null });
      const fact = state.facts.get(name);
      fact.until = until;
      if (changed.includes(name)) fact.changes.push({ rev: state.rev, value });
    }
    return changed;
  }

  // Lets the keys that run out go away, all those of one moment together.
  function settle(at) {
    const gone = [];
    for (;;) {
      const until = Math.min(...[...state.facts.values()].map((fact) => fact.until ?? Infinity));
      if (until > at) break;
      const names = [...state.facts].filter(([, fact]) => fact.until === until).map(([name]) => name);
      gone.push(...commit(new Map(names.map((name) => [name, { value: null, until: null }]))));
    }
    state.now = at;
    return gone;
  }

  // Runs one call at its moment. A refused call leaves everything as it was, the clock too.
  function timed(args, work) {
    if (args.at < state.now) throw new BoardError('LATE');
    const before = structuredClone(state);
    try {
      const gone = settle(args.at);
      return work(gone);
    } catch (error) {
      state = before;
      throw error;
    }
  }

  function patched(old, fields) {
    const value = { ...old, ...fields };
    for (const name of Object.keys(value)) if (value[name] === null) delete value[name];
    if (Object.keys(value).length > MAX_FIELDS) throw new BoardError('LIMIT', 'too many fields');
    return value;
  }

  const standing = (name) => ({ value: last(name).value, until: state.facts.get(name)?.until ?? null });

  // What a step makes of its key, on top of what the steps before it did.
  function outcomeOf({ op, key: name, value, fields, ttl: seconds, expect: wanted }, before, at) {
    const until = seconds === undefined ? before.until : seconds === null ? null : at + seconds;
    if (op !== 'put' && before.value === null) throw new BoardError('NOT_FOUND', `no key ${name}`);
    const rev = last(name).value === null ? 0 : last(name).rev;
    if (wanted !== undefined && wanted !== rev) throw new BoardError('STALE', `${name} is at ${rev}`, { rev });
    if (op === 'remove') return { value: null, until: null };
    return { value: op === 'put' ? value : patched(before.value, fields), until };
  }

  function apply(steps, at) {
    const outcome = new Map();
    steps.forEach((one, index) => {
      try {
        outcome.set(one.key, outcomeOf(one, outcome.get(one.key) ?? standing(one.key), at));
      } catch (error) {
        throw Object.assign(error, { index });
      }
    });
    return commit(outcome);
  }

  function single(op) {
    return (input) => {
      const { at, ...args } = take(input, { ...STEPS[op], at: time });
      return timed({ at }, () => {
        const changed = commit(new Map([[args.key, outcomeOf({ op, ...args }, standing(args.key), at)]]));
        return { rev: state.rev, changed: changed.length > 0 };
      });
    };
  }
  // Each key's latest change after `after`. A key that was not there then and is not there now is nobody's business.
  function changesAfter(after, start) {
    const found = named(start).filter(([name, fact]) => last(name).rev > after && (last(name).value ?? entryAt(fact, after).value) !== null);
    return sortBy(found.map(([name]) => {
      const { rev, value } = last(name);
      return { rev, key: name, type: value === null ? 'gone' : 'put', value };
    }), (one) => one.rev, (one) => one.key);
  }

  const isForgotten = (rev) => rev < state.rev - keep;

  // Changes with the same number are never torn apart, even when they alone are more than `most`.
  function page(after, most, start) {
    if (isForgotten(after)) {
      const changes = named(start).filter(([name]) => last(name).value !== null).map(([name]) => ({ ...last(name), key: name, type: 'put' }));
      return structuredClone({ reset: true, changes, next: state.rev, more: false });
    }
    const all = changesAfter(after, start);
    let count = Math.min(most, all.length);
    while (count > 0 && count < all.length && all[count - 1].rev === all[count].rev) count -= 1;
    if (count === 0) count = all.filter((one) => one.rev === all[0].rev).length;
    const more = count < all.length;
    return structuredClone({ reset: false, changes: all.slice(0, count), next: more ? all[count - 1].rev : state.rev, more });
  }

  function readerOf(name) {
    const reader = state.readers.get(name);
    if (!reader) throw new BoardError('NOT_FOUND', `no reader ${name}`);
    return reader;
  }

  return {
    put: single('put'),
    patch: single('patch'),
    remove: single('remove'),

    batch(input) {
      const { at, steps } = take(input, { at: time, steps: list(step, 1, 100) });
      return timed({ at }, () => {
        const keys = apply(steps, at);
        return { rev: state.rev, changed: keys.length > 0, keys };
      });
    },

    tick(input) {
      const args = take(input, { at: time });
      return timed(args, (gone) => ({ rev: state.rev, gone: sortBy(new Set(gone), (name) => name) }));
    },

    get(input) {
      const name = take(input, { key }).key, { rev, value } = last(name);
      if (value === null) throw new BoardError('NOT_FOUND', `no key ${name}`);
      return structuredClone({ key: name, value, rev, until: state.facts.get(name).until });
    },

    view(input) {
      const { rev = state.rev, prefix: start } = take(input, { rev: optional(number), prefix });
      if (rev > state.rev) throw new BoardError('CONFLICT', 'not there yet');
      if (isForgotten(rev)) throw new BoardError('GONE', 'forgotten');
      const items = named(start).map(([name, fact]) => ({ key: name, ...entryAt(fact, rev) })).filter(({ value }) => value !== null);
      return structuredClone({ rev, items });
    },

    history(input) {
      const name = take(input, { key }).key;
      return structuredClone((state.facts.get(name)?.changes ?? []).filter(({ rev }) => rev > state.rev - keep));
    },

    changes(input) {
      const { after, limit: most, prefix: start } = take(input, { after: number, limit, prefix });
      if (after > state.rev) throw new BoardError('CONFLICT', 'not there yet');
      return page(after, most, start);
    },

    join(input) {
      const { id: name, prefix: start, from } = take(input, { id, prefix, from: optional(oneOf('start', 'now'), 'start') });
      if (state.readers.has(name)) throw new BoardError('EXISTS');
      const position = from === 'now' ? state.rev : 0;
      state.readers.set(name, { prefix: start, position, offered: position });
      return { position };
    },

    leave(input) {
      const name = take(input, { id }).id;
      readerOf(name);
      state.readers.delete(name);
      return {};
    },

    pull(input) {
      const { id: name, limit: most } = take(input, { id, limit }), reader = readerOf(name);
      const found = page(reader.position, most, reader.prefix);
      reader.offered = Math.max(reader.offered, found.next);
      return found;
    },

    confirm(input) {
      const { id: name, rev } = take(input, { id, rev: number }), reader = readerOf(name);
      if (rev < reader.position || rev > reader.offered) throw new BoardError('CONFLICT', 'never offered');
      reader.position = rev;
      return {};
    },

    readers(input) {
      take(input);
      return sortBy(state.readers, ([name]) => name).map(([name, { prefix: start, position }]) => {
        const { reset, changes } = page(position, Infinity, start);
        return { id: name, prefix: start, position, behind: changes.length, reset };
      });
    },
  };
}
