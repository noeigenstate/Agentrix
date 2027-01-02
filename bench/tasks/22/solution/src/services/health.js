// The health of everything on the board: each node's own report, and what the nodes it needs do to it.
import { BoardError } from '../errors.js';
import { flag, id, int, invalid, list, nullOr, object, oneOf, optional, take, text } from '../input.js';
import { sortBy } from '../sort.js';

const ORDER = ['ok', 'lost', 'warn', 'down'];
const rank = (status) => ORDER.indexOf(status);
const worst = (statuses) => statuses.reduce((a, b) => (rank(b) > rank(a) ? b : a), 'ok');
const status = oneOf(...ORDER);
const unique = (one) => one;
const NODE = {
  id, needs: optional(list(object({ id, hard: flag }), 0, 20, (need) => need.id), []),
  pools: optional(list(object({ ids: list(id, 1, 20, unique), least: int(1, 20) }), 0, 5), []),
};

const neededBy = ({ needs, pools }) => sortBy(new Set([...needs.map((need) => need.id), ...pools.flatMap(({ ids }) => ids)]), unique);
const softened = (hard, one) => (hard ? one : one === 'down' ? 'warn' : 'ok');

// Enough usable members keep a pool going; members nobody hears from may still be usable.
function poolStatus({ ids, least }, statusOf) {
  const members = ids.map(statusOf), usable = members.filter((one) => one === 'ok' || one === 'warn').length;
  if (usable >= least) return members.every((one) => one === 'ok') ? 'ok' : 'warn';
  return usable + members.filter((one) => one === 'lost').length >= least ? 'lost' : 'down';
}

