// Durations as text ('1h 30m') and as whole milliseconds.

const UNITS = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };

export function parseDuration(text) {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(text);
  return Number(match[1]) * UNITS[match[2]];
}

export function formatDuration(ms) {
  return `${ms}ms`;
}
