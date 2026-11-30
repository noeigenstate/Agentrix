const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createCliUpdates, registerCliUpdatesIpc } = require('../electron/features/updates/cli-updates.cjs');
const { updatePlan, newerVersion, switchUnverified } = require('../electron/features/cli-adapters/capabilities.mjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.mjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');

const manifest = id => adapterOf(id).manifest;
const CLAUDE_URL = 'https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest', CODEX_URL = 'https://registry.npmjs.org/@openai%2fcodex/latest';

// A fake npm registry: each package answers with its version, an HTTP status, a thrown error or never.
function registry(answers) {
  const calls = [];
  const fetch = (url, options) => {
    calls.push({ url, options });
    const answer = answers[url];
    if (answer === 'hang') return new Promise(() => {});
    if (answer instanceof Error) return Promise.reject(answer);
    if (typeof answer === 'number') return Promise.resolve({ ok: false, status: answer, json: async () => ({}) });
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ name: 'x', version: answer }) });
  };
  return { fetch, calls };
}
// The settings page's view of the installed CLIs; refresh reads the next version, as the locators do after an install.
function fakeAgents(states) {
  const refreshed = [];
  const agents = { env: { PATH: 'x' }, state: { claude: { installed: false }, codex: { installed: false }, agy: { installed: false }, installing: null, ...states },
    getState() { return agents.state; }, changed() { refreshed.push('changed'); return agents.state; } };
  agents.installers = new Map(['claude', 'codex', 'agy'].map(id => [id, { refresh: async () => { refreshed.push(id); agents.state[id] = { ...agents.state[id], ...agents.next?.[id] }; } }]));
  return { agents, refreshed };
}
function fakeLaunch() {
  const calls = [], children = [];
  const launch = (...args) => {
    calls.push(args);
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => child.emit('close', null);
    children.push(child); return child;
  };
  return { launch, calls, children };
}
const updates = (options = {}) => {
  const timers = [], changes = [];
  const setTimer = (run, ms) => { timers.push({ run, ms }); return { unref() {} }; };
  const cli = createCliUpdates({ env: {}, platform: 'win32', now: () => 1000, onChange: state => changes.push(state), setTimer, ...options });
  return { cli, timers, changes };
};

test('a release newer than the installed one is an update; unknown or older versions never are', () => {
  assert.equal(newerVersion('2.1.340', '2.1.331'), true);
  assert.equal(newerVersion('0.167.0', '0.166.0-alpha.3'), true);
  for (const [latest, installed] of [['2.1.331', '2.1.331'], ['2.1.300', '2.1.331'], [null, '2.1.331'], ['2.1.340', null], ['2.1.340', undefined], ['2.2.0-beta.1', '2.1.0'], ['latest', '1.0.0']]) {
    assert.equal(newerVersion(latest, installed), false, `${latest} over ${installed}`);
  }
});

test('the update follows how each CLI was installed: npm, its own updater, or only a command for the owner', () => {
  assert.deepEqual(updatePlan(manifest('claude'), { installed: true, via: 'npm' }, true), { runs: 'npm', command: 'npm install -g @anthropic-ai/claude-code@latest' });
  assert.deepEqual(updatePlan(manifest('claude'), { installed: true, via: 'local-bin' }, true), { runs: 'self', command: 'claude update' });
  assert.deepEqual(updatePlan(manifest('claude'), { installed: true, via: 'winget' }, true), { runs: null, command: null }, 'an install Agentrix cannot update the same way is left to the owner');
  assert.equal(updatePlan(manifest('claude'), { installed: true, via: 'npm', incomplete: true }, true), null, 'an incomplete npm install keeps its own fix');
  assert.deepEqual(updatePlan(manifest('codex'), { installed: true, via: 'npm-vendor' }, false), { runs: 'npm', command: 'npm install -g @openai/codex@latest' });
  assert.deepEqual(updatePlan(manifest('codex'), { installed: true, via: 'scoop' }, false), { runs: null, command: null });
  assert.deepEqual(updatePlan(manifest('agy'), { installed: true }, true), { runs: null, command: 'irm https://antigravity.google/cli/install.ps1 | iex' }, 'agy only gets its official command');
  assert.deepEqual(updatePlan(manifest('agy'), { installed: true }, false), { runs: null, command: 'curl -fsSL https://antigravity.google/cli/install.sh | bash' });
  assert.equal(updatePlan(manifest('codex'), { installed: false }, true), null);
});

