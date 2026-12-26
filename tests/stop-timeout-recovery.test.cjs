// A process that will not stop keeps its pane isolated only while it lives. Once it has gone, the pane goes on without being closed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');
const { temporary, recordSession, fakeProcess } = require('./helpers/agy-runtime.cjs');

const PATHS = { claude: 'api', codex: 'native', agy: 'native' }, AGENTS = Object.keys(PATHS);
const stopTimeout = () => Object.assign(new Error('process_stop_timeout'), { code: 'process_stop_timeout' });

// Scripted processes. One that is `stuck` refuses its stop until exit(). With `silent` a second close resolves although it still runs.
async function pane(t, agent, { silent = false, focused = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-stuck-')), handoffFile = path.join(root, 'handoff.md');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(handoffFile, 'Open work.');
  const f = { processes: [], sent: [], flushed: [], target: null, reused: false, failing: false };
  const alive = () => f.processes.filter(row => row.alive);
  const provider = { facts: () => [], usage: { summary: () => ({}) }, create(spec, emit) {
    const api = createEventStream(spec, emit), id = spec.providerSessionId ?? `${spec.agent}-${spec.runtimeSessionId}`;
    let state = 'starting', asked = false;
    const row = { agent: spec.agent, model: spec.model, id, pid: 100 + f.processes.length, alive: false, stuck: false };
    const exit = { exited: () => !row.alive };
    const say = row.say = value => { state = value; api.publish('session.state', { state, reason: null }); };
    async function open() {
      assert.deepEqual(alive().filter(other => other.id === id), [], 'one conversation never has two processes');
      row.alive = true; f.processes.push(row); api.provider(id);
      if (f.failing) { row.stuck = true; throw Object.assign(new Error('invalid_thread'), { code: 'invalid_thread' }); }
      say('idle');
      return { providerSessionId: id };
    }
    return { ...(f.reused && exit), start: open, resume: open, prepareResume: () => ({ providerSessionId: id }), get pid() { return row.pid; },
      activity: () => ({ known: true, count: 0 }), snapshot: () => ({ ...api.snapshot(), state, requests: [] }), async interrupt() {},
      async applyRouting() { throw new Error('refused'); },
      async send({ clientMessageId, text }) { f.sent.push([row.agent, row.model, text]); return { clientMessageId, status: 'consumed' }; },
      async close() {
        if (row.alive && row.stuck && !(silent && asked)) { asked = true; state = 'stopped'; throw stopTimeout(); }
        if (!row.stuck) row.alive = false;
        say('stopped');
      } };
  } };
  const router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) }, emit() {},
    isFocused: () => focused,
    processAlive: pid => f.reused || alive().some(row => row.pid === pid), chooseSwitchTarget: () => f.target,
    resolveSpec: id => ({ agent, owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, cwd: root, model: 'A' }),
    reserveLeadHandoff: () => ({ file: handoffFile }), prepareHandoff: async () => ({ handoffFile }), settleLeadSwitch: id => { f.flushed.push(id); } });
  t.after(() => router.close());
  await router.start('pane', { agent });
  const sid = () => router.snapshot('pane').runtimeSessionId;
  return Object.assign(f, { router, sid, alive, stick() { f.processes.at(-1).stuck = true; },
    exit() { for (const row of f.processes) if (row.stuck) row.stuck = row.alive = false; },
    send: (text, source = 'owner') => router.send('pane', sid(), { clientMessageId: text, text, images: [] }, source),
    change: model => router.applyRouting('pane', { model }),
    move(next) { f.target = { agent: next, path: PATHS[next], model: 'N' }; return router.reconcileLead('p', new Set(['pane'])); },
    async handOver() {
      router.answer('pane', sid(), 'draft', { handoff: { changeId: router.switchState('pane').changeId, draft: { version: 0, text: '', images: [], undelivered: [] } } });
      await router.settled();
    } });
}

async function stuckChange(t, agent, options) {
  const f = await pane(t, agent, options);
  await f.send('before');
  f.stick();
  await assert.rejects(f.change('B'), { code: 'process_stop_timeout' });
  return f;
}

