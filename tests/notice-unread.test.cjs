// The end of a member that was only written to the lead's Claude Code is not told yet: when that CLI ends it goes again once the lead is back, unless the
// lead's saved conversation holds it or a turn began with it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');

// A lead whose host and notice journal are the real ones. saved: the ids its saved conversation holds. restart(): the app starts again on the same profile.
function lead(t, { agent = 'claude', kind = 'local' } = {}) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-notice-unread-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const project = { id: 'project', kind, path: directory }, sent = [], saved = new Set(), sessionId = randomUUID();
  const open = () => ({ agent, terminalId: 'pane', projectId: project.id, nativeStructured: true, nativeRuntimeSessionId: randomUUID(), sessionId, sessionKey: randomUUID(),
    ...(kind === 'local' && { roleDeliveryId: 'conversation' }) });
  const deps = { directory, sessions: new Map([['pane', open()]]), randomUUID, report: assert.ifError, routing: { seatsInfo: () => ({ conductor: true }) },
    store: { projects: [project], findTerminal: () => ({ project, record: {} }) },
    nativeSessions: { async send(_id, _runtime, { clientMessageId }) { sent.push(clientMessageId); return { clientMessageId, status: 'queued' }; },
      savedInputs: async (_id, ids) => new Set(ids.filter(id => saved.has(id))) } };
  const start = () => Object.assign(deps, createRoleNotices(deps), createNativeHost(deps));
  start();
  t.after(() => deps.discardRoleEnds('pane'));
  const emit = (type, payload, turnId) => deps.roleInputEvent(deps.sessions.get('pane'), { type, payload, turnId, transport: 'claude-sdk' });
  const app = { deps, sent, saved, emit,
    receipt: (status, clientMessageId = sent.at(-1)) => emit('input.receipt', { clientMessageId, status }),
    ended: id => deps.roleEnded(deps.sessions.get('pane'), project, { type: 'dispatch-end', id, reason: 'exit', exitCode: 0 }),
    told: id => deps.hasRoleNotice('pane', { id, kind: 'finished' }),
    stored: () => fs.readdirSync(directory, { recursive: true }).filter(name => /role-inputs.*\.json$/.test(name)).length,
    // The conversation is open again, in a process of its own.
    async back() {
      deps.sessions.set('pane', open());
      emit('session.state', { state: 'starting' }); emit('session.state', { state: 'idle' });
      await deps.flushRoleEnds('pane');
    },
    async restart() { start(); await app.back(); } };
  return app;
}

for (const kind of ['local', 'ssh']) test(`${kind}: a notice only written to a CLI that ended goes once more when the lead is back, and never where the saved conversation holds it`, async t => {
  for (const state of ['stopped', 'failed', 'disconnected']) for (const [holds, unknown] of [[false, false], [false, true], [true, true]]) {
    const app = lead(t, { kind }), id = randomUUID(), name = `${state}, ${holds ? 'saved' : 'not saved'}`;
    await app.ended(id);
    app.receipt('delivered');
    if (unknown) app.receipt('unknown');
    if (holds) app.saved.add(app.sent[0]);
    app.emit('session.state', { state });
    assert.deepEqual([app.told(id), app.deps.pendingRoleEnds('pane').size], [false, 1], `${name}: it waits`);
    assert.ok(app.stored() > 0);
    await app.back();
    assert.deepEqual([app.sent.length, app.told(id)], holds ? [1, true] : [2, false], name);
    if (!holds) { assert.notEqual(app.sent[1], app.sent[0]); app.receipt('delivered'); app.receipt('consumed'); }
    await app.back(); await app.ended(id);
    assert.deepEqual([app.sent.length, app.told(id), app.stored()], [holds ? 1 : 2, true, 0], `${name}: told, and nothing of it is kept`);
  }
});

test('the first of two writings is looked for too, and a pane restarted without a word of the end is the same', async t => {
  const app = lead(t), id = randomUUID();
  await app.ended(id);
  app.receipt('delivered');
  await app.back();
  app.receipt('delivered');
  app.emit('session.state', { state: 'failed' });
  app.saved.add(app.sent[0]);
  await app.back();
  assert.deepEqual([app.sent.length, app.told(id), app.stored()], [2, true, 0]);
});

test('after the app ended while a written notice was unread, the next start looks for it before it tells it again', async t => {
  for (const holds of [true, false]) {
    const app = lead(t), id = randomUUID();
    await app.ended(id);
    app.receipt('delivered');
    if (holds) app.saved.add(id);
    await app.restart();
    await app.ended(id);
    assert.deepEqual([app.sent.length, app.told(id)], holds ? [1, true] : [2, false]);
  }
});

test('one a turn began with is told, and so is one written to a CLI that says delivered as it begins on it', async t => {
  for (const [agent, started] of [['claude', true], ['codex', false], ['agy', false]]) {
    const app = lead(t, { agent }), id = randomUUID();
    await app.ended(id);
    if (started) app.emit('turn.started', { origin: 'automatic', clientMessageId: id }, 'turn');
    app.receipt('delivered');
    app.emit('session.state', { state: 'failed' });
    await app.back(); await app.ended(id);
    assert.deepEqual([app.sent.length, app.told(id), app.stored()], [1, true, 0], agent);
  }
});
