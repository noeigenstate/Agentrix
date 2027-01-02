import { clocked, guarded, numberOf, refuse, sorted } from './shared.js';

const flat = (labels) => sorted(Object.entries(labels), ([name]) => name).flat();
const keyOf = (labels) => JSON.stringify(flat(labels));
const valueOf = (labels, name) => (Object.hasOwn(labels, name) ? labels[name] : '');
const meets = (labels, matchers) => matchers.every(({ name, op, value }) => {
  const own = valueOf(labels, name);
  return op === 'is' ? own === value : op === 'not' ? own !== value : own.startsWith(value);
});

export function createGroups({ by, wait, interval, repeat, inhibit = [] }) {
  const s = { clock: 0, alerts: new Map(), groups: new Map(), silences: new Map(), lastSilence: 0, sends: [] };
  const inOrder = (alerts) => sorted(alerts, ({ labels }) => flat(labels));
  const placeOf = (labels) => by.map((name) => valueOf(labels, name));
  const groupOf = (labels) => Object.fromEntries(by.map((name) => [name, valueOf(labels, name)]));
  const members = (place) => inOrder([...s.alerts.values()].filter(({ labels }) => JSON.stringify(placeOf(labels)) === JSON.stringify(place)));
  const stateOf = ({ start, end }) => (s.clock < start ? 'waiting' : s.clock < end ? 'active' : 'over');

  const silencedBy = (labels, at) => sorted([...s.silences.values()], ({ id }) => numberOf(id))
    .filter(({ matchers, start, end }) => start <= at && at < end && meets(labels, matchers)).map(({ id }) => id);
  const inhibitedBy = (labels) => inOrder(s.alerts.values()).filter((other) => (
    other.status === 'firing' && keyOf(other.labels) !== keyOf(labels) && inhibit.some(({ source, target, equal }) => (
      meets(labels, target) && meets(other.labels, source) && equal.every((name) => valueOf(labels, name) === valueOf(other.labels, name))))
  )).map((other) => other.labels);

  function check(group, at) {
    const seen = members(group.place).filter(({ labels }) => !silencedBy(labels, at).length && !inhibitedBy(labels).length);
    const firing = seen.filter(({ status }) => status === 'firing'), resolved = seen.filter(({ status, told }) => status === 'resolved' && told);
    let reason = null;
    if (resolved.length || firing.some(({ told }) => !told)) reason = group.lastSent === null ? 'new' : 'change';
    else if (firing.length && at - group.lastSent >= repeat) reason = 'repeat';
    if (reason) {
      const labels = (list) => list.map((one) => one.labels);
      s.sends.push({ seq: s.sends.length + 1, at, reason, group: groupOf(members(group.place)[0].labels), firing: labels(firing), resolved: labels(resolved) });
      for (const alert of firing) alert.told = true;
      group.lastSent = at;
    }
    for (const { labels, status } of members(group.place)) if (status === 'resolved') s.alerts.delete(keyOf(labels));
    if (members(group.place).length) group.nextCheck = at + interval;
    else s.groups.delete(JSON.stringify(group.place));
  }

  const due = () => sorted([
    ...[...s.alerts.values()].filter(({ until }) => until !== null).map((alert) => ({ at: alert.until, rank: 0, place: [], alert })),
    ...[...s.groups.values()].map((group) => ({ at: group.nextCheck, rank: 1, place: group.place, group })),
  ], ({ at, rank, place }) => [at, rank, place])[0] ?? null;
  const timed = clocked(s, due, ({ at, alert, group }) => {
    if (alert) Object.assign(alert, { status: 'resolved', since: at, until: null });
    else check(group, at);
  });
  const call = (work) => (input) => {
    const before = s.sends.length;
    return timed((given) => {
      const more = work(given);
      return () => ({ ...more, sends: s.sends.slice(before) });
    })(input);
  };

  return guarded(s, {
    alert: call(({ at, labels, status, ttl = null }) => {
      const key = keyOf(labels), alert = s.alerts.get(key);
      if (status === 'resolved') {
        if (alert?.status === 'firing') Object.assign(alert, { status, since: at, until: null });
        return;
      }
      const until = ttl === null ? null : at + ttl, place = placeOf(labels), name = JSON.stringify(place);
      if (alert) Object.assign(alert, { status, until, since: alert.status === 'firing' ? alert.since : at });
      else s.alerts.set(key, { labels, status, since: at, until, told: false });
      if (!s.groups.has(name)) s.groups.set(name, { place, nextCheck: at + wait, lastSent: null });
    }),
    silence: call(({ matchers, start, end }) => {
      const id = `S${s.lastSilence += 1}`;
      s.silences.set(id, { id, matchers, start, end });
      return { id };
    }),
    unsilence: call(({ at, id }) => {
      const silence = s.silences.get(id) ?? refuse('NOT_FOUND');
      if (silence.end <= at) refuse('STATE');
      if (silence.start >= at) s.silences.delete(id);
      else silence.end = at;
    }),
    tick: call(() => {}),
    groups: () => sorted(s.groups.values(), ({ place }) => place).map(({ place, nextCheck, lastSent }) => {
      const count = (wanted) => members(place).filter(({ status }) => status === wanted).length;
      return { group: groupOf(members(place)[0].labels), firing: count('firing'), resolved: count('resolved'), nextCheck, lastSent };
    }),
    alerts: ({ matchers = [] }) => inOrder(s.alerts.values()).filter(({ labels }) => meets(labels, matchers))
      .map((alert) => ({ ...alert, silencedBy: silencedBy(alert.labels, s.clock), inhibitedBy: inhibitedBy(alert.labels) })),
    silences: ({ state }) => sorted(s.silences.values(), ({ id }) => numberOf(id)).map((one) => ({ ...one, state: stateOf(one) }))
      .filter((one) => state === undefined || one.state === state),
    explain: ({ labels }) => ({
      group: groupOf(labels), known: s.alerts.has(keyOf(labels)), silencedBy: silencedBy(labels, s.clock), inhibitedBy: inhibitedBy(labels),
    }),
    sends: ({ after = 0 }) => s.sends.filter(({ seq }) => seq > after),
  });
}
