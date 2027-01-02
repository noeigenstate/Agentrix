// How each CLI takes the notice after an end of the app: one that is refused stays open, and a conversation gets that notice or the plain continue, never both or
// neither. The app is that of carry-on.test.cjs; Antigravity and Codex run with their own runtimes here, over a stand-in of their program.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { agyProfileDir } = require('../electron/features/agy-acp/profile.cjs');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { waitFor } = require('../scripts/wait.mjs');
const { fakeProcess, recordSession } = require('./helpers/agy-runtime.cjs');
const { MINUTE, SECOND, folder, held, provider, startApp, textsTo } = require('./carry-on.test.cjs');

const THREAD = '670f1895-da18-4940-b596-4e80e0c3c387';
// The second conversation as the last start left it: `saved` in the record, `restore` in the workspace.
async function left(t, agent, saved = {}, restore = {}) {
  const directory = folder(t), before = await startApp(t, directory, { agent, restore: false }), { first, second, store } = before;
  store.setRestore(second, { terminal: true, codex: true, agent, nativeTransport: adapterOf(agent).nativePolicy.transport, threadId: THREAD, ...restore });
  if (saved) fs.writeFileSync(path.join(directory, 'carry-on.json'), JSON.stringify({ projectId: first, terminalId: second, threadId: THREAD, version: '1.0.0', how: 'crash', closedAt: 0, ...saved }));
  return { directory, first, second, next: more => startApp(t, directory, { agent, keeps: true, ended: true, closedAt: 0, restore: false, ...more }) };
}
const notices = (app, id) => textsTo(app, id).filter(text => text.startsWith('[Agentrix]'));
const receipts = (app, id) => app.host.nativeSessions.snapshot(id).events.filter(({ type }) => type === 'input.receipt').map(({ payload }) => payload.status);

test('a notice refused after its turn was announced is told once more, and then waits for the owner', async t => {
  const before = await left(t, 'agy'), { first, second } = before, app = await before.next();
  app.refuses = () => true;
  await app.open(second);
  await app.pass();
  assert.match(app.record().telling, /./, 'announced is not read');
  app.clis.get(second).refuse();
  await app.pass(3 * SECOND);
  assert.equal(notices(app, second).length, 2);
  app.clis.get(second).refuse();
  await app.pass(10 * MINUTE);
  assert.deepEqual([notices(app, second).length, held(app.record()), app.carryOn.heldWork(first).reason], [2, [second, 'late'], 'late']);
  assert.equal(app.store.projects[0].completionArmed, false);
});

test('a click whose notice is refused answers why, keeps the members it names, and the next click tells it', async t => {
  const role = `backend (${randomUUID()})`, before = await left(t, 'agy', { how: 'quit', held: 'quit', roles: [role] }), { first, second } = before, app = await before.next({ ended: false });
  app.refuses = () => true;
  await app.open(second);
  let answer;
  void app.carryOn.goOn(first).then(value => { answer = value; });
  for (let i = 0; i < 2; i++) { await app.pass(3 * SECOND); app.clis.get(second).refuse(); }
  await app.pass(3 * SECOND);
  assert.deepEqual([answer, held(app.record()), app.carryOn.holds(second)], [{ ok: false, error: 'over the limit' }, [second, 'quit'], true]);
  app.refuses = null;
  void app.carryOn.goOn(first).then(value => { answer = value; });
  await app.pass(SECOND);
  assert.deepEqual([answer, app.record(), notices(app, second).length], [{ ok: true }, null, 3]);
  assert.ok(notices(app, second)[2].includes(role));
});

test('after the owner\'s words a refused notice waits for them again, and is not lost', async t => {
  const before = await left(t, 'agy', { how: 'quit', held: 'quit' }), { second } = before, app = await before.next({ ended: false });
  await app.open(second);
  await app.say(second, 'do this instead');
  app.clis.get(second).finish();
  app.refuses = () => true;
  for (let i = 0; i < 2; i++) { await app.pass(3 * SECOND); app.clis.get(second).refuse(); }
  await app.pass(10 * MINUTE);
  assert.deepEqual([notices(app, second).length, held(app.record())], [2, [second, 'quit']]);

  // They write again between the two tries.
  const again = await before.next({ ended: false });
  await again.open(second);
  await again.say(second, 'do this instead');
  again.clis.get(second).finish();
  again.refuses = () => true;
  await again.pass(SECOND);
  again.clis.get(second).refuse();
  again.refuses = null;
  await again.say(second, 'and this');
  await again.pass(MINUTE);
  again.clis.get(second).finish();
  await again.pass(3 * SECOND);
  assert.deepEqual([textsTo(again, second).map(text => text.slice(0, 11)), again.record(), again.reports], [['do this ins', '[Agentrix] ', 'and this', '[Agentrix] '], null, []]);
});

test('Antigravity itself: a prompt its program refuses leaves the notice open, one it answers takes it off the disk', { timeout: 30_000 }, async t => {
  for (const refused of [true, false]) {
    const before = await left(t, 'agy'), { directory, first, second } = before, trace = path.join(directory, 'trace.jsonl'), reply = {};
    await recordSession(agyProfileDir({ dataDir: directory, env: process.env, projectId: first }), THREAD);
    const runtime = createAgyRuntime({ dataDir: directory, resolveExecutable: () => 'fake-agy', spawnProcess: fakeProcess(trace, 'no-usage', reply) });
    const app = await before.next({ cli: app => ({ ...provider(app), create: runtime.create }) });
    try {
      await app.open(second);
      if (refused) reply.next = { error: { code: -32000, message: 'quota exceeded' } };
      await app.pass();
      await waitFor(() => receipts(app, second).includes(refused ? 'rejected' : 'consumed'), 'the answer of the program');
      if (refused) assert.ok(app.record(), 'still on the disk');
      await app.pass(3 * SECOND);
      if (refused) { await waitFor(() => receipts(app, second).includes('consumed'), 'the second answer'); await app.pass(2 * SECOND); }
      await app.pass(10 * MINUTE);
      const asked = fs.readFileSync(trace, 'utf8').split('\n').filter(line => line.includes('"session/prompt"')).length;
      assert.deepEqual([asked, app.record()], [refused ? 2 : 1, null]);
      // Its program runs in the folder that goes with the test.
    } finally { await app.quit(); }
  }
});

