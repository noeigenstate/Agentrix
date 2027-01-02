// Gathers alerts into groups and sends each group as one message. Silences and inhibitions are looked at when a group is checked.
import { BoardError } from '../errors.js';
import { id, int, invalid, list, nullOr, object, oneOf, optional, record, take, text, time } from '../input.js';
import { sortBy } from '../sort.js';

const WEEK = 604_800;
const labelSet = record(text(1, 60), 1, 10);
const matcher = object({ name: id, op: oneOf('is', 'not', 'starts'), value: text(0, 60) });
const matchers = list(matcher, 1, 10);
const unique = (one) => one;
const OPTIONS = {
  by: list(id, 0, 5, unique), wait: int(0, 3600), interval: int(1, 86_400), repeat: int(1, WEEK),
  inhibit: optional(list(object({ source: matchers, target: matchers, equal: list(id, 0, 5, unique) }), 0, 20), []),
};
const silenceId = (value) => (typeof value === 'string' && /^S[1-9]\d*$/.test(value) ? value : invalid('expected S and a number'));

const labelOf = (labels, name) => (Object.hasOwn(labels, name) ? labels[name] : '');
const pairs = (labels) => sortBy(Object.entries(labels), ([name]) => name);
const keyOf = (labels) => JSON.stringify(pairs(labels));
const inOrder = (alerts) => sortBy(alerts, ({ labels }) => pairs(labels));

function fits(labels, wanted) {
  return wanted.every(({ name, op, value }) => {
    const label = labelOf(labels, name);
    if (op === 'starts') return label.startsWith(value);
    return (label === value) === (op === 'is');
  });
}

