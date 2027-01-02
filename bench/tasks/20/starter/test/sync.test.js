import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemDisk } from '../src/disk/mem-disk.js';
import { cutBatches, sizeOf } from '../src/sync/batcher.js';
import { createCaller } from '../src/sync/caller.js';
import { openInFlight } from '../src/sync/in-flight.js';
import { ENVELOPE_BYTES, readLimits } from '../src/sync/limits.js';
import { createResumePoint } from '../src/sync/resume-point.js';
import { createSession } from '../src/sync/session.js';
import { TidewellError } from '../src/errors.js';
import { MINUTE, createOffice, madeRecord } from '../sim/kit.js';

const code = expected => error => error.code === expected;
const level = (value, more = {}) => ({ well: 'W-03', measure: 'level', value, ...more });
const opsOf = visits => visits.map((visit, at) => madeRecord('n01', at + 1, at, { visit: visit && `n01-v${visit}` }));
const sizes = batches => batches.map(batch => batch.length);

test('batches hold at most maxOps, in order and without gaps', () => {
  const ops = opsOf(Array(10).fill(null)), batches = cutBatches(ops, { maxOps: 4, maxBytes: 100_000 });
  assert.deepEqual(sizes(batches), [4, 4, 2]);
  assert.deepEqual(batches.flat(), ops);
  assert.deepEqual(cutBatches([], { maxOps: 4, maxBytes: 100_000 }), []);
});

test('batches stay below maxBytes, counted in bytes', () => {
  const ops = opsOf(Array(9).fill(null)).map(op => ({ ...op, fields: { ...op.fields, note: '海水'.repeat(20) } }));
  const maxBytes = ENVELOPE_BYTES + 3 * sizeOf(ops[0]) + 20;
  assert.deepEqual(sizes(cutBatches(ops, { maxOps: 50, maxBytes })), [3, 3, 3]);
});

test('a visit that does not fit any more goes into the next batch as a whole', () => {
  assert.deepEqual(sizes(cutBatches(opsOf([1, 1, 2, 2, 2]), { maxOps: 4, maxBytes: 100_000 })), [2, 3]);
  assert.deepEqual(sizes(cutBatches(opsOf([1, 1, 1, 1, 1, 1]), { maxOps: 4, maxBytes: 100_000 })), [4, 2]);
  assert.deepEqual(sizes(cutBatches(opsOf([null, 2, 2, 2, 3]), { maxOps: 3, maxBytes: 100_000 })), [1, 3, 1]);
});

test('an op that is too large alone gets a batch to itself', () => {
  const ops = opsOf([null, null, null]);
  ops[1] = { ...ops[1], fields: { ...ops[1].fields, note: 'x'.repeat(390) } };
  assert.deepEqual(sizes(cutBatches(ops, { maxOps: 50, maxBytes: ENVELOPE_BYTES + 400 })), [1, 1, 1]);
});

test('the cuts of batches under way survive a restart', () => {
  const disk = createMemDisk(), inFlight = openInFlight(disk.attach());
  assert.equal(inFlight.current(), null);
  inFlight.plan(cutBatches(opsOf([null, null, null]), { maxOps: 2, maxBytes: 100_000 }));
  assert.deepEqual(openInFlight(disk.attach()).current(), { from: 1, to: 2 });
  const again = openInFlight(disk.attach());
  again.advance();
  assert.deepEqual(openInFlight(disk.attach()).current(), { from: 3, to: 3 });
});

test('a request is repeated while the line is bad, with longer and longer waits', async () => {
  const answers = ['LINK_TIMEOUT', 'BUSY'], waits = [], texts = [];
  const link = { async send(text) {
    texts.push(text);
    const failure = answers.shift();
    if (failure === 'BUSY') return JSON.stringify({ ok: false, code: 'BUSY', message: 'later' });
    if (failure) throw new TidewellError(failure);
    return JSON.stringify({ ok: true, answer: 42 });
  } };
  const call = createCaller({ link, sleep: async ms => { waits.push(ms); }, limits: readLimits({ retryMs: 100 }) });
  assert.equal((await call({ type: 'open' })).answer, 42);
  assert.deepEqual(waits, [100, 200]);
  assert.equal(new Set(texts).size, 1);
  answers.push('LINK_DOWN');
  await assert.rejects(call({ type: 'open' }), code('LINK_DOWN'));
  answers.push(...Array(4).fill('LINK_TIMEOUT'));
  await assert.rejects(call({ type: 'open' }), code('LINK_TIMEOUT'));
});

test('a session is opened once and again when the hub has forgotten it', async () => {
  const calls = [];
  let known = 's1';
  const { ask } = createSession({ notebookId: 'n01', call: async message => {
    calls.push(message.type);
    if (message.type === 'open') return { session: known };
    if (message.session !== known) throw new TidewellError('SESSION');
    return message;
  } });
  const build = session => ({ type: 'pull', session });
  assert.equal((await ask(build)).session, 's1');
  await ask(build);
  known = 's2';
  assert.equal((await ask(build)).session, 's2');
  assert.deepEqual(calls, ['open', 'pull', 'pull', 'pull', 'open', 'pull']);
});

