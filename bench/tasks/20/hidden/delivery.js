// src/sync/uploader.js: a batch keeps its key until its receipt is there.
import assert from 'node:assert/strict';
import { createDevice, createServer } from './device.js';
import { failure, point, rounds } from './kit.js';
import { createTime, madeRecord } from './sim/kit.js';

const UPLOADER = 'sync/uploader.js', HOURS = 3_600_000;
const numbers = ops => ops.map(op => op.number);

// What may happen between a lost answer and the next try; each one ends the session.
const AFTERWARDS = {
  'two hours pass': server => { server.time.pass(2 * HOURS); },
  'the hub starts again': server => { server.time.pass(1); server.restart(); },
  'the notebook starts again': (server, device) => { server.time.pass(1); device.restart(); },
  'both start again days later': (server, device) => { server.time.pass(70 * HOURS); server.restart(); device.restart(); },
};

// The same range always went out as the same batch under one key, and no other range under that key.
function checkKeys(batches) {
  const byKey = new Map(), byRange = new Map();
  for (const { notebook, key, from, to, ops } of batches) {
    const range = `${notebook} ${from}-${to}`;
    assert.equal(byRange.get(range) ?? key, key, `${range} has a second key`);
    assert.equal(byKey.get(key) ?? range, range, `${key} stands for two batches`);
    byRange.set(range, key);
    byKey.set(key, range);
    assert.ok(ops.every(op => op.number >= from && op.number <= to));
  }
}

point('[P5, P7, I10] a batch sent again in another session has the key it had', UPLOADER, async ({ createUploader, random }) => {
  for (const happen of Object.values(AFTERWARDS)) {
    const server = createServer(), device = createDevice(server, 'n01', { createUploader });
    device.make(3);
    device.loseAnswer();
    assert.equal(await failure(device.push), 'LINK_TIMEOUT');
    happen(server, device);
    assert.equal(await device.push(), 3);
    const [first, ...again] = device.batches();
    assert.ok(again.length);
    for (const { key, from, to, ops } of again) assert.deepEqual({ key, from, to, ops }, { key: first.key, from: first.from, to: first.to, ops: first.ops });
  }
  // `ask` builds the request anew for another session.
  const built = [], ops = [madeRecord('n01', 4, 0), madeRecord('n01', 6, 1)];
  let waiting = ops, range = null;
  const uploader = createUploader({ notebookId: 'n01', limits: { maxOps: 9, maxBytes: 9999 }, tray: { put: assert.fail }, resumePoint: { ownDelivery() {} },
    outbox: { pending: () => [...waiting], range: () => [...waiting], confirm() { waiting = []; } },
    inFlight: { current: () => range, plan() { range = { from: 4, to: 6 }; }, advance() { range = null; } },
    ask: async build => { built.push(build('s1'), build('s2'), build('another')); return { firstSeq: 1, lastSeq: 2, repeated: true }; } });
  assert.equal(await uploader.push(), 2);
  assert.deepEqual(built.map(({ session }) => session), ['s1', 's2', 'another']);
  for (const message of built) assert.deepEqual(message, { type: 'deliver', session: message.session, notebook: 'n01', key: built[0].key, from: 4, to: 6, ops });
  await rounds(random, 15, async round => {
    const server = createServer(), device = createDevice(server, 'n02', { createUploader, limits: { maxOps: round.int(1, 4) } });
    for (let step = 0; step < 8; step++) {
      device.make(round.int(0, 4));
      if (round.chance(0.7)) device.loseAnswer(round.pick(['answer', 'request']));
      await failure(device.push);
      round.pick(Object.values(AFTERWARDS))(server, device);
    }
    checkKeys(device.batches());
  });
});

