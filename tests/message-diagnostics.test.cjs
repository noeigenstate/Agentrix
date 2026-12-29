'use strict';
// The diagnostic log says why an owner's message was not sent, and nothing of the message itself (router.cjs, diagnostics.cjs).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createDiagnosticLog, createMessageLog } = require('../electron/features/native-session/diagnostics.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');

const WORDS = 'my secret plan', LOOSER = '权限在切换期间放宽了，这条消息没有发出。请确认后再发一次。';

function standIn(f, spec, emit) {
  const stream = createEventStream(spec, emit), queue = [];
  let state = 'stopped';
  const say = next => { state = next; stream.publish('session.state', { state, reason: null }); };
  f.receipt = (clientMessageId, status, reason) => {
    if (status !== 'queued' && queue.includes(clientMessageId)) queue.splice(queue.indexOf(clientMessageId), 1);
    stream.publish('input.receipt', { clientMessageId, status, ...(reason && { reason }) });
  };
  const giveBack = reason => { for (const id of [...queue]) f.receipt(id, 'rejected', reason); };
  const open = async () => { await f.startGate?.promise; if (f.failStart) throw f.failStart; stream.provider('thread'); say('idle'); return { providerSessionId: 'thread' }; };
  f.say = say;
  return { get parked() { return !!f.failWake; }, async wake() { throw f.failWake; }, status: () => ({ state, requests: [], reason: null }), snapshot: () => ({ ...stream.snapshot(), state, requests: [] }),
    activity: () => ({ known: true, count: 0 }), start: open, resume: open,
    async send({ clientMessageId: id }) {
      if (f.fails) throw f.fails;
      if (f.refuse) return { clientMessageId: id, status: 'rejected', reason: f.refuse };
      queue.push(id); f.receipt(id, 'queued');
      return { clientMessageId: id, status: 'queued' };
    },
    async interrupt() { giveBack('你停止了 Claude Code，这条消息没有发送。需要时请再发送一次。'); },
    async applyRouting(target) { f.applying?.resolve(); await f.gate?.promise; return target; },
    async close() { giveBack('和 Claude Code 的会话已结束，这条消息没有发送。请重新连接后再发送。'); state = 'stopped'; } };
}

async function pane(t, { diagnosticLog } = {}) {
  const f = { permissions: 'ask', clock: 1000, lines: [], events: [] };
  const provider = { facts: () => [], usage: { summary: () => ({}) }, credentials: { clear: () => ({}) }, create: (spec, emit) => standIn(f, spec, emit) };
  const router = f.router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) }, now: () => f.clock,
    emit: event => f.events.push(event), ownerPermissions: () => f.permissions, diagnosticLog: diagnosticLog ?? { record: line => f.lines.push(line) },
    resolveSpec: (id, agent) => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent, cwd: __dirname, env: {}, model: 'A' }) });
  t.after(() => router.close());
  await router.start('t', { agent: 'claude' });
  f.sid = router.snapshot('t').runtimeSessionId;
  f.send = (id, source = 'owner') => router.send('t', f.sid, { clientMessageId: id, text: WORDS, images: [] }, source);
  f.told = () => f.lines.filter(({ event }) => event === 'message_not_sent').map(({ status, code, reason, state, waitedMs }) => ({ status, code, reason, state, waitedMs }));
  // A change of model under way, which holds what is sent.
  f.change = async model => {
    f.gate = Promise.withResolvers(); f.applying = Promise.withResolvers();
    const changed = router.applyRouting('t', { model });
    await f.applying.promise;
    return () => { f.gate.resolve(); return changed; };
  };
  return f;
}

test("the provider's reason and code never bring the message's words into the log", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-message-log-')), file = path.join(dir, 'native-session.log');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = await pane(t, { diagnosticLog: createDiagnosticLog({ file, now: () => 'then' }) });
  f.refuse = `Refused: "${WORDS}"`;
  assert.deepEqual(await f.send('m1'), { status: 'rejected', reason: f.refuse });
  f.refuse = null; f.fails = Object.assign(new Error(`bad input: ${WORDS}`), { code: WORDS });
  await assert.rejects(f.send('m2'), f.fails);
  f.fails = null;
  await f.send('m3');
  f.receipt('m3', 'rejected', `Codex 没有接受这条消息：${WORDS}`);
  await f.router.close();
  const text = fs.readFileSync(file, 'utf8'), lines = text.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(!text.includes('secret'));
  const usual = { at: 'then', event: 'message_not_sent', agent: 'claude', kind: 'local', terminalId: 't', runtimeSessionId: f.sid, providerSessionId: 'thread',
    exitCode: null, signal: null, reason: 'provider_reason', stderr: null, state: 'idle', waitedMs: 0 };
  assert.deepEqual(lines, [{ ...usual, code: null, status: 'rejected' }, { ...usual, code: 'unknown', status: 'unknown' }, { ...usual, code: null, status: 'rejected' }]);
});

test('a message refused at once, a repeated id and a send that throws are told once each', async t => {
  const f = await pane(t);
  f.refuse = 'api_unavailable';
  await f.send('m1'); await f.send('m1');
  f.say('disconnected');
  await assert.rejects(f.send('m2')); await assert.rejects(f.send('m2'));
  assert.deepEqual(f.told(), [{ status: 'rejected', code: 'api_unavailable', reason: 'api_unavailable', state: 'idle', waitedMs: 0 },
    { status: 'rejected', code: null, reason: '会话已断开，消息尚未发送。请先重新连接后再发。', state: null, waitedMs: 0 }]);
});

