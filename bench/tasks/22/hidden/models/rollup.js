import { guarded, refuse, roundDivide, sorted, total } from './shared.js';

const MOST = 10_000;
const rounded = (top, bottom) => Number(roundDivide(BigInt(top), BigInt(bottom)));
const least = (values) => values.reduce((a, b) => Math.min(a, b));
const most = (values) => values.reduce((a, b) => Math.max(a, b));

export function createRollup({ late, levels }) {
  const s = { series: new Map() };
  const find = (id) => s.series.get(id) ?? refuse('NOT_FOUND');
  const inTime = ({ points }) => sorted([...points].map(([at, value]) => ({ at, value })), ({ at }) => at);
  const isOver = ({ newest }, size, end) => newest !== null && end <= newest - levels.find((level) => level.size === size).keep;
  const sizeFor = (one, from) => (levels.find(({ size }) => !isOver(one, size, (Math.floor(from / size) + 1) * size)) ?? levels.at(-1)).size;

  function starts(from, to, size) {
    const first = Math.floor(from / size), count = Math.ceil(to / size) - first;
    return count > MOST ? refuse('LIMIT') : Array.from({ length: count }, (_, index) => (first + index) * size);
  }
  function figures({ kind }, all, inside) {
    const values = inside.map(({ value }) => value), some = values.length > 0;
    const rises = inside.map(({ at, value }) => {
      const before = all.findLast((point) => point.at < at);
      return before === undefined ? 0 : value >= before.value ? value - before.value : value;
    });
    return {
      count: values.length, sum: total(values), min: some ? least(values) : null, max: some ? most(values) : null,
      first: some ? values[0] : null, last: some ? values.at(-1) : null, rise: kind === 'counter' ? total(rises) : null,
    };
  }
  function read({ series, from, to, size }) {
    const one = find(series), chosen = size ?? sizeFor(one, from), all = inTime(one);
    const buckets = starts(from, to, chosen).filter((start) => !isOver(one, chosen, start + chosen)).map((start) => {
      const end = start + chosen;
      return { start, end, ...figures(one, all, all.filter(({ at }) => at >= start && at < end)) };
    });
    return { one, all, size: chosen, buckets };
  }

  return guarded(s, {
    addSeries({ id, kind }) {
      if (s.series.has(id)) refuse('EXISTS');
      s.series.set(id, { id, kind, points: new Map(), newest: null });
      return {};
    },
    removeSeries({ id }) {
      find(id);
      s.series.delete(id);
      return {};
    },
    add({ series, points }) {
      const one = find(series), counts = { added: 0, replaced: 0, late: 0 };
      if (one.kind === 'counter' && points.some(({ value }) => value < 0)) refuse('CONFLICT');
      for (const { at, value } of points) {
        if (one.newest !== null && at < one.newest - late) {
          counts.late += 1;
          continue;
        }
        counts[one.points.has(at) ? 'replaced' : 'added'] += 1;
        one.points.set(at, value);
        one.newest = Math.max(one.newest ?? 0, at);
      }
      return counts;
    },
    series: () => sorted(s.series.values(), ({ id }) => id).map(({ id, kind, points, newest }) => ({ id, kind, points: points.size, newest })),
    query({ fill = 'none', ...range }) {
      const { all, size, buckets } = read(range);
      if (fill === 'none') return { size, buckets: buckets.filter(({ count }) => count) };
      return { size, buckets: buckets.map((bucket) => {
        const before = all.findLast(({ at }) => at < bucket.start)?.value;
        if (fill === 'zero' || bucket.count || before === undefined) return bucket;
        return { ...bucket, min: before, max: before, first: before, last: before };
      }) };
    },
    stats(range) {
      const { one, all, size, buckets } = read(range);
      const { count, sum, min, max, rise } = figures(one, all, all.filter(({ at }) => buckets.some(({ start, end }) => at >= start && at < end)));
      return {
        size, count, sum, min, max, rise, average: count ? rounded(sum * 1000, count) : null,
        hourly: rise === null || !buckets.length ? null : rounded(rise * 3_600_000, buckets.length * size),
      };
    },
    percentile({ of, per, ...range }) {
      const values = read(range).buckets.filter(({ count }) => count).map((bucket) => bucket[of]).sort((a, b) => a - b);
      return { buckets: values.length, value: values[Math.max(1, Math.ceil((per * values.length) / 100)) - 1] ?? null };
    },
    peaks({ least: floor, ...range }) {
      const found = [];
      for (const { start, end, count, max } of read(range).buckets) {
        if (!count || max < floor) continue;
        const last = found.at(-1);
        if (last?.end === start) Object.assign(last, { end, max: Math.max(last.max, max), buckets: last.buckets + 1 });
        else found.push({ start, end, max, buckets: 1 });
      }
      return found;
    },
    align({ series, from, to, size, of, how }) {
      if (series.map(find).some(({ kind }) => of === 'rise' && kind === 'gauge')) refuse('CONFLICT');
      const columns = series.map((id) => ({ id, buckets: read({ series: id, from, to, size }).buckets.filter(({ count }) => count) }));
      return starts(from, to, size).map((start) => {
        const cells = columns.map(({ id, buckets }) => ({ id, value: buckets.find((bucket) => bucket.start === start)?.[of] }));
        const values = cells.map(({ value }) => value).filter((value) => value !== undefined);
        const value = values.length ? { sum: total, min: least, max: most }[how](values) : null;
        return { start, value, missing: cells.filter((cell) => cell.value === undefined).map(({ id }) => id).sort() };
      });
    },
  });
}
