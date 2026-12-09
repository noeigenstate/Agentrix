// An SSH project's 运行方式与额度 panel: the quota of the account signed in on the server, read over the project's channel through
// the usage facade the panel reads (native-session/index.cjs usage), with each CLI's reader on a fake host that answers as the
// worker does. No real host, CLI or credential is used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { RemoteConnection } = require('../electron/remote-connection.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { createSdkLoader } = require('../electron/features/claude-sdk/runtime.cjs');
const { fixtureProcesses } = require('./fixtures/claude-sdk-processes.cjs');
const { claudeHost } = require('./helpers/ssh-fixture.cjs');

let sdkModule = null;
try { sdkModule = require.resolve('@anthropic-ai/claude-agent-sdk'); } catch { }
const skip = !sdkModule && 'Claude Agent SDK is not installed';
const hour = 3600000, fiveHour = new Date(Math.ceil(Date.now() / hour) * hour + 2 * hour).toISOString(), sevenDay = new Date(Date.parse(fiveHour) + 96 * hour).toISOString();
const plan = { session: {}, subscription_type: 'max', rate_limits_available: true,
  rate_limits: { five_hour: { utilization: 37, resets_at: fiveHour }, seven_day: { utilization: 12, resets_at: sevenDay } } };

// The panel's facade for one SSH project whose channel is `remote`, as main wires it (native-session/host.cjs remoteLimits).
function facade(t, remote) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-ssh-quota-'));
  const forbidden = () => assert.fail('no local account, credential or provider process is used for an SSH project');
  const loadSdk = createSdkLoader();
  const native = createNativeSessions({ directory, validateProject: () => ({ kind: 'ssh' }),
    claude: { facts: () => [], usage: { summary: () => ({}) }, credentials: { status: () => ({ saved: false }), get: forbidden }, create: forbidden },
    codex: { create: forbidden }, resolveSpec: forbidden, emit: forbidden, connections: async () => ({}), usageInputs: forbidden,
    remoteLimits: (_projectId, _agent, read) => read(remote, { live: null, loadSdk }) });
  t.after(async () => { await native.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return native;
}

async function server(t, { env = {}, check, operations } = {}) {
  const scope = fixtureProcesses(t, 'agx-ssh-quota-'), root = path.join(scope.directory, 'server');
  const folder = path.join(root, 'project'), home = path.join(root, 'home'), config = path.join(root, 'claude');
  for (const directory of [folder, home, config]) fs.mkdirSync(directory, { recursive: true });
  const serverEnv = { PATH: path.dirname(process.execPath), HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, AGENTRIX_FAKE_OUTPUT: root,
    AGENTRIX_FAKE_API_SOURCE: 'none', AGENTRIX_FAKE_TOKEN_SOURCE: 'claude.ai', AGENTRIX_FAKE_NO_BWRAP: '1', GIT_CEILING_DIRECTORIES: root,
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }), ...env };
  const host = claudeHost({ spawn: scope.spawn.bind(scope), folder, serverEnv, info: { root: '/srv/project', cwd: '/srv/project', context: '' },
    // A server without Codex unless the test gives one, as the worker answers there.
    ...(check && { check }), operations: { 'codex-open': () => Object.assign(new Error('no codex'), { code: 'codex_cli_required' }), ...operations?.(scope) } });
  t.after(() => host.close());
  class Connection extends RemoteConnection { constructor(project, options) { super(project, options, host.connect); } }
  const remote = new Connection({ id: 'p', path: '/srv/project', ssh: { host: 'fixture' } }, { auth: { hasPending: () => false }, integrationDir: path.resolve(__dirname, '../integration') });
  t.after(() => remote.close());
  await remote.ready;
  const wire = () => fs.existsSync(path.join(root, 'claude-wire.jsonl'))
    ? fs.readFileSync(path.join(root, 'claude-wire.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  return { host, remote, wire };
}

const windows = limits => Object.values(limits.limitsById).flatMap(group => Object.values(group))
  .map(window => [window.usedPercent, window.windowDurationMins, window.resetsAtMs]).sort((a, b) => a[1] - b[1]);

test('the panel of an SSH project shows the server account’s Claude plan usage, read by a short-lived Claude Code that takes no turn', { skip, timeout: 60000 }, async t => {
  const f = await server(t, { env: { AGENTRIX_FAKE_USAGE: JSON.stringify(plan) } });
  const limits = (await facade(t, f.remote).usage('p')).agents.claude.limits;
  assert.equal(limits.state, 'ready');
  assert.deepEqual(windows(limits), [[37, 300, Date.parse(fiveHour)], [12, 10080, Date.parse(sevenDay)]]);
  assert.deepEqual(f.wire().filter(entry => entry.control === 'get_usage').length, 1);
  assert.equal(f.wire().some(entry => entry.user), false, 'no message reached the model');
  assert.equal(f.host.requests.filter(message => message.op === 'open').length, 1, 'the read used the project’s channel only');
});

test('a Claude usage reply without the plan rows, a server not signed in and one without Claude Code each say a sentence, never an error', { skip, timeout: 60000 }, async t => {
  const odd = await server(t, { env: { AGENTRIX_FAKE_USAGE: JSON.stringify({ rate_limits_available: true, rate_limits: [] }) } });
  assert.deepEqual(await reason(t, odd.remote), ['unavailable', '暂时无法读取远端 Claude Code 的额度。']);
  const signedOut = await server(t, { env: { AGENTRIX_FAKE_USAGE: JSON.stringify(plan), AGENTRIX_FAKE_TOKEN_SOURCE: 'none' } });
  assert.deepEqual(await reason(t, signedOut.remote), ['unavailable', '服务器上的 Claude Code 没有登录，登录后才能看到额度。']);
  // Never signed in: Claude Code names no credential at start, and its usage reply has no plan rows.
  const never = await server(t, { env: { AGENTRIX_FAKE_OMIT_BILLING: '1',
    AGENTRIX_FAKE_USAGE: JSON.stringify({ session: {}, subscription_type: null, rate_limits_available: false, rate_limits: null }) } });
  assert.deepEqual(await reason(t, never.remote), ['unavailable', '服务器上的 Claude Code 没有登录，登录后才能看到额度。']);
  const missing = await server(t, { check: () => Object.assign(new Error('no claude'), { code: 'claude_cli_required' }) });
  assert.deepEqual(await reason(t, missing.remote), ['unavailable', '服务器上没有安装 Claude Code，读不到它的额度。']);
});
async function reason(t, remote) {
  const limits = (await facade(t, remote).usage('p')).agents.claude.limits;
  return [limits.state, limits.reason];
}

// The worker's codex-open on the fake host: the offline app-server as the server's Codex. `server.fail` refuses the next opens.
function codexOperations(t, server) {
  return scope => {
    const processes = new Map();
    t.after(async () => { for (const child of processes.values()) if (child.exitCode === null && child.signalCode === null) { const ended = once(child, 'close'); child.kill(); await ended; } });
    return {
      'codex-open': (message, deliver) => {
        if (server.missing) return Object.assign(new Error('no codex'), { code: 'codex_cli_required' });
        if (server.fail) return new Error('the server could not start it');
        const child = spawn(process.execPath, [path.join(__dirname, 'fixtures', 'codex-app-server.cjs')], { cwd: scope.directory,
          env: { ...process.env, GIT_CEILING_DIRECTORIES: scope.directory, ...server.vars }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        processes.set(message.processId, child);
        for (const stream of ['stdout', 'stderr']) child[stream].on('data', bytes => deliver({ type: 'codex-data', processId: message.processId, stream, data: bytes.toString('base64') }));
        child.once('close', code => deliver({ type: 'codex-exit', processId: message.processId, code }));
        return {};
      },
      'codex-input': message => { processes.get(message.processId)?.stdin.write(Buffer.from(message.data, 'base64')); return {}; },
      'codex-eof': message => { processes.get(message.processId)?.stdin.end(); return {}; },
      'codex-close': message => { processes.get(message.processId)?.kill(); return {}; },
    };
  };
}

test('the panel of an SSH project shows the server account’s Codex windows from a short-lived app-server on the project’s channel, and keeps them through a failed read', { timeout: 60000 }, async t => {
  const codex = { vars: { SYNTHETIC_CODEX_ACCOUNT: JSON.stringify({ type: 'chatgpt', email: 'server@example.test', planType: 'plus' }) } };
  const f = await server(t, { operations: codexOperations(t, codex) });
  // The offline app-server's window resets at 100 s past the epoch: the panel is read before then.
  t.mock.timers.enable({ apis: ['Date'], now: 50000 });
  const native = facade(t, f.remote), opens = () => f.host.requests.filter(message => message.op === 'codex-open').length;
  const shown = async () => windows((await native.usage('p')).agents.codex.limits).map(([percent, minutes]) => [percent, minutes]);
  assert.deepEqual(await shown(), [[25, 300]]);
  assert.deepEqual([await shown(), opens()], [[[25, 300]], 1], 'read again only after the local interval');
  codex.fail = true;
  t.mock.timers.tick(30001);
  assert.deepEqual([await shown(), opens()], [[[25, 300]], 2], 'a failed read keeps the last reading');
});

test('a server whose Codex is missing or not signed in says so in one sentence', { timeout: 60000 }, async t => {
  const missing = await server(t, { operations: codexOperations(t, { missing: true }) });
  const noCodex = (await facade(t, missing.remote).usage('p')).agents.codex.limits;
  assert.deepEqual([noCodex.state, noCodex.reason], ['unavailable', '服务器上没有安装 Codex，读不到它的额度。']);
  const signedOut = await server(t, { operations: codexOperations(t, { vars: { SYNTHETIC_CODEX_ACCOUNT: 'null' } }) });
  const none = (await facade(t, signedOut.remote).usage('p')).agents.codex.limits;
  assert.deepEqual([none.state, none.reason], ['unavailable', '服务器上的 Codex 没有登录，登录后才能看到额度。']);
});

test('the panel of an SSH project shows the server account’s Antigravity windows from the worker’s read', { timeout: 60000 }, async t => {
  const resetsAt = Date.parse(fiveHour);
  const f = await server(t, { operations: () => ({ 'agy-usage': () => [{ id: 'gemini', percent: 40, minutes: 300, resetsAt }] }) });
  const limits = (await facade(t, f.remote).usage('p')).agents.agy.limits;
  assert.equal(limits.state, 'ready');
  assert.deepEqual(windows(limits), [[40, 300, resetsAt]]);
});

test('an Antigravity read that ends without windows keeps the last reading, and a server where agy is not signed in or missing says so', { timeout: 60000 }, async t => {
  const resetsAt = Date.parse(fiveHour), answers = [[{ id: 'gemini', percent: 40, minutes: 300, resetsAt }], [], { reason: 'unread' }];
  const f = await server(t, { operations: () => ({ 'agy-usage': () => answers.shift() }) });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const native = facade(t, f.remote), shown = async () => windows((await native.usage('p')).agents.agy.limits);
  assert.deepEqual(await shown(), [[40, 300, resetsAt]]);
  for (const ended of ['an empty list', 'a read that timed out']) {
    t.mock.timers.tick(5 * 60000 + 1);
    assert.deepEqual(await shown(), [[40, 300, resetsAt]], `${ended} keeps the last reading`);
  }
  for (const [reason, sentence] of [['agy_auth_required', '服务器上的 Antigravity CLI（agy）没有登录，登录后才能看到额度。'],
    ['agy_cli_required', '服务器上没有安装 Antigravity CLI（agy），读不到它的额度。']]) {
    const g = await server(t, { operations: () => ({ 'agy-usage': () => ({ reason }) }) });
    const limits = (await facade(t, g.remote).usage('p')).agents.agy.limits;
    assert.deepEqual([limits.state, limits.reason], ['unavailable', sentence]);
  }
});
