import { floorDivide, guarded, numberOf, pieces, refuse, sorted, total } from './shared.js';

const DAY = 86_400, FULL = 100_000, COUNTED = ['good', 'slow', 'down'];
const covers = ({ start, end }, at) => start <= at && (end === null || at < end);
const lengthOf = ({ start, end }) => end - start;
const big = (number) => BigInt(number);
// Shares of 100000, rounded down; bad and counted in hundredths of a second.
const share = (counted, bad) => (counted ? Number(floorDivide((big(counted) * 100n - big(bad)) * 100_000n, big(counted) * 100n)) : null);

export function createUptime() {
  const s = { services: new Map(), outages: new Map(), pauses: new Map(), last: { O: 0, P: 0 } };
  const find = (id) => s.services.get(id) ?? refuse('NOT_FOUND');
  const add = (letter, place, one) => {
    const id = `${letter}${s.last[letter] += 1}`;
    place.set(id, { ...one, id });
    return { id };
  };
  const drop = (place) => ({ id }) => (place().delete(id) ? {} : refuse('NOT_FOUND'));
  const outagesOf = (service) => sorted([...s.outages.values()].filter((one) => one.service === service), ({ id }) => numberOf(id));
  const badOf = (service, { down, slow }) => down * 100 + slow * find(service).slowWeight;

  function kindOf(service, at) {
    if (at < find(service).since) return 'before';
    const paused = (kind) => [...s.pauses.values()].some((one) => one.kind === kind && covers(one, at) && (one.services === null || one.services.includes(service)));
    const broken = (level) => outagesOf(service).some((one) => one.level === level && covers(one, at));
    return ['planned', 'blind'].find(paused) ?? ['down', 'slow'].find(broken) ?? 'good';
  }
  const moments = () => [
    ...[...s.services.values()].map(({ since }) => since),
    ...[...s.outages.values(), ...s.pauses.values()].flatMap(({ start, end }) => (end === null ? [start] : [start, end])),
  ];
  const parts = (from, to, ask) => (from < to ? pieces(from, to, moments(), (at) => ({ kind: ask(at) })) : []);
  const secondsIn = (list, ...kinds) => total(list.filter(({ kind }) => kinds.includes(kind)).map(lengthOf));
  function secondsOf(service, from, to) {
    const list = parts(from, to, (at) => kindOf(service, at));
    const names = ['before', 'planned', 'blind', 'down', 'slow', 'good'];
    return { list, ...Object.fromEntries(names.map((name) => [name, secondsIn(list, name)])), counted: secondsIn(list, ...COUNTED) };
  }
  const allowedOf = (service, counted) => Number((big(counted) * big(FULL - find(service).target)) / 100_000n);

  function figure({ service, from, to }) {
    const { list, ...seconds } = secondsOf(service, from, to), bad = badOf(service, seconds), runs = [0];
    for (const part of list) {
      if (part.kind === 'good') runs.push(0);
      else if (part.kind === 'down' || part.kind === 'slow') runs.push(runs.pop() + lengthOf(part));
    }
    const allowed = allowedOf(service, seconds.counted), spent = Math.ceil(bad / 100);
    return {
      ...seconds, availability: share(seconds.counted, bad), allowed, spent, left: allowed - spent,
      outages: runs.filter((length) => length > 0).length, longest: Math.max(...runs),
    };
  }
  function speed(service, from, to) {
    const seconds = secondsOf(find(service).id, Math.max(0, from), to);
    if (!seconds.counted) return null;
    return Number((big(badOf(service, seconds)) * 100_000n) / (big(seconds.counted) * big(FULL - find(service).target)));
  }

  return guarded(s, {
    addService({ id, since, target, slowWeight = 0 }) {
      if (s.services.has(id)) refuse('EXISTS');
      s.services.set(id, { id, since, target, slowWeight });
      return {};
    },
    addOutage: ({ service, start, end = null, level }) => add('O', s.outages, { service: find(service).id, start, end, level }),
    endOutage({ id, end }) {
      const outage = s.outages.get(id) ?? refuse('NOT_FOUND');
      if (outage.end !== null) refuse('STATE');
      if (end <= outage.start) refuse('CONFLICT');
      outage.end = end;
      return {};
    },
    dropOutage: drop(() => s.outages),
    addPause(pause) {
      pause.services?.forEach(find);
      return add('P', s.pauses, pause);
    },
    dropPause: drop(() => s.pauses),
    outages: ({ service, ongoing }) => outagesOf(find(service).id).filter(({ end }) => ongoing === undefined || ongoing === (end === null))
      .map(({ id, start, end, level }) => ({ id, start, end, level })),
    figure,
    days({ service, first, count, offset = 0 }) {
      const zero = Date.parse(`${first}T00:00:00Z`) / 1000;
      return Array.from({ length: count }, (_, index) => {
        const start = zero + index * DAY - offset * 60, { counted, down, slow } = secondsOf(service, Math.max(0, start), start + DAY);
        const day = new Date((zero + index * DAY) * 1000).toISOString().slice(0, 10);
        return { day, counted, down, slow, availability: share(counted, badOf(service, { down, slow })) };
      });
    },
    together({ services, need, from, to }) {
      services.forEach(find);
      const list = parts(from, to, (at) => {
        const kinds = services.map((id) => kindOf(id, at)).filter((kind) => COUNTED.includes(kind));
        if (kinds.length < need) return 'uncounted';
        if (kinds.filter((kind) => kind === 'good').length >= need) return 'good';
        return kinds.filter((kind) => kind !== 'down').length >= need ? 'slow' : 'down';
      });
      const [down, slow, good, uncounted] = ['down', 'slow', 'good', 'uncounted'].map((kind) => secondsIn(list, kind));
      const counted = down + slow + good;
      return { down, slow, good, uncounted, counted, availability: share(counted, down * 100) };
    },
    burn({ service, at, long, short, rate }) {
      const speeds = [long, short].map((length) => speed(service, at - length, at));
      return { long: speeds[0], short: speeds[1], alarm: speeds.every((one) => one !== null && one >= rate) };
    },
    exhausted({ service, from, to }) {
      const { list, counted } = secondsOf(service, from, to), most = allowedOf(service, counted) * 100;
      let bad = 0;
      for (const { kind, start, end } of list) {
        const each = badOf(service, { down: Number(kind === 'down'), slow: Number(kind === 'slow') });
        if (bad + each * (end - start) > most) return { at: start + Math.floor((most - bad) / each) + 1 };
        bad += each * (end - start);
      }
      return { at: null };
    },
    worst({ from, to, limit = 10 }) {
      const rows = [...s.services.values()].map(({ id, target }) => ({ service: id, availability: figure({ service: id, from, to }).availability, target }));
      return sorted(rows.filter(({ availability }) => availability !== null), (one) => [one.availability - one.target, one.service])
        .slice(0, limit).map((one) => ({ ...one, kept: one.availability >= one.target }));
    },
  });
}
