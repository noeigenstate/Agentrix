'use strict';
// A native Codex lead's turn, as its role tools read it and its batch is listed (lead-runs.cjs, router.cjs leadTurnEnded): followed
// through the real Codex app-server session and the session router. turn/started begins the turn, a message steered into it joins
// it, turn/completed or an interrupt ends it, and a completion of a turn that is no longer the current one ends nothing.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { readLeadTurn, leadTurnFile } = require('../electron/features/agents/lead-runs.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const SOON = 5000;

// A Codex app-server in memory whose turns end only when the test says so.
function codexPeer(root) {
  const wire = [];
  let current = null, serial = 0, out = null;
  const write = value => out.write(JSON.stringify(value) + '\n');
  const notify = (method, params) => write({ method, params: { threadId: 'thread-1', ...params } });
  function answer(message) {
    const { id, method, params: p } = message;
    wire.push(message);
    if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !p.threadId) return write({ id, error: { code: -32602 } });
    if (method === 'initialize') return write({ id, result: { userAgent: 'codex/0.166.0' } });
    if (method === 'thread/start') return write({ id, result: { thread: { id: 'thread-1', status: { type: 'idle' } }, model: 'model-a',
      reasoningEffort: 'high', serviceTier: null, sandbox: { type: p.sandbox === 'read-only' ? 'readOnly' : 'dangerFullAccess' } } });
    if (method === 'model/list') return write({ id, result: { data: [{ model: 'model-a', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
      defaultReasoningEffort: 'high', additionalSpeedTiers: [] }], nextCursor: null } });
    if (method === 'account/read') return write({ id, result: { account: null, requiresOpenaiAuth: true } });
    if (method === 'turn/start') {
      current = `turn-${++serial}`;
      write({ id, result: { turn: { id: current, status: 'inProgress', items: [] } } });
      return notify('turn/started', { turn: { id: current } });
    }
    // An inline review runs as a turn whose notices name a child turn and, as its root, the turn the reply gave.
    if (method === 'review/start') {
      current = `turn-${++serial}`;
      write({ id, result: { turn: { id: current, status: 'inProgress', items: [] }, reviewThreadId: 'thread-1' } });
      return notify('turn/started', { turn: { id: 'review-child', rootTurnId: current } });
    }
    if (method === 'turn/steer') return write({ id, result: { turnId: current } });
    if (method === 'turn/interrupt') {
      write({ id, result: {} });
      return notify('turn/completed', { turn: { id: p.turnId, status: 'interrupted', items: [] } });
    }
    write({ id, result: {} });
  }
  const spawn = () => {
    const child = new EventEmitter();
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
    child.kill = () => { child.exitCode = 0; queueMicrotask(() => { child.emit('exit', 0); child.emit('close', 0); }); };
    out = child.stdout;
    let buffer = '';
    child.stdin.on('data', chunk => {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) {
        const message = JSON.parse(buffer.slice(0, end));
        if (message.id !== undefined && message.method) answer(message);
      }
    });
    return child;
  };
  return { spawn, wire, notify, current: () => current, root };
}

function codexLead(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-codex-turn-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bootstrap = path.join(root, 'pane.json'), sessionKey = randomUUID(), ended = [], listeners = [];
  fs.writeFileSync(bootstrap, JSON.stringify({ sessionKey }), { mode: 0o600 });
  const peer = codexPeer(root);
  const factory = createCodexRuntime({ optionsHome: root, resolveExecutable: async () => 'fake-only', spawnProcess: peer.spawn });
  const router = createRouter({ codex: factory, claude: { facts: () => [] }, settings: { get: () => ({}) },
    emit: event => { for (const listen of listeners) listen(event); },
    terminal() { assert.fail('no terminal'); }, leadTurnEnded: (_spec, turn) => { ended.push(turn); },
    resolveSpec: id => ({ owner: 'gui', projectId: 'p', terminalId: id, agent: 'codex', cwd: root, env: { CODEX_HOME: root },
      bootstrapFile: bootstrap, sessionKey }) });
  t.after(() => router.close());
  let session;
  const send = (id, text) => router.send('pane', session, { clientMessageId: id, text }, 'owner');
  return { peer, root, bootstrap, ended, router, send, listeners, session: () => session,
    async start() { session = (await router.start('pane', { agent: 'codex' })).runtimeSessionId; },
    interrupt: () => router.interrupt('pane', session),
    turn: () => readLeadTurn(bootstrap),
    // Sends the owner's message that begins a turn; returns the turn's id as the role tools read it.
    async begun(text) {
      await send(randomUUID(), text);
      await waitFor(() => readLeadTurn(bootstrap)?.inputs.at(-1)?.text === text, 'the turn begins', SOON);
      return readLeadTurn(bootstrap).id;
    } };
}

