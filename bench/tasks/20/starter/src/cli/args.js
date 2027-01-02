// Command line arguments against a command's description:
//   { params: ['well', 'day'], options: { note: 'text', all: 'flag' }, optional: 1 }
// where `optional` is how many of the last params may be left out.
import { TidewellError } from '../errors.js';

const usage = message => new TidewellError('USAGE', message);

export function parseArgs(argv, { params = [], options = {}, optional = 0 }) {
  const given = {}, values = [];
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at];
    if (!arg.startsWith('--')) { values.push(arg); continue; }
    const name = arg.slice(2);
    if (!Object.hasOwn(options, name)) throw usage(`no option ${arg}`);
    if (Object.hasOwn(given, name)) throw usage(`${arg} is given twice`);
    if (options[name] === 'flag') { given[name] = true; continue; }
    at += 1;
    if (at === argv.length) throw usage(`${arg} needs a value`);
    given[name] = argv[at];
  }
  if (values.length > params.length || values.length < params.length - optional) {
    throw usage(`expected ${params.map(name => `<${name}>`).join(' ') || 'no arguments'}`);
  }
  return { ...Object.fromEntries(params.map((name, at) => [name, values[at]])), ...given };
}

export function toNumber(text, name) {
  const value = text.trim() === '' ? NaN : Number(text);
  if (!Number.isFinite(value)) throw usage(`${name} must be a number: ${text}`);
  return value;
}
