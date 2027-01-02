// Calls people about open incidents, step by step, until somebody takes the incident over.
import { BoardError } from '../errors.js';
import { id, int, invalid, list, nullOr, object, oneOf, optional, take, time } from '../input.js';
import { sortBy } from '../sort.js';

const DAY = 86_400;
const POLICY = { id, rounds: optional(int(1, 9), 1), steps: list(object({ wait: int(0, DAY), people: list(id, 1, 10, (one) => one) }), 1, 10) };
const CONTACT = {
  person: id, quiet: optional(nullOr(object({ from: int(0, DAY - 1), to: int(0, DAY - 1) })), null), standIn: optional(nullOr(id), null),
};
const NOBODY = { quiet: null, standIn: null };

// The end of the quiet hours around `at`, or null when they are not on.
function quietEnd({ quiet }, at) {
  if (quiet === null) return null;
  const { from, to } = quiet, second = at % DAY;
  const isQuiet = from < to ? second >= from && second < to : second >= from || second < to;
  return isQuiet ? at - second + to + (to <= second ? DAY : 0) : null;
}

export function createPaging(options) {
  take(options);
  let state = { now: 0, policies: new Map(), contacts: new Map(), incidents: new Map(), log: [] };

  const contactOf = (person) => state.contacts.get(person) ?? NOBODY;

  function incidentOf(key) {
    const incident = state.incidents.get(key);
    if (!incident) throw new BoardError('NOT_FOUND', `no incident ${key}`);
    return incident;
  }

  function unresolved(key) {
    const incident = incidentOf(key);
    if (incident.state === 'resolved') throw new BoardError('STATE', 'already resolved');
    return incident;
  }

  const record = (entry) => state.log.push({ seq: state.log.length + 1, ...entry });

  function deliver(incident, person, forWhom, { step, round }, at) {
    if (incident.pagedAt.get(person) === at) return;
    incident.pagedAt.set(person, at);
    record({ at, id: incident.id, kind: 'page', person, for: forWhom, step, round });
  }

  // A page that is not urgent never wakes anybody: it goes to the stand-in, or waits for the end of the quiet hours.
  function page(incident, person, place, at) {
    const until = incident.urgency === 'low' ? quietEnd(contactOf(person), at) : null;
    if (until === null) return deliver(incident, person, person, place, at);
    const { standIn } = contactOf(person);
    if (standIn !== null && quietEnd(contactOf(standIn), at) === null) return deliver(incident, standIn, person, place, at);
    if (!incident.waiting.has(person)) incident.waiting.set(person, { at: until, ...place });
  }

  function runStep(incident, at) {
    const { steps, rounds, next: { step, round } } = incident;
    for (const person of steps[step - 1].people) page(incident, person, { step, round }, at);
    const isLast = step === steps.length;
    const next = { step: isLast ? 1 : step + 1, round: isLast ? round + 1 : round };
    incident.next = next.round > rounds ? null : { at: at + steps[next.step - 1].wait, ...next };
    incident.state = incident.next === null ? 'spent' : 'open';
  }

  function release(incident) {
    Object.assign(incident, { ackedBy: null, ackUntil: null });
  }

  // The next thing that happens to an incident by itself, as { at, run }.
  function dueOf(incident) {
    if (incident.state === 'resolved') return null;
    if (incident.state === 'acked') {
      if (incident.ackUntil === null) return null;
      return {
        at: incident.ackUntil,
        run(at) {
          release(incident);
          incident.next = { step: 1, round: 1 };
          runStep(incident, at);
        },
      };
    }
    const [held] = sortBy(incident.waiting, ([, one]) => one.at, ([person]) => person);
    if (held && held[1].at <= (incident.next?.at ?? Infinity)) {
      const [person, { at, ...place }] = held;
      return {
        at,
        run() {
          incident.waiting.delete(person);
          deliver(incident, person, person, place, at);
        },
      };
    }
    return incident.next && { at: incident.next.at, run: (at) => runStep(incident, at) };
  }

  function nextDue() {
    const due = [...state.incidents.values()].map((incident) => ({ id: incident.id, ...dueOf(incident) })).filter(({ at }) => at !== undefined);
    return sortBy(due, (one) => one.at, (one) => one.id)[0] ?? null;
  }

  function settle(at) {
    for (let due = nextDue(); due !== null && due.at <= at; due = nextDue()) due.run(due.at);
    state.now = at;
  }

  // Runs one call at its moment. A refused call leaves everything as it was, the clock too.
  function timed(args, work) {
    if (args.at < state.now) throw new BoardError('LATE');
    const before = structuredClone(state), seen = state.log.length;
    try {
      settle(args.at);
      work(args);
      settle(args.at);
    } catch (error) {
      state = before;
      throw error;
    }
    return { pages: structuredClone(state.log.slice(seen)) };
  }

  return {
    setPolicy(input) {
      const policy = take(input, POLICY);
      state.policies.set(policy.id, policy);
      return {};
    },

    setContact(input) {
      const { person, quiet, standIn } = take(input, CONTACT);
      if (quiet && quiet.from === quiet.to) invalid('the quiet hours are empty');
      if (standIn === person) invalid('nobody stands in for themselves');
      state.contacts.set(person, { quiet, standIn });
      return {};
    },

    open(input) {
      return timed(take(input, { id, policy: id, urgency: oneOf('low', 'high'), at: time }), ({ id: key, policy, urgency, at }) => {
        if (state.incidents.has(key)) throw new BoardError('EXISTS');
        if (!state.policies.has(policy)) throw new BoardError('NOT_FOUND', `no policy ${policy}`);
        const { steps, rounds } = structuredClone(state.policies.get(policy));
        state.incidents.set(key, {
          id: key, policy, urgency, steps, rounds, state: 'open', openedAt: at, ackedBy: null, ackUntil: null, firstAck: null,
          next: { at: at + steps[0].wait, step: 1, round: 1 }, waiting: new Map(), pagedAt: new Map(),
        });
      });
    },

    ack(input) {
      return timed(take(input, { id, person: id, at: time, hold: optional(nullOr(int(60, 7 * DAY)), null) }), ({ id: key, person, at, hold }) => {
        const incident = unresolved(key);
        Object.assign(incident, { state: 'acked', ackedBy: person, ackUntil: hold === null ? null : at + hold, firstAck: incident.firstAck ?? at });
        incident.waiting.clear();
      });
    },

    escalate(input) {
      return timed(take(input, { id, at: time }), ({ id: key, at }) => {
        const incident = unresolved(key);
        if (incident.next === null) throw new BoardError('STATE', 'no step left');
        release(incident);
        runStep(incident, at);
      });
    },

    resolve(input) {
      return timed(take(input, { id, at: time }), ({ id: key, at }) => {
        const incident = unresolved(key);
        Object.assign(incident, { state: 'resolved', ackUntil: null, next: null });
        incident.waiting.clear();
        for (const person of incident.pagedAt.keys()) {
          if (incident.urgency === 'low' && quietEnd(contactOf(person), at) !== null) continue;
          record({ at, id: key, kind: 'done', person, for: person, step: null, round: null });
        }
      });
    },

    tick: (input) => timed(take(input, { at: time }), () => {}),

    incident(input) {
      const incident = incidentOf(take(input, { id }).id);
      const { policy, urgency, state: now, openedAt, ackedBy, ackUntil, next, waiting, pagedAt } = incident;
      return {
        id: incident.id, policy, urgency, state: now, openedAt, ackedBy, ackUntil, next: now === 'open' ? { ...next } : null,
        waiting: sortBy(waiting, ([, one]) => one.at, ([person]) => person).map(([person, { at }]) => ({ person, at })), paged: [...pagedAt.keys()],
      };
    },

    log(input) {
      const wanted = take(input, { after: optional(int(0, Number.MAX_SAFE_INTEGER), 0), id: optional(id), person: optional(id) });
      return structuredClone(state.log.filter((entry) => entry.seq > wanted.after
        && (wanted.id ?? entry.id) === entry.id && (wanted.person ?? entry.person) === entry.person));
    },

    upcoming(input) {
      take(input);
      const due = nextDue();
      return due && { at: due.at, id: due.id };
    },

    response(input) {
      const { policy } = take(input, { policy: id });
      if (!state.policies.has(policy)) throw new BoardError('NOT_FOUND', `no policy ${policy}`);
      const opened = [...state.incidents.values()].filter((incident) => incident.policy === policy);
      const waits = opened.filter(({ firstAck }) => firstAck !== null).map(({ firstAck, openedAt }) => firstAck - openedAt);
      const total = waits.reduce((sum, one) => sum + one, 0);
      return {
        opened: opened.length, unresolved: opened.filter((incident) => incident.state !== 'resolved').length, acked: waits.length,
        average: waits.length ? Math.floor((2 * total + waits.length) / (2 * waits.length)) : null, slowest: waits.length ? Math.max(...waits) : null,
      };
    },
  };
}