test('a receipt that comes after the message was accepted, or as its pane closes, is told with the wait', async t => {
  const f = await pane(t);
  f.say('running');
  await f.send('m1'); await f.send('m2');
  f.clock += 700;
  f.receipt('m1', 'unknown');
  await f.router.forget('t');
  assert.deepEqual(f.told(), [{ status: 'unknown', code: null, reason: null, state: 'running', waitedMs: 700 },
    { status: 'rejected', code: null, reason: '和 Claude Code 的会话已结束，这条消息没有发送。请重新连接后再发送。', state: 'running', waitedMs: 700 }]);
});

test('a message returned from waiting and those a stop takes back are told; one the owner took back and a notice are not', async t => {
  const f = await pane(t), end = await f.change('B'), held = f.send('m1');
  f.clock += 50; f.permissions = 'full';
  await end();
  assert.equal((await held).reason, LOOSER);
  await f.send('queued');
  const endNext = await f.change('C'), waiting = [f.send('m2'), f.send('m3')];
  assert.equal((await f.send('n1', 'system')).status, 'rejected');
  assert.deepEqual(f.router.interrupt('t', f.sid, { takeBack: 'm2' }), { takenBack: true });
  await f.router.interrupt('t', f.sid);
  assert.deepEqual((await Promise.all(waiting)).map(({ reason }) => reason), ['taken_back', 'interrupted']);
  await endNext();
  await f.send('m4');
  await f.router.interrupt('t', f.sid);
  assert.deepEqual(f.told(), [{ status: 'rejected', code: null, reason: LOOSER, state: 'switching', waitedMs: 50 },
    ...['idle', 'switching'].map(state => ({ status: 'rejected', code: 'interrupted', reason: 'interrupted', state, waitedMs: 0 })),
    { status: 'rejected', code: null, reason: '你停止了 Claude Code，这条消息没有发送。需要时请再发送一次。', state: 'idle', waitedMs: 0 }]);
});

test('a message that waited for a wake or a start that failed is told with the code of that failure', async t => {
  const f = await pane(t);
  f.failWake = Object.assign(new Error(`claude said: ${WORDS}`), { code: 'claude_login_required' });
  await f.send('m1');
  f.failWake = null;
  await f.router.forget('t');
  f.failStart = Object.assign(new Error('process_exited'), { code: 'process_exited' });
  f.startGate = Promise.withResolvers();
  const start = assert.rejects(f.router.start('t', { agent: 'claude' })), sent = assert.rejects(f.send('m2'));
  f.startGate.resolve();
  await Promise.all([start, sent]);
  assert.deepEqual(f.told().map(({ status, code, state }) => [status, code, state]), [['rejected', 'claude_login_required', 'waking'], ['rejected', 'process_exited', 'starting']]);
  assert.ok(!JSON.stringify(f.told()).includes('secret'));
});

test('a log that cannot be written changes no answer and no event', async t => {
  const told = async diagnosticLog => {
    const f = await pane(t, { diagnosticLog });
    f.refuse = 'api_unavailable';
    const answer = await f.send('m1');
    f.refuse = null; await f.send('m2'); f.receipt('m2', 'rejected', 'other');
    return [answer, f.events.map(({ type, payload }) => [type, payload.status ?? null, payload.reason ?? null])];
  };
  assert.deepEqual(await told({ record() { throw new Error('disk full'); } }), await told({ record() {} }));
});

test('many refusals alike are folded into a count', async t => {
  const f = await pane(t);
  f.refuse = 'api_unavailable';
  for (let i = 0; i < 300; i++) await f.send(`m${i}`);
  await f.router.close();
  assert.deepEqual([f.lines.length, f.lines.at(-1).repeats], [6, 295]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lines = [], log = createMessageLog({ write: line => lines.push(line), words: [], describe: () => ({}), state: () => 'idle', now: () => 0 });
  const refuse = from => { for (let i = 0; i < 20; i++) { log.begin('t', from + i, {}); log.end('t', from + i, 'rejected', { reason: 'other' }); } };
  refuse('a'); t.mock.timers.tick(60_000); refuse('b'); t.mock.timers.tick(60_000);
  assert.deepEqual(lines.map(({ repeats }) => repeats), [...Array(5).fill(undefined), 15, 20]);
  t.mock.timers.tick(60_000); refuse('c');
  assert.equal(lines.length, 12, 'after a quiet minute each is told again');
});

test('the sentences the runtimes give for a message they did not send are known to the log', async () => {
  const claude = require('../electron/features/claude-sdk/failure-words.cjs').UNSENT, agy = require('../electron/features/agy-acp/failure-words.cjs');
  const { refusal } = require('../electron/features/codex-app-server/failure-words.cjs').createFailureWords({ spec: {}, clean: text => text, now: () => 0, resetsAt: () => null });
  const said = [...Object.values(claude), ...Object.values(agy.UNSENT), ...['disconnected', 'process_exited', 'rpc_timeout'].map(code => agy.lostMessage(code, false)),
    ...[{ code: 'stopped' }, { code: 'closed' }, { message: 'rpc_rejected' }, { message: 'other' }].map(refusal)];
  const lines = [], account = '账号或计费方式在切换期间变了，这条消息没有发出。请确认后再发一次。';
  const log = createMessageLog({ write: line => lines.push(line.reason), words: [account], describe: () => ({}), state: () => null, now: () => 0 });
  for (const reason of said) { log.begin(reason, 'm', {}); log.end(reason, 'm', 'rejected', { reason }); }
  log.close();
  assert.deepEqual(lines, said);
});
