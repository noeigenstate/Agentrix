// src/sync/batcher.js: batches the hub takes, with visits kept together.
import assert from 'node:assert/strict';
import { openHub } from './src/hub/hub.js';
import { createMemDisk } from './src/disk/mem-disk.js';
import { ENVELOPE_BYTES } from './src/sync/limits.js';
import { START, madeRecord } from './sim/kit.js';
import { point, rounds } from './kit.js';

const BATCHER = 'sync/batcher.js';
const sizeOf = op => Buffer.byteLength(JSON.stringify(op)) + 1;
const total = ops => ops.reduce((sum, op) => sum + sizeOf(op), 0);
const BARE = sizeOf(madeRecord('n01', 100, 0, { visit: 'n01-v100', fields: { note: '' } }));

// Ops of an exact size, given as [visit, bytes]: an op without a note takes BARE bytes.
const opsOf = plan => plan.map(([visit, bytes = BARE], at) => {
  const op = madeRecord('n01', 101 + at, 0, { visit: visit && `n01-v${100 + visit}`, fields: { note: '' } });
  const missing = bytes - sizeOf(op);
  return { ...op, fields: { ...op.fields, note: '海'.repeat(Math.floor(missing / 3)) + 'x'.repeat(missing % 3) } };
});

function runsOf(ops) {
  const runs = [];
  for (const op of ops) {
    if (op.visit !== null && runs.at(-1)?.[0].visit === op.visit) runs.at(-1).push(op);
    else runs.push([op]);
  }
  return runs;
}

const fits = (ops, { maxOps, maxBytes }) => ops.length <= maxOps && total(ops) + ENVELOPE_BYTES <= maxBytes;

// The only cuts that I7 to I9 leave.
function rightCuts(ops, limits) {
  const batches = [[]];
  const add = part => { if (fits([...batches.at(-1), ...part], limits)) batches.at(-1).push(...part); else batches.push([...part]); };
  for (const run of runsOf(ops)) {
    if (fits(run, limits)) { add(run); continue; }
    batches.push([]);
    run.forEach(op => add([op]));
  }
  return batches.filter(batch => batch.length);
}

const numbers = batches => batches.map(batch => batch.map(op => op.number - 100));

function checkSizes(cutBatches, plan, limits) {
  const ops = opsOf(plan), batches = cutBatches(ops, limits);
  assert.deepEqual(batches.flat(), ops);
  for (const batch of batches) {
    assert.ok(batch.length <= limits.maxOps, `a batch of ${batch.length}`);
    assert.ok(batch.length === 1 || fits(batch, limits), `a batch of ${total(batch) + ENVELOPE_BYTES} bytes, ${limits.maxBytes} are allowed`);
  }
  return batches;
}

function randomPlan(random, { longest = 6, most = 3 } = {}) {
  const plan = [];
  for (let visit = 1; visit <= 8; visit++) {
    const own = random.chance(0.7) ? visit : null;
    for (let nth = random.int(1, longest); nth > 0; nth--) plan.push([own, BARE + random.int(0, most * 300)]);
  }
  return plan;
}
const room = bytes => ENVELOPE_BYTES + bytes;

point('[I7, I8] the beginning of a visit that moves on counts in the next batch', BATCHER, async ({ cutBatches, random }) => {
  const S = BARE + 100;
  // Filled up by number, then by bytes; the visit's first ops move and more of it follows.
  checkSizes(cutBatches, [[null], [null], [1, S], [1, S], [1, S], [1, S], [1, S]], { maxOps: 4, maxBytes: room(4 * S) });
  checkSizes(cutBatches, [[null, S], [1, S], [1, S], [1, S], [2, S], [2, S]], { maxOps: 40, maxBytes: room(3 * S + 10) });
  checkSizes(cutBatches, [[1, S], [1, S], [2, S], [2, S], [2, S], [null, S], [null, S]], { maxOps: 40, maxBytes: room(4 * S) });
  // Full to the last byte is not too much; one byte more is.
  assert.deepEqual(numbers(checkSizes(cutBatches, [[null, S], [1, S], [1, S], [1, S], [null, S]], { maxOps: 40, maxBytes: room(3 * S) })), [[1], [2, 3, 4], [5]]);
  await rounds(random, 200, round => checkSizes(cutBatches, randomPlan(round), { maxOps: round.int(3, 9), maxBytes: room(round.int(4, 8) * 400) }));
});

