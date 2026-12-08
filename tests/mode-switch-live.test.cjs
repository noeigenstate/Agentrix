require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { modeNote } = require('../electron/features/routing/mode-notes.cjs');
const { updateBootstrapMode } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { OWN_AGENTS_LIMIT } = require('../electron/features/agent-projection/codex.cjs');

// 1 when a thread config carries every limit that stops Codex's own sub-agents, 0 when it carries none.
const limited = config => Object.keys(OWN_AGENTS_LIMIT).filter(key => config[key] === OWN_AGENTS_LIMIT[key]).length / Object.keys(OWN_AGENTS_LIMIT).length;

// An in-process Codex peer: it records every request, and a stopped turn ends as Codex ends one.
let turns = 0;
function server(cwd) {
  const child = new EventEmitter(), requests = [];
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
  child.kill = () => { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); };
  const send = message => child.stdout.write(JSON.stringify(message) + '\n');
  const thread = id => ({ thread: { id, turns: [], cwd, status: { type: 'idle' } }, cwd, model: 'gpt-6.1-sol', reasoningEffort: 'high', serviceTier: 'default',
    sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' });
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    for (const line of bytes.toString().trim().split('\n')) {
      const request = JSON.parse(line); if (request.id == null) continue;
      requests.push(request);
      queueMicrotask(() => {
        const params = request.params || {};
        // The capability probe names these methods with no thread: a known method answers that the thread is missing.
        const threadless = ['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(request.method) && !params.threadId;
        if (threadless) return send({ id: request.id, error: { code: -32602, message: 'missing threadId' } });
        const result = request.method === 'initialize' ? { userAgent: 'codex/0.174.0' }
          : request.method === 'thread/start' ? thread('lead-thread') : request.method === 'thread/resume' ? thread(params.threadId)
            : request.method === 'thread/turns/list' ? { data: [], nextCursor: null }
              : request.method === 'turn/start' ? { turn: { id: peer.turn = 'turn-' + ++turns, status: 'inProgress', items: [] } } : {};
        send({ id: request.id, result });
        if (request.method === 'turn/interrupt') send({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted', items: [] } } });
      });
    }
    done();
  } });
  const peer = { child, requests, turn: null, notify: (method, params) => send({ method, params: { threadId: 'lead-thread', turnId: peer.turn, ...params } }) };
  return peer;
}
async function until(predicate) {
  for (let n = 0; n < 400; n++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error('offline peer timeout');
}

test('a mode switch stops the running turn at once and reopens a Codex lead for the mode, but never cuts off a command of its own', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-mode-live-')), bootstrapFile = path.join(root, 'lead.json'), peers = [];
  updateBootstrapMode(bootstrapFile, false);
  const provider = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => { peers.push(server(root)); return peers.at(-1).child; } });
  const router = createRouter({ codex: provider, claude: { facts: () => [{ name: 'key', reason: { code: 'claude.no_key' } }] }, emit() {}, settings: { get: () => ({}) },
    resolveSpec: () => ({ terminalId: 't', projectId: 'p', owner: 'gui', cwd: root, bootstrapFile, env: { CODEX_HOME: root, PATH: '' } }) });
  t.after(async () => { await router.close(); fs.rmSync(root, { force: true, recursive: true }); });
  const { runtimeSessionId } = await router.start('t', { agent: 'codex' });
  // Stops of a turn: the capability probe names the method too, with no thread.
  const stops = peer => peer.requests.filter(request => request.method === 'turn/interrupt' && request.params?.threadId).length;
  const opened = peer => peer.requests.find(request => ['thread/start', 'thread/resume'].includes(request.method) && request.params?.config);

  assert.equal(await router.applyMode('t'), false, 'an idle session in the mode it opened in has nothing to stop or reopen');
  assert.equal(peers.length, 1);
  assert.equal(limited(opened(peers[0]).params.config), 0);
  assert.equal(await router.applyMode('unknown'), false);

  await router.send('t', runtimeSessionId, { clientMessageId: 'task', text: 'a long task' }, 'owner');
  await until(() => router.snapshot('t').state === 'running');
  updateBootstrapMode(bootstrapFile, true);
  assert.equal(await router.applyMode('t'), true, 'the running turn was stopped');
  assert.equal(stops(peers[0]), 1);
  assert.equal(peers.length, 2, 'and the thread reopened in a fresh app-server');
  const resumed = opened(peers[1]);
  assert.deepEqual([resumed.method, resumed.params.threadId, limited(resumed.params.config)], ['thread/resume', 'lead-thread', 1]);
  assert.equal(router.snapshot('t').state, 'idle');
  const ends = router.snapshot('t').events.filter(event => event.type === 'turn.completed');
  assert.deepEqual(ends.map(event => event.payload.status), ['interrupted']);

  // The session carries on in the same conversation: the next message is a turn of the reopened thread.
  await router.send('t', runtimeSessionId, { clientMessageId: 'note', text: 'carry on' }, 'system');
  const turn = () => peers[1].requests.find(request => request.method === 'turn/start' && request.params?.input);
  await until(turn);
  assert.equal(turn().params.threadId, 'lead-thread');

  // That turn has a command of its own running when the owner switches back: it is not cut off, and the thread is left open.
  await until(() => router.snapshot('t').state === 'running');
  peers[1].notify('item/started', { item: { id: 'build', type: 'commandExecution', command: 'npm run build', status: 'inProgress' } });
  await until(() => router.snapshot('t').events.some(event => event.itemId === 'build'));
  updateBootstrapMode(bootstrapFile, false);
  assert.equal(await router.applyMode('t'), false, 'nothing was stopped');
  assert.deepEqual([stops(peers[1]), peers.length, router.snapshot('t').state], [0, 2, 'running']);
  // The command and the turn end by themselves, and the next turn opens with the sub-agents back.
  peers[1].notify('item/completed', { item: { id: 'build', type: 'commandExecution', command: 'npm run build', status: 'completed', exitCode: 0 } });
  peers[1].notify('turn/completed', { turn: { id: peers[1].turn, status: 'completed', items: [] } });
  await until(() => router.snapshot('t').state === 'idle');
  await router.send('t', runtimeSessionId, { clientMessageId: 'after', text: 'next' }, 'owner');
  await until(() => peers.length === 3 && peers[2].requests.some(request => request.method === 'turn/start' && request.params?.input));
  assert.deepEqual([opened(peers[2]).method, limited(opened(peers[2]).params.config)], ['thread/resume', 0]);
});

