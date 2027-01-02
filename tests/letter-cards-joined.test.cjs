// The cards of letters after a join and a restart of the app, over the real router, host and letters file.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, split, handOver, settled, waitFor } = require('./positions-joined.test.cjs');

const cards = a => a.feed(a.manager).filter(line => /^task \d/.test(line));
const TASKS = ['task 1 delivered', 'task 2 delivered'];

// Two tasks handed over and read, then one lead again, idle.
async function joined(t) {
  const a = await split(t), { researcher } = a;
  for (const [index, title] of ['Blue', 'Red'].entries()) {
    await handOver(a, `make it ${title}`, title);
    await waitFor(() => a.letterOf(a.manager).length === index + 1, 'the letter');
    a.live(a.manager).say(`working on ${title}`);
    a.live(a.manager).finish();
  }
  const talk = a.live(researcher).spec, thread = a.host.store.findTerminal(researcher).record.restore.threadId, old = a.live(a.manager);
  assert.deepEqual(a.host.leadPositions.join(a.project.id), { ok: true });
  await waitFor(() => a.live(a.manager) !== old && a.live(a.manager)?.turn(), 'the turn of the note');
  a.live(a.manager).say('one lead');
  a.live(a.manager).finish();
  await settled(a);
  return Object.assign(a, { earlier: { agent: talk.agent, threadId: thread } });
}

test('after a join and a restart the one lead shows the letters in their places, once, also over older pages', async t => {
  const a = await joined(t);
  assert.deepEqual(cards(a), TASKS);
  await a.close();
  const b = await app(t, a.disk), feed = b.feed(b.manager);
  assert.deepEqual(cards(b), TASKS);
  const places = ['task 1 delivered', 'working on Blue', 'task 2 delivered', 'working on Red', 'one lead'].map(line => feed.indexOf(line));
  assert.deepEqual(places, [...places].sort((x, y) => x - y));
  await b.close();
  const c = await app(t, a.disk, { tail: 1 }), { runtimeSessionId, historyCursor } = c.native.snapshot(c.manager, { tail: true });
  assert.deepEqual(cards(c), []);
  const page = await c.native.historyPage(c.manager, runtimeSessionId, { cursor: historyCursor, limit: 100 });
  assert.deepEqual(page.events.filter(({ payload }) => payload.kind === 'letter').map(({ payload }) => payload.letter.no), [1, 2]);
  assert.deepEqual([b.reports, c.reports], [[], []]);
});

test('the Researcher’s conversation, opened again in the pane that stayed, shows them too; a pane opened since shows none', async t => {
  const a = await joined(t);
  const { threadId } = a.host.store.findTerminal(a.manager).record.restore;
  a.host.store.setRestore(a.manager, a.earlier);
  const other = a.host.store.addTerminal(a.project.id);
  await a.close();
  const b = await app(t, a.disk);
  assert.deepEqual(b.feed(b.manager), ['make it Blue', 'hand_over', 'task 1 delivered', 'make it Red', 'hand_over', 'task 2 delivered']);
  b.host.store.setRestore(other, { agent: 'claude', threadId });
  await b.native.start(other, { agent: 'claude', resume: true });
  const feed = b.feed(other);
  assert.deepEqual([feed.includes('working on Red'), feed.filter(line => /^task \d/.test(line)), b.reports], [true, [], []]);
});

test('a project that never had two positions reads no letters file for its conversation', async t => {
  const a = await app(t);
  await a.native.start(a.project.id, { agent: 'claude' });
  await a.say(a.project.id, 'hello');
  a.live(a.project.id).finish();
  await a.close();
  const b = await app(t, a.disk, { closed: true }), all = t.mock.method(b.letters, 'all');
  await b.native.start(b.project.id, { agent: 'claude', resume: true });
  assert.deepEqual([b.feed(b.project.id), all.mock.callCount(), fs.existsSync(path.join(a.disk.dir, 'letters')), b.reports], [['hello'], 0, false, []]);
});
