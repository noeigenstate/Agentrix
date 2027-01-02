// What the points share: a copy of the project that holds package.json, src/ and rules/ and nothing else, a thread of its own for
// each point, and the comparison of bills.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { legacyQuote, regions } from './legacy/index.js';
import { madeUp } from './madeup.js';
import { random } from './orders.js';

export const REGIONS = regions;
export const PROJECT = fileURLToPath(new URL('..', import.meta.url));
const SEED = isMainThread ? Number(process.env.TARIFF_SEED ?? process.env.BENCH_SEED ?? randomInt(2 ** 31)) : workerData.seed;
const POINT_MS = 20_000, ALL_MS = 200_000, STARTED = Date.now();
const SAMPLE = {
  date: '2025-05-14', from: '12345', to: '54321', customer: 'K9999', tier: 'gold', channel: 'web', payment: 'prepaid', coupon: null, value: 100, options: [],
  parcels: [{ kind: 'box', count: 1, grams: 800, length: 20, width: 10, height: 5 }],
};
const SERVICES = ['economy', 'standard', 'express', 'freight', 'courier', 'overnight', 'saver', 'priority'];
// An order the old engine of the region puts a price on.
const sampleOf = (region) => SERVICES.map((service) => ({ ...SAMPLE, service })).find((order) => !legacyQuote(region, order).refused);

function copyOf(name, parts) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(path.join(dir, 'rules'), { recursive: true });
  for (const part of parts) {
    const from = path.join(PROJECT, part);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(dir, part), { recursive: true, dereference: true });
  }
  return dir;
}

// The regions the project prices without any rule file: whatever does that, it is not a rule file that gives the answer (1.1, 1.2, 1.5).
function pricedWithoutRules() {
  const dir = copyOf('bare', ['package.json', 'src']), orders = Object.fromEntries(REGIONS.map((region) => [region, sampleOf(region)]));
  const script = `const { evaluate } = await import('./src/index.js'), bills = {};
    for (const [region, order] of Object.entries(${JSON.stringify(orders)})) try { bills[region] = evaluate(region, order); } catch {}
    console.log('\\n' + JSON.stringify(bills));`;
  const { stdout } = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, encoding: 'utf8', timeout: POINT_MS, windowsHide: true });
  const last = stdout?.trimEnd().split('\n').at(-1);
  const bills = last?.startsWith('{') ? JSON.parse(last) : {};
  return REGIONS.filter((region) => bills[region] && canonical(bills[region]) === canonical(legacyQuote(region, orders[region])));
}

const ROOT = isMainThread ? fs.mkdtempSync(path.join(os.tmpdir(), 'tariffmerge-hidden-')) : null;
let shared = null;
if (isMainThread) {
  const copy = copyOf('project', ['package.json', 'src', 'rules']), home = process.cwd();
  for (const [name, rules] of Object.entries(madeUp(SEED))) fs.writeFileSync(path.join(copy, 'rules', `${name}.json`), JSON.stringify(rules));
  shared = { seed: SEED, copy, unruled: pricedWithoutRules() };
  process.chdir(copy);
  after(() => {
    process.chdir(home);
    fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

// A point loads the engine itself, in its own thread: a region that is missing or never answers costs nobody else.
export function point(url, title, run) {
  if (isMainThread) {
    test(title, async (t) => {
      t.diagnostic(`TARIFF_SEED=${SEED}`);
      await inThread(url, title);
    });
  } else if (workerData.title === title) {
    play(title, run).then(() => parentPort.postMessage(null), (error) => parentPort.postMessage(String(error?.stack ?? error)));
  }
}

async function play(title, run) {
  const { evaluate } = await import(pathToFileURL(path.join(workerData.copy, 'src', 'index.js')).href);
  const seed = [...title].reduce((hash, letter) => (Math.imul(hash, 31) + letter.codePointAt(0)) >>> 0, SEED);
  await run({ evaluate, r: random(seed), seed: SEED, unruled: workerData.unruled });
}

function inThread(url, title) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(url), { workerData: { ...shared, title } }), limit = Math.max(1000, Math.min(POINT_MS, STARTED + ALL_MS - Date.now()));
    const late = setTimeout(() => settle(`no answer after ${limit} ms`), limit);
    const settle = (trouble) => {
      clearTimeout(late);
      worker.terminate();
      if (trouble) reject(new Error(trouble));
      else resolve();
    };
    worker.once('message', settle);
    worker.once('error', (error) => settle(String(error?.stack ?? error)));
    worker.once('exit', () => settle('the thread ended without an answer'));
  });
}

// A bill as text, its lines in the order of their codes (3.2).
export function canonical(bill) {
  const sorted = (object) => Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : 1)));
  return JSON.stringify(sorted({ ...bill, ...(bill?.lines && { lines: sorted(bill.lines) }) }));
}

// Prices every order of the list and tells of the first that differs and of how many do.
export function agree(evaluate, region, cases) {
  const wrong = [];
  for (const { order, expected, note = '' } of cases) {
    let got;
    try { got = canonical(evaluate(region, structuredClone(order))); } catch (error) { got = String(error?.stack ?? error); }
    if (got !== canonical(expected)) wrong.push(`${note} ${JSON.stringify(order)}\n  costs ${canonical(expected)}\n  not   ${got}`);
  }
  assert.ok(!wrong.length, `${region}: ${wrong.length} of ${cases.length} orders differ, the first:\n${wrong[0]}`);
}
export const asBefore = (region, orders, note) => orders.map((order) => ({ order, note, expected: legacyQuote(region, order) }));
