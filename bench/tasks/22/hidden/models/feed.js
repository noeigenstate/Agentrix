import { clocked, guarded, refuse, sorted } from './shared.js';

const textOf = (value) => (value === null ? 'gone' : JSON.stringify(sorted(Object.entries(value), ([name]) => name)));

export function createFeed({ keep }) {
  // log has one line for each key a number changed; value is null once the key is gone.
  const s = { clock: 0, rev: 0, log: [], until: new Map(), readers: new Map() };
  const lineAt = (key, rev = s.rev) => s.log.findLast((line) => line.key === key && line.rev <= rev);
  const valueAt = (key, rev) => lineAt(key, rev)?.value ?? null;
  const keysOf = (prefix = '') => [...new Set(s.log.map(({ key }) => key))].filter((key) => key.startsWith(prefix)).sort();
  const reader = (id) => s.readers.get(id) ?? refuse('NOT_FOUND');
  const forgotten = (rev) => rev < s.rev - keep;

  // Several keys under one number, or none when everything is as before.
  function record(wanted) {
    const changed = sorted([...wanted].filter(([key, value]) => textOf(value) !== textOf(valueAt(key))), ([key]) => key);
    if (changed.length) s.rev += 1;
    for (const [key, value] of changed) s.log.push({ rev: s.rev, key, value });
    return changed.map(([key]) => key);
  }

  const due = () => {
    const at = Math.min(...[...s.until.values()].filter((until) => until !== null));
    return at === Infinity ? null : { at, keys: [...s.until].filter(([, until]) => until === at).map(([key]) => key) };
  };
  const timed = clocked(s, due, ({ keys }) => {
    record(new Map(keys.map((key) => [key, null])));
    keys.forEach((key) => s.until.delete(key));
  });

  // One step on `now`, the contents so far; expect looks at the numbers from before the call.
  function apply(now, at, { op, key, value, fields, ttl, expect }) {
    const old = now.has(key) ? now.get(key) : valueAt(key), known = valueAt(key) === null ? 0 : lineAt(key).rev;
    if (op !== 'put' && old === null) refuse('NOT_FOUND');
    if (expect !== undefined && expect !== known) refuse('STALE', { rev: known });
    if (op === 'remove') {
      now.set(key, null);
      s.until.delete(key);
      return;
    }
    const whole = op === 'put' ? value : Object.fromEntries(Object.entries({ ...old, ...fields }).filter(([, one]) => one !== null));
    if (Object.keys(whole).length > 30) refuse('LIMIT');
    now.set(key, whole);
    if (op === 'put' || ttl !== undefined) s.until.set(key, (ttl ?? null) === null ? null : at + ttl);
  }
  const single = (op) => timed((input) => {
    const now = new Map();
    apply(now, input.at, { ...input, op });
    const changed = record(now).length > 0;
    return () => ({ rev: s.rev, changed });
  });

  function changes({ after, limit = 100, prefix = '' }) {
    if (after > s.rev) refuse('CONFLICT');
    const alive = (key) => valueAt(key) !== null;
    const line = (key) => ({ rev: lineAt(key).rev, key, type: alive(key) ? 'put' : 'gone', value: valueAt(key) });
    if (forgotten(after)) return { reset: true, changes: keysOf(prefix).filter(alive).map(line), next: s.rev, more: false };
    const all = sorted(keysOf(prefix).filter((key) => lineAt(key).rev > after && (alive(key) || valueAt(key, after) !== null)).map(line), ({ rev, key }) => [rev, key]);
    // The last line whose whole number fits, or else the whole first number.
    const upTo = (rev) => all.filter((one) => one.rev <= rev), revs = [...new Set(all.map(({ rev }) => rev))];
    const last = revs.findLast((rev) => upTo(rev).length <= limit) ?? revs[0], page = upTo(last), more = page.length < all.length;
    return { reset: false, changes: page, next: more ? last : s.rev, more };
  }

  return guarded(s, {
    put: single('put'),
    patch: single('patch'),
    remove: single('remove'),
    batch: timed(({ at, steps }) => {
      const now = new Map();
      steps.forEach((step, index) => {
        try {
          apply(now, at, step);
        } catch ({ code, details }) {
          refuse(code, { ...details, index });
        }
      });
      const keys = record(now);
      return () => ({ rev: s.rev, changed: keys.length > 0, keys });
    }),
    tick(input) {
      const before = s.rev;
      return timed(() => () => ({ rev: s.rev, gone: [...new Set(s.log.filter(({ rev }) => rev > before).map(({ key }) => key))].sort() }))(input);
    },
    get({ key }) {
      if (valueAt(key) === null) refuse('NOT_FOUND');
      return { key, value: valueAt(key), rev: lineAt(key).rev, until: s.until.get(key) };
    },
    view({ rev = s.rev, prefix }) {
      if (rev > s.rev) refuse('CONFLICT');
      if (forgotten(rev)) refuse('GONE');
      return { rev, items: keysOf(prefix).filter((key) => valueAt(key, rev) !== null).map((key) => ({ key, rev: lineAt(key, rev).rev, value: valueAt(key, rev) })) };
    },
    history: ({ key }) => s.log.filter((line) => line.key === key && line.rev > s.rev - keep).map(({ rev, value }) => ({ rev, value })),
    changes,
    join({ id, prefix = '', from = 'start' }) {
      if (s.readers.has(id)) refuse('EXISTS');
      const position = from === 'now' ? s.rev : 0;
      s.readers.set(id, { id, prefix, position, seen: position });
      return { position };
    },
    pull({ id, limit }) {
      const one = reader(id), page = changes({ after: one.position, prefix: one.prefix, limit });
      one.seen = Math.max(one.seen, page.next);
      return page;
    },
    confirm({ id, rev }) {
      const one = reader(id);
      if (rev < one.position || rev > one.seen) refuse('CONFLICT');
      one.position = rev;
      return {};
    },
    leave({ id }) {
      reader(id);
      s.readers.delete(id);
      return {};
    },
    readers: () => sorted(s.readers.values(), ({ id }) => id).map(({ id, prefix, position }) => {
      const all = changes({ after: position, prefix, limit: Infinity });
      return { id, prefix, position, behind: all.changes.length, reset: all.reset };
    }),
  });
}
