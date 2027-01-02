// src/sync/resume-point.js: position p means that everything up to p is here.
import assert from 'node:assert/strict';
import { createDevice, createServer } from './device.js';
import { failure, point, readingsFrom, rounds, shownBy } from './kit.js';
import { madeAmend, madeRecord } from './sim/kit.js';

const RESUME = 'sync/resume-point.js';

// A replica that only remembers its position, for receipts by hand.
function stubAt(createResumePoint, start) {
  let position = start;
  const replica = { position: () => position, takePage(ops, next) { position = next; }, takeOwn() {}, skipTo(next) { position = next; } };
  return createResumePoint({ replica });
}

point('[I12, I13] a receipt with numbers of others in front of it moves nothing', RESUME, async ({ createResumePoint, random }) => {
  for (const [position, firstSeq, lastSeq, expected] of [[4, 5, 9, 9], [4, 6, 9, 4], [0, 2, 2, 0], [0, 1, 1, 1], [12, 40, 41, 12], [9, 5, 9, 9], [9, 1, 2, 9]]) {
    const resumePoint = stubAt(createResumePoint, position);
    resumePoint.ownDelivery({ firstSeq, lastSeq, repeated: false });
    assert.equal(resumePoint.position(), expected, `${firstSeq}-${lastSeq} at ${position}`);
  }
  // A receipt that comes late, when a page has brought the first of its ops: I12 allows both to stay and to move behind it.
  const half = stubAt(createResumePoint, 6);
  half.ownDelivery({ firstSeq: 5, lastSeq: 9, repeated: true });
  assert.ok([6, 9].includes(half.position()), `5-9 at 6: ${half.position()}`);
  // Receipts of one push, one behind the other, with and without somebody in between.
  for (const [receipts, expected] of [[[[1, 3], [4, 5], [6, 6]], 6], [[[1, 3], [5, 6], [7, 9]], 3], [[[2, 3], [4, 5]], 0]]) {
    const resumePoint = stubAt(createResumePoint, 0);
    for (const [firstSeq, lastSeq] of receipts) resumePoint.ownDelivery({ firstSeq, lastSeq, repeated: false });
    assert.equal(resumePoint.position(), expected);
  }
  await rounds(random, 200, round => {
    // The log as blocks of own and other ops; `held` is the last number without a gap.
    const resumePoint = stubAt(createResumePoint, 0);
    let last = 0, held = 0;
    for (let block = 0; block < 12; block++) {
      const firstSeq = last + 1;
      last += round.int(1, 4);
      if (round.chance(0.6)) {
        resumePoint.ownDelivery({ firstSeq, lastSeq: last, repeated: round.chance(0.3) });
        if (held === firstSeq - 1) held = last;
      }
      assert.equal(resumePoint.position(), held);
      if (round.chance(0.2)) {
        resumePoint.pageTaken({ entries: [], next: last, more: false });
        held = last;
      }
    }
  });
});

// Work in a notebook: new readings, and changes to any reading it knows.
const work = (random, device, count) => device.make(count, number => {
  const known = device.replica.table.views();
  return random.chance(0.5) || !known.length ? madeRecord(device.id, number, number)
    : madeAmend(device.id, number, 100 + number, random.pick(known).id, { value: number / 100 });
});
const holdsAll = (device, ops) => assert.deepEqual(shownBy(device.replica.table), readingsFrom(ops), `${device.id} does not hold the same`);

point('[I11, I12] notebooks that send at the same time all get what the others sent', RESUME, async ({ createResumePoint, random }) => {
  async function check(round, count, { pageSize = 100, maxOps = 40, turns = 3 } = {}) {
    const server = createServer(), devices = Array.from({ length: count }, (_, nth) =>
      createDevice(server, `n0${nth + 1}`, { createResumePoint, limits: { pageSize, maxOps } })), made = [];
    for (let turn = 0; turn < turns; turn++) {
      for (const device of devices) made.push(...work(round, device, round.int(1, 4)));
      // Everybody fetches, then everybody sends.
      for (const device of devices) await device.pull();
      for (const device of round.shuffle(devices)) await device.push();
      if (round.chance(0.5)) await round.pick(devices).pull();
    }
    for (const device of devices) {
      await device.pull();
      holdsAll(device, made);
      assert.equal(device.replica.position(), server.hub.status().lastSeq);
    }
  }
  await check(random, 2, { turns: 1 });
  await check(random, 3);
  await check(random, 4, { pageSize: 2, maxOps: 1 });
  await rounds(random, 20, round => check(round, round.int(2, 4), { pageSize: round.int(1, 9), maxOps: round.int(1, 5), turns: round.int(1, 4) }));
});

