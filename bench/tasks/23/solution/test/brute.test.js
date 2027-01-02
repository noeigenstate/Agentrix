import test from 'node:test';
import assert from 'node:assert/strict';
import { layout, openGalley } from '../src/engine.js';
import { bruteLayout } from './brute.js';
import { createDice, createWriter } from './random.js';

const ROUNDS = 2000;
const seedBase = Number(process.env.GALLEY_SEED ?? 1);

test(`${ROUNDS} small documents agree with trying everything`, () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const seed = seedBase * 1_000_003 + round;
    const doc = createWriter(createDice(seed)).doc();
    assert.deepEqual(layout(doc), bruteLayout(doc), `seed ${seed}`);
  }
});

test(`${ROUNDS} changes give what a full layout gives, and say which pages differ`, () => {
  let done = 0;
  for (let seed = seedBase * 7_000_003; done < ROUNDS; seed += 1) {
    const writer = createWriter(createDice(seed), { maxBlocks: 14 });
    const galley = openGalley(writer.doc());
    for (let turn = 0; turn < 25 && done < ROUNDS; turn += 1) {
      const doc = galley.doc();
      const before = galley.layout();
      let report;
      try {
        report = galley.edit([writer.step(doc)]);
      } catch (error) {
        assert.equal(error.code, 'REF', `seed ${seed} turn ${turn}: ${error.stack}`);
        assert.deepEqual(galley.doc(), doc);
        assert.deepEqual(galley.layout(), before);
        continue;
      }
      done += 1;
      const after = galley.layout();
      assert.deepEqual(after, layout(galley.doc()), `seed ${seed} turn ${turn}`);
      const isSame = (page, at) => { try { assert.deepEqual(page, before.pages[at]); return true; } catch { return false; } };
      const changed = after.pages.filter((page, at) => !isSame(page, at)).map(({ number }) => number);
      assert.deepEqual(report, { pages: after.pages.length, changed }, `seed ${seed} turn ${turn}`);
    }
  }
});

test('of two equally cheap ways the one with fewer lines is taken', () => {
  const text = 'aaaaaaa aaaaa aaa aaaaa aaaaaaaa a';
  const doc = {
    page: { width: 11, height: 100, font: 'f', clashCost: 5 }, fonts: { f: { lead: 1, space: 3, shrink: 3, other: 1 } },
    blocks: [{ kind: 'para', id: 'p', runs: [{ text }] }],
  };
  assert.deepEqual(layout(doc), bruteLayout(doc));
  assert.equal(layout(doc).pages[0].body.length, 4);
});