point('[I8, I9] what moves on and the op in hand may already be too much for one batch', BATCHER, async ({ cutBatches, random }) => {
  const S = BARE + 30;
  // The visit does not fit as a whole: it begins a batch, and that one is full before the op in hand.
  for (const [plan, maxBytes, cuts] of [
    [[[null, S], [1, S], [1, S], [1, 3 * S]], room(4 * S), [[1], [2, 3], [4]]],
    [[[null, S], [null, S], [1, 2 * S], [1, 3 * S], [1, S], [2, S]], room(4 * S + 5), [[1, 2], [3], [4, 5], [6]]],
    [[[2, S], [1, 2 * S], [1, 6 * S], [1, S], [null, S]], room(4 * S), [[1], [2], [3], [4, 5]]],
    [[[null, S], [1, S], [1, S], [1, S], [1, 4 * S], [1, S]], room(4 * S), [[1], [2, 3, 4], [5], [6]]],
  ]) assert.deepEqual(numbers(checkSizes(cutBatches, plan, { maxOps: 40, maxBytes })), cuts);
  await rounds(random, 200, round => {
    const plan = [[null, S], ...randomPlan(round).flatMap(([visit]) => (round.chance(0.3) ? [[visit, round.int(2, 5) * S]] : [[visit, S]]))];
    checkSizes(cutBatches, plan, { maxOps: round.int(4, 12), maxBytes: room(5 * S + round.int(0, S)) });
  });
});

point('[I9] visits stay whole wherever a batch can hold them, and batches are as full as that allows', BATCHER, async ({ cutBatches, random }) => {
  const S = BARE + 60;
  const check = (plan, limits, cuts) => {
    const ops = opsOf(plan);
    if (cuts) assert.deepEqual(numbers(rightCuts(ops, limits)), cuts);
    assert.deepEqual(numbers(cutBatches(ops, limits)), numbers(rightCuts(ops, limits)));
  };
  check([[1, S], [1, S], [2, S], [2, S], [2, S], [3, S], [3, S]], { maxOps: 40, maxBytes: room(4 * S) }, [[1, 2], [3, 4, 5], [6, 7]]);
  check([[null, S], [1, S], [1, S], [1, S], [null, S], [null, S]], { maxOps: 40, maxBytes: room(4 * S - 1) }, [[1], [2, 3, 4], [5, 6]]);
  check([[null, S], [1, S], [1, S], [1, S], [1, S], [1, S], [2, S]], { maxOps: 40, maxBytes: room(3 * S) }, [[1], [2, 3, 4], [5, 6, 7]]);
  check([[1], [1], [2], [2], [2]], { maxOps: 4, maxBytes: 100_000 }, [[1, 2], [3, 4, 5]]);
  await rounds(random, 300, round => check(randomPlan(round, { longest: round.int(2, 9), most: round.int(0, 2) }),
    { maxOps: round.int(3, 10), maxBytes: room(round.int(3, 9) * 300) }));
});

point('[P2, P10, I8] the hub takes every batch; only an op too large by itself is refused', BATCHER, async ({ cutBatches, random }) => {
  function check(plan, { maxOps, maxBytes }) {
    const ops = opsOf(plan), hub = openHub({ disk: createMemDisk().attach(), now: () => START, limits: { maxOps, maxBytes } });
    hub.enrol('n01');
    const ask = message => JSON.parse(hub.handle(JSON.stringify(message))), { session } = ask({ type: 'open', notebook: 'n01' });
    const refused = [];
    for (const batch of cutBatches(ops, { maxOps, maxBytes })) {
      const from = batch[0].number, to = batch.at(-1).number;
      const answer = ask({ type: 'deliver', session, notebook: 'n01', key: `n01:${from}-${to}`, from, to, ops: batch });
      if (!answer.ok) refused.push([answer.code, ...batch]);
    }
    const lone = ops.filter(op => sizeOf(op) + ENVELOPE_BYTES > maxBytes);
    // A lone op may pass with the room that the envelope did not need.
    for (const [code, ...batch] of refused) {
      assert.equal(code, 'TOO_LARGE');
      assert.ok(batch.length === 1 && lone.includes(batch[0]), `${batch.length} ops refused, none of them too large`);
    }
    assert.equal(hub.readings().length, ops.length - refused.length);
  }
  const S = BARE + 200;
  check([[null, S], [1, S], [1, S], [1, S], [1, S], [1, S]], { maxOps: 4, maxBytes: room(4 * S) });
  check([[1, S], [2, S], [2, S], [2, S], [3, S], [3, S], [3, S]], { maxOps: 30, maxBytes: room(3 * S + 99) });
  check([[null, S], [1, S], [1, S], [1, 5 * S], [1, S], [1, S], [1, S], [1, S]], { maxOps: 30, maxBytes: room(4 * S) });
  await rounds(random, 40, round => check(randomPlan(round, { longest: 7 }), { maxOps: round.int(4, 30), maxBytes: room(round.int(4, 9) * 400) }));
});
