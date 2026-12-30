// The end of a member that was only written to the lead's Claude Code is not told yet: when that CLI ends it goes again once the lead is back, unless the
// lead's saved conversation holds it: that a turn began with it proves nothing. A system notice (a CI result, a risk reminder, a role wait) does the same.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { bindRoleConversation, leadRunRegistry, writeLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');

// A lead whose host and notice journal are the real ones. saved: the ids its saved conversation holds. restart(): the app starts again on the same profile.
function lead(t, { agent = 'claude', kind = 'local' } = {}) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-notice-unread-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const project = { id: 'project', kind, path: directory }, sent = [], texts = [], saved = new Set(), sessionId = randomUUID();
  const open = () => ({ agent, terminalId: 'pane', projectId: project.id, nativeStructured: true, nativeRuntimeSessionId: randomUUID(), sessionId, sessionKey: randomUUID(),
    ...(kind === 'local' && { roleDeliveryId: 'conversation' }) });
  const deps = { directory, sessions: new Map([['pane', open()]]), randomUUID, report: assert.ifError, routing: { seatsInfo: () => ({ conductor: true }) },
    store: { projects: [project], findTerminal: () => ({ project, record: {} }) },
    nativeSessions: { isOwnerStopped: () => app.stopped, stopTookBack: (_id, clientMessageId) => app.took.has(clientMessageId),
      switchState: () => ({ phase: app.phase }),
      async send(_id, _runtime, { clientMessageId, text }) { sent.push(clientMessageId); texts.push(text); return { clientMessageId, status: 'queued' }; },
      savedInputs: async (_id, ids) => new Set(ids.filter(id => saved.has(id))) } };
  const start = () => Object.assign(deps, createRoleNotices(deps), createNativeHost(deps));
  start();
  t.after(() => deps.discardRoleEnds('pane'));
  const emit = (type, payload, turnId) => deps.roleInputEvent(deps.sessions.get('pane'), { type, payload, turnId, transport: 'claude-sdk' });
  const app = { deps, sent, texts, saved, emit, took: new Set(), stopped: false, phase: 'stable',
    notify: system => deps.deliverSystemNotice(deps.sessions.get('pane'), project, { text: '[Agentrix] Notice.', ...system }),
    heard: key => deps.hasRoleNotice('pane', { id: key, kind: 'system' }),
    receipt: (status, clientMessageId = sent.at(-1)) => emit('input.receipt', { clientMessageId, status }),
    ended: (id, more) => deps.roleEnded(deps.sessions.get('pane'), project, { type: 'dispatch-end', id, reason: 'exit', exitCode: 0, ...more }),
    told: id => deps.hasRoleNotice('pane', { id, kind: 'finished' }),
    stored: () => fs.readdirSync(directory, { recursive: true }).filter(name => /role-inputs.*\.json$/.test(name)).length,
    async owner() { emit('turn.started', { origin: 'user' }, 'owner'); await deps.flushRoleEnds('pane'); },
    // The conversation is open again, in a process of its own.
    async back(more) {
      deps.sessions.set('pane', { ...open(), ...more });
      emit('session.state', { state: 'starting' }); emit('session.state', { state: 'idle' });
      await deps.flushRoleEnds('pane');
    },
    async restart(more) { start(); await app.back(more); } };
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

for (const kind of ['local', 'ssh']) test(`${kind}: one a turn began with is told only where that turn completed or the saved conversation holds it`, async t => {
  for (const state of ['stopped', 'failed', 'disconnected', null]) for (const proof of ['turn', 'saved', null]) {
    const app = lead(t, { kind }), id = randomUUID(), name = `${state}, ${proof ?? 'no proof'}`;
    await app.ended(id);
    app.emit('turn.started', { origin: 'automatic', clientMessageId: id }, 'turn');
    app.receipt('delivered');
    if (proof === 'turn') app.emit('turn.completed', { status: 'completed' }, 'turn');
    if (proof === 'saved') app.saved.add(id);
    if (state) app.emit('session.state', { state });
    assert.equal(app.told(id), proof === 'turn', name);
    app.stopped = true;
    await app.back();
    assert.equal(app.sent.length, 1, `${name}: not after a stop`);
    app.stopped = false;
    await app.deps.flushRoleEnds('pane');
    assert.deepEqual([app.sent.length, app.told(id)], proof ? [1, true] : [2, false], name);
    if (!proof) { app.receipt('delivered'); app.receipt('consumed'); }
    await app.back(); await app.ended(id);
    assert.deepEqual([app.sent.length, app.told(id), app.stored()], [proof ? 1 : 2, true, 0], `${name}: told, and nothing of it is kept`);
  }
});