test('Codex: turn/started begins the lead\'s turn, a steered message joins it, and turn/completed ends it and lists its batch', async t => {
  const lead = codexLead(t);
  await lead.start();
  const first = await lead.begun('Build the parser');
  await lead.send(randomUUID(), 'And its tests');
  assert.ok(lead.peer.wire.some(message => message.method === 'turn/steer'), 'the second message is steered into the running turn');
  await waitFor(() => lead.turn()?.inputs.length === 2, 'the steered message joins the turn', SOON);
  assert.equal(lead.turn().id, first);
  lead.peer.notify('turn/completed', { turn: { id: lead.peer.current(), status: 'completed', items: [] } });
  await waitFor(() => lead.ended.length === 1, 'the turn ends', SOON);
  assert.deepEqual(lead.ended, [first]);
  assert.equal(fs.existsSync(leadTurnFile(lead.bootstrap)), false);
});

test('Codex: an interrupt ends the lead\'s turn; a completion of a turn that is no longer current ends nothing', async t => {
  const lead = codexLead(t);
  await lead.start();
  const first = await lead.begun('First part');
  await lead.interrupt();
  await waitFor(() => lead.ended.length === 1, 'the interrupted turn ends', SOON);
  assert.deepEqual(lead.ended, [first]);
  const second = await lead.begun('Second part');
  assert.notEqual(second, first);
  // The first turn's completion again, as a late or repeated notice: Codex runs one turn at a time, so it is not this turn's end.
  lead.peer.notify('turn/completed', { turn: { id: 'turn-1', status: 'completed', items: [] } });
  await lead.send(randomUUID(), 'Steered after the stale completion');
  assert.equal(lead.peer.wire.at(-1).method, 'turn/steer', 'the running turn still runs');
  assert.equal(lead.turn()?.id, second);
  assert.deepEqual(lead.ended, [first]);
  lead.peer.notify('turn/completed', { turn: { id: lead.peer.current(), status: 'completed', items: [] } });
  await waitFor(() => lead.ended.length === 2, 'the current turn ends', SOON);
  assert.deepEqual(lead.ended, [first, second]);
});

test('Codex: a review\'s completion that names its child turn, with the current turn as its root, ends the lead\'s turn', async t => {
  const lead = codexLead(t);
  await lead.start();
  await lead.send(randomUUID(), '/review');
  await waitFor(() => lead.turn(), 'the review turn begins', SOON);
  const review = lead.turn().id;
  lead.peer.notify('turn/completed', { turn: { id: 'review-child', rootTurnId: lead.peer.current(), status: 'completed', items: [] } });
  await waitFor(() => lead.ended.length === 1, 'the review turn ends', SOON);
  assert.deepEqual(lead.ended, [review]);
});

// A role's end told while the lead's turn runs is steered into it (host.cjs → router.cjs → Codex turn/steer). Codex adds the message to
// the turn with no client ID, so no receipt names it later: the accepted steer itself says the lead took it.
test('Codex: a role\'s end steered into the running turn is told once, and stopping the session does not give it back to tell again', async t => {
  const lead = codexLead(t);
  await lead.start();
  await lead.begun('Start the roles');
  const s = { agent: 'codex', terminalId: 'pane', nativeStructured: true, nativeRuntimeSessionId: lead.session() }, told = [], released = [];
  const deps = { sessions: new Map([[s.terminalId, s]]), randomUUID, report: assert.ifError, routing: { seatsInfo: () => ({ conductor: true }) },
    hasRoleNotice: (_id, notice) => told.includes(notice.id), markRoleNotice: (_id, notice) => told.push(notice.id),
    everyRoleBatch: () => () => {}, nativeSessions: lead.router };
  Object.assign(deps, createNativeHost(deps));
  lead.listeners.push(event => deps.roleInputEvent(s, event));
  const run = randomUUID();
  await deps.roleEnded(s, { id: 'p', kind: 'local', path: lead.root }, { type: 'dispatch-end', id: run, reason: 'exit', exitCode: 0 },
    replay => released.push(replay));
  const steer = lead.peer.wire.at(-1);
  assert.equal(steer.method, 'turn/steer');
  lead.peer.notify('item/completed', { turnId: lead.peer.current(), item: { id: 'steered', type: 'userMessage', content: steer.params.input } });
  await waitFor(() => released.length === 1, 'the end is taken', SOON);
  assert.deepEqual([released, told], [[false], [run]], 'the end is recorded as told and its hold freed');
  await lead.router.stop('pane', lead.session());
  assert.deepEqual(released, [false], 'the stopped session gives no end back to be told again');
  const calls = lead.peer.wire.length;
  await deps.roleEnded(s, { id: 'p', kind: 'local', path: lead.root }, { type: 'dispatch-end', id: run, reason: 'exit', exitCode: 0 });
  assert.equal(lead.peer.wire.length, calls, 'the outbox\'s replay of the end wakes no one');
});