// Codex's program in memory: it refuses the first `refusals` turns.
function codexProgram(refusals, asked) {
  const child = new EventEmitter(), send = message => child.stdout.write(JSON.stringify(message) + '\n');
  const answer = ({ id, method, params }) => {
    if (method === 'initialize') return send({ id, result: { userAgent: 'codex/0.180.0' } });
    if (!params.threadId) return send({ id, error: { code: -32602 } });
    if (method === 'thread/resume') return send({ id, result: { thread: { id: THREAD }, sandbox: { type: 'dangerFullAccess' } } });
    if (method === 'thread/turns/list') return send({ id, result: { data: [] } });
    if (method !== 'turn/start') return send({ id, result: {} });
    asked.push(params.input[0].text);
    if (asked.length <= refusals) return send({ id, error: { code: -32000, message: 'busy' } });
    send({ id, result: { turn: { id: 'turn' } } });
    send({ method: 'item/completed', params: { turnId: 'turn', item: { type: 'userMessage', id: 'echo', clientId: params.clientUserMessageId, content: params.input } } });
  };
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin = new Writable({ write(chunk, _encoding, done) { const message = JSON.parse(chunk); if (message.id != null) queueMicrotask(() => answer(message)); done(); } });
  return child;
}

test('Codex itself: a refused turn leaves the notice open, and it is told again', { timeout: 30_000 }, async t => {
  const before = await left(t, 'codex'), { second } = before, asked = [];
  const runtime = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => codexProgram(1, asked), stopChild: async () => {} });
  const app = await before.next({ cli: app => ({ ...provider(app), create: runtime.create }) });
  await app.open(second);
  await app.pass();
  assert.deepEqual([asked.length, held(app.record())], [1, [second]]);
  await app.pass(2 * SECOND);
  await waitFor(() => receipts(app, second).includes('consumed'), 'the echo');
  await app.pass(2 * SECOND);
  assert.deepEqual([asked.length, app.record()], [2, null]);
});

// The startup restore of the pane, as main.cjs wires it, and then ten minutes of the app with each turn ending well.
async function restored(app, id, more = {}) {
  Object.assign(app.host, { restorePlans: new Map(), legacyRestoreAgent: 'codex', ...more });
  await createTerminalLifecycle(app.host).restoreTerminal(id);
  for (let i = 0; i < 4; i++) { await app.pass(3 * SECOND); app.clis.get(id).finish(); }
  await app.pass(10 * MINUTE);
  return textsTo(app, id).map(text => text.startsWith('[Agentrix]') ? 'notice' : text);
}

test('a Codex turn that was cut off gets the one notice or the continue, never both and never neither', async t => {
  const cases = {
    'a crash, or an update, with a record': [{}, ['notice']],
    'no record of it': [null, ['继续']],
    'the record is of another conversation': [{ threadId: 'another' }, ['继续']],
    'it was being told as the app ended again, and its turn was cut off': [{ telling: randomUUID() }, ['notice']],
  };
  for (const [why, [saved, told]] of Object.entries(cases)) {
    const before = await left(t, 'codex', saved, { interrupted: true }), app = await before.next();
    assert.deepEqual([await restored(app, before.second), app.record(), app.reports], [told, null, []], why);
  }
});

test('a cut-off Codex turn that moves to the lead chosen since is continued before the move, and over SSH the notice takes the continue\'s place too', async t => {
  const noticed = { hasNotice: () => true }, calls = [], started = [];
  const run = async (kind, seats, carryOn) => {
    const record = { restore: { terminal: true, codex: true, agent: 'codex', threadId: THREAD, interrupted: true } }, project = { id: 'p', kind, path: __dirname };
    calls.length = started.length = 0;
    const host = { adapterOf, legacyRestoreAgent: 'codex', restorePlans: new Map(), startupErrors: new Map(), report: assert.fail, broadcast() {}, goesOn: () => true, carryOn, fs, path,
      store: { settings: { restoreSessions: true }, findTerminal: () => ({ project, record }), setRestore() {} }, routing: { seatsInfo: () => seats },
      nativeSessions: { start: async () => ({ runtimeSessionId: 'r' }), continueInterrupted: async () => { calls.push('continue'); }, reconcileLead: async () => { calls.push('move'); } } };
    const { restoreTerminal } = createTerminalLifecycle(host);
    host.startTerminal = (_id, { allowContinue } = {}) => { started.push(allowContinue?.() === true); };
    await restoreTerminal('p');
    return kind === 'ssh' ? started[0] : [...calls];
  };
  assert.deepEqual(await run('local', { leadAgent: 'claude' }, noticed), ['continue', 'move']);
  assert.deepEqual(await run('local', { leadAgent: 'codex' }, noticed), []);
  assert.deepEqual([await run('ssh', {}, noticed), await run('ssh', {}, undefined), await run('ssh', { leadAgent: 'claude' }, noticed)], [false, true, true]);
});