test('one written to a CLI that says delivered as it begins on it is told', async t => {
  for (const agent of ['codex', 'agy']) for (const began of [false, true]) {
    const app = lead(t, { agent }), id = randomUUID();
    await app.ended(id);
    if (began) app.emit('turn.started', { origin: 'automatic', clientMessageId: id }, 'turn');
    app.receipt('delivered');
    app.emit('session.state', { state: 'failed' });
    await app.back(); await app.ended(id);
    assert.deepEqual([app.sent.length, app.told(id), app.stored()], [1, true, 0], agent);
  }
});

for (const kind of ['local', 'ssh']) test(`${kind}: a system notice only written to a CLI that ended goes once more when the lead is back, and never where the saved conversation holds it`, async t => {
  for (const state of ['stopped', 'failed', 'disconnected', null]) for (const holds of [false, true]) for (const began of [false, true]) {
    const app = lead(t, { kind }), name = `${state}, ${holds ? 'saved' : 'not saved'}, ${began ? 'its own turn' : 'in a turn'}`;
    let taken = 0;
    await app.notify({ key: 'risk-1', riskReceipt: () => taken++ });
    if (began) app.emit('turn.started', { origin: 'automatic', clientMessageId: app.sent[0] }, 'turn');
    app.receipt('delivered');
    if (holds) app.saved.add(app.sent[0]);
    if (state) app.emit('session.state', { state });
    assert.deepEqual([app.heard('risk-1'), taken], [false, 0], `${name}: nobody read it yet`);
    await app.back();
    assert.deepEqual([app.sent.length, app.heard('risk-1'), taken], holds ? [1, true, 1] : [2, false, 0], name);
    if (!holds) { app.receipt('delivered'); app.receipt('consumed'); }
    await app.back(); await app.notify({ key: 'risk-1' });
    assert.deepEqual([app.sent.length, app.heard('risk-1'), taken, app.stored()], [holds ? 1 : 2, true, 1, 0], `${name}: told, and nothing of it is kept`);
  }
});

test('after the app ended a CI result is told again by itself, and one its sender tells again is looked for first', async t => {
  for (const holds of [true, false]) for (const lasts of [true, false]) {
    const app = lead(t), system = { key: 'ci:1', text: '[Agentrix] CI watch 1234567 completed.', lasts };
    await app.notify(system);
    app.receipt('delivered');
    if (holds) app.saved.add(app.sent[0]);
    await app.restart();
    assert.equal(app.sent.length, lasts && !holds ? 2 : 1);
    await app.notify(system);
    assert.deepEqual([app.sent.length, app.heard('ci:1')], holds ? [1, true] : [2, false]);
    if (!holds) app.receipt('consumed');
    await app.restart();
    assert.deepEqual([app.sent.length, app.stored()], [holds ? 1 : 2, 0]);
  }
});

test('a written system notice that no longer applies, or is of another conversation, is not told again', async t => {
  for (const again of ['back', 'restart']) {
    const app = lead(t);
    await app.notify({ key: 'ci:1', lasts: true });
    app.receipt('delivered');
    app.emit('session.state', { state: 'failed' });
    await app[again]({ roleDeliveryId: 'another' });
    await app.back();
    assert.deepEqual([app.sent.length, app.stored()], [1, 0], again);
  }
  const app = lead(t);
  let over = false;
  await app.notify({ key: 'role-wait:1', expired: () => over });
  app.receipt('delivered');
  app.emit('session.state', { state: 'failed' });
  over = true;
  await app.back();
  assert.deepEqual([app.sent.length, app.heard('role-wait:1'), app.stored()], [1, false, 0]);
  // The same notice asked for again while it is on its way takes nothing from it.
  await app.notify({ key: 'ci:2', lasts: true });
  app.receipt('delivered');
  await app.notify({ key: 'ci:2', expired: () => true });
  app.saved.add(app.sent[1]);
  await app.restart();
  assert.deepEqual([app.sent.length, app.heard('ci:2')], [2, true]);
});