point('[I12, I13] own batches are not fetched again unless somebody came in between', RESUME, async ({ createResumePoint, random }) => {
  // `between` says after which of the own batches somebody else sends two ops.
  async function check(batches, between) {
    const server = createServer(), own = createDevice(server, 'n01', { createResumePoint, limits: { maxOps: 2 } }), other = createDevice(server, 'n02', { limits: { maxOps: 2 } });
    const made = own.make(batches * 2);
    let sent = 0;
    const interrupt = () => {
      if (!between.includes(sent)) return;
      const ops = [1, 2].map(() => madeRecord('n02', other.made += 1, other.made)), { session } = server.ask({ type: 'open', notebook: 'n02' });
      made.push(...ops);
      assert.equal(server.ask({ type: 'deliver', session, notebook: 'n02', key: `n02:${other.made}`, from: ops[0].number, to: ops[1].number, ops }).ok, true);
    };
    await own.pull();
    interrupt();
    own.onAnswer = ({ type }) => { if (type === 'deliver') { sent += 1; interrupt(); } };
    assert.equal(await own.push(), batches * 2);
    // Everything in front of the first number of somebody else is here already; from there on it has to come.
    const first = Math.min(...between, batches);
    assert.equal(own.resumePoint.position(), first * 2);
    assert.equal(await own.pull(), (batches - first + between.length) * 2);
    holdsAll(own, made);
  }
  await check(3, []);
  await check(3, [1]);
  await check(4, [0, 2]);
  await check(2, [2]);
  await rounds(random, 20, round => { const batches = round.int(1, 6); return check(batches, Array.from({ length: batches + 1 }, (_, nth) => nth).filter(() => round.chance(0.3))); });
});

point('[I12, S8] after lost answers, power cuts and restarts the stored position still skips nothing', RESUME, async ({ createResumePoint, random }) => {
  async function check(round, { cutAt, fraction = 1, lost = false }) {
    const server = createServer(), [own, other] = ['n01', 'n02'].map(id => createDevice(server, id, { createResumePoint, limits: { maxOps: 3, pageSize: 4 } }));
    const made = [...own.make(2), ...other.make(2)];
    let before = 0;
    const steady = () => {
      assert.ok(own.replica.position() >= before, 'the position went back');
      before = own.replica.position();
    };
    await other.push();
    await own.pull();
    steady();
    // Somebody is first again, and the own push ends badly.
    made.push(...other.make(round.int(1, 3)));
    await other.push();
    made.push(...own.make(round.int(1, 6)));
    if (lost) own.loseAnswer();
    if (cutAt !== undefined) own.disk.cutAfter(cutAt, fraction);
    await failure(own.push);
    own.disk.cancelCut();
    server.time.pass(1);
    own.restart();
    steady();
    if (round.chance(0.5)) { made.push(...other.make(2)); await other.push(); }
    // The receipts come now, some of them for the second time.
    await own.push();
    steady();
    own.restart();
    await own.pull();
    steady();
    assert.equal(before, server.hub.status().lastSeq);
    holdsAll(own, made);
  }
  await check(random, {});
  await check(random, { lost: true });
  for (let cutAt = 0; cutAt < 8; cutAt++) for (const fraction of [0, 1]) await check(random, { cutAt, fraction });
  await rounds(random, 25, round => check(round, { lost: round.chance(0.5), ...(round.chance(0.6) && { cutAt: round.int(0, 9), fraction: round.next() }) }));
});
