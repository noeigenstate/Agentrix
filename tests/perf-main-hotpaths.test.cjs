const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createEventStream } = require('../electron/shared/native-events.cjs');
const { createEvents } = require('../electron/features/codex-app-server/events.cjs');
const { registerWorkspaceIpc } = require('../electron/features/workspace/ipc.cjs');
const { WorkspaceStore } = require('../electron/state.cjs');

test('128 KiB in 1024 deltas serializes only the new text and small envelopes', () => {
  const stream = createEventStream({ agent: 'claude' }, () => {}), text = 'x'.repeat(128);
  const stringify = JSON.stringify;
  let bytes = 0;
  try {
    JSON.stringify = (...args) => { const json = stringify(...args); bytes += Buffer.byteLength(json); return json; };
    for (let i = 0; i < 1024; i++) stream.publish('item.delta', { channel: 'text', text }, { itemId: 'a' });
  } finally { JSON.stringify = stringify; }
  assert.equal(stream.snapshot().events[0].payload.content.text, text.repeat(1024));
  assert.ok(bytes < 1024 * 1024, 'serialized ' + bytes + ' bytes');
});

test('Codex keeps active commands and deduplicates evicted finals under the 4 MiB and 400 item limits', () => {
  for (const [output, count, kept] of [['中'.repeat(256 * 1024), 10, 5], ['ok', 401, 399]]) {
    const events = createEvents({}, () => {}, () => 1);
    events.notification('item/started', { item: { id: 'active', type: 'commandExecution', command: 'echo ok' } });
    const finish = id => events.notification('item/completed', { item: { id, type: 'commandExecution', command: 'echo ok', aggregatedOutput: output } });
    for (let i = 0; i < count; i++) finish(String(i));
    finish('0');
    events.notification('item/commandExecution/outputDelta', { itemId: '0', delta: 'late' });
    const { items, events: retained, lastSequence } = events.snapshot();
    assert.deepEqual([lastSequence, events.activity().count], [count + 1, 1]);
    const ids = ['active', ...Array.from({ length: kept }, (_, i) => String(count - kept + i))];
    for (const list of [items, retained]) assert.deepEqual(list.map(item => item.itemId), ids);
  }
});

test('Codex clips a large provider output at the same UTF-16 boundary before budgeting it', () => {
  const events = createEvents({}, () => {}, () => 1), text = 'a'.repeat(256 * 1024 - 1) + '😀';
  events.notification('item/completed', { item: { id: 'large', type: 'commandExecution', command: 'echo ok', aggregatedOutput: text + 'x'.repeat(5 * 1024 * 1024) } });
  assert.equal(events.snapshot().items[0].content.output, text.slice(0, -1));
});

test('acknowledging a project broadcasts only a successful change and never rearms completion', t => {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-ack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new WorkspaceStore(path.join(dir, 'workspace.json')), { project } = store.add(dir);
  const handlers = new Map(), changes = [];
  let broadcasts = 0;
  registerWorkspaceIpc({ handle: (name, fn) => handlers.set(name, fn), broadcast: () => broadcasts++,
    findProject(id) { if (id !== project.id) throw new Error('missing'); },
    acknowledgeProject(id) { const changed = store.acknowledge(id); changes.push(changed); return changed; } });
  const acknowledge = handlers.get('workspace:acknowledge');
  assert.throws(() => acknowledge('unknown'), /missing/);
  assert.equal(store.acknowledge('unknown'), false);
  store.expectCompletion(project.id);
  acknowledge(project.id);
  store.complete(project.id, 'done');
  acknowledge(project.id);
  acknowledge(project.id);
  assert.deepEqual([changes, broadcasts, project.unread, project.completionArmed], [[false, true, false], 1, 0, false]);
});