test('only a Claude Code release past the verified range is marked as unverified for terminal model switching', () => {
  assert.equal(switchUnverified(manifest('claude'), '2.1.331'), false);
  assert.equal(switchUnverified(manifest('claude'), '2.1.400'), true);
  assert.equal(switchUnverified(manifest('codex'), '9.0.0'), false, 'Codex switches through its API');
});

test('the background check waits after startup, asks npm only for the package name, and is not repeated in the same run', async () => {
  const npm = registry({ [CLAUDE_URL]: '2.1.340', [CODEX_URL]: '0.166.0' }), { agents } = fakeAgents();
  const { cli, timers } = updates({ fetch: npm.fetch, agents });
  assert.equal(cli.start(), undefined, 'starting returns at once');
  assert.equal(npm.calls.length, 0, 'nothing is asked while the window starts');
  assert.equal(timers.length, 1); assert.ok(timers[0].ms >= 10000);
  assert.deepEqual(Object.values(cli.state()).map(entry => entry.check), ['pending', 'unsupported', 'pending']);
  // A check while one runs returns that same check, so this waits for the background one without asking npm again.
  timers[0].run(); await cli.check();
  assert.deepEqual(npm.calls.map(call => call.url).sort(), [CLAUDE_URL, CODEX_URL]);
  for (const { options } of npm.calls) {
    assert.deepEqual(Object.keys(options).sort(), ['credentials', 'headers', 'signal']);
    assert.deepEqual(options.headers, { accept: 'application/json' }); assert.equal(options.credentials, 'omit');
  }
  const state = cli.state();
  assert.deepEqual([state.claude.check, state.claude.latest, state.claude.checkedAt], ['done', '2.1.340', 1000]);
  assert.deepEqual([state.codex.check, state.codex.latest], ['done', '0.166.0']);
  assert.deepEqual([state.agy.check, state.agy.latest], ['unsupported', null], 'agy is not on npm: no guessed version');
  await cli.check();
  assert.equal(npm.calls.length, 2, 'the cached answer serves the rest of the run');
  await cli.check(true);
  assert.equal(npm.calls.length, 4, 'the owner’s 检查更新 asks again');
});

test('a failed or slow check is silent and the row keeps when it last failed', async () => {
  const npm = registry({ [CLAUDE_URL]: new Error('getaddrinfo ENOTFOUND'), [CODEX_URL]: 'hang' }), { agents } = fakeAgents();
  const { cli } = updates({ fetch: npm.fetch, agents, timeoutMs: 20 });
  const state = await cli.check();
  assert.deepEqual([state.claude.check, state.claude.checkedAt, state.claude.latest], ['failed', 1000, null]);
  assert.deepEqual([state.codex.check, state.codex.checkedAt], ['failed', 1000], 'a registry that never answers times out');
  assert.equal(npm.calls.find(call => call.url === CODEX_URL).options.signal.aborted, true, 'the slow request is aborted');
  const odd = updates({ fetch: registry({ [CLAUDE_URL]: 503, [CODEX_URL]: 'not-a-version' }).fetch, agents }).cli;
  assert.deepEqual(Object.values(await odd.check()).map(entry => entry.check), ['failed', 'unsupported', 'failed'], 'an HTTP error or an unreadable answer is a failure, not a version');
});

test('isolated profiles never reach the network, even with the agent opt-in the smokes set', async () => {
  const npm = registry({ [CLAUDE_URL]: '2.1.340', [CODEX_URL]: '0.166.0' }), { agents } = fakeAgents({ codex: { installed: true, version: '0.1.0', via: 'npm-vendor' } });
  const launch = fakeLaunch();
  const { cli, timers } = updates({ env: { AGENTRIX_DATA_DIR: 'profile' }, fetch: npm.fetch, agents, launch: launch.launch });
  cli.start(); await cli.check(true);
  assert.deepEqual([timers.length, npm.calls.length], [0, 0]);
  assert.deepEqual(Object.values(cli.state()).map(entry => entry.check), ['off', 'off', 'off']);
  await assert.rejects(cli.update('codex'), /隔离/); assert.equal(launch.calls.length, 0);
  const opted = updates({ env: { AGENTRIX_DATA_DIR: 'profile', AGENTRIX_TEST_AGENTS: '1' }, fetch: npm.fetch, agents });
  opted.cli.start(); await opted.cli.check(true);
  assert.deepEqual([opted.timers.length, npm.calls.length], [0, 0]);
  assert.deepEqual(Object.values(opted.cli.state()).map(entry => entry.check), ['off', 'off', 'off']);
});

