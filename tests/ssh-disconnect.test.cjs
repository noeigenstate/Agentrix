// What becomes of an owner's Claude message when the SSH link drops: one only queued here comes back as not sent, one handed over stays uncertain.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RemoteConnection } = require('../electron/remote-connection.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createRemoteClaudeProcess } = require('../electron/features/ssh/codex-process.cjs');
const { wrapRemoteClaudeRuntime } = require('../electron/features/native-session/ssh-disconnect.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const NOT_SENT = 'SSH 连接已断开，消息尚未发送。请先重新连接后再发。';

// The real session, remote process and connection; the link keeps every frame meant for the server, and goes on taking them after the drop.
async function sessionOverLink(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-ssh-drop-')), written = [], events = [];
  const answers = { 'claude-check': { version: '2.1.340', root: false, release: true } };
  const link = { attach: () => 1, detach() {}, hold: () => () => {}, send({ op, id, data }) {
    if (op === 'claude-input') written.push(Buffer.from(data, 'base64').toString());
    if (id) queueMicrotask(() => connection.receive({ type: 'response', id, ok: true, value: answers[op] ?? {} }));
  } };
  const connection = new RemoteConnection({ id: 'p', path: '/srv', ssh: { host: 'h' } },
    { integrationDir: path.join(__dirname, '../integration'), auth: { hasPending: () => false } }, () => link);
  connection.receive({ type: 'ready', info: { root: '/srv', cwd: '/srv' } });
  const fake = fakeSdk({ auto: false }), { query } = fake.sdk, gate = Promise.withResolvers();
  // As the SDK does, each input is written to the process; the next one is taken once the gate opens.
  fake.sdk.query = spec => {
    const child = spec.options.spawnClaudeCodeProcess({ args: [], env: {} });
    return query({ ...spec, prompt: (async function* () {
      for await (const input of spec.prompt) { child.stdin.write(JSON.stringify(input) + '\n'); yield input; await gate.promise; }
    })() });
  };
  const runtime = createClaudeRuntime({ directory, loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath,
    safeStorage: { isEncryptionAvailable: () => false },
    launchRemote: async spec => {
      spec.onRemoteChannel(connection);
      return { cwd: '/srv', context: '', connection, spawn: options => createRemoteClaudeProcess(connection, options), bindHost() {} };
    } });
  t.after(async () => { gate.resolve(); await runtime.close(); connection.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const spec = { kind: 'ssh', agent: 'claude', owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: 'r', cwd: '/srv', env: {} };
  const session = wrapRemoteClaudeRuntime(spec, event => events.push(event), runtime.create.bind(runtime));
  await session.start();
  const receipts = id => events.filter(({ type, payload }) => type === 'input.receipt' && payload.clientMessageId === id).map(({ payload }) => payload);
  return { session, connection, written, receipts, gate };
}

for (const [name, drop] of [['the link is lost', connection => connection.fail(new Error('SSH 已断开（255），可重新连接。'))],
  ['the server tells the end while the link still takes writes', connection => connection.receive({ type: 'exit', code: 0 })]]) {
  test(`a queued Claude message comes back as not sent and never goes out once ${name}; one handed over stays unknown`, async t => {
    const { session, connection, written, receipts, gate } = await sessionOverLink(t);
    await session.send({ clientMessageId: 'handed', text: 'handed over' });
    await waitFor(() => written.join('').includes('handed over'), 'the first message on the server');
    await session.send({ clientMessageId: 'waiting', text: 'only queued' });
    assert.deepEqual(receipts('waiting').map(({ status }) => status), ['queued']);

    drop(connection);
    gate.resolve();
    assert.deepEqual(receipts('handed').at(-1), { clientMessageId: 'handed', status: 'unknown' });
    assert.deepEqual(receipts('waiting').at(-1), { clientMessageId: 'waiting', status: 'rejected', reason: NOT_SENT });
    await session.close();
    assert.equal(written.join('').includes('only queued'), false);
    assert.equal(receipts('waiting').length, 2, 'the drop is told once');
    assert.throws(() => session.send({ clientMessageId: 'late', text: 'x' }), { message: NOT_SENT });
  });
}

test('a send still open when SSH drops is answered by what became of its message', async () => {
  for (const [told, answer] of [[['queued'], { clientMessageId: 'm', status: 'rejected', reason: NOT_SENT }],
    [['queued', 'delivered'], { clientMessageId: 'm', status: 'unknown' }]]) {
    const channel = Object.assign(new EventEmitter(), { onExit(run) { this.once('exit', run); return { dispose() {} }; } }), spec = { kind: 'ssh' };
    const session = wrapRemoteClaudeRuntime(spec, () => {}, (_spec, emit) => ({
      async start() { spec.onRemoteChannel(channel); }, async close() {}, snapshot: () => ({}),
      send({ clientMessageId }) {
        for (const status of told) emit({ type: 'input.receipt', payload: { clientMessageId, status } });
        return new Promise(() => {});
      },
    }));
    await session.start();
    const sending = session.send({ clientMessageId: 'm', text: 'x' });
    channel.emit('exit');
    assert.deepEqual(await sending, answer);
  }
});
