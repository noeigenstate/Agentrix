// src/clock/stamp-clock.js: every stamp given is later than all given and seen before.
import assert from 'node:assert/strict';
import { formatStamp, parseStamp } from './src/clock/stamps.js';
import { createMemDisk } from './src/disk/mem-disk.js';
import { openReplica } from './src/notebook/replica.js';
import { START, createTime, madeAmend, madeRecord } from './sim/kit.js';
import { HOUR, MINUTE, point, rounds } from './kit.js';

const CLOCK = 'clock/stamp-clock.js';
const at = (wall, count, node) => formatStamp({ wall: START + wall, count, node });
const later = (stamp, others) => others.forEach(other => assert.ok(stamp > other, `${stamp} is not later than ${other}`));

point('[R3, I6] a stamp seen with the same time and a higher count is topped', CLOCK, async ({ createStampClock, random }) => {
  for (const seen of [[[HOUR, 0], [HOUR, 1]], [[HOUR, 2], [HOUR, 9], [HOUR, 4]], [[HOUR, 7], [HOUR, 2]], [[HOUR, 5], [HOUR, 8], [20, 9000]]]) {
    const clock = createStampClock({ node: 'n01', now: () => START }), stamps = seen.map(([wall, count]) => at(wall, count, 'n02'));
    stamps.forEach(clock.observe);
    const first = clock.next();
    later(first, stamps);
    later(clock.next(), [...stamps, first]);
  }
  // Own stamps on a clock that stands, and somebody who went on from them.
  const clock = createStampClock({ node: 'n05', now: () => START }), own = [clock.next(), clock.next()];
  clock.observe(at(0, 6, 'n02'));
  later(clock.next(), [...own, at(0, 6, 'n02')]);
  await rounds(random, 60, round => {
    const time = createTime(), tried = createStampClock({ node: 'n03', now: time.now }), known = [];
    for (let step = 0; step < 40; step++) {
      if (round.chance(0.2)) time.pass(round.int(-3, 3));
      if (round.chance(0.5)) {
        known.push(at(round.int(-2, 4), round.int(0, 12), round.pick(['n01', 'n02', 'n04'])));
        tried.observe(known.at(-1));
      } else {
        const stamp = tried.next();
        later(stamp, known);
        known.push(stamp);
      }
    }
  });
});

point('[R4, S8] after a restart the files alone are enough to go on behind everything seen', CLOCK, async ({ createStampClock, random }) => {
  // The notebook's own files: its replica is read back and shows the clock what it holds.
  function check(pages, { tidyAt, back = 2 * HOUR } = {}) {
    const memory = createMemDisk(), open = now => {
      const stampClock = createStampClock({ node: 'n01', now });
      return { stampClock, replica: openReplica(memory.attach(), { stampClock, ...(tidyAt && { tidyAt }) }) };
    };
    const { replica } = open(() => START + HOUR);
    pages.forEach((ops, nth) => (nth % 2 ? replica.takePage(ops, nth + 1) : ops.forEach(op => replica.takeOwn(op))));
    const stamp = open(() => START - back).stampClock.next();
    later(stamp, pages.flat().map(op => op.stamp));
  }
  const record = madeRecord('n01', 1, 0), amend = (number, count, notebook = 'n01') => madeAmend(notebook, number, 0, 'n01:1', { value: number }, count);
  check([[record, amend(2, 1), amend(3, 2)]]);
  check([[record], [amend(7, 3, 'n02'), amend(8, 4, 'n02')], [amend(2, 5)]]);
  check([[record], [madeRecord('n02', 1, 0), amend(9, 8, 'n02')], [amend(4, 1)]], { tidyAt: 3 });
  await rounds(random, 40, round => {
    const pages = Array.from({ length: round.int(2, 6) }, (_, page) => Array.from({ length: round.int(1, 4) }, (_, nth) =>
      madeAmend(round.pick(['n01', 'n02']), page * 10 + nth + 1, round.int(0, 1), `n01:${round.int(1, 3)}`, { value: nth }, round.int(0, 30))));
    check([[record], ...pages], { tidyAt: round.pick([undefined, 4]), back: round.int(0, 300) * MINUTE });
  });
});

point('[R3, R5, R6] notebooks that take turns on corrected clocks each come after what they saw', CLOCK, async ({ createStampClock, random }) => {
  function check(ids, turns, clockOf) {
    const clocks = ids.map((node, nth) => createStampClock({ node, now: () => clockOf(nth) })), given = [], known = ids.map(() => []);
    for (const [who, from] of turns) {
      // What they saw is all the other one knows, in the order of a page.
      for (const stamp of known[from]) { clocks[who].observe(stamp); known[who].push(stamp); }
      const stamp = clocks[who].next(), wall = clockOf(who);
      later(stamp, known[who]);
      if (known[who].every(other => parseStamp(other).wall < wall)) assert.deepEqual(parseStamp(stamp), { wall, count: 0, node: ids[who] });
      given.push(stamp);
      known[who].push(stamp);
    }
    assert.equal(new Set(given).size, given.length);
  }
  const turns = Array.from({ length: 12 }, (_, nth) => [nth % 2, (nth + 1) % 2]);
  // One was three hours fast until now; the clocks are right again.
  const until = (fast, count) => { let asked = 0; return nth => START + (nth === 0 && asked++ < count ? fast : 0); };
  check(['n02', 'n01'], turns, until(3 * HOUR, 3));
  check(['n01', 'n02'], [[0, 1], [1, 0], [1, 0], [0, 1], [1, 0], [0, 1]], () => START);
  check(['n03', 'n01', 'n02'], [[0, 0], [1, 0], [2, 1], [0, 2], [1, 0], [2, 1], [1, 2], [0, 1]], nth => START - nth * HOUR);
  await rounds(random, 60, round => {
    const offsets = [0, 1, 2].map(() => round.int(-3, 3));
    const plan = Array.from({ length: 24 }, () => { const who = round.int(0, 2); return [who, (who + round.int(1, 2)) % 3]; });
    check(['n03', 'n02', 'n01'], plan, nth => START + offsets[nth]);
  });
});

point('[R1, I6] a count that is seen nearly full or full goes on in the next millisecond', CLOCK, async ({ createStampClock, random }) => {
  function check(held, seen, expected, now = START) {
    const clock = createStampClock({ node: 'n01', now: () => now });
    [...held, ...seen].forEach(([wall, count]) => clock.observe(at(wall, count, 'n02')));
    const stamps = expected.map(() => clock.next());
    assert.deepEqual(stamps, expected.map(([wall, count]) => at(wall, count, 'n01')));
    assert.equal(clock.ahead(), START + expected.at(-1)[0] - now);
  }
  check([[50, 3]], [[50, 9999]], [[51, 0], [51, 1]]);
  check([[50, 0]], [[50, 9998]], [[50, 9999], [51, 0]]);
  check([[50, 9998]], [[50, 9999], [50, 4]], [[51, 0]]);
  check([[HOUR, 1]], [[HOUR, 9999]], [[HOUR + 1, 0]], START - HOUR);
  await rounds(random, 30, round => {
    const wall = round.int(1, 5000), count = round.int(9990, 9999);
    const expected = Array.from({ length: 12 }, (_, nth) => (count + 1 + nth <= 9999 ? [wall, count + 1 + nth] : [wall + 1, count + nth - 9999]));
    check([[wall, round.int(0, 9000)]], [[wall, count], [wall, round.int(0, 9000)]], expected);
  });
});