test('the position moves with pages and past own deliveries, never back', () => {
  let position = 0;
  const pages = [];
  const replica = { position: () => position, takePage(ops, next) { pages.push(ops); position = next; }, skipTo(next) { position = next; } };
  const resumePoint = createResumePoint({ replica });
  resumePoint.pageTaken({ entries: [{ seq: 1, op: 'a' }, { seq: 2, op: 'b' }], next: 4 });
  assert.deepEqual(pages, [['a', 'b']]);
  resumePoint.ownDelivery({ firstSeq: 5, lastSeq: 9 });
  assert.equal(resumePoint.position(), 9);
  resumePoint.ownDelivery({ firstSeq: 5, lastSeq: 9 });
  resumePoint.ownDelivery({ firstSeq: 1, lastSeq: 2 });
  assert.equal(resumePoint.position(), 9);
});

test('what one notebook records the others get', async () => {
  const { notebooks: { n01, n02 }, hub } = createOffice(['n01', 'n02']);
  const id = n01.record(level(1.5, { note: 'trüb' }));
  assert.deepEqual(await n01.sync(), { ok: true, reason: null, received: 0, delivered: 1 });
  assert.equal((await n02.sync()).received, 1);
  assert.deepEqual(n02.reading(id), n01.reading(id));
  assert.deepEqual(hub.readings(), n01.readings());
  assert.equal(n01.status().waiting, 0);
});

test('an amendment by somebody else comes back to the one who recorded', async () => {
  const { notebooks: { n01, n02 }, time } = createOffice(['n01', 'n02']);
  const id = n01.record(level(1.5));
  await n01.sync();
  await n02.sync();
  time.pass(MINUTE);
  n02.amend(id, { value: 2.5 });
  await n02.sync();
  await n01.sync();
  assert.equal(n01.reading(id).value, 2.5);
  n01.withdraw(id);
  await n01.sync();
  await n02.sync();
  assert.deepEqual(n02.readings(), []);
});

test('a lost request and a lost answer are repeated and count once', async () => {
  for (const fault of ['request', 'answer']) {
    const { notebooks: { n01 }, links, hub } = createOffice(['n01']);
    const id = n01.record(level(1.5));
    links.n01.faults.push(undefined, undefined, fault);
    assert.equal((await n01.sync()).ok, true);
    const delivered = links.n01.sent.filter(message => message.type === 'deliver');
    assert.equal(delivered.length, 2);
    assert.equal(delivered[0].key, delivered[1].key);
    assert.deepEqual(hub.sheet('W-03', '2026-03-06').map(reading => reading.id), [id]);
  }
});

test('a sync without a connection says so and the next one goes on', async () => {
  const { notebooks: { n01 }, links, hub } = createOffice(['n01']);
  n01.record(level(1.5));
  links.n01.faults.push('down');
  assert.deepEqual(await n01.sync(), { ok: false, reason: 'LINK_DOWN', received: 0, delivered: 0 });
  assert.equal(n01.status().waiting, 1);
  assert.equal((await n01.sync()).delivered, 1);
  assert.equal(hub.readings().length, 1);
});

test('a second sync while one is under way is the same one', async () => {
  const { notebooks: { n01 }, links } = createOffice(['n01']);
  n01.record(level(1.5));
  const [first, second] = await Promise.all([n01.sync(), n01.sync()]);
  assert.equal(first, second);
  assert.equal(links.n01.sent.filter(message => message.type === 'deliver').length, 1);
});

test('a change the hub can never take is put aside and the rest goes on', async () => {
  const { notebooks: { n01 }, hub } = createOffice(['n01'], { limits: { maxBytes: 900 } });
  n01.record(level(1));
  n01.record(level(2, { note: 'x'.repeat(400) }));
  const last = n01.record(level(3));
  // The limit of this hub leaves no room for a long note in signs of three bytes.
  const heavy = n01.record(level(4, { note: '海'.repeat(300) }));
  const result = await n01.sync();
  assert.equal(result.ok, true);
  assert.equal(result.delivered, 3);
  assert.ok(hub.reading(last));
  assert.equal(hub.reading(heavy), null);
  assert.deepEqual(n01.refused().map(({ op, reason }) => [op.reading, reason]), [[heavy, 'TOO_LARGE']]);
});

test('many changes go up in several batches and come down in several pages', async () => {
  const { notebooks: { n01, n02 }, links, time } = createOffice(['n01', 'n02'], { limits: { maxOps: 7, pageSize: 5 } });
  for (let nth = 0; nth < 30; nth++) {
    n01.record(level(nth));
    time.pass(MINUTE);
  }
  assert.equal((await n01.sync()).delivered, 30);
  assert.equal(links.n01.sent.filter(message => message.type === 'deliver').length, 5);
  assert.equal((await n02.sync()).received, 30);
  assert.ok(links.n02.sent.filter(message => message.type === 'pull').length >= 6);
  assert.deepEqual(n02.readings(), n01.readings());
});
