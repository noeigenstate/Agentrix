import { clocked, guarded, joined, refuse, sorted, total } from './shared.js';

const STATES = ['calm', 'pending', 'firing', 'easing', 'silent'];

export function createAlarms({ flap = null } = {}) {
  const s = { clock: 0, rules: new Map(), events: [] };
  const find = (id) => s.rules.get(id) ?? refuse('NOT_FOUND');
  const byId = () => sorted(s.rules.values(), ({ id }) => id);
  const openCase = (rule) => rule.cases.find(({ end }) => end === null);
  const isMuted = ({ mutedUntil }, at) => mutedUntil !== null && at < mutedUntil;
  const isFlapping = ({ cases }, at) => flap !== null && cases.filter(({ start }) => start > at - flap.within && start <= at).length > flap.count;

  function enter(rule, at, to) {
    const from = rule.state, before = openCase(rule);
    let loud = false;
    if (to === 'firing' && !before) {
      const fresh = { start: at, end: null };
      rule.cases.push(fresh);
      loud = fresh.loud = !isMuted(rule, at) && !isFlapping(rule, at);
    } else if (before && (to === 'calm' || to === 'removed')) {
      before.end = at;
      loud = before.loud;
    }
    Object.assign(rule, { state: to, since: at, before: from });
    rule.path.push({ start: at, state: to });
    s.events.push({ seq: s.events.length + 1, at, id: rule.id, from, to, value: rule.value, loud });
  }

  // What a rule waits for, never earlier than the clock; silence goes first at the same moment.
  function dueOf(rule) {
    const { id, state, since, hold, ease, quiet, readAt, added } = rule, waits = [];
    if (quiet !== null && state !== 'silent') waits.push([(readAt ?? added) + quiet, 0, 'silent']);
    if (state === 'pending') waits.push([since + hold, 1, 'firing']);
    if (state === 'easing') waits.push([since + ease, 1, 'calm']);
    return waits.map(([at, rank, to]) => ({ at: Math.max(at, s.clock), id, rank, to }));
  }
  const due = () => sorted([...s.rules.values()].flatMap(dueOf), ({ at, id, rank }) => [at, id, rank])[0] ?? null;
  const timed = clocked(s, due, ({ at, id, to }) => enter(s.rules.get(id), at, to));
  const call = (work) => (input) => {
    const before = s.events.length;
    return timed((given) => {
      work(given);
      return () => ({ events: s.events.slice(before) });
    })(input);
  };

  function judge({ side, limit, clear }, value) {
    const sign = side === 'above' ? 1 : -1;
    if (sign * value > sign * limit) return 'bad';
    return sign * value <= sign * clear ? 'good' : 'middle';
  }
  function after(rule, kind) {
    let was = rule.state;
    if (was === 'silent') was = ['firing', 'easing'].includes(rule.before) ? 'firing' : 'calm';
    if (was === 'calm' && kind === 'bad') return rule.hold === 0 ? 'firing' : 'pending';
    if (was === 'pending') return kind === 'bad' ? 'pending' : 'calm';
    if (was === 'firing' && kind === 'good') return rule.ease === 0 ? 'calm' : 'easing';
    if (was === 'easing') return kind === 'good' ? 'easing' : 'firing';
    return was;
  }

  const show = (rule) => {
    const { id, sensor, severity, state, since, value, readAt } = rule;
    return { id, sensor, severity, state, since, value, readAt, muted: isMuted(rule, s.clock), flapping: isFlapping(rule, s.clock) };
  };
  const past = (id, to) => {
    const rule = find(id);
    return to > s.clock ? refuse('CONFLICT') : rule;
  };

  return guarded(s, {
    addRule: call(({ id, at, quiet = null, severity = 3, ...rest }) => {
      if (s.rules.has(id)) refuse('EXISTS');
      s.rules.set(id, {
        id, quiet, severity, ...rest, state: 'calm', since: at, added: at, before: null, value: null, readAt: null, mutedUntil: null,
        cases: [], path: [{ start: at, state: 'calm' }],
      });
    }),
    changeRule: call(({ id, at, ...change }) => {
      const rule = Object.assign(find(id), change);
      if (rule.side === 'above' ? rule.clear > rule.limit : rule.clear < rule.limit) refuse('CONFLICT');
    }),
    removeRule: call(({ id, at }) => {
      enter(find(id), at, 'removed');
      s.rules.delete(id);
    }),
    read: call(({ sensor, at, value }) => {
      for (const rule of byId().filter((one) => one.sensor === sensor)) {
        const to = after(rule, judge(rule, value));
        Object.assign(rule, { value, readAt: at });
        if (to !== rule.state) enter(rule, at, to);
      }
    }),
    mute: call(({ id, until }) => { find(id).mutedUntil = until; }),
    tick: call(() => {}),
    rule: ({ id }) => show(find(id)),
    rules: ({ sensor, state }) => sorted([...s.rules.values()].map(show), (one) => [-one.severity, one.since, one.id])
      .filter((one) => (sensor === undefined || one.sensor === sensor) && (state === undefined || one.state === state)),
    summary() {
      const all = [...s.rules.values()], burning = all.filter(openCase).map(({ severity }) => severity);
      const counts = STATES.map((state) => [state, all.filter((one) => one.state === state).length]);
      return { ...Object.fromEntries(counts), burning: burning.length, worst: burning.length ? Math.max(...burning) : null };
    },
    events: ({ after: seq = 0, id }) => s.events.filter((one) => one.seq > seq && (id === undefined || one.id === id)),
    burned({ id, from, to }) {
      const { cases } = past(id, to);
      const parts = cases.map(({ start, end }) => Math.min(end ?? to, to) - Math.max(start, from)).filter((length) => length > 0);
      return { seconds: total(parts), longest: Math.max(0, ...parts), times: cases.filter(({ start }) => start >= from && start < to).length };
    },
    timeline({ id, from, to }) {
      const { path } = past(id, to);
      return joined(path.map(({ start, state }, index) => (
        { start: Math.max(start, from), end: Math.min(path[index + 1]?.start ?? to, to), state })), ({ state }) => state);
    },
  });
}
