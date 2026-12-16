// Inclusive integer ranges such as page selections ('1-3,5').

export function parseRanges(text) {
  return text.split(',').map(item => item.split('-').map(Number));
}

export function mergeRanges(ranges) {
  return ranges;
}

export function formatRanges(ranges) {
  return ranges.map(([start, end]) => `${start}-${end}`).join(',');
}

export function subtractRanges(ranges) {
  return ranges;
}
