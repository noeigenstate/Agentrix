// What happened in a run, as lines a person can read: true time, who, what.
import { shorten } from '../src/util/text.js';

const shown = value => (typeof value === 'string' && /[\s"]/.test(value) ? JSON.stringify(shorten(value, 40)) : String(value));

const detailsOf = details => Object.entries(details)
  .filter(([, value]) => value !== undefined && value !== null && value !== '')
  .map(([name, value]) => `${name}=${shown(value)}`).join(' ');

export function createTrace({ now }) {
  const lines = [];
  return {
    lines,
    for: who => (event, details = {}) => {
      const time = new Date(now()).toISOString().slice(0, 19).replace('T', ' ');
      lines.push(`${time} ${who.padEnd(4)} ${event.padEnd(14)} ${detailsOf(details)}`.trimEnd());
    },
  };
}
