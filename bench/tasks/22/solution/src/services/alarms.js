// Threshold rules over sensor readings. A rule changes state on a reading, or by itself when a deadline passes.
import { BoardError } from '../errors.js';
import { id, int, invalid, nullOr, object, oneOf, optional, take, time } from '../input.js';
import { sortBy } from '../sort.js';

const DAY = 86_400, WEEK = 7 * DAY;
const STATES = ['calm', 'pending', 'firing', 'easing', 'silent'];
const value = int(-1_000_000_000, 1_000_000_000), wait = int(0, DAY), quiet = nullOr(int(1, WEEK)), severity = int(1, 5);
const RULE = {
  id, at: time, sensor: id, side: oneOf('above', 'below'), limit: value, clear: value, hold: wait, ease: wait,
  quiet: optional(quiet, null), severity: optional(severity, 3),
};
const CHANGES = { limit: value, clear: value, hold: wait, ease: wait, quiet, severity };

const clearFits = ({ side, limit, clear }) => (side === 'above' ? clear <= limit : clear >= limit);
const isBad = ({ side, limit }, reading) => (side === 'above' ? reading > limit : reading < limit);
const isGood = ({ side, clear }, reading) => (side === 'above' ? reading <= clear : reading >= clear);

export function createAlarms(options) {
  const { flap } = take(options, { flap: optional(nullOr(object({ count: int(1, 100), within: int(1, WEEK) })), null) });
  let state = { now: 0, rules: new Map(), events: [] };

  const byId = () => sortBy(state.rules.values(), (rule) => rule.id);

  function ruleOf(key) {
    const rule = state.rules.get(key);
    if (!rule) throw new BoardError('NOT_FOUND', `no rule ${key}`);
    return rule;
  }

  const isFlapping = ({ episodes }, at) => flap !== null
    && episodes.filter(({ start }) => start > at - flap.within && start <= at).length > flap.count;

  // An episode runs from the first firing until calm again. Silence in between does not end it.
  function move(rule, to, at) {
    const lasts = to === 'silent' ? rule.burning : to === 'firing' || to === 'easing';
    let loud = false;
    if (lasts && !rule.burning) {
      rule.episodes.push({ start: at, end: null });
      loud = rule.loud = at >= rule.mutedUntil && !isFlapping(rule, at);
    } else if (!lasts && rule.burning) {
      rule.episodes.at(-1).end = at;
      loud = rule.loud;
    }
    state.events.push({ seq: state.events.length + 1, at, id: rule.id, from: rule.state, to, value: rule.value, loud });
    rule.spans.push({ start: at, state: to });
    Object.assign(rule, { state: to, since: at, burning: lasts });
  }

  // What the rule does by itself next, not before `floor`. At the same moment silence wins.
  function deadline(rule, floor) {
    if (rule.state === 'silent') return null;
    const due = [];
    if (rule.quiet !== null) due.push({ at: rule.heardAt + rule.quiet, to: 'silent' });
    if (rule.state === 'pending') due.push({ at: rule.since + rule.hold, to: 'firing' });
    if (rule.state === 'easing') due.push({ at: rule.since + rule.ease, to: 'calm' });
    return sortBy(due.map((one) => ({ ...one, at: Math.max(one.at, floor), rule })), (one) => one.at)[0] ?? null;
  }

  function settle(at) {
    for (;;) {
      const due = byId().map((rule) => deadline(rule, state.now)).filter((one) => one !== null && one.at <= at);
      if (due.length === 0) break;
      const { rule, to, at: moment } = sortBy(due, (one) => one.at)[0];
      move(rule, to, moment);
    }
    state.now = at;
  }

  // Runs one call at its moment. A refused call leaves everything as it was, the clock too.
  function timed(args, work) {
    if (args.at < state.now) throw new BoardError('LATE');
    const before = structuredClone(state), seen = state.events.length;
    try {
      settle(args.at);
      work(args);
      settle(args.at);
    } catch (error) {
      state = before;
      throw error;
    }
    return { events: structuredClone(state.events.slice(seen)) };
  }

  function afterReading(rule, reading) {
    if (rule.burning) {
      if (!isGood(rule, reading)) return 'firing';
      return rule.ease === 0 ? 'calm' : 'easing';
    }
    if (!isBad(rule, reading)) return 'calm';
    return rule.hold === 0 ? 'firing' : 'pending';
  }

  // A finished period and the rule it asks about.
  function past(input) {
    const { id: key, from, to } = take(input, { id, from: time, to: time });
    if (from >= to) invalid('the period is empty');
    const rule = ruleOf(key);
    if (to > state.now) throw new BoardError('CONFLICT', 'the period is not over');
    return { rule, from, to };
  }

  function view(rule) {
    return {
      id: rule.id, sensor: rule.sensor, severity: rule.severity, state: rule.state, since: rule.since, value: rule.value, readAt: rule.readAt,
      muted: state.now < rule.mutedUntil, flapping: isFlapping(rule, state.now),
    };
  }

  return {
    addRule(input) {
      const rule = take(input, RULE);
      if (!clearFits(rule)) invalid('clear is on the wrong side of limit');
      return timed(rule, ({ at, ...fixed }) => {
        if (state.rules.has(rule.id)) throw new BoardError('EXISTS');
        state.rules.set(rule.id, {
          ...fixed, state: 'calm', since: at, heardAt: at, value: null, readAt: null, burning: false, loud: false, mutedUntil: 0, episodes: [],
          spans: [{ start: at, state: 'calm' }],
        });
      });
    },

    changeRule(input) {
      const args = take(input, { id, at: time, ...Object.fromEntries(Object.entries(CHANGES).map(([name, read]) => [name, optional(read)])) });
      const changes = Object.fromEntries(Object.keys(CHANGES).filter((name) => args[name] !== undefined).map((name) => [name, args[name]]));
      if (Object.keys(changes).length === 0) invalid('nothing to change');
      return timed(args, () => {
        const rule = Object.assign(ruleOf(args.id), changes);
        if (!clearFits(rule)) throw new BoardError('CONFLICT', 'clear is on the wrong side of limit');
      });
    },

    removeRule(input) {
      return timed(take(input, { id, at: time }), ({ id: key, at }) => {
        move(ruleOf(key), 'removed', at);
        state.rules.delete(key);
      });
    },

    read(input) {
      return timed(take(input, { sensor: id, at: time, value }), ({ sensor, at, value: reading }) => {
        for (const rule of byId().filter((one) => one.sensor === sensor)) {
          Object.assign(rule, { value: reading, readAt: at, heardAt: at });
          const to = afterReading(rule, reading);
          if (to !== rule.state) move(rule, to, at);
        }
      });
    },

    mute(input) {
      const args = take(input, { id, at: time, until: nullOr(time) });
      if (args.until !== null && args.until <= args.at) invalid('until is not after at');
      return timed(args, () => { ruleOf(args.id).mutedUntil = args.until ?? 0; });
    },

    tick: (input) => timed(take(input, { at: time }), () => {}),

    rule: (input) => view(ruleOf(take(input, { id }).id)),

    rules(input) {
      const { sensor, state: wanted } = take(input, { sensor: optional(id), state: optional(oneOf(...STATES)) });
      const found = [...state.rules.values()].filter((rule) => (sensor ?? rule.sensor) === rule.sensor && (wanted ?? rule.state) === rule.state);
      return sortBy(found, (rule) => -rule.severity, (rule) => rule.since, (rule) => rule.id).map(view);
    },

    summary(input) {
      take(input);
      const rules = [...state.rules.values()], burning = rules.filter((rule) => rule.burning);
      const counts = Object.fromEntries(STATES.map((name) => [name, rules.filter((rule) => rule.state === name).length]));
      return { ...counts, burning: burning.length, worst: burning.length ? Math.max(...burning.map((rule) => rule.severity)) : null };
    },

    events(input) {
      const { after, id: key } = take(input, { after: optional(int(0, Number.MAX_SAFE_INTEGER), 0), id: optional(id) });
      return structuredClone(state.events.filter((event) => event.seq > after && (key ?? event.id) === event.id));
    },

    burned(input) {
      const { rule: { episodes }, from, to } = past(input);
      const lengths = episodes.map(({ start, end }) => Math.max(0, Math.min(end ?? to, to) - Math.max(start, from)));
      return {
        seconds: lengths.reduce((sum, length) => sum + length, 0), longest: Math.max(0, ...lengths),
        times: episodes.filter(({ start }) => start >= from && start < to).length,
      };
    },

    timeline(input) {
      const { rule: { spans }, from, to } = past(input);
      const parts = spans.map(({ start, state: name }, index) => ({ start: Math.max(start, from), end: Math.min(spans[index + 1]?.start ?? to, to), state: name }))
        .filter(({ start, end }) => start < end);
      // A state left and entered again at one moment leaves two equal neighbours.
      return parts.filter((part, index) => part.state !== parts[index - 1]?.state)
        .map((part, index, kept) => ({ ...part, end: kept[index + 1]?.start ?? parts.at(-1).end }));
    },
  };
}
