import { guarded, refuse, sorted } from './shared.js';

const WORSE = ['ok', 'lost', 'warn', 'down'];
const worst = (states) => WORSE[Math.max(...states.map((state) => WORSE.indexOf(state)))];
const aimsOf = ({ needs, pools }) => [...new Set([...needs.map(({ id }) => id), ...pools.flatMap(({ ids }) => ids)])].sort();

export function createHealth() {
  const s = { nodes: new Map(), log: [] };
  const find = (id) => s.nodes.get(id) ?? refuse('NOT_FOUND');
  const ids = () => [...s.nodes.keys()].sort();

  function throughNeed({ id, hard }, nodes) {
    const other = statusOf(id, nodes);
    return hard ? other : other === 'down' ? 'warn' : 'ok';
  }
  function throughPool({ ids: members, least }, nodes) {
    const states = members.map((id) => statusOf(id, nodes)), count = (...wanted) => states.filter((state) => wanted.includes(state)).length;
    if (count('ok', 'warn') >= least) return count('ok') === states.length ? 'ok' : 'warn';
    return count('ok', 'warn', 'lost') >= least ? 'lost' : 'down';
  }
  function statusOf(id, nodes = s.nodes) {
    const { pinned, own, needs, pools } = nodes.get(id);
    return pinned ?? worst([own, ...needs.map((need) => throughNeed(need, nodes)), ...pools.map((pool) => throughPool(pool, nodes))]);
  }
  const statuses = (nodes) => new Map([...nodes.keys()].map((id) => [id, statusOf(id, nodes)]));
  const changed = (change) => new Map([...s.nodes].map(([id, node]) => [id, { ...node, ...change(id) }]));

  function blames(id) {
    const { pinned, needs, pools } = find(id), status = statusOf(id);
    if (pinned !== null || status === 'ok') return [];
    const through = needs.filter((need) => throughNeed(need) === status).map((need) => need.id);
    const members = pools.filter((pool) => throughPool(pool) === status).flatMap((pool) => pool.ids).filter((one) => statusOf(one) !== 'ok');
    return [...new Set([...through, ...members])].sort();
  }
  // Shortest way from a start to `goal`, the first of its length by ids; each round makes every way one step longer, in order.
  function way(starts, goal, aims) {
    let ways = starts.map((id) => [id]);
    const seen = new Set();
    while (ways.length) {
      const there = ways.find((one) => one.at(-1) === goal);
      if (there) return there;
      ways = ways.filter((one) => !seen.has(one.at(-1)) && seen.add(one.at(-1))).flatMap((one) => aims(one.at(-1)).map((id) => [...one, id]));
    }
    return null;
  }
  const isRoot = (id) => {
    const { pinned, own } = find(id), status = statusOf(id);
    return status !== 'ok' && (pinned ?? own) === status;
  };
  const causesOf = (id) => ids().filter((other) => isRoot(other) && way([id], other, blames));
  const usersOf = (id) => ids().filter((other) => aimsOf(find(other)).includes(id));
  const levelOf = (id) => Math.max(-1, ...aimsOf(find(id)).map(levelOf)) + 1;

  function change(because, work) {
    const before = statuses(s.nodes);
    work();
    const after = statuses(s.nodes), fresh = [];
    for (const id of sorted(new Set([...before.keys(), ...after.keys()]), (one) => [s.nodes.has(one) ? levelOf(one) : 0, one])) {
      const from = before.get(id) ?? null, to = after.get(id) ?? null;
      if (from !== to) fresh.push({ seq: s.log.length + fresh.length + 1, id, from, to, because });
    }
    s.log.push(...fresh);
    return { changes: fresh };
  }

  return guarded(s, {
    setNode({ id, needs = [], pools = [] }) {
      const aims = aimsOf({ needs, pools });
      aims.forEach(find);
      const circle = way(aims, id, (one) => aimsOf(find(one)));
      if (circle) refuse('LOOP', { path: [id, ...circle] });
      return change(id, () => s.nodes.set(id, { own: 'ok', note: '', pinned: null, ...s.nodes.get(id), needs, pools }));
    },
    removeNode({ id }) {
      find(id);
      if (usersOf(id).length) refuse('STATE', { users: usersOf(id) });
      return change(id, () => s.nodes.delete(id));
    },
    report: ({ id, status, note = '' }) => change(id, () => Object.assign(find(id), { own: status, note })),
    pin: ({ id, status }) => change(id, () => Object.assign(find(id), { pinned: status })),
    look({ id }) {
      const { own, note, pinned, needs, pools } = find(id);
      return { id, status: statusOf(id), own, note, pinned, needs, pools, users: usersOf(id), causes: causesOf(id) };
    },
    board: ({ status }) => sorted(ids().map((id) => ({ id, status: statusOf(id) })), (one) => [-WORSE.indexOf(one.status), one.id])
      .filter((one) => status === undefined || one.status === status),
    why({ id, cause }) {
      find(id);
      find(cause);
      return causesOf(id).includes(cause) ? { path: way([id], cause, blames) } : refuse('STATE');
    },
    whatIf({ reports }) {
      reports.forEach(({ id }) => find(id));
      const wanted = new Map(reports.map(({ id, status }) => [id, { own: status }])), after = statuses(changed((id) => wanted.get(id)));
      return { changes: ids().map((id) => ({ id, from: statusOf(id), to: after.get(id) })).filter(({ from, to }) => from !== to) };
    },
    critical({ id }) {
      find(id);
      return ids().filter((broken) => statusOf(id, changed((one) => ({ pinned: null, own: one === broken ? 'down' : 'ok' }))) === 'down');
    },
    levels() {
      const all = ids().map((id) => ({ id, level: levelOf(id) })), count = Math.max(-1, ...all.map(({ level }) => level)) + 1;
      return Array.from({ length: count }, (_, wanted) => all.filter(({ level }) => level === wanted).map(({ id }) => id));
    },
    changes: ({ after = 0, id }) => s.log.filter((one) => one.seq > after && (id === undefined || one.id === id)),
  });
}