test('an update waits until no session of that CLI is running', async () => {
  const { agents } = fakeAgents({ codex: { installed: true, version: '0.166.0', via: 'npm-vendor' } }), launch = fakeLaunch(), asked = [];
  const { cli } = updates({ agents, launch: launch.launch, busy: agent => { asked.push(agent); return true; } });
  const state = await cli.update('codex');
  assert.deepEqual(asked, ['codex']);
  assert.equal(launch.calls.length, 0);
  assert.deepEqual([state.codex.updating, state.codex.error], [false, '有会话或角色在运行，结束后再更新。']);
});

test('a running role of that CLI blocks its update; a role of another CLI or one that ended does not', async t => {
  const scope = new Map(), start = Date.now();
  const tracker = (id, local = true) => AgentCalls.forTerminal(scope, id, () => new AgentCalls({ terminalId: id, since: 0, local }));
  const declare = (calls, id, agent) => calls.dispatch({ type: 'dispatch-declared', id, agent, role: 'execution', title: 'Fix parser', cwd: '/project',
    requested: { model: 'm', effort: null, fast: false }, at: start });
  const lead = tracker('lead'), remote = tracker('remote', false);
  t.after(() => { lead.dispose(); remote.dispose(); });
  declare(lead, '00000000-0000-4000-8000-000000000001', 'codex');
  declare(remote, '00000000-0000-4000-8000-000000000002', 'claude');
  const { agents } = fakeAgents({ codex: { installed: true, version: '0.166.0', via: 'npm-vendor' }, claude: { installed: true, version: '2.1.331', via: 'npm' } });
  const launch = fakeLaunch();
  const { cli } = updates({ agents, launch: launch.launch, roles: agent => AgentCalls.runningRole(scope, agent) });
  const refused = await cli.update('codex');
  assert.deepEqual([refused.codex.updating, refused.codex.error, launch.calls.length], [false, '有会话或角色在运行，结束后再更新。', 0]);
  const claude = cli.update('claude');
  assert.equal(launch.calls.length, 1, 'a Codex role and a role on an SSH host leave the local Claude Code free to update');
  launch.children[0].emit('close', 0); await claude;
  lead.dispatch({ type: 'dispatch-end', id: '00000000-0000-4000-8000-000000000001', endedAt: start + 1000, reason: 'completed', exitCode: 0, outputTokens: null, activeMs: null });
  const codex = cli.update('codex');
  assert.equal(launch.calls.length, 2, 'once the role ends Codex updates');
  launch.children[1].emit('close', 0); await codex;
});