for (const agent of AGENTS) for (const silent of [false, true]) test(`${agent}: a message after the stuck process has gone is delivered once, on the model saved${silent ? ', though the runtime says nothing of the exit' : ''}`, async t => {
  const f = await stuckChange(t, agent, { silent }), { id } = f.processes[0];
  for (const text of ['early', 'again']) assert.deepEqual(await f.send(text), { status: 'rejected', reason: 'switch_in_progress' });
  await assert.rejects(f.router.start('pane', { agent }), { code: 'process_stop_timeout' });
  await assert.rejects(f.router.start('other', { agent, resume: true, sessionId: id }), /正在其他终端运行/);
  assert.equal(f.processes.length, 1, 'nothing opens beside it');
  f.exit();
  assert.deepEqual((await Promise.all([f.send('one'), f.send('two')])).map(({ status }) => status), ['consumed', 'consumed']);
  assert.deepEqual(f.sent, [[agent, 'A', 'before'], [agent, 'B', 'one'], [agent, 'B', 'two']]);
  assert.deepEqual([f.processes.length, f.processes[1].id, f.alive().length], [2, id, 1]);
  assert.ok(f.router.snapshot('pane').events.some(({ payload }) => payload.content?.unsent && payload.content.text === 'early'), 'a refused message stays with the owner');
  await assert.rejects(f.router.start('other', { agent, resume: true, sessionId: id }), /正在其他终端运行/);
});

for (const agent of AGENTS) test(`${agent}: a start and another change work once the stuck process has gone`, async t => {
  for (const order of [f => f.router.start('pane', { agent, resume: true, sessionId: f.processes[0].id }), f => f.change('C')]) {
    const f = await stuckChange(t, agent, { silent: true });
    await assert.rejects(order(f), { code: 'process_stop_timeout' });
    f.exit();
    await order(f);
    assert.equal((await f.send('after')).status, 'consumed');
    assert.deepEqual([f.processes.length, f.alive().length, f.sent.length], [2, 1, 2]);
  }
});

for (const [agent, next] of [['claude', 'agy'], ['codex', 'claude'], ['agy', 'codex']]) test(`${agent}: after a lead move met a stuck process the lead answers again, and the move can be tried again`, async t => {
  const f = await pane(t, agent), { id } = f.processes[0];
  f.stick();
  await f.move(next); await f.handOver();
  const failed = f.router.switchState('pane');
  assert.deepEqual([failed.outcome, failed.cause, (await f.send('early')).status], ['failed', 'process_stop_timeout', 'rejected']);
  f.exit();
  assert.equal((await f.send('one')).status, 'consumed');
  assert.deepEqual(f.sent, [[agent, 'A', 'one']]);
  assert.deepEqual(f.alive().map(row => row.id), [id]);
  const { requestId, changeId, outcome } = f.router.switchState('pane');
  assert.deepEqual([outcome, requestId], ['failed', failed.requestId]);
  assert.equal(f.router.answer('pane', f.sid(), requestId, { switch: { changeId, requestId, action: 'retry' } }).accepted, true);
  await f.router.settled(); await f.handOver();
  assert.deepEqual([f.router.switchState('pane').outcome, f.alive().map(row => row.agent)], ['switched', [next]]);
});

test('a notice opens the pane again and is kept meanwhile; a stuck process is only asked to stop', async t => {
  const f = await stuckChange(t, 'codex', { silent: true });
  assert.equal((await f.send('early', 'system')).status, 'rejected');
  await assert.rejects(f.change('B'));
  f.flushed.length = 0;
  f.exit();
  assert.deepEqual(await f.send('notice', 'system'), { status: 'rejected', reason: 'switch_in_progress' });
  await waitFor(() => f.flushed.length, 'the pane opens again');
  assert.equal((await f.send('kept notice', 'system')).status, 'consumed');
  assert.deepEqual([f.processes.length, f.alive().length], [2, 1]);
});