point('[P7, P8, P9] a delivery whose answer was lost is logged once, whatever happened before the next try', UPLOADER, async ({ createUploader, random }) => {
  const check = (server, devices, made) => {
    const received = server.received();
    assert.equal(received.length, made.length);
    for (const device of devices) assert.deepEqual(received.filter(op => op.notebook === device.id), made.filter(op => op.notebook === device.id));
    const lines = server.hub.sheets().flatMap(({ well, day }) => server.hub.sheet(well, day)).map(reading => reading.id);
    assert.deepEqual(lines.sort(), made.map(op => op.reading).sort());
    devices.forEach(device => assert.deepEqual([device.outbox.size(), device.tray.size()], [0, 0]));
  };
  for (const happen of Object.values(AFTERWARDS)) {
    const server = createServer(), device = createDevice(server, 'n01', { createUploader, limits: { maxOps: 2 } }), made = device.make(5);
    for (let nth = 0; nth < 3; nth++) {
      device.loseAnswer();
      await failure(device.push);
      happen(server, device);
    }
    await device.push();
    check(server, [device], made);
  }
  await rounds(random, 15, async round => {
    const server = createServer({ segmentOps: 4 }), device = createDevice(server, 'n01', { createUploader, limits: { maxOps: round.int(1, 5) } }), made = [];
    for (let step = 0; step < 10; step++) {
      made.push(...device.make(round.int(0, 3)));
      if (round.chance(0.6)) device.loseAnswer(round.pick(['answer', 'answer', 'request']));
      await failure(device.push);
      if (round.chance(0.7)) round.pick(Object.values(AFTERWARDS))(server, device);
      if (round.chance(0.2)) server.hub.housekeeping();
    }
    await device.push();
    check(server, [device], made);
  });
});

point('[P7] batches of two notebooks and of two ranges are never taken for one another', UPLOADER, async ({ createUploader, random }) => {
  async function check(round, ids, happen) {
    const server = createServer(), devices = ids.map(id => createDevice(server, id, { createUploader, limits: { maxOps: 2 } })), made = [];
    for (let step = 0; step < 4; step++) {
      // The same numbers in every notebook.
      for (const device of devices) made.push(...device.make(3));
      for (const device of round.shuffle(devices)) {
        if (step < 3) device.loseAnswer();
        await failure(device.push);
      }
      for (const device of devices) happen(server, device);
    }
    for (const device of devices) { await device.push(); assert.equal(device.outbox.size(), 0); }
    checkKeys(devices.flatMap(device => device.batches()));
    const received = server.received().map(op => op.reading);
    assert.deepEqual(received.sort(), made.map(op => op.reading).sort());
  }
  for (const happen of Object.values(AFTERWARDS)) await check(random, ['n01', 'n02'], happen);
  await check(random, ['n1', 'n11', 'n111'], AFTERWARDS['two hours pass']);
  await rounds(random, 10, round => check(round, ['n01', 'n02', 'n03'], round.pick(Object.values(AFTERWARDS))));
});

point('[S6, S7, P7] power may go at any write of a push: nothing is lost and nothing is logged twice', UPLOADER, async ({ createUploader, random }) => {
  async function check({ cutAt, fraction, count, maxOps, more, nextLimit }) {
    const server = createServer({ time: createTime() }), device = createDevice(server, 'n01', { createUploader, limits: { maxOps } }), made = device.make(count);
    device.disk.cutAfter(cutAt, fraction);
    const cut = await failure(device.push) === 'POWER_CUT';
    device.disk.cancelCut();
    server.time.pass(5 * HOURS);
    device.restart({ maxOps: nextLimit });
    made.push(...device.make(more));
    await device.push();
    assert.deepEqual(numbers(server.received()), numbers(made), `cut at write ${cutAt}, ${fraction}`);
    assert.deepEqual([device.outbox.size(), device.tray.size()], [0, 0]);
    checkKeys(device.batches());
    return cut;
  }
  for (const fraction of [0, 0.5, 1]) {
    let cutAt = 0;
    while (await check({ cutAt, fraction, count: 5, maxOps: 2, more: 2, nextLimit: 3 })) cutAt += 1;
    assert.ok(cutAt > 3);
  }
  await rounds(random, 25, round => check({ cutAt: round.int(0, 9), fraction: round.next(), count: round.int(1, 9), maxOps: round.int(1, 4),
    more: round.int(0, 4), nextLimit: round.int(1, 6) }));
});
