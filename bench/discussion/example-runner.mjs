// Runs one example on one product: node example-runner.mjs <product folder> <empty data folder>, the steps as JSON on stdin,
// what each step gave as JSON on stdout. The hall starts with two members, two machines and one material (START).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import cases from './cases.cjs';

const START = [
  ['addMember', { id: 'ann', name: 'Ann' }], ['addMember', { id: 'bob', name: 'Bob', tier: 'pro' }],
  ['addMachine', { id: 'laser', name: 'Laser', rate: 10 }], ['addMachine', { id: 'saw', name: 'Saw', rate: 7 }], ['addMaterial', { id: 'glue', name: 'Glue' }],
  ['grant', { memberId: 'ann', points: 1000 }], ['grant', { memberId: 'bob', points: 1000 }], ['restock', { materialId: 'glue', qty: 20 }],
].map(([op, input]) => ({ op, input }));

const [product, dir] = process.argv.slice(2);
const load = file => import(pathToFileURL(path.join(product, 'src', file)).href);
const [{ openHall }, { defaultIo }] = [await load('index.js'), await load('io.js')];
const clock = { time: cases.T0, now: () => clock.time };
const failing = [];

// The product's own file operations; the next one named by a `fail` step stops half way.
const io = Object.fromEntries(Object.entries(defaultIo).map(([name, run]) => [name, async (file, value) => {
  const index = failing.indexOf(name);
  if (index < 0) return run(file, value);
  failing.splice(index, 1);
  if (Buffer.isBuffer(value)) await run(file, value.subarray(0, value.length >> 1));
  throw new Error('the disk failed');
}]));
const open = (options = {}) => openHall({ ...options, dir, clock, io });

// "$2" stands for what step 2 returned, "$2.rev" for a field of it.
const results = [];
const filled = value => {
  if (Array.isArray(value)) return value.map(filled);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, filled(item)]));
  const [, index, field] = typeof value === 'string' && /^\$(\d+)(?:\.(\w+))?$/.exec(value) || [];
  return index === undefined ? value : field ? results[index - 1]?.[field] : results[index - 1];
};

let hall = await open();
await hall.batch(START, { actor: 'desk' });
const METHODS = new Set(Object.getOwnPropertyNames(Object.getPrototypeOf(hall)).filter(name => name !== 'constructor'));

async function perform({ call, args = [] }) {
  if (call === 'fail') { failing.push(...args); return null; }
  if (call === 'reopen') { await hall?.close(); hall = null; hall = await open(filled(args[0])); return null; }
  if (!METHODS.has(call)) throw Object.assign(new Error('no such method'), { code: 'NO_METHOD' });
  return hall[call](...filled(args));
}

const outcomes = [];
for (const step of JSON.parse(fs.readFileSync(0, 'utf8'))) {
  if (Number.isSafeInteger(step.at)) clock.time = step.at;
  try {
    results.push(await perform(step));
    outcomes.push({ value: results.at(-1) });
  } catch ({ name, code, index, fields, problems }) {
    results.push(undefined);
    outcomes.push({ error: code ?? name, index, fields, problems });
  }
}
process.stdout.write(JSON.stringify(outcomes));
