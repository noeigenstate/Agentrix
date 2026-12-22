require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createModeChanges } = require('../electron/features/native-session/mode-change.cjs');
const { validEvent, validModeAnswer } = require('../electron/features/native-session/validate.cjs');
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

test('a mode switch stops the running turn at once and reopens a Codex lead for the mode; with work of its own running it asks first, and stopping ends that work', async t => {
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

  // That turn has a command and a sub-agent of its own running when the owner switches back: the owner is asked, and nothing is stopped meanwhile.
  await until(() => router.snapshot('t').state === 'running');
  peers[1].notify('item/started', { item: { id: 'build', type: 'commandExecution', command: 'npm run build', status: 'inProgress' } });
  peers[1].notify('item/started', { item: { id: 'helper', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child-thread' } });
  const asked = () => router.snapshot('t').events.findLast(event => event.type === 'mode.updated')?.payload;
  await until(() => router.snapshot('t').events.some(event => event.itemId === 'build'));
  updateBootstrapMode(bootstrapFile, false);
  let outcome;
  const change = router.applyMode('t').then(value => { outcome = value; });
  await until(() => asked()?.background.count === 2);
  assert.deepEqual([asked().phase, asked().reason, outcome], ['awaiting-choice', null, undefined]);
  assert.equal(validEvent(router.snapshot('t').events.findLast(event => event.type === 'mode.updated')), true, 'a window that opens now is given the question');
  assert.deepEqual([stops(peers[1]), peers.length, router.snapshot('t').state], [0, 2, 'running']);
  // Stopping ends the command with its turn and the sub-agent with its app-server, and the thread reopens with the sub-agents back.
  const { changeId, requestId } = asked();
  assert.deepEqual(router.answer('t', runtimeSessionId, requestId, { mode: { changeId, requestId: 'another', action: 'now' } }), { accepted: false });
  assert.deepEqual(router.answer('t', runtimeSessionId, requestId, { mode: { changeId, requestId, action: 'now' } }), { accepted: true });
  await change;
  assert.deepEqual([outcome, stops(peers[1]), peers.length, asked().phase, router.snapshot('t').state], [true, 1, 3, 'stable', 'idle']);
  assert.deepEqual([opened(peers[2]).method, limited(opened(peers[2]).params.config)], ['thread/resume', 0]);
  // Nothing of the stopped work is counted any more: the next switch finds an idle session and asks nothing.
  updateBootstrapMode(bootstrapFile, true);
  assert.equal(await router.applyMode('t'), false);
  assert.deepEqual([peers.length, limited(opened(peers[3]).params.config)], [4, 1]);
});

test('the host stops the turn and applies the mode before the note, and the note says a turn was stopped', async () => {
  const order = [], reported = [], taken = Promise.withResolvers();
  const s = { nativeStructured: true, nativeRuntimeSessionId: 'runtime', terminalId: 't', sessionId: 'session', agent: 'codex' };
  const deps = { report: error => reported.push(error), randomUUID: () => 'note-id',
    adapterOf: () => ({ notes: { message: text => ({ send: text }) } }),
    routing: { modeNote: (_project, _session, _agent, stopped) => { order.push('note'); return modeNote(true, 'guide.md', false, stopped); } },
    nativeSessions: { applyMode: async id => { order.push('apply:' + id); await taken.promise; order.push('applied'); return true; },
      send: async (id, runtimeSessionId, message, source) => { order.push('send'); deps.sent = { id, runtimeSessionId, message, source }; return { status: 'delivered' }; } } };
  const { tellMode } = createNativeHost(deps);
  tellMode(s, { id: 'p' });
  assert.deepEqual(order, ['apply:t'], 'the note waits for the mode to be taken');
  taken.resolve();
  await until(() => deps.sent);
  assert.deepEqual(order, ['apply:t', 'applied', 'note', 'send']);
  assert.deepEqual([deps.sent.id, deps.sent.runtimeSessionId, deps.sent.source, deps.sent.message.clientMessageId], ['t', 'runtime', 'system', 'note-id']);
  assert.match(deps.sent.message.text, /conductor mode/);
  assert.match(deps.sent.message.text, /sub-agents are off\. start_role is the only way to get a helper/);
  assert.match(deps.sent.message.text, /stopped your running turn to apply this: carry that work on in this mode/);
  assert.doesNotMatch(modeNote(true, 'guide.md'), /stopped your running turn/, 'an idle session is told the mode alone');
  assert.match(modeNote(false, null, false, true), /native mode.*stopped your running turn/);

  // A session that cannot take the mode is still told it: the failure is reported, not swallowed with the note.
  deps.sent = null; deps.nativeSessions.applyMode = async () => { throw new Error('turn_active'); };
  tellMode(s, { id: 'p' });
  await until(() => deps.sent);
  assert.deepEqual(reported.map(error => error.message), ['turn_active']);
  assert.doesNotMatch(deps.sent.message.text, /stopped your running turn/);

  // A change the owner took back, or whose session ended while it waited for the owner, tells nothing: the change after it, which
  // takes the same way a step behind, is the one whose note is sent, and it is the only one.
  deps.sent = null; order.length = 0; deps.nativeSessions.applyMode = async () => { order.push('dropped'); return null; };
  tellMode(s, { id: 'p' });
  deps.nativeSessions.applyMode = async () => { order.push('next'); return true; };
  tellMode(s, { id: 'p' });
  await until(() => deps.sent);
  assert.deepEqual(order, ['dropped', 'next', 'note', 'send']);
  assert.match(deps.sent.message.text, /stopped your running turn/, 'the note is the later change’s');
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

// One session as the mode change sees it: what runs in it, and every call that stops or reopens something, in order.
function change({ count = 0, turn = false } = {}) {
  const events = [], calls = [];
  // turnStop: what the runtime's confirmation of a stopped turn waits for; the stop is asked and confirmed a step later, never at once.
  const record = { turnActive: turn, count, alive: true, phase: null, stuck: false, turnStop: Promise.resolve(), runtime: {
    activity: () => ({ known: true, count: record.count }),
    async stopBackground() { calls.push('background'); if (record.stuck) throw new Error('background_stop_unconfirmed'); record.count = 0; },
    async applyMode() { calls.push('mode'); } } };
  const changes = createModeChanges({ live: session => session.alive, switchPhase: session => session.phase, pollMs: 5,
    async stopTurn(session) { calls.push('turn'); await session.turnStop; session.turnActive = false; },
    publish: (_session, type, payload) => events.push({ type, ...payload }) });
  const apply = (leaving = false) => { const run = { outcome: undefined }; run.done = changes.apply(record, leaving).then(value => { run.outcome = value; }); return run; };
  const answer = (action, asked = events.at(-1)) => changes.answer(record, { changeId: asked.changeId, requestId: asked.requestId, action }).accepted;
  return { record, changes, events, calls, apply, answer, asked: () => events.at(-1) };
}

test('a mode switch on a session with work in the background asks the owner; stopping ends the turn and the background work, then the mode is taken', async () => {
  const session = change({ count: 2, turn: true }), run = session.apply();
  const asked = session.asked();
  assert.deepEqual([asked.type, asked.phase, asked.background, asked.reason, typeof asked.requestId], ['mode.updated', 'awaiting-choice', { known: true, count: 2 }, null, 'string']);
  // The look the question's own timer takes at the session, as often as it likes: with the work still running it changes nothing.
  for (let looks = 0; looks < 4; looks++) session.changes.observe(session.record);
  assert.deepEqual([session.calls, run.outcome, session.changes.state(session.record).phase, session.events.length], [[], undefined, 'awaiting-choice', 1],
    'nothing is stopped or told until the owner answers');
  assert.equal(session.changes.answer(session.record, { changeId: asked.changeId, requestId: 'another', action: 'now' }).accepted, false);
  assert.equal(session.answer('now'), true);
  assert.equal(session.answer('now', asked), false, 'one answer per question');
  await run.done;
  assert.deepEqual([run.outcome, session.calls], [true, ['turn', 'background', 'mode']]);
  assert.deepEqual([session.asked().phase, session.asked().requestId, session.changes.state(session.record)], ['stable', null, null]);
  for (const answer of [{ mode: { changeId: 1, requestId: 'r', action: 'now' } }, { mode: { changeId: 1, requestId: 'r', action: 'wait' } }]) assert.equal(validModeAnswer(answer), true);
  const mode = { changeId: 1, requestId: 'r', action: 'now' };
  for (const answer of [{ mode: { ...mode, action: 'retry' } }, { mode: { changeId: 1, requestId: 'r' } }, { mode, decision: 'allow' }]) assert.equal(validModeAnswer(answer), false);
});

test('waiting leaves everything running until the background work has ended, then stops a turn still running and takes the mode', async () => {
  const session = change({ count: 2, turn: true }), run = session.apply(), first = session.asked();
  assert.equal(session.answer('wait'), true);
  assert.deepEqual([session.asked().phase, session.asked().requestId === first.requestId, session.calls], ['waiting-background', true, []]);
  assert.equal(session.answer('wait'), false, 'it is waiting already');
  session.record.count = 1; session.changes.observe(session.record);
  assert.deepEqual([session.asked().background.count, session.calls, run.outcome], [1, [], undefined], 'the card follows what is still running');
  session.record.count = 0; session.changes.observe(session.record);
  await run.done;
  assert.deepEqual([run.outcome, session.calls, session.asked().phase], [true, ['turn', 'mode'], 'stable'], 'background work that ended is not stopped again');

  // A turn that ended by itself leaves nothing to stop, and the session is told the mode alone.
  const quiet = change({ count: 1, turn: true }), later = quiet.apply();
  quiet.answer('wait'); quiet.record.turnActive = false; quiet.record.count = 0; quiet.changes.observe(quiet.record);
  await later.done;
  assert.deepEqual([later.outcome, quiet.calls], [false, ['mode']]);

  // While it waits the owner can still stop it.
  const hurried = change({ count: 1, turn: true }), now = hurried.apply();
  hurried.answer('wait'); assert.equal(hurried.answer('now'), true);
  await now.done;
  assert.deepEqual([now.outcome, hurried.calls], [true, ['turn', 'background', 'mode']]);
});

test('background work that ends by itself while the question is open closes the question, and the switch goes on once', async () => {
  const session = change({ count: 1, turn: true }), run = session.apply(), asked = session.asked();
  session.record.count = 0;
  await run.done;
  assert.deepEqual([run.outcome, session.calls, session.asked().phase], [true, ['turn', 'mode'], 'stable'], 'seen without any event of the session');
  assert.equal(session.answer('now', asked), false, 'the question is gone');
});

test('switching back before choosing takes the question away and tells the session nothing; a later switch asks anew', async () => {
  const session = change({ count: 1, turn: true }), first = session.apply(), asked = session.asked(), back = session.apply();
  await Promise.all([first.done, back.done]);
  assert.deepEqual([first.outcome, back.outcome, session.calls, session.asked().phase], [null, null, [], 'stable']);
  const again = session.apply();
  assert.deepEqual([session.asked().phase, session.asked().changeId > asked.changeId, session.asked().requestId !== asked.requestId], ['awaiting-choice', true, true]);
  assert.equal(session.answer('now', asked), false, 'the answer to the question taken back is not one to the new question');
  assert.equal(session.answer('wait'), true);
  session.apply();
  await again.done;
  assert.deepEqual([again.outcome, session.calls], [null, []], 'a question waiting for the background work is taken back the same way');
});

test('a second switch while the first is stopping waits for it: each is applied once, in order, and no choice is lost', async () => {
  const session = change({ turn: true }), first = session.apply(), second = session.apply();
  await Promise.all([first.done, second.done]);
  assert.deepEqual([first.outcome, second.outcome, session.calls, session.events], [true, false, ['turn', 'mode', 'mode'], []], 'no background work, no question');

  const asked = change({ count: 1, turn: true }), chosen = asked.apply();
  assert.equal(asked.answer('now'), true);
  const next = asked.apply();
  await Promise.all([chosen.done, next.done]);
  assert.deepEqual([chosen.outcome, next.outcome, asked.calls], [true, false, ['turn', 'background', 'mode', 'mode']], 'the stop the owner chose is finished, not taken back');
});

test('a session that ended or was replaced drops its question; one a lead switch took over is told as any session in a switch', async () => {
  const ended = change({ count: 1, turn: true }), run = ended.apply();
  ended.record.alive = false; ended.changes.observe(ended.record);
  await run.done;
  assert.deepEqual([run.outcome, ended.calls, ended.asked().phase], [null, [], 'stable']);

  const moved = change({ count: 1, turn: true }), other = moved.apply();
  moved.record.phase = 'awaiting-choice';
  await other.done;
  assert.deepEqual([other.outcome, moved.calls, moved.asked().phase], [false, [], 'stable'], 'the lead switch asks about the background work itself');

  // A lead being moved to another CLI is never asked here, and only the turn its switch waits for is stopped.
  const leaving = change({ count: 2, turn: true }), left = leaving.apply(true);
  await left.done;
  assert.deepEqual([left.outcome, leaving.calls, leaving.events], [false, [], []]);
  const waited = change({ turn: true }), freed = waited.apply(true);
  await freed.done;
  assert.deepEqual([freed.outcome, waited.calls], [false, ['turn']], 'not reopened: its successor opens in the mode');

  const closing = change({ count: 1 }), open = closing.apply();
  closing.changes.close();
  await open.done;
  assert.deepEqual([open.outcome, closing.asked().phase], [null, 'stable']);
});

test('a stop that cannot be confirmed asks again with what is still running, and the turn it stopped is still told', async () => {
  const session = change({ count: 2, turn: true }), run = session.apply(), first = session.asked();
  session.record.stuck = true;
  assert.equal(session.answer('now'), true);
  await until(() => session.asked().reason === 'stop_unconfirmed');
  const again = session.asked();
  assert.deepEqual([again.phase, again.background.count, again.requestId !== first.requestId, session.calls, run.outcome], ['awaiting-choice', 2, true, ['turn', 'background'], undefined]);
  session.record.stuck = false;
  assert.equal(session.answer('now'), true);
  await run.done;
  assert.deepEqual([run.outcome, session.calls, session.asked().reason], [true, ['turn', 'background', 'background', 'mode'], null]);
});
