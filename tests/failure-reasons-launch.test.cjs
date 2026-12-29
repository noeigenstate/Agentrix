// Why a message to a member could not start it, and what an SSH project says when its channel is gone or its server's part is too old.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoomLaunch, startFailure, remoteLaunchFailure } = require('../electron/app/room-launch.cjs');
const { RemoteConnection } = require('../electron/remote-connection.cjs');
const { registerImageIpc } = require('../electron/app/images.cjs');
const { wrapRemoteClaudeRuntime } = require('../electron/features/native-session/ssh-disconnect.cjs');
const { remoteFailure } = require('../electron/features/claude-sdk/remote.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const dispatch = require('../integration/dispatch.cjs');
const roleArtifacts = require('../integration/role-artifacts.cjs');

const integrationDir = path.resolve(__dirname, '../integration');
const DISCONNECTED = 'SSH 连接已断开，消息尚未发送。请先重新连接后再发。';
const OUTDATED = '服务器上的 Agentrix 组件版本过旧，请重新连接 SSH 后再试。';
const role = { id: 'docs', name: '文档', agent: 'codex', model: 'gpt-docs', access: 'read' };

function localLaunch(t, startDetached) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-reasons-')), cwd = path.join(root, 'repo');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(cwd);
  initMemoryTestGit(cwd);
  const bootstrapFile = path.join(root, 'dispatch.json');
  fs.writeFileSync(bootstrapFile, JSON.stringify({ format: 'agentrix.bootstrap', version: 1,
    projectId: 'pane', projectPath: cwd, sessionKey: 'fixture-key', pipeName: 'fixture' }), { mode: 0o600 });
  const unadmitted = [], reports = [], stamped = [];
  t.mock.method(roleArtifacts, 'stampRoleArtifacts', async (_artifacts, state) => { stamped.push(state); });
  t.mock.method(dispatch, 'startDetached', async (argv, options) => {
    const id = randomUUID();
    options.store.create({ id, argv, cwd, createdAt: Date.now() });
    await options.beforeLaunch();
    return startDetached(id, options.onEvent);
  });
  const launch = createRoomLaunch({ integrationDir, tempRoot: root, current: () => true, report: error => reports.push(error.message),
    admit: () => true, unadmit: (_room, run) => { unadmitted.push(run.id); } });
  const room = { cwd, runs: [], project: { kind: 'local' }, roles: [role], session: { agent: 'codex', bootstrapFile } };
  return { start: () => launch(room, role, { messageId: randomUUID(), text: '看日志' }), unadmitted, reports, stamped };
}

for (const [reason, words] of [['memory', /内存不足/], ['cpu', /处理器繁忙/]]) {
  test(`a member held for ${reason} answers at once with its run and its wait, and a later stop or fault takes nothing back`, async t => {
    const ended = Promise.withResolvers();
    let id;
    const f = localLaunch(t, (run, onEvent) => {
      id = run;
      onEvent({ id, type: 'dispatch.waiting', kind: 'resources', reason, message: 'waiting for system resources' });
      return ended.promise;
    });
    const result = await f.start();
    assert.deepEqual([result.runId, result.status], [id, 'waiting']);
    assert.match(result.reason, words);
    assert.match(result.reason, /不用重发/);
    ended.reject(new Error('stopped'));
    await assert.rejects(ended.promise);
    assert.deepEqual([f.unadmitted, f.stamped, f.reports], [[], [], ['stopped']]);
  });
}

test('a wait for sandbox permissions is no wait for the computer, and a stop before the start leaves nothing behind', async t => {
  const f = localLaunch(t, (id, onEvent) => { onEvent({ id, type: 'dispatch.waiting', kind: 'sandbox' }); return 1; });
  assert.deepEqual(await f.start(), { reason: '角色未能启动，请重试。' });
  assert.deepEqual([f.unadmitted.length, f.stamped], [1, ['ended']]);
});

