// Inclusive integer ranges such as page selections ('1-3,5').

function checkRange(range) {
  const valid = Array.isArray(range) && range.length === 2 && range.every(Number.isInteger) && range[0] <= range[1];
  if (!valid) throw new RangeError(`Invalid range: ${JSON.stringify(range)}`);
}

export function mergeRanges(ranges) {
  ranges.forEach(checkRange);
  const sorted = ranges.map(([start, end]) => [start, end]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged.at(-1);
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

const ITEM = /^(\d+)(?:\s*-\s*(\d*))?$/;

function parseItem(item, max) {
  const match = ITEM.exec(item.trim());
  if (!match) throw new RangeError(`Invalid range: ${item}`);
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : match[2] === '' ? max : Number(match[2]);
  if (end === undefined) throw new RangeError(`Open range needs max: ${item}`);
  if (start < 1 || end < start || (max !== undefined && end > max)) throw new RangeError(`Invalid range: ${item}`);
  return [start, end];
}

export function parseRanges(text, { max } = {}) {
  if (typeof text !== 'string') throw new TypeError('Ranges must be a string');
  if (max !== undefined && (!Number.isInteger(max) || max < 1)) throw new RangeError('max must be a positive integer');
  if (!text.trim()) return [];
  return mergeRanges(text.split(',').map(item => parseItem(item, max)));
}

export function formatRanges(ranges) {
  return mergeRanges(ranges).map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`)).join(',');
}

export function subtractRanges(ranges, removed) {
  let result = mergeRanges(ranges);
  for (const [cutStart, cutEnd] of mergeRanges(removed)) {
    result = result.flatMap(([start, end]) => {
      if (cutEnd < start || cutStart > end) return [[start, end]];
      const pieces = [];
      if (start < cutStart) pieces.push([start, cutStart - 1]);
      if (end > cutEnd) pieces.push([cutEnd + 1, end]);
      return pieces;
    });
  }
  return result;
}