test('a written notice waits while the owner said stop or a switch is unanswered', async t => {
  for (const [key, value, over] of [['stopped', true, false], ['phase', 'staged', 'stable']]) {
    const app = lead(t);
    await app.notify({ key: 'ci:1', lasts: true });
    app.receipt('delivered');
    app.emit('session.state', { state: 'stopped' });
    app[key] = value;
    await app.back(); await app.restart();
    assert.equal(app.sent.length, 1, key);
    app[key] = over;
    await app.deps.flushRoleEnds('pane'); await app.deps.flushRoleEnds('pane');
    assert.equal(app.sent.length, 2, key);
  }
});

test('an interrupted turn and idle say nothing of a written notice: it waits for the owner, and goes then where the saved conversation does not hold it', async t => {
  for (const system of [false, true]) for (const began of [false, true]) for (const holds of [false, true]) {
    const app = lead(t), id = randomUUID(), name = `${system ? 'system' : 'member'}, ${began ? 'its own turn' : 'in a turn'}, ${holds ? 'saved' : 'not saved'}`;
    const heard = () => system ? app.heard(id) : app.told(id);
    await (system ? app.notify({ key: id }) : app.ended(id));
    if (began) app.emit('turn.started', { origin: 'automatic', clientMessageId: app.sent[0] }, 'turn');
    app.receipt('delivered');
    if (began) app.emit('turn.completed', { status: 'interrupted' }, 'turn'); else app.receipt('unknown');
    if (holds) app.saved.add(app.sent[0]);
    app.stopped = true;
    app.emit('session.state', { state: 'idle' });
    await app.deps.flushRoleEnds('pane');
    assert.deepEqual([app.sent.length, heard()], [1, false], `${name}: not after a stop`);
    app.stopped = false;
    app.emit('session.state', { state: 'idle' });
    await app.deps.flushRoleEnds('pane');
    assert.deepEqual([app.sent.length, heard()], [1, holds], name);
    await app.owner();
    assert.deepEqual([app.sent.length, heard()], holds ? [1, true] : [2, false], name);
    if (!holds) { assert.notEqual(app.sent[1], app.sent[0]); app.receipt('consumed'); }
    await app.back();
    assert.deepEqual([app.sent.length, heard(), app.stored()], [holds ? 1 : 2, true, 0], name);
  }
});

test('a notice that never left the app before its CLI failed goes once more when the lead is back, not while the owner said stop', async t => {
  for (const system of [false, true]) {
    const app = lead(t), id = randomUUID(), heard = () => system ? app.heard(id) : app.told(id);
    await (system ? app.notify({ key: id }) : app.ended(id));
    app.emit('turn.started', { origin: 'automatic', clientMessageId: app.sent[0] }, 'turn');
    app.stopped = true;
    app.receipt('rejected');
    app.emit('turn.completed', { status: 'unknown' }, 'turn');
    app.emit('session.state', { state: 'failed' });
    await app.back();
    assert.deepEqual([app.sent.length, heard()], [1, false], 'not after a stop');
    app.stopped = false;
    await app.back();
    assert.equal(app.sent.length, 2);
    assert.notEqual(app.sent[1], app.sent[0]);
    app.receipt('delivered'); app.receipt('consumed');
    await app.back();
    assert.deepEqual([app.sent.length, heard()], [2, true]);
  }
});