test('a local start that failed says why, in a sentence where we know the cause', () => {
  const say = (message, agent = 'codex', code = 'runtime') => startFailure({ code, message }, agent);
  const refused = code => `Agentrix control is unavailable (control_register/${code}), so the role was not started.`;
  assert.match(say('Codex app-server startup failed (capability_probe/auth)'), /codex login/);
  assert.match(say('claude_login_required', 'claude'), /尚未登录/);
  assert.match(say('session not reported within 60 s', 'claude', 'timeout'), /启动超时/);
  assert.match(say(refused('dispatch.seat_busy')), /正在做另一项任务/);
  assert.match(say(refused('dispatch.role_limit'), 'claude'), /已达上限/);
  assert.match(say('at capacity', 'claude', 'unconfirmed'), /模型繁忙/);
  assert.match(say('spawn codex EACCES'), /权限/);
  assert.equal(say('Codex app-server startup failed (thread_start/sandbox_mismatch)：沙箱与设置不符。'), '沙箱与设置不符。');
  assert.equal(say('connection refused'), '角色未能启动。connection refused', 'without a sentence of ours the original reason stays');
  assert.match(remoteLaunchFailure('runtime', 'Codex app-server startup failed (capability_probe/auth)', 'codex'), /远程服务器上尚未登录/);
});

test('a Codex that is signed out keeps that reason through the helper', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-auth-')), brief = path.join(root, 'brief.md');
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  fs.writeFileSync(brief, 'Synthetic task');
  const server = `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method } = JSON.parse(line);
    if (id === undefined) return;
    const answer = method === 'initialize' ? { result: { userAgent: 'codex_cli_rs/0.166.0' } } : { error: { code: -32000, message: 'not logged in' } };
    process.stdout.write(JSON.stringify({ id, ...answer }) + '\\n');
  });`;
  const events = [];
  const code = await dispatch.run(['codex', '--role', 'review', '--title', 'Synthetic', '--model', 'm', '--effort', 'high', '--read-only',
    '--cwd', root, '--brief', brief, '--out', path.join(root, 'out.md')], {
    env: { PATH: '', HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude') },
    stdout: { write() {} }, onEvent: event => events.push(event),
    resolveExecutable: () => ({ file: process.execPath, args: ['-e', server] }), launch: spawn,
  });
  const failure = events.find(event => event.type === 'dispatch.start-failed');
  assert.equal(code, 1);
  assert.match(failure?.message ?? '', /capability_probe\/auth/);
  assert.match(startFailure(failure, 'codex'), /codex login/);
});

function remoteLaunch(fail, { written = false } = {}) {
  const launch = createRoomLaunch({ current: () => true, admit: () => true, unadmit() {}, async remoteLaunch(room) {
    if (written) room.launchAttempt.handoff = Promise.resolve();
    throw fail;
  } });
  const room = { cwd: '/srv', runs: [], roles: [role], project: { kind: 'ssh' }, session: {}, launchAttempt: { binding: {} } };
  return launch(room, role, { messageId: 'm', text: '看日志' });
}

test('a remote start names a lost channel and an old server; one that may have been written is not called unsent', async () => {
  const lost = Object.assign(new Error('Connection reset by peer'), { code: 'ssh_disconnected' });
  assert.deepEqual(await remoteLaunch(lost), { reason: DISCONNECTED });
  const unsure = await remoteLaunch(lost, { written: true });
  assert.equal(unsure.status, 'unknown');
  assert.match(unsure.reason, /SSH 连接已断开，无法确认/);
  const old = Object.assign(new Error('不支持的远程请求。'), { code: 'ssh_worker_outdated', remoteError: true });
  assert.deepEqual(await remoteLaunch(old, { written: true }), { reason: OUTDATED });
  assert.equal((await remoteLaunch(new Error('Connection reset by peer'))).reason, '远程角色未能启动，请重试。');
});

function connection(t) {
  const link = { authId: 'a', sent: [], attach: () => 1, detach() {}, send(message) { this.sent.push(message); return true; } };
  const remote = new RemoteConnection({ id: 'p', path: '/srv', ssh: { host: 'h' } },
    { auth: { hasPending: () => false }, integrationDir, sessionKey: 'k' }, () => link);
  t.after(() => remote.close());
  return { remote, link, ready: () => remote.receive({ type: 'ready', info: { root: '/srv' } }) };
}