test('a new conversation whose old process would not stop goes on in its own process', async t => {
  const f = await pane(t, 'agy');
  f.stick();
  await assert.rejects(f.router.newConversation('pane', f.sid()), { code: 'process_stop_timeout' });
  assert.equal((await f.send('early')).status, 'rejected');
  f.exit();
  assert.equal((await f.send('one')).status, 'consumed');
  assert.deepEqual([f.processes.length, f.alive().length, f.sent.length], [2, 1, 1]);
});

test('a pane closed while its process lives keeps the conversation reserved until it has gone, and never takes it from another pane', async t => {
  const f = await stuckChange(t, 'agy'), { id } = f.processes[0], stopped = f.router.stop('pane', f.sid());
  await assert.rejects(stopped, { code: 'process_stop_timeout' });
  await assert.rejects(f.router.start('other', { agent: 'agy', resume: true, sessionId: id }), /正在其他终端运行/);
  f.exit();
  await f.router.start('other', { agent: 'agy', resume: true, sessionId: id });
  await assert.rejects(f.router.start('pane', { agent: 'agy', resume: true, sessionId: id }), /正在其他终端运行/);
  await assert.rejects(f.router.start('third', { agent: 'agy', resume: true, sessionId: id }), /正在其他终端运行/);
});

for (const agent of AGENTS) test(`${agent}: a failed start whose process lives keeps its conversation, and the next start opens it once that has gone`, async t => {
  const f = await pane(t, agent), { id } = f.processes[0], resume = { agent, resume: true, sessionId: id };
  await f.router.stop('pane', f.sid());
  f.failing = true;
  await assert.rejects(f.router.start('pane', resume));
  f.failing = false;
  await assert.rejects(f.router.start('pane', resume), { code: 'process_stop_timeout' });
  await assert.rejects(f.router.start('other', resume), /正在其他终端运行/);
  assert.equal(f.alive().length, 1);
  f.exit();
  await f.router.start('pane', resume);
  assert.deepEqual([f.processes.length, f.alive().length, (await f.send('after')).status], [3, 1, 'consumed']);
});

for (const agent of AGENTS) test(`${agent}: a process id the system has given out again does not hold the pane once the runtime saw its own process exit`, async t => {
  const f = await pane(t, agent);
  f.reused = true;
  await f.router.stop('pane', f.sid());
  await f.router.start('pane', { agent });
  f.stick();
  await assert.rejects(f.change('B'), { code: 'process_stop_timeout' });
  assert.equal((await f.send('early')).status, 'rejected');
  f.exit();
  assert.deepEqual([(await f.send('late')).status, f.alive().length], ['consumed', 1]);
});

for (const end of ['forget', 'close']) test(`after /new met a stuck process, ${end} asks it again and it keeps the old conversation while it lives`, async t => {
  const f = await pane(t, 'codex'), { id } = f.processes[0], resume = { agent: 'codex', resume: true, sessionId: id };
  f.stick();
  const refused = { code: 'process_stop_timeout' };
  await assert.rejects(f.router.newConversation('pane', f.sid()), refused);
  await assert.rejects(f.router.newConversation('pane', f.sid()), refused, '/new says what it waits for');
  if (end === 'forget') {
    await f.router.forget('pane');
    await assert.rejects(f.router.start('other', resume), /正在其他终端运行/);
    f.exit();
    await f.router.start('other', resume);
    assert.deepEqual(f.alive().map(row => row.id), [id]);
  } else {
    f.processes[0].stuck = false;
    await f.router.close();
    assert.deepEqual(f.alive(), []);
  }
});

// Of the three only Antigravity reconnects an idle local conversation by itself.
test('after a reconnect that met a stuck process a message comes back unsent, and goes once that has gone', async t => {
  const f = await pane(t, 'agy', { focused: true });
  await f.send('before');
  f.stick();
  f.processes[0].say('disconnected');
  await waitFor(() => f.router.snapshot('pane').events.some(({ payload }) => payload.reason === 'process_stop_timeout'), 'the reconnect gives up');
  assert.deepEqual(await f.send('early'), { status: 'rejected', reason: 'switch_in_progress' });
  f.exit();
  assert.deepEqual([(await f.send('late')).status, f.processes.length, f.alive().length], ['consumed', 2, 1]);
});

