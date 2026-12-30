// When Claude Code's stream fails or ends, a text still in the session's own queue never left the app: it comes back as not sent. One already
// handed to Claude Code may have been read and stays unknown. A role's stays unknown too: its run resumes with it (integration/dispatch.cjs).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');

// Claude Code takes the first text and leaves the rest in the session's queue.
async function* takesOne(prompt) {
  for await (const message of prompt) { yield message; await new Promise(() => {}); }
}
async function busySession(t, { owner = 'gui' } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-unsent-')), fake = fakeSdk({ auto: false, interruptResult: false }), events = [];
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { query } = fake.sdk, ready = Promise.withResolvers(), over = Promise.withResolvers();
  fake.sdk.query = input => { const run = query({ ...input, prompt: takesOne(input.prompt) }), { close } = run; return Object.assign(run, { close() { close(); over.resolve(); } }); };
  const session = createClaudeSession({ cwd, owner, agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'unsent', model: 'initial', effort: 'high', env: {} }, event => {
    events.push(event);
    if (event.type === 'routing.updated' && event.payload.observed.model) ready.resolve();
  }, { loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath,
    credentials: { read: () => 'sk-ant-api03-fake-test-value-never-real' }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } });
  t.after(() => session.close());
  await session.start();
  await session.send({ clientMessageId: 'written', text: 'written' });
  await ready.promise;
  await session.send({ clientMessageId: 'waiting', text: 'waiting' });
  const receipts = id => events.filter(event => event.type === 'input.receipt' && event.payload.clientMessageId === id).map(event => event.payload);
  return { session, fake, events, over: over.promise, receipts, last: id => receipts(id).at(-1) };
}

for (const how of ['fail', 'end']) test(`a stream that ${how}s gives back the text that never left the app and leaves the written one unknown`, async t => {
  const f = await busySession(t);
  f.fake[how](new Error('fake crash'));
  await f.over;
  assert.deepEqual([f.last('written').status, f.last('waiting').status], ['unknown', 'rejected']);
  assert.match(f.last('waiting').reason, /Claude Code/);
  await f.session.close();
  assert.deepEqual([f.receipts('waiting').map(({ status }) => status), f.fake.inputs.map(input => input.uuid)], [['queued', 'rejected'], ['written']]);
});

test('a stream that fails after a stop of the reply alone gives back what waited, before the stop and after it', async t => {
  const f = await busySession(t);
  await f.session.interrupt({ keepQueue: true });
  await f.session.send({ clientMessageId: 'later', text: 'later' });
  f.fake.fail(new Error('fake crash'));
  await f.over;
  assert.deepEqual(['written', 'waiting', 'later'].map(id => f.last(id).status), ['unknown', 'rejected', 'rejected']);
  assert.equal(f.fake.inputs.length, 1);
});

for (const how of ['fail', 'end']) test(`a role's text stays unknown when its stream ${how}s, so that its run resumes with it`, async t => {
  const f = await busySession(t, { owner: 'dispatch' });
  f.fake[how](new Error('fake crash'));
  await f.over;
  assert.deepEqual([f.last('written').status, f.last('waiting').status], ['unknown', 'unknown']);
});
