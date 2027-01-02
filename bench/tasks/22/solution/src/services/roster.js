// Who is on duty: overrides first, then the rotations from the highest level down. Nothing is stored per day; every answer is
// worked out from the moments at which the duty can change.
import { BoardError } from '../errors.js';
import { MAX_TIME, id, int, invalid, list, nullOr, object, optional, take, time } from '../input.js';
import { sortBy } from '../sort.js';

const DAY = 86_400, LONGEST = 400 * DAY;
const MORNING = 6 * 3600, EVENING = 22 * 3600;

const second = object({ from: int(0, DAY - 1), to: int(0, DAY - 1) });
const ROTATION = {
  id, level: int(1, 9), start: time, end: optional(nullOr(time), null), turn: int(3600, 28 * DAY),
  people: list(id, 1, 20), hours: optional(nullOr(second), null),
};
const PERIOD = { from: time, to: time };

const covers = ({ start, end }, at) => start <= at && (end === null || at < end);
const within = ({ from, to }, moment) => (from < to ? from <= moment && moment < to : moment >= from || moment < to);
const isWeekend = (at) => [0, 6].includes((Math.floor(at / DAY) + 4) % 7);

function takePeriod(input, more = {}) {
  const args = take(input, { ...PERIOD, ...more });
  if (args.from >= args.to || args.to - args.from > LONGEST) invalid('the period is empty or too long');
  return args;
}

function takeTurnOff(input) {
  const args = take(input, { person: id, start: time, end: time });
  if (args.start >= args.end) invalid('the period is empty');
  return args;
}

// Every `every` seconds counted from `anchor`, strictly between `from` and `to`.
function* beats(anchor, every, from, to) {
  for (let at = anchor + Math.max(0, Math.floor((from - anchor) / every) + 1) * every; at < to; at += every) yield at;
}

// Neighbours for which `same` holds become one piece.
function join(pieces, same) {
  const joined = [];
  for (const piece of pieces) {
    const last = joined.at(-1);
    if (last && last.end === piece.start && same(last, piece)) last.end = piece.end;
    else joined.push({ ...piece });
  }
  return joined;
}