test('errors of a channel say whether it is gone, the server answered, or the server is too old', async t => {
  const { remote, link, ready } = connection(t);
  ready();
  const ask = async answer => {
    const asked = remote.request('dispatch-launch');
    await null;
    answer(link.sent.at(-1).id);
    return asked.then(assert.fail, ({ message, code, remoteError }) => ({ message, code, remoteError }));
  };
  const reply = fields => id => remote.receive({ type: 'response', id, ok: false, ...fields });
  assert.deepEqual(await ask(reply({ error: '忙' })), { message: '忙', code: undefined, remoteError: true });
  assert.deepEqual(await ask(reply({ error: 'x', code: 'codex_cli_required' })), { message: 'x', code: 'codex_cli_required', remoteError: true });
  assert.deepEqual(await ask(reply({ error: '不支持的远程请求。' })), { message: '不支持的远程请求。', code: 'ssh_worker_outdated', remoteError: true });
  assert.deepEqual(await ask(() => remote.fail(new Error('Connection reset by peer'))),
    { message: 'Connection reset by peer', code: 'ssh_disconnected', remoteError: undefined });
  await assert.rejects(remote.request('list'), { code: 'ssh_disconnected' });
});

test('a channel that never opened is gone too, and a cancelled sign-in keeps its own code', async t => {
  for (const [error, code] of [[new Error('no route'), 'ssh_disconnected'],
    [Object.assign(new Error('已取消 SSH 连接。'), { code: 'ssh_auth_cancelled' }), 'ssh_auth_cancelled']]) {
    const { remote } = connection(t), asked = remote.request('list');
    remote.fail(error);
    await assert.rejects(asked, { message: error.message, code });
    await assert.rejects(remote.ready, error);
  }
});

function claudeSession(send) {
  const channel = Object.assign(new EventEmitter(), { closed: false, onExit(fn) { this.once('exit', fn); return { dispose() {} }; } });
  let closes = 0;
  const events = [], spec = { kind: 'ssh', runtimeSessionId: 'r' };
  const session = wrapRemoteClaudeRuntime(spec, event => events.push(event), (_spec, emit) => ({
    async start() { spec.onRemoteChannel(channel); }, send: input => send(input, emit), async close() { closes++; }, snapshot: () => ({}),
  }));
  return { session, events, closes: () => closes, drop() { channel.closed = true; channel.emit('exit'); } };
}

test('a Claude message on its way when SSH drops says so; one already taken is uncertain', async () => {
  const waits = Promise.withResolvers(), f = claudeSession(() => waits.promise);
  await f.session.start();
  const sending = f.session.send({ clientMessageId: 'm1', text: 'x' });
  f.drop();
  waits.reject(new Error('会话已停止。'));
  await assert.rejects(sending, { message: DISCONNECTED });
  assert.equal(f.closes(), 1);

  const taken = claudeSession((input, emit) => {
    emit({ type: 'input.receipt', payload: { clientMessageId: input.clientMessageId, status: 'queued' } });
    return new Promise(() => {});
  });
  await taken.session.start();
  const uncertain = taken.session.send({ clientMessageId: 'm2', text: 'x' });
  taken.drop();
  assert.deepEqual(await uncertain, { clientMessageId: 'm2', status: 'unknown' });
  assert.equal(taken.events.findLast(event => event.type === 'input.receipt').payload.status, 'unknown');
});

test("a remote Claude start says the server's part is too old, and a lost channel in Chinese", () => {
  const old = remoteFailure(Object.assign(new Error('Remote SSH worker does not support this CLI.'), { code: 'ssh_worker_outdated' }));
  assert.deepEqual([old.message, old.code], [OUTDATED, 'ssh_worker_outdated']);
  const lost = remoteFailure(Object.assign(new Error('Connection reset by peer'), { code: 'ssh_disconnected' }));
  assert.deepEqual([lost.message, lost.code], ['SSH 连接已断开，请重新连接。', 'ssh_start_failed']);
});

test('every step of a picture upload over SSH names the upload when it times out', async () => {
  const handlers = {}, words = [];
  const request = async (op, _data, options) => {
    words.push([op, options?.timeoutMessage]);
    return op === 'image-start' ? { id: 't' } : { path: '/tmp/p.png' };
  };
  registerImageIpc({ handle: (name, fn) => { handlers[name] = fn; }, findProject: () => ({ kind: 'ssh' }), getSession: () => ({ terminal: { request } }) });
  assert.equal(await handlers['agent:saveImage']('t', new Uint8Array([1]), 'image/png'), '/tmp/p.png');
  assert.deepEqual(words, ['image-start', 'upload-chunk', 'upload-finish'].map(op => [op, '图片上传超时，请重试。']));
});