test('an npm update reports progress, refreshes the installed version, and a failure says why with the command to run', async () => {
  const { agents, refreshed } = fakeAgents({ codex: { installed: true, version: '0.166.0', via: 'npm-vendor' } }), launch = fakeLaunch();
  agents.next = { codex: { version: '0.167.0' } };
  const { cli, changes } = updates({ agents, launch: launch.launch });
  // The update starts its command before its first await, so the launch and the progress row are seen at once.
  const running = cli.update('codex');
  assert.equal(changes.at(-1).codex.updating, true, 'the row says it is updating');
  assert.deepEqual(launch.calls[0].slice(0, 2), ['cmd.exe', ['/d', '/s', '/c', 'npm install -g @openai/codex@latest']]);
  assert.deepEqual(launch.calls[0][2], { env: agents.env, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  await assert.rejects(cli.update('claude'), /正在安装或更新/, 'one update at a time');
  launch.children[0].emit('close', 0);
  const done = await running;
  assert.deepEqual(refreshed, ['codex', 'changed'], 'the version is probed again and the agents page told');
  assert.deepEqual([done.codex.updating, done.codex.error, done.codex.message], [false, null, '已更新，现在是 0.167.0。']);
  const again = cli.update('codex');
  launch.children[1].stderr.emit('data', Buffer.from('npm error code EACCES\nnpm error syscall mkdir'));
  launch.children[1].emit('close', 243);
  const failed = await again;
  assert.match(failed.codex.error, /需要管理员权限/); assert.match(failed.codex.error, /EACCES/);
  assert.equal(failed.codex.command, 'npm install -g @openai/codex@latest', 'the owner can run it in a terminal of their own');
  assert.equal(launch.calls.length, 2, 'no elevated retry is started');
  const broken = cli.update('codex');
  launch.children[2].emit('error', new Error('spawn cmd.exe ENOENT'));
  assert.match((await broken).codex.error, /更新失败。.*ENOENT/);
});

test('on Windows a program file another window holds is said to be in use, not to need administrator rights', async () => {
  const { agents } = fakeAgents({ codex: { installed: true, version: '0.166.0', via: 'npm-vendor' } });
  const fail = async (platform, text) => {
    const launch = fakeLaunch(), running = updates({ platform, agents, launch: launch.launch }).cli.update('codex');
    launch.children[0].stderr.emit('data', Buffer.from(text)); launch.children[0].emit('close', 4048);
    return (await running).codex;
  };
  const unlink = "npm error code EPERM\nnpm error syscall unlink\nnpm error Error: EPERM: operation not permitted, unlink 'C:\\npm\\codex.exe'";
  for (const text of [unlink, "npm error code EPERM\nnpm error syscall rename", "npm error code EBUSY\nnpm error Error: EBUSY: resource busy or locked, rename"]) {
    const failed = await fail('win32', text);
    assert.match(failed.error, /^程序文件正被占用，请关闭正在使用它的窗口后重试。/, text);
    assert.doesNotMatch(failed.error, /管理员权限/, text);
    assert.equal(failed.command, 'npm install -g @openai/codex@latest', 'the command stays beside the reason');
  }
  assert.match((await fail('win32', 'npm error code EPERM\nnpm error syscall mkdir')).error, /需要管理员权限/, 'an EPERM that is not a held file is still rights');
  assert.match((await fail('linux', unlink)).error, /需要管理员权限/, 'outside Windows an EPERM on unlink is a rights problem');
});

test('outside Windows npm runs directly, and a Claude Code from the official installer updates itself', async () => {
  const { agents } = fakeAgents({ claude: { installed: true, version: '2.1.331', via: 'local-bin' }, codex: { installed: true, version: '0.166.0', via: 'npm-prefix' } });
  agents.next = { claude: { version: '2.1.331' } };
  const launch = fakeLaunch();
  const { cli } = updates({ platform: 'linux', agents, launch: launch.launch, programs: { claude: () => '/home/user/.local/bin/claude' } });
  const codex = cli.update('codex');
  assert.deepEqual(launch.calls[0].slice(0, 2), ['npm', ['install', '-g', '@openai/codex@latest']]);
  launch.children[0].emit('close', 0); await codex;
  const claude = cli.update('claude');
  assert.deepEqual(launch.calls[1].slice(0, 2), ['/home/user/.local/bin/claude', ['update']]);
  launch.children[1].emit('close', 0);
  assert.equal((await claude).claude.message, '更新命令已运行完，版本仍是 2.1.331。', 'a run that changed nothing says so');
  const missing = await updates({ agents, launch: launch.launch, programs: {} }).cli.update('claude');
  assert.match(missing.claude.error, /没有找到/); assert.equal(missing.claude.command, 'claude update');
});

test('agy, an unknown install and an invalid name are never run', async () => {
  const { agents } = fakeAgents({ agy: { installed: true, version: '1.5.20' }, claude: { installed: true, version: '2.1.331', via: 'winget' } }), launch = fakeLaunch();
  const { cli } = updates({ agents, launch: launch.launch });
  await assert.rejects(cli.update('agy'), /不替你运行/);
  await assert.rejects(cli.update('claude'), /不替你运行/);
  for (const name of ['unknown', '__proto__', null, {}, 'codex & whoami']) await assert.rejects(cli.update(name), /无效的编码助手/);
  assert.equal(launch.calls.length, 0);
});

test('the window reads, checks again and updates through three handlers', async () => {
  const handlers = new Map(), calls = [];
  registerCliUpdatesIpc({ handle: (channel, fn) => handlers.set(channel, fn),
    cliUpdates: { state: () => 'state', check: force => { calls.push(['check', force]); return 'checked'; }, update: agent => { calls.push(['update', agent]); return 'updated'; } } });
  assert.deepEqual([...handlers.keys()], ['cli-updates:state', 'cli-updates:check', 'cli-updates:update']);
  assert.equal(handlers.get('cli-updates:state')(), 'state');
  assert.equal(handlers.get('cli-updates:check')('ignored'), 'checked');
  assert.equal(handlers.get('cli-updates:update')('codex'), 'updated');
  assert.deepEqual(calls, [['check', true], ['update', 'codex']]);
});