export function createHealth(options) {
  take(options);
  const nodes = new Map(), log = [];

  function nodeOf(key) {
    const node = nodes.get(key);
    if (!node) throw new BoardError('NOT_FOUND', `no node ${key}`);
    return node;
  }

  // Works out statuses on demand. `own` gives a node's report and `pinned` its fixed status or null.
  function reckon(own = (node) => node.own, pinned = (node) => node.pinned) {
    const known = new Map();
    const statusOf = (key) => {
      if (!known.has(key)) known.set(key, pinned(nodes.get(key)) ?? worst([own(nodes.get(key)), ...effects(nodes.get(key)).map((one) => one.status)]));
      return known.get(key);
    };
    // What each need and each pool does to the node, and the nodes that it comes from.
    const effects = (node) => [
      ...node.needs.map((need) => ({ status: softened(need.hard, statusOf(need.id)), from: [need.id] })),
      ...node.pools.map((pool) => ({ status: poolStatus(pool, statusOf), from: pool.ids.filter((key) => statusOf(key) !== 'ok') })),
    ];
    return { statusOf, effects };
  }

  const everyStatus = ({ statusOf }) => new Map([...nodes.keys()].map((key) => [key, statusOf(key)]));

  // The needed nodes that make this one as bad as it is; none for a node that is fine or pinned.
  function blamed(key, { statusOf, effects }) {
    const node = nodes.get(key), now = statusOf(key);
    if (now === 'ok' || node.pinned !== null) return [];
    return sortBy(new Set(effects(node).filter((one) => one.status === now).flatMap(({ from }) => from)), unique);
  }

  const isCause = (key, { statusOf }) => statusOf(key) !== 'ok' && (nodes.get(key).pinned ?? nodes.get(key).own) === statusOf(key);

  // The shortest way from `start` along `next`, the first in id order among equals, or null.
  function shortest(start, next, isEnd) {
    const ways = [[start]], seen = new Set();
    for (const way of ways) {
      for (const key of next(way.at(-1))) {
        if (isEnd(key)) return [...way, key];
        if (!seen.has(key)) ways.push([...way, key]);
        seen.add(key);
      }
    }
    return null;
  }

  function reachable(start, next) {
    const found = new Set([start]);
    for (const key of found) for (const other of next(key)) found.add(other);
    return found;
  }

  const needsOf = (key) => neededBy(nodes.get(key));
  const usersOf = (key) => sortBy([...nodes.values()].filter((node) => needsOf(node.id).includes(key)).map((node) => node.id), unique);

  function levels() {
    const known = new Map();
    const levelOf = (key) => {
      if (!known.has(key)) known.set(key, 1 + Math.max(-1, ...needsOf(key).map(levelOf)));
      return known.get(key);
    };
    for (const key of nodes.keys()) levelOf(key);
    return known;
  }

  // Applies a change and logs every node whose status is another one now, the needed nodes before those that need them.
  function change(because, work) {
    const before = everyStatus(reckon());
    work();
    const after = everyStatus(reckon()), level = levels();
    const touched = [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key));
    const changes = sortBy(touched, (key) => level.get(key) ?? 0, unique)
      .map((key, index) => ({ seq: log.length + index + 1, id: key, from: before.get(key) ?? null, to: after.get(key) ?? null, because }));
    log.push(...changes);
    return { changes: structuredClone(changes) };
  }

  const causesOf = (key, now) => sortBy([...reachable(key, (one) => blamed(one, now))].filter((one) => isCause(one, now)), unique);

  return {
    setNode(input) {
      const node = take(input, NODE), wanted = neededBy(node);
      if (wanted.includes(node.id)) invalid('a node never needs itself');
      if (node.pools.some(({ ids, least }) => least > ids.length)) invalid('a pool needs more members than it has');
      wanted.forEach(nodeOf);
      const loop = nodes.has(node.id) && shortest(node.id, (key) => (key === node.id ? wanted : needsOf(key)), (key) => key === node.id);
      if (loop) throw new BoardError('LOOP', loop.join(' > '), { path: loop });
      const { own, note, pinned } = nodes.get(node.id) ?? { own: 'ok', note: '', pinned: null };
      return change(node.id, () => nodes.set(node.id, { ...node, own, note, pinned }));
    },

    removeNode(input) {
      const key = take(input, { id }).id;
      nodeOf(key);
      const users = usersOf(key);
      if (users.length > 0) throw new BoardError('STATE', 'still needed', { users });
      return change(key, () => nodes.delete(key));
    },

    report(input) {
      const { id: key, status: own, note } = take(input, { id, status, note: optional(text(0, 200), '') }), node = nodeOf(key);
      return change(key, () => Object.assign(node, { own, note }));
    },

    pin(input) {
      const { id: key, status: pinned } = take(input, { id, status: nullOr(status) }), node = nodeOf(key);
      return change(key, () => Object.assign(node, { pinned }));
    },

    look(input) {
      const key = take(input, { id }).id, { own, note, pinned, needs, pools } = nodeOf(key), now = reckon();
      return structuredClone({ id: key, status: now.statusOf(key), own, note, pinned, needs, pools, users: usersOf(key), causes: causesOf(key, now) });
    },

    board(input) {
      const wanted = take(input, { status: optional(status) }).status;
      const rows = [...everyStatus(reckon())].map(([key, now]) => ({ id: key, status: now })).filter((row) => (wanted ?? row.status) === row.status);
      return sortBy(rows, (row) => -rank(row.status), (row) => row.id);
    },

    why(input) {
      const { id: key, cause } = take(input, { id, cause: id }), now = reckon();
      [key, cause].forEach(nodeOf);
      if (!causesOf(key, now).includes(cause)) throw new BoardError('STATE', 'not a cause');
      return { path: key === cause ? [key] : shortest(key, (one) => blamed(one, now), (one) => one === cause) };
    },

    whatIf(input) {
      const { reports } = take(input, { reports: list(object({ id, status }), 1, 50, (one) => one.id) });
      reports.forEach((one) => nodeOf(one.id));
      const supposed = new Map(reports.map((one) => [one.id, one.status]));
      const before = everyStatus(reckon()), after = everyStatus(reckon((node) => supposed.get(node.id) ?? node.own));
      const changed = [...nodes.keys()].filter((key) => before.get(key) !== after.get(key));
      return { changes: sortBy(changed, unique).map((key) => ({ id: key, from: before.get(key), to: after.get(key) })) };
    },

    critical(input) {
      const key = take(input, { id }).id;
      nodeOf(key);
      const fells = (one) => reckon((node) => (node.id === one ? 'down' : 'ok'), () => null).statusOf(key) === 'down';
      return sortBy([...reachable(key, needsOf)].filter(fells), unique);
    },

    levels(input) {
      take(input);
      const rows = [];
      for (const [key, level] of sortBy(levels(), ([, one]) => one, ([one]) => one)) (rows[level] ??= []).push(key);
      return rows;
    },

    changes(input) {
      const { after, id: key } = take(input, { after: optional(int(0, Number.MAX_SAFE_INTEGER), 0), id: optional(id) });
      return structuredClone(log.filter((entry) => entry.seq > after && (key ?? entry.id) === entry.id));
    },
  };
}
