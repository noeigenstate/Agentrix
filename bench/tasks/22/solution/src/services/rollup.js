// Readings of many series, answered in buckets of a few fixed sizes. Coarser buckets are kept longer than fine ones.
import { BoardError } from '../errors.js';
import { id, int, invalid, list, object, oneOf, optional, take, time } from '../input.js';
import { sortBy } from '../sort.js';

const DAY = 86_400, MAX_VALUE = 1_000_000_000, MAX_SLOTS = 10_000;
const LEVEL = object({ size: int(1, DAY), keep: int(1, 4000 * DAY) });
const POINT = object({ at: time, value: int(-MAX_VALUE, MAX_VALUE) });
const PERIOD = { series: id, from: time, to: time };
const FIELDS = ['sum', 'min', 'max', 'first', 'last', 'rise', 'count'];

const total = (numbers) => numbers.reduce((sum, one) => sum + one, 0);

// above / below to the nearest whole number, a half away from zero.
function nearest(above, below) {
  const size = above < 0n ? -above : above, whole = (2n * size + below) / (2n * below);
  return Number(above < 0n ? -whole : whole);
}

function takePeriod(input, fields) {
  const args = take(input, fields);
  if (args.from >= args.to) invalid('the period is empty');
  return args;
}

export function createRollup(options) {
  const { late, levels } = take(options, { late: int(0, DAY), levels: list(LEVEL, 1, 4) });
  levels.forEach(({ size, keep }, index) => {
    const finer = levels[index - 1];
    if (finer && (size <= finer.size || size % finer.size !== 0 || keep < finer.keep)) invalid('each level must be a multiple of the one before and kept as long');
  });
  if (late > levels[0].keep) invalid('late is longer than the first level is kept');
  const all = new Map();
  const sizeOfLevel = (value) => (levels.some(({ size }) => size === value) ? value : invalid('no level of this size'));

  function seriesOf(key) {
    const series = all.get(key);
    if (!series) throw new BoardError('NOT_FOUND', `no series ${key}`);
    return series;
  }

  // Every point in time order with its rise: a counter that went down has started again from zero.
  function risen({ kind, points }) {
    const sorted = sortBy(points, ([at]) => at);
    return sorted.map(([at, value], index) => {
      const before = index === 0 ? value : sorted[index - 1][1];
      return { at, value, rise: kind === 'gauge' ? null : value >= before ? value - before : value };
    });
  }

  function summarize(points, kind) {
    const values = points.map(({ value }) => value), isCounter = kind === 'counter';
    if (points.length === 0) return { count: 0, sum: 0, min: null, max: null, first: null, last: null, rise: isCounter ? 0 : null };
    return {
      count: points.length, sum: total(values), min: Math.min(...values), max: Math.max(...values), first: values[0], last: values.at(-1),
      rise: isCounter ? total(points.map(({ rise }) => rise)) : null,
    };
  }

  const isKept = (series, { size, keep }, start) => series.newest === null || start + size > series.newest - keep;
  const startOf = (at, size) => at - (at % size);
  const levelOf = (size) => levels.find((level) => level.size === size);

  // The finest level that still has the bucket around `from`, or the coarsest one.
  const levelFor = (series, from) => levels.find((level) => isKept(series, level, startOf(from, level.size))) ?? levels.at(-1);

  function slots(from, to, size) {
    const first = startOf(from, size), count = Math.ceil((to - first) / size);
    if (count > MAX_SLOTS) throw new BoardError('LIMIT', 'too many buckets');
    return Array.from({ length: count }, (_, index) => first + index * size);
  }

  // The kept buckets that touch [from, to), empty ones too.
  function buckets(series, level, from, to) {
    const { size } = level, starts = slots(from, to, size), filled = new Map();
    for (const point of risen(series)) {
      const start = startOf(point.at, size);
      if (!filled.has(start)) filled.set(start, []);
      filled.get(start).push(point);
    }
    return starts.filter((start) => isKept(series, level, start))
      .map((start) => ({ start, end: start + size, ...summarize(filled.get(start) ?? [], series.kind) }));
  }

  function held(series, bucket) {
    if (bucket.count > 0) return bucket;
    const last = sortBy(series.points, ([at]) => -at).find(([at]) => at < bucket.start)?.[1] ?? null;
    return { ...bucket, min: last, max: last, first: last, last };
  }

  // One or many points; a bad value refuses them all, a late one is only left out.
  function add(series, points) {
    if (series.kind === 'counter' && points.some(({ value }) => value < 0)) throw new BoardError('CONFLICT', 'a counter is never negative');
    const result = { added: 0, replaced: 0, late: 0 };
    for (const { at, value } of points) {
      if (series.newest !== null && at < series.newest - late) {
        result.late += 1;
        continue;
      }
      result[series.points.has(at) ? 'replaced' : 'added'] += 1;
      series.points.set(at, value);
      series.newest = Math.max(series.newest ?? 0, at);
    }
    return result;
  }

  function chosen(input, more = {}) {
    const args = takePeriod(input, { ...PERIOD, size: optional(sizeOfLevel), ...more }), series = seriesOf(args.series);
    const level = args.size === undefined ? levelFor(series, args.from) : levelOf(args.size);
    return { ...args, series, level, found: buckets(series, level, args.from, args.to) };
  }

  return {
    addSeries(input) {
      const { id: key, kind } = take(input, { id, kind: oneOf('gauge', 'counter') });
      if (all.has(key)) throw new BoardError('EXISTS');
      all.set(key, { kind, points: new Map(), newest: null });
      return {};
    },

    removeSeries(input) {
      const key = take(input, { id }).id;
      seriesOf(key);
      all.delete(key);
      return {};
    },

    add(input) {
      const { series, points } = take(input, { series: id, points: list(POINT, 1, 1000) });
      return add(seriesOf(series), points);
    },

    series(input) {
      take(input);
      return sortBy(all, ([key]) => key).map(([key, { kind, points, newest }]) => ({ id: key, kind, points: points.size, newest }));
    },

    query(input) {
      const { series, level, found, fill } = chosen(input, { fill: optional(oneOf('none', 'zero', 'hold'), 'none') });
      if (fill === 'none') return { size: level.size, buckets: found.filter(({ count }) => count > 0) };
      return { size: level.size, buckets: fill === 'zero' ? found : found.map((bucket) => held(series, bucket)) };
    },

    stats(input) {
      const { series, level, found } = chosen(input), full = found.filter(({ count }) => count > 0), isCounter = series.kind === 'counter';
      const count = total(full.map((one) => one.count)), sum = total(full.map((one) => one.sum)), rise = total(full.map((one) => one.rise ?? 0));
      const seconds = found.length * level.size;
      return {
        size: level.size, count, sum, min: count ? Math.min(...full.map((one) => one.min)) : null, max: count ? Math.max(...full.map((one) => one.max)) : null,
        average: count ? nearest(BigInt(sum) * 1000n, BigInt(count)) : null, rise: isCounter ? rise : null,
        hourly: isCounter && seconds > 0 ? nearest(BigInt(rise) * 3_600_000n, BigInt(seconds)) : null,
      };
    },

    percentile(input) {
      const { found, of, per } = chosen(input, { of: oneOf('min', 'max', 'last'), per: int(0, 100) });
      const values = sortBy(found.filter(({ count }) => count > 0).map((bucket) => bucket[of]), (value) => value);
      return { buckets: values.length, value: values.length ? values[Math.max(1, Math.ceil((values.length * per) / 100)) - 1] : null };
    },

    align(input) {
      const { series: keys, from, to, size, of, how } = takePeriod(input, {
        series: list(id, 1, 10, (one) => one), from: time, to: time, size: sizeOfLevel, of: oneOf(...FIELDS), how: oneOf('sum', 'min', 'max'),
      });
      const join = { sum: total, min: (values) => Math.min(...values), max: (values) => Math.max(...values) }[how];
      const columns = keys.map((key) => [key, seriesOf(key)]);
      if (of === 'rise' && columns.some(([, { kind }]) => kind === 'gauge')) throw new BoardError('CONFLICT', 'a gauge has no rise');
      const tables = columns.map(([key, series]) => [key, new Map(buckets(series, levelOf(size), from, to).map((bucket) => [bucket.start, bucket]))]);
      return slots(from, to, size).map((start) => {
        const has = ([, table]) => (table.get(start)?.count ?? 0) > 0, present = tables.filter(has);
        return {
          start, value: present.length ? join(present.map(([, table]) => table.get(start)[of])) : null,
          missing: sortBy(tables.filter((table) => !has(table)).map(([key]) => key), (key) => key),
        };
      });
    },

    peaks(input) {
      const { found, least } = chosen(input, { least: int(-MAX_VALUE, MAX_VALUE) }), runs = [];
      for (const { start, end, count, max } of found) {
        if (count === 0 || max < least) continue;
        const last = runs.at(-1);
        if (last?.end === start) Object.assign(last, { end, max: Math.max(last.max, max), buckets: last.buckets + 1 });
        else runs.push({ start, end, max, buckets: 1 });
      }
      return runs;
    },
  };
}