// A turn that failed with no word of the notice it was given.
async function fails(app) {
  app.emit('turn.started', { origin: 'automatic', clientMessageId: app.sent.at(-1) }, `turn-${app.sent.length}`);
  app.receipt('delivered');
  app.emit('turn.completed', { status: 'failed' }, `turn-${app.sent.length}`);
  app.emit('session.state', { state: 'idle' });
  await app.deps.flushRoleEnds('pane');
}
for (const kind of ['local', 'ssh']) test(`${kind}: a result the lead never read goes once with each start and is not told before a good turn`, async t => {
  for (const system of [false, true]) for (const again of ['restart', 'back']) for (const crash of [false, true]) {
    const app = lead(t, { kind }), id = randomUUID(), name = `${system ? 'system' : 'member'}, ${again}, ${crash ? 'crash' : 'failed turn'}`;
    const heard = () => system ? app.heard(id) : app.told(id);
    const say = () => system ? app.notify({ key: id, lasts: true }) : app.ended(id);
    const unread = async () => { if (!crash) return fails(app); app.receipt('delivered'); app.emit('session.state', { state: 'failed' }); };
    await say(); await unread();
    for (let start = 1; start <= 5; start++) {
      await app[again](); await say();
      assert.deepEqual([app.sent.length, heard()], [start + 1, false], `${name}: start ${start}`);
      await unread(); await unread(); await say();
      assert.deepEqual([app.sent.length, heard()], [start + 1, false], `${name}: a failure alone writes nothing`);
    }
    assert.equal(new Set(app.sent).size, 6, `${name}: each writing has an id of its own`);
    await app[again](); await say();
    app.receipt('delivered'); app.receipt('consumed');
    await app[again](); await say();
    assert.deepEqual([app.sent.length, heard(), app.stored()], [7, true, 0], name);
  }
});

test('after two crashes in a row the result goes with the message of the owner', async t => {
  for (const system of [false, true]) {
    const app = lead(t), id = randomUUID(), heard = () => system ? app.heard(id) : app.told(id);
    const crash = () => { app.receipt('delivered'); app.emit('session.state', { state: 'failed' }); };
    await (system ? app.notify({ key: id, lasts: true }) : app.ended(id)); crash();
    await app.back(); crash();
    await app.deps.flushRoleEnds('pane');
    assert.deepEqual([app.sent.length, heard()], [2, false]);
    await app.owner();
    assert.deepEqual([app.sent.length, heard()], [3, false]);
    app.receipt('delivered'); app.receipt('consumed');
    assert.deepEqual([heard(), app.stored()], [true, 0]);
  }
});

test('two CI results and a result of a member wait together, hold up no later one, and are told each by its own proof', async t => {
  const app = lead(t), [id, later] = [randomUUID(), randomUUID()], heard = () => [app.heard('ci:1'), app.heard('ci:2'), app.told(id)];
  const unread = async ids => { for (const input of ids) app.receipt('delivered', input); app.emit('session.state', { state: 'idle' }); };
  await app.notify({ key: 'ci:1', lasts: true }); await app.ended(id); await app.notify({ key: 'ci:2', lasts: true });
  for (let start = 1; start <= 3; start++) {
    await unread(app.sent.slice(-3));
    app.emit('session.state', { state: 'failed' });
    await app.deps.flushRoleEnds('pane');
    assert.deepEqual([app.sent.length, heard()], [start * 3, [false, false, false]]);
    await app.back();
    assert.equal(app.sent.length, start * 3 + 3, `start ${start}`);
  }
  const last = app.sent.slice(-3);
  await unread(last);
  for (const input of last) app.receipt('unknown', input);
  app.emit('session.state', { state: 'idle' }); await app.deps.flushRoleEnds('pane');
  await app.ended(later);
  assert.deepEqual([app.sent.length, app.sent.at(-1)], [13, later], 'a new one goes at once, alone');
  app.receipt('consumed');
  app.saved.add(last[0]);
  await app.owner();
  assert.deepEqual([app.sent.length, heard().filter(Boolean).length], [15, 1], 'the one the conversation holds is told, the others go again');
  for (const input of app.sent.slice(-2)) { app.receipt('delivered', input); app.receipt('consumed', input); }
  assert.deepEqual([heard(), app.stored()], [[true, true, true], 0]);
});