export function createRoster(options) {
  take(options);
  const rotations = new Map(), aways = new Map(), overrides = new Map();
  let lastAway = 0, lastOverride = 0;

  const isAway = (person, at) => [...aways.values()].some((away) => away.person === person && covers(away, at));
  const ranked = () => sortBy(rotations.values(), (one) => -one.level, (one) => one.id);

  function personOf({ start, turn, people }, at) {
    const first = Math.floor((at - start) / turn) % people.length;
    return [...people.slice(first), ...people.slice(0, first)].find((person) => !isAway(person, at));
  }

  function dutyAt(at, order) {
    const override = [...overrides.values()].findLast((one) => covers(one, at));
    if (override) return { person: override.person, source: override.id };
    for (const rotation of order) {
      if (!covers(rotation, at) || (rotation.hours && !within(rotation.hours, at % DAY))) continue;
      const person = personOf(rotation, at);
      if (person !== undefined) return { person, source: rotation.id };
    }
    return { person: null, source: null };
  }

  // The moments in [from, to) at which the duty can change.
  function cuts(from, to) {
    const found = new Set([from]);
    const add = (at) => { if (at !== null && at > from && at < to) found.add(at); };
    for (const { start, end } of [...rotations.values(), ...aways.values(), ...overrides.values()]) [start, end].forEach(add);
    for (const { start, turn, hours } of rotations.values()) {
      for (const at of beats(start, turn, from, to)) add(at);
      for (const edge of hours ? [hours.from, hours.to] : []) for (const at of beats(edge, DAY, from, to)) add(at);
    }
    return sortBy(found, (at) => at);
  }

  function segments(from, to) {
    const moments = cuts(from, to), order = ranked();
    const pieces = moments.map((start, index) => ({ start, end: moments[index + 1] ?? to, ...dutyAt(start, order) }));
    return join(pieces, (a, b) => a.person === b.person && a.source === b.source);
  }

  // Time on duty without a break, whatever put the person there; nobody is a person called null here.
  const stretches = (from, to) => join(segments(from, to).map(({ start, end, person }) => ({ start, end, person })), (a, b) => a.person === b.person);

  function addOverride(person, start, end) {
    lastOverride += 1;
    const entry = { id: `O${lastOverride}`, person, start, end };
    overrides.set(entry.id, entry);
    return entry.id;
  }

  // Gives every segment of the people in `to` to the person named there.
  function giveAway(from, until, to) {
    const taken = segments(from, until).filter(({ person }) => to.has(person));
    if (new Set(taken.map(({ person }) => person)).size < to.size) throw new BoardError('STATE', 'nothing to hand over');
    return { overrides: taken.map(({ person, start, end }) => addOverride(to.get(person), start, end)) };
  }

  function remove(kind, input, name = id) {
    const key = take(input, { id: name }).id;
    if (!kind.delete(key)) throw new BoardError('NOT_FOUND');
    return {};
  }

  // Seconds of a stretch at night and at the weekend, counted from one 06:00, 22:00 or midnight to the next.
  function special({ start, end }) {
    let night = 0, weekend = 0;
    for (let at = start; at < end;) {
      const day = at - (at % DAY), next = Math.min(end, [MORNING, EVENING, DAY].map((edge) => day + edge).find((edge) => edge > at));
      if (at % DAY < MORNING || at % DAY >= EVENING) night += next - at;
      if (isWeekend(at)) weekend += next - at;
      at = next;
    }
    return { night, weekend };
  }

  return {
    setRotation(input) {
      const rotation = take(input, ROTATION);
      if (rotation.end !== null && rotation.end <= rotation.start) invalid('the rotation ends before it starts');
      if (rotation.hours && rotation.hours.from === rotation.hours.to) invalid('the hours are empty');
      rotations.set(rotation.id, rotation);
      return {};
    },
    removeRotation: (input) => remove(rotations, input),

    addAway(input) {
      const away = takeTurnOff(input);
      lastAway += 1;
      aways.set(`A${lastAway}`, { id: `A${lastAway}`, ...away });
      return { id: `A${lastAway}` };
    },
    removeAway: (input) => remove(aways, input, numbered('A')),

    addOverride(input) {
      const { person, start, end } = takeTurnOff(input);
      return { id: addOverride(person, start, end) };
    },
    removeOverride: (input) => remove(overrides, input, numbered('O')),

    cover(input) {
      const { person, by, from, to } = takePeriod(input, { person: id, by: id });
      if (person === by) invalid('nobody covers for themselves');
      return giveAway(from, to, new Map([[person, by]]));
    },
    trade(input) {
      const { first, second: other, from, to } = takePeriod(input, { first: id, second: id });
      if (first === other) invalid('nobody trades with themselves');
      return giveAway(from, to, new Map([[first, other], [other, first]]));
    },

    duty: (input) => dutyAt(take(input, { at: time }).at, ranked()),
    schedule(input) {
      const { from, to } = takePeriod(input);
      return segments(from, to);
    },
    gaps(input) {
      const { from, to, least } = takePeriod(input, { least: optional(int(1, LONGEST), 1) });
      return stretches(from, to).filter(({ person, start, end }) => person === null && end - start >= least).map(({ start, end }) => ({ start, end }));
    },
    handovers(input) {
      const { from, to } = takePeriod(input), all = stretches(from, to);
      return all.slice(1).map(({ start, person }, index) => ({ at: start, from: all[index].person, to: person }));
    },

    load(input) {
      const { from, to } = takePeriod(input), totals = new Map();
      for (const stretch of stretches(from, to)) {
        if (stretch.person === null) continue;
        const total = totals.get(stretch.person) ?? { person: stretch.person, seconds: 0, night: 0, weekend: 0, stretches: 0, longest: 0 };
        const length = stretch.end - stretch.start, { night, weekend } = special(stretch);
        totals.set(stretch.person, {
          person: stretch.person, seconds: total.seconds + length, night: total.night + night, weekend: total.weekend + weekend,
          stretches: total.stretches + 1, longest: Math.max(total.longest, length),
        });
      }
      return sortBy(totals.values(), (one) => -one.seconds, (one) => one.person);
    },

    tight(input) {
      const { from, to, rest } = takePeriod(input, { rest: int(1, 7 * DAY) }), left = new Map(), found = [];
      for (const { person, start, end } of stretches(from, to)) {
        if (person === null) continue;
        if (left.has(person) && start - left.get(person) < rest) found.push({ person, off: left.get(person), on: start, rest: start - left.get(person) });
        left.set(person, end);
      }
      return found;
    },

    next(input) {
      const { person, at } = take(input, { person: id, at: time }), to = Math.min(at + LONGEST, MAX_TIME);
      if (at === to) return null;
      const found = stretches(at, to).find((stretch) => stretch.person === person);
      return found ? { start: found.start, end: found.end } : null;
    },

    entries(input) {
      take(input);
      return structuredClone({ rotations: ranked(), aways: [...aways.values()], overrides: [...overrides.values()] });
    },
  };
}

// Numbers given by the roster look like A1 and O12; anything else is no such number.
function numbered(letter) {
  return (value) => (typeof value === 'string' && new RegExp(`^${letter}[1-9]\\d*$`).test(value) ? value : invalid(`expected ${letter} and a number`));
}
