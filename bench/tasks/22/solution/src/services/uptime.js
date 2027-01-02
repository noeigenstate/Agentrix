// How much of a period a service was there, next to what was promised. Exact: bad time is counted in hundredths of a second.
import { BoardError } from '../errors.js';
import { flag, id, int, invalid, list, nullOr, oneOf, optional, take, time } from '../input.js';
import { sortBy } from '../sort.js';

const DAY = 86_400, FULL = 100_000;
const unique = (one) => one;
const PERIOD = { from: time, to: time };

const numbered = (letter) => (value) => (
  typeof value === 'string' && new RegExp(`^${letter}[1-9]\\d*$`).test(value) ? value : invalid(`expected ${letter} and a number`));

function day(value) {
  const good = typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) && value >= '1970-01-01' && value < '2100-01-01';
  const at = good ? Date.parse(`${value}T00:00:00Z`) : NaN;
  return Number.isNaN(at) || dayText(at / 1000) !== value ? invalid('expected a day') : value;
}
const dayText = (at) => new Date(at * 1000).toISOString().slice(0, 10);

const covers = ({ start, end }, at) => start <= at && (end === null || at < end);
const isEmpty = ({ start, end }) => end !== null && end <= start;

function takePeriod(input, more = {}) {
  const args = take(input, { ...more, ...PERIOD });
  if (args.from >= args.to) invalid('the period is empty');
  return args;
}

// Parts of 100000 that were good, rounded down, so that one bad second never shows as 100%.
function shareOf(counted, bad) {
  if (counted === 0) return null;
  const all = BigInt(counted) * 100n;
  return Number(((all - BigInt(bad)) * BigInt(FULL)) / all);
}

