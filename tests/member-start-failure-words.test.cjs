require('./fixtures/team-isolation.cjs');
const { test, resources } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { failureSummary } = require('../electron/app/room-runs.cjs');
const { startFailure } = require('../electron/app/room-launch.cjs');
const { codexStartWords } = require('../electron/features/agents/start-failure.cjs');
const { run } = require('../integration/dispatch.cjs');

const HEAD = 'Codex app-server startup failed (initialize/disconnected)';
const plain = name => `${name} 没有启动成功。请再试一次；如果仍然这样，请检查它能否正常启动。`;
const card = (detail, agent = 'codex', options = {}) => failureSummary({ reason: 'unconfirmed', exitCode: 1, detail }, null, { agent, ...options });

// Runs one Codex member whose app-server is the given script, and returns what the helper said.
async function member(t, script) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-start-words-')), lifetime = resources(t);
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const brief = path.join(root, 'brief.md'), peer = path.join(root, 'peer.cjs');
  fs.writeFileSync(brief, 'Synthetic task');
  fs.writeFileSync(peer, script);
  let stdout = '';
  const code = await run(['codex', '--role', 'review', '--title', 'Synthetic start', '--model', 'synthetic-model', '--effort', 'high',
    '--read-only', '--cwd', root, '--brief', brief, '--out', path.join(root, 'out.md')], {
    env: { PATH: '', HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex') },
    stdout: { write: value => { stdout += value; } },
    resolveExecutable: () => ({ file: process.execPath, args: [peer] }),
    launch: (file, args, options) => lifetime.child(spawn(file, args, options)),
    onEvent: event => events.push(event),
  });
  assert.equal(code, 1, stdout);
  return stdout;
}
const events = [];

test('a Codex that ends during its start keeps its code in the failed-start line, with a plain sentence for the owner', async t => {
  const stdout = await member(t, "process.stdin.once('data', () => { console.error('fixture: cannot start'); process.exit(1); });");
  const detail = /failed to start .*?(Codex app-server startup failed .*)/.exec(stdout)?.[1];
  assert.match(detail, /^Codex app-server startup failed \(initialize\/[a-z_]+\)：/);
  assert.equal(card(detail), plain('Codex'), 'the card of a member the lead started');
  assert.equal(startFailure({ code: 'runtime', message: detail }, 'codex'), plain('Codex'), 'a member the owner wrote to');
});

test('a usage limit Codex tells of before the turn ends is the reason of the end, not the code of the notice', async t => {
  events.length = 0;
  const stdout = await member(t, `const send = m => console.log(JSON.stringify(m)), threadId = 't', turn = { id: 'u', status: 'inProgress', items: [] };
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      if (/^(thread.resume|turn.)/.test(method) && !params.threadId) return send({ id, error: { code: -32602, message: 'Missing threadId' } });
      if (method === 'initialize') return send({ id, result: { userAgent: 'codex/0.166.0' } });
      if (method === 'thread/start') return send({ id, result: { thread: { id: threadId, turns: [] }, cwd: params.cwd, model: params.model,
        reasoningEffort: 'high', approvalPolicy: params.approvalPolicy, sandbox: { type: 'readOnly' } } });
      send({ id, result: method === 'turn/start' ? { turn } : {} });
      if (method !== 'turn/start') return;
      const error = { message: 'limit', codexErrorInfo: 'usageLimitExceeded' }, turnId = turn.id;
      send({ method: 'turn/started', params: { threadId, turn } });
      send({ method: 'error', params: { threadId, turnId, willRetry: true, error: { message: 'again', codexErrorInfo: 'other' } } });
      send({ method: 'error', params: { threadId, turnId, willRetry: false, error } });
      send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'failed', error } } });
    });`);
  assert.equal(events.findLast(event => event.type === 'dispatch.ended')?.detail, 'Codex 用量已达上限。', stdout);
});

test('internal words of a start become a sentence, for each CLI and on a server', () => {
  assert.equal(card(HEAD), plain('Codex'), 'a record from before the sentence was added');
  assert.equal(card('sdk_startup_failed', 'claude'), plain('Claude Code'));
  assert.equal(card('worker ended without execution evidence', 'agy'), plain('Antigravity'));
  assert.equal(card('native_input_rejected', null), plain('角色使用的 CLI'));
  assert.equal(card(HEAD, 'codex', { remote: true }), '远程角色未能启动，请重试。');
  assert.match(card('session not reported within 60 s', 'claude'), /启动超时/);
});

test('a start whose cause is known keeps that cause', () => {
  assert.match(card('Codex app-server startup failed (capability_probe/auth)'), /codex login/);
  assert.match(card('Codex app-server startup failed (spawn/ENOENT)'), /找不到这个角色需要的 CLI/);
  assert.match(card('Codex app-server startup failed (spawn/EACCES)'), /检查权限/);
  assert.match(card('Not logged in · Please run /login', 'claude'), /登录/);
  assert.equal(card('Antigravity 的用量已达上限。', 'agy'), 'Antigravity 的用量已达上限。');
  assert.equal(card('connection refused by relay', 'claude'), '角色未能启动。connection refused by relay');
  assert.equal(card(`${HEAD.replace('disconnected', 'x')}：沙箱与设置不符。`), '沙箱与设置不符。');
  assert.equal(codexStartWords('capability_probe', 'rpc_-32601', 'unsupported_codex_capabilities'), '当前版本的 Codex 不支持所需功能，请升级后重试。');
  for (const [stage, category] of [['capability_probe', 'auth'], ['spawn', 'EACCES'], ['initialize', 'rpc_timeout'], ['resolve_executable', 'ENOENT']]) {
    assert.equal(codexStartWords(stage, category), null, `${stage}/${category} has its own sentence`);
  }
});

test('a member whose program goes away mid-work says so in the chat, never as a code', () => {
  const said = detail => failureSummary({ reason: 'error', exitCode: 1, detail }, null, { agent: 'codex' });
  for (const code of ['disconnected', 'closed', 'process_exited']) assert.equal(said(code), '成员的程序意外结束了，这次任务没有做完。');
  for (const code of ['some_new_code', 'provider_error']) assert.equal(said(code), '执行失败。');
  assert.equal(said('real remote boom'), '执行失败。real remote boom', 'what the program itself said stays');
});
