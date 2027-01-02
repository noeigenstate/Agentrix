// Forty points, four to a service. Each mixes several rules, named by their numbers: first cases worked out by hand, then
// seeded ones compared with a slow second calculation in models/, written from the statement alone. The seed is
// NIGHTBOARD_SEED, else BENCH_SEED, which the grader sets, else drawn; its value is printed and repeats a run.
// Every point runs in a thread of its own that can be stopped, so a service that hangs or exits costs no other's points.
import test from 'node:test';
import os from 'node:os';
import { randomInt } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { points } from './points.js';

const SEED = Number(process.env.NIGHTBOARD_SEED ?? process.env.BENCH_SEED ?? randomInt(2 ** 31));
const STORIES = Number(process.env.NIGHTBOARD_STORIES ?? 40);
const PATIENCE = 10_000;
const waiting = [];
let free = Math.max(4, Math.min(8, os.availableParallelism() - 1));

function perform(title) {
  return new Promise((resolve, reject) => {
    const thread = new Worker(new URL('./thread.js', import.meta.url), { workerData: { title, seed: SEED, stories: STORIES } });
    const timer = setTimeout(() => end(`no answer in ${PATIENCE} ms`), PATIENCE);
    let settled = false;
    function end(problem) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      thread.terminate().then(() => (problem === null ? resolve() : reject(new Error(problem))));
    }
    thread.on('message', ({ problem }) => end(problem));
    thread.on('error', (error) => end(String(error?.stack ?? error)));
    thread.on('exit', () => end('the thread ended early'));
  });
}

async function inTurn(title) {
  if (free > 0) free -= 1;
  else await new Promise((resolve) => { waiting.push(resolve); });
  try {
    await perform(title);
    return null;
  } catch (error) {
    return error;
  } finally {
    const next = waiting.shift();
    if (next) next();
    else free += 1;
  }
}

for (const { title } of points) {
  const outcome = inTurn(title);
  test(title, async (t) => {
    t.diagnostic(`NIGHTBOARD_SEED=${SEED}`);
    const error = await outcome;
    if (error) throw error;
  });
}