async function kill(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = once(child, 'exit');
  child.kill('SIGKILL');
  await gone;
}
// The real runtimes on real processes: the stop is given up as it is after its deadline, and the exit is the operating system's.
for (const agent of ['codex', 'agy']) test(`${agent}: the real runtime and a real process recover after a late exit`, async t => {
  const children = [];
  let stuck = false, router;
  t.after(async () => { stuck = false; await router?.close(); await Promise.all(children.map(kill)); });
  const dir = await temporary(t);
  const keep = child => { children.push(child); return child; };
  const stopChild = async child => {
    if (stuck && child.exitCode === null && child.signalCode === null) throw stopTimeout();
    await kill(child);
  };
  const real = agent === 'codex'
    ? createCodexRuntime({ resolveExecutable: async () => 'fake', stopChild,
      spawnProcess: () => keep(spawn(process.execPath, [path.join(__dirname, 'fixtures/codex-app-server.cjs')], { stdio: 'pipe', windowsHide: true })) })
    : createAgyRuntime({ dataDir: dir, resolveExecutable: () => 'agy', stopChild,
      spawnProcess: (...args) => keep(fakeProcess(path.join(dir, 'trace.jsonl'), 'normal')(...args)) });
  const provider = { create: (spec, emit) => Object.assign(real.create(spec, emit), { applyRouting: async () => { throw new Error('refused'); } }) };
  const unused = { facts: () => [], usage: { summary: () => ({}) } };
  router = createRouter({ claude: unused, [agent]: provider, settings: { get: () => ({}) }, emit() {},
    resolveSpec: id => ({ agent, owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, cwd: dir, env: {}, geminiDir: dir, permissions: 'ask' }) });
  const { runtimeSessionId } = await router.start('pane', { agent });
  await recordSession(dir, router.providerSessionId('pane'));
  stuck = true;
  await assert.rejects(router.applyRouting('pane', {}).then(() => router.applyRouting('pane', { effort: 'high' })), { code: 'process_stop_timeout' });
  const send = text => router.send('pane', router.snapshot('pane').runtimeSessionId, { clientMessageId: text, text, images: [] }, 'owner');
  assert.equal((await send('early')).status, 'rejected');
  assert.deepEqual([children.length, router.snapshot('pane').runtimeSessionId], [1, runtimeSessionId]);
  await kill(children[0]);
  const { status, reason } = await send('late');
  assert.ok(['queued', 'delivered', 'consumed'].includes(status), `${status} ${reason}`);
  assert.equal(children.length, 2);
});

// The real Claude session on a scripted SDK and a real process, which lives on although its query has ended.
async function claude(t, { task = false, routingTimeoutMs } = {}) {
  const fake = fakeSdk({ auto: false, cli: 'stays', preflightSource: 'none', source: 'none', tokenSource: 'claude.ai', sessionId: 'conv' }), { query } = fake.sdk;
  fake.sdk.getSessionMessages = async id => [{ type: 'user', uuid: 'u1', session_id: id, message: { content: 'before' } }];
  fake.sdk.query = input => Object.assign(query(input), { stopTask: async () => { throw new Error('background_stop_unconfirmed'); } });
  const sessions = [], unused = { facts: () => [], usage: { summary: () => ({}) } };
  const create = (spec, emit) => {
    const session = createClaudeSession(spec, emit, { loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath,
      credentials: { read: () => null }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } });
    session.applyRouting = async () => { throw new Error('refused'); };
    sessions.push(session);
    return session;
  };
  const router = createRouter({ claude: { ...unused, create }, settings: { get: () => ({}) }, emit() {}, switchOptions: { routingTimeoutMs },
    resolveSpec: id => ({ agent: 'claude', owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, cwd: os.tmpdir(), model: 'A',
      env: { CLAUDE_CONFIG_DIR: path.join(os.tmpdir(), 'agx-no-claude') } }) });
  t.after(async () => { await fake.kill(); await router.close(); await fake.kill(); });
  const sid = () => router.snapshot('pane').runtimeSessionId;
  const send = text => router.send('pane', sid(), { clientMessageId: text, text, images: [] }, 'owner');
  await router.start('pane', { agent: 'claude' });
  await send('before');
  await waitFor(() => fake.inputs.length, 'the message is read');
  if (task) fake.emit({ type: 'system', subtype: 'task_started', task_id: 'task', run_id: 'job' });
  fake.emit({ type: 'result', uuid: 'result', user_message_uuid: 'before', subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0 });
  await waitFor(() => sessions[0].activity().count === (task ? 1 : 0) && sessions[0].snapshot().state === 'idle', 'the turn has ended');
  return { fake, router, sessions, sid, send, change: () => router.applyRouting('pane', { model: 'B' }), resume: pane => router.start(pane, { agent: 'claude', resume: true, sessionId: 'conv' }) };
}

