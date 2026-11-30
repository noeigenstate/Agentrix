const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { hookHarness } = require('./helpers/hook-harness.cjs');
// Keeps each element's own key, so a CLI's row is found by its id.
const elements = node => (Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : []);

const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
const textOf = node => (Array.isArray(node) ? node.map(textOf).join('') : React.isValidElement(node) ? textOf(node.props.children) : typeof node === 'string' ? node : '');
const entry = fields => ({ check: 'done', latest: null, checkedAt: 1000, updating: false, error: null, command: null, message: null, ...fields });
const AGENTS = { claude: { installed: true, version: '2.1.331', via: 'npm' }, codex: { installed: true, version: '0.166.0', via: 'npm-vendor' },
  agy: { installed: true, version: '1.5.20' }, npm: true, installing: null, message: '', error: '' };

// The agents page over a fake main, with the published versions main gave (`updates`) and the owner's actions recorded.
function agentsPage(t, updates) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window'), calls = [];
  const answer = (...call) => { calls.push(call); return Promise.resolve({ ok: true, value: null }); };
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: { onCliUpdates: () => () => {}, copy: text => answer('copy', text) } } });
  // Setting `updates.current` is main pushing a new state: the page's subscriber hears it.
  const listeners = new Set();
  let value = updates.current;
  Object.defineProperty(updates, 'current', { get: () => value, set: next => { value = next; for (const listener of listeners) listener(); } });
  const store = { subscribeCliUpdates: listener => { listeners.add(listener); return () => listeners.delete(listener); }, cliUpdatesSnapshot: () => updates.current,
    checkCliUpdates: () => answer('check'), updateCli: agent => answer('update', agent) };
  const harness = hookHarness('src/features/agents/AgentsSettings.tsx', { './i18n': { t: fill }, './platform': { isWindows: true },
    './native-words': { viaWords: via => via, installerCommand: () => 'irm-installer' }, './native-bridge.ts': { nativeBridge: () => null }, './cli-updates.ts': store });
  t.after(() => { harness.dispose(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; });
  const tree = (agents = AGENTS) => elements(harness.render('AgentsSettings', { agents, onChange() {}, visible: true }).result);
  const row = (agent, agents) => {
    const inside = elements(tree(agents).find(node => node.props?.className === 'agent-setting' && node.key === agent).props.children);
    const buttons = inside.filter(node => node.type === 'button');
    return { version: textOf(inside.find(node => node.props?.className === 'agent-version')?.props.children) || null,
      hints: inside.filter(node => node.props?.className === 'agent-hint').map(node => textOf(node.props.children)),
      alerts: inside.filter(node => node.props?.role === 'alert').map(node => textOf(node.props.children)),
      command: textOf(inside.find(node => node.type === 'code')?.props.children) || null,
      buttons: buttons.map(node => textOf(node.props.children)), button: label => buttons.find(node => textOf(node.props.children) === label) };
  };
  return { tree, row, calls };
}
const UNVERIFIED = 'Agentrix 还没在 2.1.400 上验证过终端里的自动切换模型；更新后仍会尝试切换，切换不成功时会提示。';
const AGY_REASON = 'Antigravity 不在 npm 上发布，Agentrix 无法检查它的新版本；可用下面的官方命令更新。';

test('a newer release offers its version and an update button, and says when terminal model switching is unverified for it', async t => {
  const updates = { current: { claude: entry({ latest: '2.1.400' }), codex: entry({ latest: '0.167.0' }), agy: entry({ check: 'unsupported', checkedAt: null }) } };
  const page = agentsPage(t, updates);
  const claude = page.row('claude');
  assert.equal(claude.version, '可更新到 2.1.400 · 最低要求 2.1.317');
  assert.deepEqual(claude.buttons, ['更新']);
  assert.ok(claude.hints.includes(UNVERIFIED), 'the owner decides knowing the switch is untested on that version');
  const codex = page.row('codex');
  assert.equal(codex.version, '可更新到 0.167.0 · 最低要求 0.166.0');
  assert.ok(!codex.hints.some(hint => hint.includes('自动切换模型')), 'Codex switches through its API');
  codex.button('更新').props.onClick(); await Promise.resolve();
  assert.deepEqual(page.calls, [['update', 'codex']]);
});