test('one that waits for the next start or the owner keeps nothing behind it', async t => {
  const app = lead(t), [first, second] = [randomUUID(), randomUUID()];
  await app.ended(first); await app.ended(second);
  app.receipt('delivered', first); app.receipt('unknown', first);
  app.receipt('delivered', second); app.receipt('rejected', second);
  app.emit('session.state', { state: 'idle' }); await app.deps.flushRoleEnds('pane');
  assert.equal(app.sent.length, 3, 'only the one that never left the app goes again');
  app.receipt('consumed');
  assert.deepEqual([app.told(first), app.told(second)], [false, true]);
});

test('of a batch only the results not written since the start go with a late one, and the others go with the owner', async t => {
  const app = lead(t), ids = [randomUUID(), randomUUID(), randomUUID()], s = app.deps.sessions.get('pane'), { directory } = app.deps, turn = randomUUID();
  const cwd = fs.mkdtempSync(path.join(directory, 'project-'));
  s.bootstrapFile = path.join(fs.mkdtempSync(path.join(directory, 'runtime-')), 'pane.json');
  fs.writeFileSync(s.bootstrapFile, JSON.stringify({ projectId: 'pane', projectPath: cwd, sessionKey: s.sessionKey }), { mode: 0o600 });
  s.roleDeliveryId = bindRoleConversation(s.bootstrapFile, s.agent, 'original').id;
  const record = { spec: { sessionKey: s.sessionKey }, ownerInputs: new Map(), leadTurn: { id: turn, state: 'automatic', inputs: [] } };
  writeLeadTurn(s.bootstrapFile, record);
  await leadRunRegistry(s.bootstrapFile, directory, new Map(), Date.now).save(ids.map(id => ({ id, cwd, calledAt: 1, batch: { id: turn } })));
  writeLeadTurn(s.bootstrapFile, { ...record, leadTurn: null });
  await app.deps.leadTurnEnded({ terminalId: 'pane', bootstrapFile: s.bootstrapFile, kind: 'local' }, turn);
  await app.ended(ids[0]); await app.ended(ids[1], { needsDecision: true });
  assert.equal(app.texts.length, 1);
  await fails(app);
  await app.ended(ids[2]); await app.deps.flushRoleEnds('pane');
  const named = () => ids.map(id => app.texts.at(-1).includes(id));
  assert.deepEqual([app.texts.length, named()], [2, [false, false, true]]);
  app.receipt('delivered'); app.receipt('consumed');
  await app.owner();
  assert.deepEqual([app.texts.length, named(), ids.map(app.told)], [3, [true, true, false], [false, false, true]]);
  app.receipt('delivered'); app.receipt('consumed'); await app.owner();
  assert.deepEqual([app.texts.length, ids.map(app.told), app.stored()], [3, [true, true, true], 0]);
});

test('a conversation that cannot be read: two writings in all count as told, across restarts too, and none that came back or was read not to be there', async t => {
  for (const kind of ['local', 'ssh']) for (const system of [false, true]) for (const again of ['owner', 'back', 'restart']) {
    const app = lead(t, { kind }), id = randomUUID(), { savedInputs } = app.deps.nativeSessions, name = `${kind}, ${system ? 'system' : 'member'}, ${again}`;
    const heard = () => system ? app.heard(id) : app.told(id);
    const next = async () => { await app[again](); if (!system) await app.ended(id); };
    await (system ? app.notify({ key: id, lasts: true }) : app.ended(id));
    await fails(app); await next();
    app.receipt('delivered'); app.receipt('rejected');
    await next();
    assert.deepEqual([app.sent.length, heard()], [3, false], name);
    app.deps.nativeSessions.savedInputs = async () => null;
    await fails(app); await app.deps.flushRoleEnds('pane');
    assert.deepEqual([app.sent.length, heard()], [3, false], `${name}: the first of unknown fate`);
    await next();
    assert.deepEqual([app.sent.length, heard()], [4, false], name);
    await fails(app); await next();
    assert.deepEqual([app.sent.length, heard(), app.stored()], [4, true, 0], name);
    app.deps.nativeSessions.savedInputs = savedInputs;
  }
});