export function createUptime(options) {
  take(options);
  const services = new Map(), outages = new Map(), pauses = new Map();
  let lastOutage = 0, lastPause = 0;

  function serviceOf(key) {
    const service = services.get(key);
    if (!service) throw new BoardError('NOT_FOUND', `no service ${key}`);
    return service;
  }

  function outageOf(key) {
    const outage = outages.get(key);
    if (!outage) throw new BoardError('NOT_FOUND', `no outage ${key}`);
    return outage;
  }

  const pausesOf = (key) => [...pauses.values()].filter((pause) => pause.services === null || pause.services.includes(key));
  const outagesOf = (key) => [...outages.values()].filter((outage) => outage.service === key);

  // What one second of a service is: before, planned, blind, down, slow or good, the first that holds.
  function kindAt(service, at, its) {
    if (at < service.since) return 'before';
    const kinds = new Set([...its.pauses, ...its.outages].filter((one) => covers(one, at)).map((one) => one.kind));
    return ['planned', 'blind', 'down', 'slow'].find((kind) => kinds.has(kind)) ?? 'good';
  }

  // [from, to) cut wherever any of the services may change, each piece with the kind of every service.
  function pieces(keys, from, to) {
    const its = keys.map((key) => ({ service: serviceOf(key), pauses: pausesOf(key), outages: outagesOf(key) }));
    const edges = its.flatMap((one) => [one.service.since, ...[...one.pauses, ...one.outages].flatMap(({ start, end }) => [start, end])]);
    const cuts = sortBy(new Set([from, ...edges.filter((at) => at !== null && at > from && at < to)]), (at) => at);
    return cuts.map((start, index) => {
      const length = (cuts[index + 1] ?? to) - start;
      return { start, length, kinds: its.map((one) => kindAt(one.service, start, one)) };
    });
  }

  const weightOf = ({ slowWeight }, kind) => ({ down: 100, slow: slowWeight }[kind] ?? 0);

  function tally(key, from, to) {
    const service = serviceOf(key), sums = { before: 0, planned: 0, blind: 0, down: 0, slow: 0, good: 0 }, runs = [];
    let isOpen = false;
    for (const { length, kinds: [kind] } of pieces([key], from, to)) {
      sums[kind] += length;
      if (kind === 'good') isOpen = false;
      if (kind !== 'down' && kind !== 'slow') continue;
      if (isOpen) runs[runs.length - 1] += length;
      else runs.push(length);
      isOpen = true;
    }
    const counted = sums.down + sums.slow + sums.good;
    return { service, sums, runs, counted, bad: sums.down * 100 + sums.slow * service.slowWeight };
  }

  const allowedOf = ({ target }, counted) => Math.floor((counted * (FULL - target)) / FULL);

  // Used share of the allowed bad time, in hundredths, rounded down: 100 spends exactly what was promised.
  function burnRate(key, from, to) {
    const { service, counted, bad } = tally(key, Math.max(0, from), to);
    if (counted === 0) return null;
    return Number((BigInt(bad) * BigInt(FULL)) / (BigInt(counted) * BigInt(FULL - service.target)));
  }

  function drop(kind, input, letter) {
    const key = take(input, { id: numbered(letter) }).id;
    if (!kind.delete(key)) throw new BoardError('NOT_FOUND');
    return {};
  }

  return {
    addService(input) {
      const service = take(input, { id, since: time, target: int(0, FULL - 1), slowWeight: optional(int(0, 100), 0) });
      if (services.has(service.id)) throw new BoardError('EXISTS');
      services.set(service.id, service);
      return {};
    },

    addOutage(input) {
      const { level, ...outage } = take(input, { service: id, start: time, end: optional(nullOr(time), null), level: oneOf('down', 'slow') });
      if (isEmpty(outage)) invalid('the outage is empty');
      serviceOf(outage.service);
      lastOutage += 1;
      outages.set(`O${lastOutage}`, { id: `O${lastOutage}`, ...outage, kind: level });
      return { id: `O${lastOutage}` };
    },

    endOutage(input) {
      const { id: key, end } = take(input, { id: numbered('O'), end: time }), outage = outageOf(key);
      if (outage.end !== null) throw new BoardError('STATE', 'already over');
      if (end <= outage.start) throw new BoardError('CONFLICT', 'ends before it starts');
      outage.end = end;
      return {};
    },
    dropOutage: (input) => drop(outages, input, 'O'),

    addPause(input) {
      const pause = take(input, { kind: oneOf('planned', 'blind'), services: nullOr(list(id, 1, 50, unique)), start: time, end: time });
      if (isEmpty(pause)) invalid('the pause is empty');
      pause.services?.forEach(serviceOf);
      lastPause += 1;
      pauses.set(`P${lastPause}`, { id: `P${lastPause}`, ...pause });
      return { id: `P${lastPause}` };
    },
    dropPause: (input) => drop(pauses, input, 'P'),

    outages(input) {
      const { service, ongoing } = take(input, { service: id, ongoing: optional(flag) });
      serviceOf(service);
      return outagesOf(service).filter(({ end }) => (ongoing ?? (end === null)) === (end === null))
        .map(({ id: key, start, end, kind }) => ({ id: key, start, end, level: kind }));
    },

    figure(input) {
      const { service: key, from, to } = takePeriod(input, { service: id });
      const { service, sums, runs, counted, bad } = tally(key, from, to), allowed = allowedOf(service, counted), spent = Math.ceil(bad / 100);
      return {
        ...sums, counted, availability: shareOf(counted, bad), allowed, spent, left: allowed - spent, outages: runs.length, longest: Math.max(0, ...runs),
      };
    },

    days(input) {
      const { service, first, count, offset } = take(input, { service: id, first: day, count: int(1, 366), offset: optional(int(-840, 840), 0) });
      serviceOf(service);
      const midnight = Date.parse(`${first}T00:00:00Z`) / 1000;
      return Array.from({ length: count }, (_, index) => {
        const start = midnight + index * DAY - offset * 60;
        const { sums: { down, slow }, counted, bad } = tally(service, Math.max(0, start), Math.max(0, start + DAY));
        return { day: dayText(midnight + index * DAY), counted, down, slow, availability: shareOf(counted, bad) };
      });
    },

    together(input) {
      const { services: keys, need, from, to } = takePeriod(input, { services: list(id, 1, 20, unique), need: int(1, 20) });
      if (need > keys.length) invalid('more needed than named');
      const sums = { down: 0, slow: 0, good: 0, uncounted: 0 };
      for (const { length, kinds } of pieces(keys, from, to)) {
        const counted = kinds.filter((kind) => ['down', 'slow', 'good'].includes(kind));
        const atLeast = (...wanted) => counted.filter((kind) => wanted.includes(kind)).length >= need;
        if (counted.length < need) sums.uncounted += length;
        else if (atLeast('good')) sums.good += length;
        else sums[atLeast('good', 'slow') ? 'slow' : 'down'] += length;
      }
      const counted = sums.down + sums.slow + sums.good;
      return { ...sums, counted, availability: shareOf(counted, sums.down * 100) };
    },

    burn(input) {
      const { service, at, long, short, rate } = take(input, { service: id, at: time, long: int(1, 90 * DAY), short: int(1, 90 * DAY), rate: int(1, 1_000_000) });
      if (short >= long) invalid('the short window is not shorter');
      const rates = { long: burnRate(service, at - long, at), short: burnRate(service, at - short, at) };
      return { ...rates, alarm: rates.long !== null && rates.short !== null && rates.long >= rate && rates.short >= rate };
    },

    exhausted(input) {
      const { service: key, from, to } = takePeriod(input, { service: id }), { service, counted } = tally(key, from, to);
      let rest = allowedOf(service, counted) * 100;
      for (const { start, length, kinds: [kind] } of pieces([key], from, to)) {
        const weight = weightOf(service, kind);
        if (weight * length > rest) return { at: start + Math.floor(rest / weight) + 1 };
        rest -= weight * length;
      }
      return { at: null };
    },

    worst(input) {
      const { limit, from, to } = takePeriod(input, { limit: optional(int(1, 100), 10) });
      const rows = [...services.values()].map(({ id: key, target }) => {
        const { counted, bad } = tally(key, from, to);
        return { service: key, availability: shareOf(counted, bad), target };
      });
      return sortBy(rows.filter((row) => row.availability !== null), (row) => row.availability - row.target, (row) => row.service)
        .slice(0, limit).map((row) => ({ ...row, kept: row.availability >= row.target }));
    },
  };
}