test('an installed CLI says it is current, that its check failed and when, why it cannot be checked, or that it is below the minimum', t => {
  const failedAt = new Date(2030, 0, 1, 9, 5).getTime();
  const updates = { current: { claude: entry({ latest: '2.1.331' }), codex: entry({ check: 'failed', checkedAt: failedAt }), agy: entry({ check: 'unsupported', checkedAt: null }) } };
  const page = agentsPage(t, updates);
  const claude = page.row('claude');
  assert.deepEqual([claude.version, claude.buttons], ['已是最新版本 · 最低要求 2.1.317', []]);
  assert.equal(page.row('codex').version, '上次检查失败 · 09:05 · 最低要求 0.166.0', 'a failed check is quiet: one line with its time');
  const agy = page.row('agy');
  assert.equal(agy.version, '最低要求 1.5.18', 'no guessed version for agy');
  assert.ok(agy.hints.includes(AGY_REASON), 'agy says why its release cannot be checked');
  updates.current = { ...updates.current, codex: entry({ latest: '0.167.0' }) };
  const old = page.row('codex', { ...AGENTS, codex: { installed: true, version: '0.100.0', via: 'npm-vendor' } });
  assert.equal(old.version, '可更新到 0.167.0 · 低于最低要求 0.166.0');
  updates.current = { ...updates.current, claude: entry({ check: 'checking' }), codex: entry({ check: 'pending', checkedAt: null }) };
  assert.equal(page.row('claude').version, '正在检查最新版本… · 最低要求 2.1.317');
  assert.equal(page.row('codex').version, '尚未检查最新版本 · 最低要求 0.166.0');
  updates.current = { claude: entry({ check: 'off' }), codex: entry({ check: 'off' }), agy: entry({ check: 'off' }) };
  assert.equal(page.row('claude').version, '隔离配置下不检查最新版本 · 最低要求 2.1.317');
});

test('agy shows only its official command with a copy button and is never updated by Agentrix', async t => {
  const page = agentsPage(t, { current: { claude: entry({}), codex: entry({}), agy: entry({ check: 'unsupported', checkedAt: null }) } });
  const agy = page.row('agy');
  assert.equal(agy.command, 'irm https://antigravity.google/cli/install.ps1 | iex');
  assert.deepEqual(agy.hints, [AGY_REASON], 'one plain reason, not a vague "cannot check"');
  assert.deepEqual(agy.buttons, ['复制命令']);
  agy.button('复制命令').props.onClick(); await Promise.resolve();
  assert.deepEqual(page.calls, [['copy', 'irm https://antigravity.google/cli/install.ps1 | iex']]);
});

test('an update in progress, a refusal, a failure with its command and a finished update are each said on the row', t => {
  const updates = { current: { claude: entry({ latest: '2.1.400', updating: true }), codex: entry({ latest: '0.167.0', error: '有会话或角色在运行，结束后再更新。' }), agy: entry({ check: 'unsupported' }) } };
  const page = agentsPage(t, updates);
  const running = page.row('claude');
  assert.deepEqual(running.buttons, ['正在更新…']); assert.equal(running.button('正在更新…').props.disabled, true);
  assert.deepEqual(page.row('codex').alerts, ['有会话或角色在运行，结束后再更新。']);
  updates.current = { ...updates.current, codex: entry({ latest: '0.167.0', error: '需要管理员权限才能更新。', command: 'npm install -g @openai/codex@latest' }) };
  const failed = page.row('codex');
  assert.deepEqual(failed.alerts, ['需要管理员权限才能更新。']);
  assert.equal(failed.command, 'npm install -g @openai/codex@latest', 'the command to run by hand replaces the install line');
  assert.deepEqual(failed.buttons, ['更新', '复制命令']);
  updates.current = { ...updates.current, codex: entry({ latest: '0.167.0', message: '已更新，现在是 0.167.0。' }) };
  const done = page.row('codex', { ...AGENTS, codex: { installed: true, version: '0.167.0', via: 'npm-vendor' } });
  assert.deepEqual([done.version, done.buttons], ['已是最新版本 · 最低要求 0.166.0', []]);
  assert.ok(done.hints.includes('已更新，现在是 0.167.0。'));
});

test('an install Agentrix cannot update itself asks the owner to use the tool it came from', t => {
  const page = agentsPage(t, { current: { claude: entry({ latest: '2.1.400' }), codex: entry({}), agy: entry({ check: 'unsupported' }) } });
  const winget = page.row('claude', { ...AGENTS, claude: { installed: true, version: '2.1.331', via: 'winget' } });
  assert.equal(winget.version, '可更新到 2.1.400 · 最低要求 2.1.317');
  assert.deepEqual(winget.buttons, []);
  assert.ok(winget.hints.includes('Agentrix 不认识这种安装方式，请用当初安装它的工具更新。'));
});

test('检查更新 asks main again, waits while a check runs, and nothing is shown before main answers', t => {
  const updates = { current: null };
  const page = agentsPage(t, updates);
  const find = () => page.tree().find(node => node.props?.className === 'agents-updates');
  assert.equal(find(), undefined, 'before the first answer, as on an older main, the page is unchanged');
  assert.equal(page.row('claude').version, null);
  updates.current = { claude: entry({ check: 'checking' }), codex: entry({}), agy: entry({ check: 'unsupported' }) };
  const busy = elements(find().props.children).find(node => node.type === 'button');
  assert.deepEqual([textOf(busy.props.children), busy.props.disabled], ['正在检查…', true]);
  updates.current = { claude: entry({}), codex: entry({}), agy: entry({ check: 'unsupported' }) };
  const idle = elements(find().props.children).find(node => node.type === 'button');
  assert.deepEqual([textOf(idle.props.children), idle.props.disabled], ['检查更新', false]);
  idle.props.onClick();
  assert.deepEqual(page.calls, [['check']]);
  updates.current = { claude: entry({ check: 'off' }), codex: entry({ check: 'off' }), agy: entry({ check: 'off' }) };
  assert.equal(find(), undefined, 'an isolated profile offers no check');
});