test('one that came back unread uses up no repeat, and goes again by itself once for each turn of the owner and each start', async t => {
  const app = lead(t), id = randomUUID();
  const comesBack = async () => { app.receipt('delivered'); app.receipt('rejected'); app.emit('session.state', { state: 'idle' }); await settle(); };
  const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
  await app.ended(id);
  for (let step = 0; step < 5; step++) await comesBack();
  assert.equal(app.sent.length, 2, 'not without end on a CLI that takes nothing');
  app.emit('turn.started', { origin: 'user' }, 'owner'); await settle();
  assert.equal(app.sent.length, 3, 'the owner goes on');
  for (let step = 0; step < 5; step++) await comesBack();
  assert.equal(app.sent.length, 4);
  await app.back();
  assert.equal(app.sent.length, 5, 'a start');
  await fails(app); await fails(app);
  assert.deepEqual([app.sent.length, app.told(id)], [5, false], 'one that was read by nobody waits');
  await app.owner(); app.receipt('consumed');
  assert.deepEqual([app.sent.length, app.told(id), app.stored()], [6, true, 0]);
});

test('a saved conversation that cannot be read does not say the notice is not in it: it waits for the owner or a start before its repeat', async t => {
  for (const readable of [true, false]) for (const next of ['owner', 'back', 'restart']) {
    const app = lead(t), { savedInputs } = app.deps.nativeSessions, name = `${next}, ${readable ? 'read then' : 'never read'}`;
    app.deps.nativeSessions.savedInputs = async () => null;
    await app.notify({ key: 'ci:1', lasts: true }); await fails(app); await app.deps.flushRoleEnds('pane');
    assert.deepEqual([app.sent.length, app.heard('ci:1')], [1, false], name);
    if (readable) { app.deps.nativeSessions.savedInputs = savedInputs; app.saved.add(app.sent[0]); }
    if (next === 'restart') await app.restart();
    if (next === 'back') await app.back(); else app.emit('turn.started', { origin: 'user' }, 'owner');
    await app.deps.flushRoleEnds('pane');
    assert.deepEqual([app.sent.length, app.heard('ci:1')], readable ? [1, true] : [2, false], name);
  }
});

test('a CI result is kept from the moment it is accepted, and told once after a restart to the same conversation alone', async t => {
  const waits = { stopped: ['stopped', true], switching: ['phase', 'staged'], queued: null };
  for (const [name, state] of Object.entries(waits)) for (const conversation of ['conversation', 'another']) {
    const app = lead(t);
    if (state) app[state[0]] = state[1];
    await app.notify({ key: 'ci:1', text: '[Agentrix] CI watch 1234567 completed.', lasts: true });
    assert.deepEqual([app.sent.length, app.stored()], [state ? 0 : 1, 1], name);
    const before = app.sent.length;
    Object.assign(app, { stopped: false, phase: 'stable' });
    await app.restart({ roleDeliveryId: conversation });
    const same = conversation === 'conversation';
    assert.equal(app.sent.length - before, same ? 1 : 0, `${name}, ${conversation}`);
    if (same) { app.receipt('delivered'); app.receipt('consumed'); }
    await app.restart();
    assert.deepEqual([app.sent.length - before, app.heard('ci:1'), app.stored()], [same ? 1 : 0, same, 0], `${name}, ${conversation}: once`);
  }
});

test('Codex and Antigravity: a CI result is on the disk until the CLI has it, and told once after a restart to the same conversation alone', async t => {
  for (const agent of ['codex', 'agy']) for (const kind of ['local', 'ssh']) for (const step of ['stopped', 'queued', 'refused', 'delivered']) for (const same of [true, false]) {
    const app = lead(t, { agent, kind }), name = `${agent}, ${kind}, ${step}, ${same ? 'same' : 'another'} conversation`;
    app.stopped = step === 'stopped';
    await app.notify({ key: 'ci:1', lasts: true });
    if (['refused', 'delivered'].includes(step)) app.receipt('delivered');
    if (step === 'refused') app.receipt('rejected');
    const before = app.sent.length, goes = same && step !== 'delivered';
    assert.equal(app.stored(), step === 'delivered' ? 0 : 1, name);
    app.stopped = false;
    await app.restart(same ? {} : { roleDeliveryId: 'another', sessionId: randomUUID() });
    assert.equal(app.sent.length - before, goes ? 1 : 0, name);
    if (goes) { app.receipt('delivered'); app.receipt('consumed'); }
    await app.restart();
    assert.deepEqual([app.sent.length - before, app.heard('ci:1'), app.stored()], [goes ? 1 : 0, goes, 0], `${name}: once`);
  }
});

