import { guarded, joined, numberOf, pieces, refuse, sorted, total } from './shared.js';

const DAY = 86_400, WINDOW = 34_560_000, LAST = 4_102_444_800;
const covers = ({ start, end }, at) => start <= at && (end === null || at < end);
const inHours = (hours, second) => {
  if (hours === null) return true;
  const after = second >= hours.from, before = second < hours.to;
  return hours.from < hours.to ? after && before : after || before;
};
const multiples = (from, to, first, step) => {
  const found = [];
  for (let at = first + Math.max(0, Math.ceil((from - first) / step)) * step; at < to; at += step) found.push(at);
  return found;
};
// Seconds of [start, end) whose second of the day is before `limit`.
const early = (start, end, limit) => {
  const until = (at) => Math.floor(at / DAY) * limit + Math.min(at % DAY, limit);
  return until(end) - until(start);
};
const night = ({ start, end }) => early(start, end, 21_600) + (end - start) - early(start, end, 79_200);
const weekend = ({ start, end }) => total(pieces(start, end, multiples(start, end, 0, DAY), () => ({}))
  .filter((piece) => [6, 0].includes((Math.floor(piece.start / DAY) + 4) % 7)).map((piece) => piece.end - piece.start));

export function createRoster() {
  const s = { rotations: new Map(), aways: new Map(), overrides: new Map(), last: { A: 0, O: 0 } };
  const ranked = () => sorted(s.rotations.values(), ({ level, id }) => [-level, id]);
  const isAway = (person, at) => [...s.aways.values()].some((one) => one.person === person && covers(one, at));
  const add = (letter, place, one) => {
    const id = `${letter}${s.last[letter] += 1}`;
    place.set(id, { id, person: one.person, start: one.start, end: one.end });
    return id;
  };
  const drop = (place) => ({ id }) => (place().delete(id) ? {} : refuse('NOT_FOUND'));

  function duty(at) {
    const own = sorted([...s.overrides.values()].filter((one) => covers(one, at)), ({ id }) => -numberOf(id))[0];
    if (own) return { person: own.person, source: own.id };
    for (const { id, start, end, turn, people, hours } of ranked()) {
      if (!covers({ start, end }, at) || !inHours(hours, at % DAY)) continue;
      const shift = Math.floor((at - start) / turn);
      const person = people.map((_, step) => people[(shift + step) % people.length]).find((one) => !isAway(one, at));
      if (person !== undefined) return { person, source: id };
    }
    return { person: null, source: null };
  }

  function schedule({ from, to }) {
    const moments = [...s.aways.values(), ...s.overrides.values()].flatMap(({ start, end }) => [start, end]);
    for (const { start, end, turn, hours } of s.rotations.values()) {
      moments.push(start, ...(end === null ? [] : [end]), ...multiples(from, to, start, turn));
      if (hours) moments.push(...multiples(from, to, hours.from, DAY), ...multiples(from, to, hours.to, DAY));
    }
    return joined(pieces(from, to, moments, duty), ({ person, source }) => `${person} ${source}`);
  }
  const stretches = (range) => joined(schedule(range).map(({ start, end, person }) => ({ start, end, person })), ({ person }) => person);
  const of = (range, person) => stretches(range).filter((one) => one.person === person);

  function handOver(swap, range) {
    const parts = schedule(range).filter(({ person }) => Object.hasOwn(swap, person ?? '-'));
    if (Object.keys(swap).some((who) => !parts.some(({ person }) => person === who))) refuse('STATE');
    return { overrides: parts.map(({ start, end, person }) => add('O', s.overrides, { person: swap[person], start, end })) };
  }

  return guarded(s, {
    setRotation({ id, level, start, end = null, turn, people, hours = null }) {
      s.rotations.set(id, { id, level, start, end, turn, people, hours });
      return {};
    },
    removeRotation: drop(() => s.rotations),
    addAway: (one) => ({ id: add('A', s.aways, one) }),
    removeAway: drop(() => s.aways),
    addOverride: (one) => ({ id: add('O', s.overrides, one) }),
    removeOverride: drop(() => s.overrides),
    cover: ({ person, by, from, to }) => handOver({ [person]: by }, { from, to }),
    trade: ({ first, second, from, to }) => handOver({ [first]: second, [second]: first }, { from, to }),
    duty: ({ at }) => duty(at),
    schedule,
    gaps: ({ least = 1, ...range }) => of(range, null).filter(({ start, end }) => end - start >= least).map(({ start, end }) => ({ start, end })),
    handovers(range) {
      const all = stretches(range);
      return all.slice(1).map(({ start, person }, index) => ({ at: start, from: all[index].person, to: person }));
    },
    load(range) {
      const people = [...new Set(stretches(range).map(({ person }) => person))].filter((person) => person !== null);
      return sorted(people.map((person) => {
        const mine = of(range, person), lengths = mine.map(({ start, end }) => end - start);
        return {
          person, seconds: total(lengths), night: total(mine.map(night)), weekend: total(mine.map(weekend)),
          stretches: mine.length, longest: Math.max(...lengths),
        };
      }), ({ seconds, person }) => [-seconds, person]);
    },
    tight({ rest, ...range }) {
      const all = stretches(range);
      return all.flatMap(({ start, person }, index) => {
        const before = person === null ? undefined : all.slice(0, index).findLast((one) => one.person === person);
        return before && start - before.end < rest ? [{ person, off: before.end, on: start, rest: start - before.end }] : [];
      });
    },
    next({ person, at }) {
      const to = Math.min(at + WINDOW, LAST), first = at < to ? of({ from: at, to }, person)[0] : undefined;
      return first ? { start: first.start, end: first.end } : null;
    },
    entries: () => ({
      rotations: ranked(),
      aways: sorted(s.aways.values(), ({ id }) => numberOf(id)), overrides: sorted(s.overrides.values(), ({ id }) => numberOf(id)),
    }),
  });
}
