import { invalid } from '../errors.js';
import { HOUR } from './day.js';

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{3})?)?Z$/;

// 2026-03-06 17:20, always UTC: notebooks travel, sheets do not.
export const formatMinute = time => new Date(time).toISOString().slice(0, 16).replace('T', ' ');

export function parseTime(text) {
  const time = typeof text === 'string' && TIME.test(text) ? Date.parse(text) : NaN;
  if (Number.isNaN(time)) throw invalid(`not a UTC time like 2026-03-06T17:20Z: ${text}`);
  return time;
}

// 45 s, 12 min, 3 h 05 min, 2 d 4 h: the two largest parts are enough for a status line.
export function formatSpan(ms) {
  const seconds = Math.round(Math.abs(ms) / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${String(minutes % 60).padStart(2, '0')} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

const UNITS = { s: 1000, min: 60_000, h: HOUR, d: 24 * HOUR };

export function parseSpan(text) {
  const match = /^(\d{1,6})\s?(s|min|h|d)$/.exec(text);
  if (!match) throw invalid(`not a span like 12h or 30min: ${text}`);
  return Number(match[1]) * UNITS[match[2]];
}