test('what a stop of the owner took back waits for the owner or a start, and a result that ends after the stop goes at once, alone', async t => {
  for (const agent of ['claude', 'codex']) for (const next of ['owner', 'joined', 'back', 'restart']) {
    const app = lead(t, { agent }), [id, later] = [randomUUID(), randomUUID()], name = `${agent}, ${next}`;
    await app.ended(id); await app.notify({ key: 'ci:1', lasts: true });
    app.took = new Set(app.sent);
    for (const input of [...app.sent]) app.receipt('rejected', input);
    const idle = async () => { app.emit('session.state', { state: 'idle' }); await app.deps.flushRoleEnds('pane'); };
    await idle(); await app.ended(id); await idle();
    assert.equal(app.sent.length, 2, `${name}: not after a stop`);
    await app.ended(later);
    assert.deepEqual([app.sent.length, app.sent.at(-1)], [3, later], name);
    app.receipt('delivered'); app.receipt('consumed'); await idle();
    assert.equal(app.sent.length, 3, `${name}: nor with that later one`);
    if (next !== 'owner') app.took.clear();
    if (next === 'joined') await idle(); else await app[next]();
    if (next === 'restart') await app.ended(id);
    assert.equal(app.sent.length, 5, name);
    for (const input of app.sent.slice(-2)) { app.receipt('delivered', input); app.receipt('consumed', input); }
    await app.owner();
    assert.deepEqual([app.sent.length, app.told(id), app.heard('ci:1'), app.stored()], [5, true, true, 0], name);
  }
});

test('a system notice never written goes to the conversation it was accepted in and to no other', async t => {
  for (const agent of ['claude', 'codex']) for (const conversation of ['conversation', 'another']) {
    const app = lead(t, { agent });
    app.stopped = true;
    await app.notify({ key: 'risk-1' });
    app.stopped = false;
    await app.back({ roleDeliveryId: conversation });
    await app.back();
    assert.equal(app.sent.length, conversation === 'another' ? 0 : 1, `${agent}, ${conversation}`);
  }
});
test('the records of earlier versions are read, and they read these', async t => {
  const app = lead(t), id = randomUUID(), file = () => fs.readdirSync(app.deps.directory, { recursive: true }).find(name => name.endsWith('given.json'));
  await app.ended(id); app.receipt('delivered');
  app.stopped = true;
  await app.notify({ key: 'ci:1', lasts: true });
  const written = path.join(app.deps.directory, file()), rows = JSON.parse(fs.readFileSync(written, 'utf8'));
  assert.deepEqual(rows.map(row => row.slice(0, 2)), [[id, [`finished:${id}`]], ['system:ci:1', []]], 'one not written yet names nothing an earlier version looks for');
  // As version 1.7.5-beta.12 saves what it read.
  fs.writeFileSync(written, JSON.stringify(rows.map(row => row.slice(0, 2))));
  app.stopped = false; app.saved.add(id);
  await app.restart(); await app.ended(id);
  assert.deepEqual([app.sent.length, app.told(id), app.stored()], [1, true, 0]);
  // Two writings version 1.7.5-beta.12 was refused, whose rows it left there.
  for (const readable of [true, false]) {
    const next = lead(t), member = randomUUID();
    await next.ended(member); next.receipt('delivered');
    const saved = path.join(next.deps.directory, fs.readdirSync(next.deps.directory, { recursive: true }).find(name => name.endsWith('given.json')));
    fs.writeFileSync(saved, JSON.stringify([[member, [`finished:${member}`]], [randomUUID(), [`finished:${member}`]]]));
    if (!readable) next.deps.nativeSessions.savedInputs = async () => null;
    await next.restart(); await next.ended(member);
    assert.deepEqual([next.sent.length, next.told(member)], [2, false], `it is sent, ${readable ? 'read' : 'not read'}`);
  }
});
