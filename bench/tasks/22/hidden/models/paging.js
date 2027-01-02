import { clocked, guarded, refuse, roundDivide, sorted, total } from './shared.js';

const DAY = 86_400;

export function createPaging() {
  const s = { clock: 0, policies: new Map(), contacts: new Map(), incidents: new Map(), log: [] };
  const find = (id) => s.incidents.get(id) ?? refuse('NOT_FOUND');
  const inQuiet = (person, at) => {
    const quiet = s.contacts.get(person)?.quiet ?? null, second = at % DAY;
    if (quiet === null) return false;
    return quiet.from < quiet.to ? second >= quiet.from && second < quiet.to : second >= quiet.from || second < quiet.to;
  };
  const endOfQuiet = (person, at) => at + ((s.contacts.get(person).quiet.to - (at % DAY) + DAY) % DAY);
  const note = (incident, at, kind, person, whom, step, round) => s.log.push({ seq: s.log.length + 1, at, id: incident.id, kind, person, for: whom, step, round });

  function page(incident, at, person, whom, { step, round }) {
    if (s.log.some((one) => one.id === incident.id && one.at === at && one.kind === 'page' && one.person === person)) return;
    note(incident, at, 'page', person, whom, step, round);
  }
  const paged = ({ id }) => [...new Set(s.log.filter((one) => one.id === id && one.kind === 'page').map(({ person }) => person))];

  function doStep(incident, at) {
    const { steps, rounds, next, urgency, waiting } = incident, { step, round } = next;
    for (const person of steps[step - 1].people) {
      const standIn = s.contacts.get(person)?.standIn ?? null;
      if (urgency === 'high' || !inQuiet(person, at)) page(incident, at, person, person, next);
      else if (standIn !== null && !inQuiet(standIn, at)) page(incident, at, standIn, person, next);
      else if (!waiting.has(person)) waiting.set(person, { at: endOfQuiet(person, at), step, round });
    }
    const following = step < steps.length ? { step: step + 1, round } : { step: 1, round: round + 1 };
    if (following.round > rounds) Object.assign(incident, { state: 'spent', next: null });
    else Object.assign(incident, { state: 'open', next: { at: at + steps[following.step - 1].wait, ...following } });
  }

  function dueOf({ id, state, next, waiting, ackUntil }) {
    const late = [...waiting].map(([person, { at }]) => ({ at, id, rank: 0, person }));
    if (state === 'open') late.push({ at: next.at, id, rank: 1, person: '' });
    if (state === 'acked' && ackUntil !== null) late.push({ at: ackUntil, id, rank: 2, person: '' });
    return late;
  }
  const due = () => sorted([...s.incidents.values()].flatMap(dueOf), ({ at, id, rank, person }) => [at, id, rank, person])[0] ?? null;
  const timed = clocked(s, due, ({ at, id, rank, person }) => {
    const incident = s.incidents.get(id);
    if (rank === 0) {
      const late = incident.waiting.get(person);
      incident.waiting.delete(person);
      page(incident, at, person, person, late);
      return;
    }
    if (rank === 2) Object.assign(incident, { ackedBy: null, ackUntil: null, next: { at, step: 1, round: 1 } });
    doStep(incident, at);
  });
  const call = (work) => (input) => {
    const before = s.log.length;
    return timed((given) => {
      work(given);
      return () => ({ pages: s.log.slice(before) });
    })(input);
  };
  const going = (id) => (find(id).state === 'resolved' ? refuse('STATE') : find(id));
  const people = (waiting) => sorted([...waiting].map(([person, { at }]) => ({ person, at })), ({ at, person }) => [at, person]);

  return guarded(s, {
    setPolicy({ id, steps, rounds = 1 }) {
      s.policies.set(id, { steps, rounds });
      return {};
    },
    setContact({ person, quiet = null, standIn = null }) {
      s.contacts.set(person, { quiet, standIn });
      return {};
    },
    open: call(({ id, policy, urgency, at }) => {
      if (s.incidents.has(id)) refuse('EXISTS');
      const { steps, rounds } = structuredClone(s.policies.get(policy) ?? refuse('NOT_FOUND'));
      s.incidents.set(id, {
        id, policy, urgency, steps, rounds, state: 'open', openedAt: at, ackedBy: null, ackUntil: null, firstAck: null,
        next: { at: at + steps[0].wait, step: 1, round: 1 }, waiting: new Map(),
      });
    }),
    // While acked, next stays what it was: the step to go on with, or null.
    ack: call(({ id, person, at, hold = null }) => {
      const incident = going(id);
      incident.waiting.clear();
      Object.assign(incident, { state: 'acked', ackedBy: person, ackUntil: hold === null ? null : at + hold, firstAck: incident.firstAck ?? at });
    }),
    escalate: call(({ id, at }) => {
      const incident = going(id);
      if (incident.next === null) refuse('STATE');
      Object.assign(incident, { ackedBy: null, ackUntil: null });
      doStep(incident, at);
    }),
    resolve: call(({ id, at }) => {
      const incident = going(id);
      for (const person of paged(incident)) {
        if (incident.urgency === 'high' || !inQuiet(person, at)) note(incident, at, 'done', person, person, null, null);
      }
      incident.waiting.clear();
      Object.assign(incident, { state: 'resolved', next: null, ackUntil: null });
    }),
    tick: call(() => {}),
    incident({ id }) {
      const incident = find(id), { policy, urgency, state, openedAt, ackedBy, ackUntil, next, waiting } = incident;
      return { id, policy, urgency, state, openedAt, ackedBy, ackUntil, next: state === 'open' ? next : null, waiting: people(waiting), paged: paged(incident) };
    },
    log: ({ after = 0, id, person }) => s.log
      .filter((one) => one.seq > after && (id === undefined || one.id === id) && (person === undefined || one.person === person)),
    upcoming() {
      const next = due();
      return next && { at: next.at, id: next.id };
    },
    response({ policy }) {
      if (!s.policies.has(policy)) refuse('NOT_FOUND');
      const mine = [...s.incidents.values()].filter((one) => one.policy === policy);
      const taken = mine.filter(({ firstAck }) => firstAck !== null).map(({ firstAck, openedAt }) => firstAck - openedAt);
      return {
        opened: mine.length, unresolved: mine.filter(({ state }) => state !== 'resolved').length, acked: taken.length,
        average: taken.length ? Number(roundDivide(BigInt(total(taken)), BigInt(taken.length))) : null,
        slowest: taken.length ? Math.max(...taken) : null,
      };
    },
  });
}