export function createGroups(options) {
  const { by, wait, interval, repeat, inhibit } = take(options, OPTIONS);
  let state = { now: 0, alerts: new Map(), groups: new Map(), silences: [], silenceCount: 0, sends: [] };

  const valuesOf = (labels) => by.map((name) => labelOf(labels, name));
  const membersOf = (key) => [...state.alerts.values()].filter((alert) => alert.group === key);
  const groupsInOrder = () => sortBy(state.groups.values(), (group) => group.values);

  const silencedBy = (labels, at) => state.silences.filter((one) => one.start <= at && at < one.end && fits(labels, one.matchers)).map((one) => one.id);

  // The firing alerts that hold this one back. An alert never holds itself back.
  function inhibitedBy(labels) {
    const own = keyOf(labels), rules = inhibit.filter(({ target }) => fits(labels, target));
    return inOrder([...state.alerts.values()].filter((other) => other.status === 'firing' && other.key !== own && rules.some(({ source, equal }) => (
      fits(other.labels, source) && equal.every((name) => labelOf(other.labels, name) === labelOf(labels, name))))));
  }

  const isHeld = ({ labels }, at) => silencedBy(labels, at).length > 0 || inhibitedBy(labels).length > 0;

  // One look at a group: send it when there is something to tell, then forget what is over.
  function check(group, at) {
    const members = membersOf(group.key), shown = members.filter((alert) => !isHeld(alert, at));
    const firing = shown.filter((alert) => alert.status === 'firing'), resolved = shown.filter((alert) => alert.status === 'resolved' && alert.told);
    let reason = null;
    if (firing.some((alert) => !alert.told) || resolved.length > 0) reason = group.lastSent === null ? 'new' : 'change';
    else if (firing.length > 0 && at - group.lastSent >= repeat) reason = 'repeat';
    if (reason !== null) {
      state.sends.push({
        seq: state.sends.length + 1, at, reason, group: group.labels,
        firing: inOrder(firing).map(({ labels }) => labels), resolved: inOrder(resolved).map(({ labels }) => labels),
      });
      group.lastSent = at;
      for (const alert of firing) alert.told = true;
    }
    for (const alert of members) if (alert.status === 'resolved') state.alerts.delete(alert.key);
    if (members.every((alert) => alert.status === 'resolved')) state.groups.delete(group.key);
    else group.nextCheck = at + interval;
  }

  const resolve = (alert, at) => Object.assign(alert, { status: 'resolved', since: at, until: null });

  // At the same moment alerts run out first, then the groups are checked in their order.
  function settle(at) {
    for (;;) {
      const [ending] = sortBy([...state.alerts.values()].filter((alert) => alert.until !== null), (alert) => alert.until);
      const [group] = sortBy(groupsInOrder(), (one) => one.nextCheck);
      if (ending && ending.until <= at && ending.until <= (group?.nextCheck ?? Infinity)) resolve(ending, ending.until);
      else if (group && group.nextCheck <= at) check(group, group.nextCheck);
      else break;
    }
    state.now = at;
  }

  // Runs one call at its moment. A refused call leaves everything as it was, the clock too.
  function timed(args, work) {
    if (args.at < state.now) throw new BoardError('LATE');
    const before = structuredClone(state), seen = state.sends.length;
    let result;
    try {
      settle(args.at);
      result = work(args);
      settle(args.at);
    } catch (error) {
      state = before;
      throw error;
    }
    return { ...result, sends: structuredClone(state.sends.slice(seen)) };
  }

  function fire(labels, at, until) {
    const key = keyOf(labels), known = state.alerts.get(key);
    if (known) {
      Object.assign(known, { until, since: known.status === 'firing' ? known.since : at, status: 'firing' });
      return;
    }
    const values = valuesOf(labels), group = JSON.stringify(values);
    state.alerts.set(key, { key, group, labels, status: 'firing', since: at, until, told: false });
    if (!state.groups.has(group)) {
      const shared = Object.fromEntries(by.map((name, index) => [name, values[index]]));
      state.groups.set(group, { key: group, values, labels: shared, nextCheck: at + wait, lastSent: null });
    }
  }

  function phase({ start, end }) {
    if (state.now >= end) return 'over';
    return state.now < start ? 'waiting' : 'active';
  }

  return {
    alert(input) {
      const args = take(input, { at: time, labels: labelSet, status: oneOf('firing', 'resolved'), ttl: optional(nullOr(int(1, WEEK)), null) });
      if (args.status === 'resolved' && args.ttl !== null) invalid('a resolved alert has no ttl');
      return timed(args, ({ at, labels, status, ttl }) => {
        if (status === 'firing') return fire(labels, at, ttl === null ? null : at + ttl);
        const known = state.alerts.get(keyOf(labels));
        if (known?.status === 'firing') resolve(known, at);
      });
    },

    silence(input) {
      const args = take(input, { at: time, matchers, start: time, end: time });
      if (args.start >= args.end || args.end <= args.at) invalid('the silence is empty or over');
      return timed(args, ({ matchers: wanted, start, end }) => {
        state.silenceCount += 1;
        const entry = { id: `S${state.silenceCount}`, matchers: wanted, start, end };
        state.silences.push(entry);
        return { id: entry.id };
      });
    },

    unsilence(input) {
      return timed(take(input, { at: time, id: silenceId }), ({ at, id: key }) => {
        const entry = state.silences.find((one) => one.id === key);
        if (!entry) throw new BoardError('NOT_FOUND');
        if (phase(entry) === 'over') throw new BoardError('STATE', 'the silence is over');
        if (phase(entry) === 'waiting' || entry.start === at) state.silences = state.silences.filter((one) => one !== entry);
        else entry.end = at;
      });
    },

    tick: (input) => timed(take(input, { at: time }), () => {}),

    groups(input) {
      take(input);
      return groupsInOrder().map(({ key, labels, nextCheck, lastSent }) => {
        const members = membersOf(key), firing = members.filter((alert) => alert.status === 'firing').length;
        return { group: { ...labels }, firing, resolved: members.length - firing, nextCheck, lastSent };
      });
    },

    alerts(input) {
      const wanted = take(input, { matchers: optional(list(matcher, 0, 10), []) }).matchers;
      return inOrder([...state.alerts.values()].filter(({ labels }) => fits(labels, wanted))).map(({ labels, status, since, until, told }) => structuredClone({
        labels, status, since, until, told, silencedBy: silencedBy(labels, state.now), inhibitedBy: inhibitedBy(labels).map((other) => other.labels),
      }));
    },

    silences(input) {
      const { state: wanted } = take(input, { state: optional(oneOf('waiting', 'active', 'over')) });
      return state.silences.map((entry) => structuredClone({ ...entry, state: phase(entry) })).filter((entry) => (wanted ?? entry.state) === entry.state);
    },

    explain(input) {
      const { labels } = take(input, { labels: labelSet }), values = valuesOf(labels);
      return structuredClone({
        group: Object.fromEntries(by.map((name, index) => [name, values[index]])), known: state.alerts.has(keyOf(labels)),
        silencedBy: silencedBy(labels, state.now), inhibitedBy: inhibitedBy(labels).map((other) => other.labels),
      });
    },

    sends(input) {
      const { after } = take(input, { after: optional(int(0, Number.MAX_SAFE_INTEGER), 0) });
      return structuredClone(state.sends.filter((send) => send.seq > after));
    },
  };
}