test('claude: a close that failed can be asked again, fails while its process lives and lets the pane go on once that has exited', async t => {
  const f = await claude(t, { task: true }), unconfirmed = /background_stop_unconfirmed/;
  await assert.rejects(f.change(), unconfirmed);
  assert.equal(f.sessions[0].exited(), false, 'its query has ended, its process has not');
  assert.equal((await f.send('early')).status, 'rejected');
  const again = f.sessions[0].close();
  assert.equal(f.sessions[0].close(), again, 'orders that come together share one close');
  await assert.rejects(again, unconfirmed);
  assert.equal(f.fake.calls.length, 1, 'nothing opens beside a process that lives');
  await f.fake.kill();
  assert.equal((await f.send('late')).status, 'queued');
  assert.deepEqual([f.fake.calls.length, f.sessions.length, f.fake.alive().length], [2, 2, 1]);
  await f.sessions[0].close();
});

test('claude: a model change waits for the process itself, and says so when that takes too long', async t => {
  const f = await claude(t, { routingTimeoutMs: 400 });
  await assert.rejects(f.change(), { code: 'process_stop_timeout' });
  assert.equal((await f.send('early')).status, 'rejected');
  assert.equal(f.sessions.length, 1);
  const late = f.send('late');
  await f.fake.kill();
  assert.equal((await late).status, 'queued');
  assert.deepEqual([f.sessions.length, f.fake.calls.length, f.fake.alive().length], [2, 2, 1]);
});

test('claude: a stop and /new do not wait for a slow exit, and the conversation opens again in any pane only after it', async t => {
  for (const end of [f => f.router.stop('pane', f.sid()), f => f.router.newConversation('pane', f.sid())]) {
    const f = await claude(t, { routingTimeoutMs: 400 });
    await end(f);
    assert.equal(f.sessions[0].exited(), false);
    await assert.rejects(f.resume('other'), /正在其他终端运行/);
    const opening = f.resume('other');
    await f.fake.kill();
    await opening;
    await assert.rejects(f.resume('third'), /正在其他终端运行/);
    assert.equal(f.fake.alive().length, 0);
  }
});

test('claude: quitting does not wait for the slow exit a model change waits for', async t => {
  const f = await claude(t, { routingTimeoutMs: 60000 }), change = f.change().catch(() => {});
  await waitFor(() => f.fake.closes.length, 'the change closes the old process');
  await f.sessions[0].close();
  await f.router.close();
  await change;
  assert.deepEqual([f.sessions.length, f.fake.calls.length, f.fake.alive().length], [1, 1, 1]);
});

for (const agent of AGENTS) test(`${agent}: after /new met a stuck process that has since gone, another pane opens the old conversation, once`, async t => {
  const f = await pane(t, agent), { id } = f.processes[0], resume = { agent, resume: true, sessionId: id };
  f.stick();
  await assert.rejects(f.router.newConversation('pane', f.sid()), { code: 'process_stop_timeout' });
  await assert.rejects(f.router.start('other', resume), /正在其他终端运行/);
  f.exit();
  await f.router.start('other', resume);
  assert.equal((await f.send('one')).status, 'consumed');
  await assert.rejects(f.router.start('third', resume), /正在其他终端运行/);
  assert.equal(f.alive().length, 2);
});