test('the host stops the turn and applies the mode before the note, and the note says a turn was stopped', async () => {
  const order = [], reported = [];
  const s = { nativeStructured: true, nativeRuntimeSessionId: 'runtime', terminalId: 't', sessionId: 'session', agent: 'codex' };
  const deps = { report: error => reported.push(error), randomUUID: () => 'note-id',
    adapterOf: () => ({ notes: { message: text => ({ send: text }) } }),
    routing: { modeNote: (_project, _session, _agent, stopped) => { order.push('note'); return modeNote(true, 'guide.md', false, stopped); } },
    nativeSessions: { applyMode: async id => { order.push('apply:' + id); await new Promise(resolve => setImmediate(resolve)); order.push('applied'); return true; },
      send: async (id, runtimeSessionId, message, source) => { order.push('send'); deps.sent = { id, runtimeSessionId, message, source }; } } };
  const { tellMode } = createNativeHost(deps);
  tellMode(s, { id: 'p' });
  await until(() => deps.sent);
  assert.deepEqual(order, ['apply:t', 'applied', 'note', 'send']);
  assert.deepEqual([deps.sent.id, deps.sent.runtimeSessionId, deps.sent.source, deps.sent.message.clientMessageId], ['t', 'runtime', 'system', 'note-id']);
  assert.match(deps.sent.message.text, /conductor mode/);
  assert.match(deps.sent.message.text, /own sub-agent tools are off in this mode: start_role is the only way/);
  assert.match(deps.sent.message.text, /stopped your running turn to apply this: carry that work on in this mode/);
  assert.doesNotMatch(modeNote(true, 'guide.md'), /stopped your running turn/, 'an idle session is told the mode alone');
  assert.match(modeNote(false, null, false, true), /native mode.*stopped your running turn/);

  // A session that cannot take the mode is still told it: the failure is reported, not swallowed with the note.
  deps.sent = null; deps.nativeSessions.applyMode = async () => { throw new Error('turn_active'); };
  tellMode(s, { id: 'p' });
  await until(() => deps.sent);
  assert.deepEqual(reported.map(error => error.message), ['turn_active']);
  assert.doesNotMatch(deps.sent.message.text, /stopped your running turn/);
});

test('a Codex turn never starts in conductor mode on a thread that still has its own sub-agents, whoever switched the mode', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-mode-turn-')), bootstrapFile = path.join(root, 'lead.json'), peers = [];
  updateBootstrapMode(bootstrapFile, false);
  const provider = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => { peers.push(server(root)); return peers.at(-1).child; } });
  const session = provider.create({ terminalId: 't', projectId: 'p', runtimeSessionId: 'r', owner: 'gui', cwd: root, bootstrapFile, env: { CODEX_HOME: root, PATH: '' } }, () => {});
  t.after(async () => { await session.close(); fs.rmSync(root, { force: true, recursive: true }); });
  await session.start();
  const turns = peer => peer.requests.filter(request => request.method === 'turn/start' && request.params?.input);
  // The mode file changes and nobody tells the session: a lead switch that was cancelled, a failed stop, a lost note.
  updateBootstrapMode(bootstrapFile, true);
  await session.send({ clientMessageId: 'next', text: 'go on' });
  assert.deepEqual([turns(peers[0]).length, peers.length, turns(peers[1]).length], [0, 2, 1], 'the thread reopened before the turn, which runs in the fresh app-server');
  const order = peers[1].requests.map(request => request.method).filter(method => ['thread/resume', 'turn/start'].includes(method));
  assert.deepEqual([order[0], order.at(-1)], ['thread/resume', 'turn/start']);
  assert.equal(limited(peers[1].requests.find(request => request.method === 'thread/resume' && request.params.config).params.config), 1);
});
