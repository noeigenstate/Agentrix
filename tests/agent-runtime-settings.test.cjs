const { test } = require('node:test');
const assert = require('node:assert/strict');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const typescript = require('typescript');
const { appView } = require('./helpers/app-view.cjs');
const { settingsView } = require('./helpers/settings-view.cjs');
const { identifiers, sourceNodes } = require('./helpers/source-structure.cjs');
const { CODEX_VIA_WORDS } = require('../src/features/agents/codex-via-words.ts');
const { hookHarness } = require('./helpers/hook-harness.cjs');

// The 运行方式 settings page: the API key (write-only), what Claude uses without one, Codex's permissions, against a fake main process.
// No real key, SDK or account is involved; the "key" below is a made-up string.
const SECRET = 'sk-ant-made-up-for-this-test';
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);
const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
const settle = async () => { for (let round = 0; round < 6; round++) await new Promise(resolve => setImmediate(resolve)); };
const defaults = { codexAutoReset: false };
// The words of a connection test have their own tests (native-session-ui.test.cjs); here a result carries the lines it should show.
const wordsStub = { clockWords: () => '09:00', connectionLines: test => test.lines };

// The page with real hooks. The select is stood in by a component that keeps its props, so a test can read its value and choose an option.
function page(bridge, words = wordsStub, props = {}, translate = fill) {
  const usage = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: bridge ? { nativeSession: bridge } : {} } });
  const harness = hookHarness('src/features/settings/AgentRuntimeSettings.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
    './i18n': { t: translate }, './agent-runtime-settings.css': {}, './native-words': words,
    './native-store.ts': { usageChanged: () => usage.push('changed'), useUsageRevision: () => 0 },
    './Select': { Select: props => React.createElement('select', { 'aria-label': props.label, value: props.value, disabled: props.disabled }) },
  });
  const render = () => harness.render('AgentRuntimeSettings', props).result, tree = () => elements(render());
  const select = label => tree().find(node => node.props?.label === label), input = predicate => tree().find(node => node.type === 'input' && predicate(node.props));
  const button = label => tree().find(node => node.type === 'button' && node.props.children === label);
  return {
    usage, render, tree, select, button, html: () => renderToStaticMarkup(render()),
    secret: () => input(props => props.type === 'password'),
    status: () => tree().find(node => node.type === 'small' && node.props.role === 'status')?.props.children, alert: () => tree().find(node => node.props?.role === 'alert')?.props.children,
    done() { harness.dispose(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; },
  };
}
const fake = (patch = {}) => {
  const calls = [], reads = [], state = { settings: { ...defaults }, saved: false, usageValue: { switches: { waiting: 0 } } };
  return { calls, reads, state, usage: async projectId => { reads.push(projectId); return { ok: true, value: state.usageValue }; }, getSettings: async () => ({ ok: true, value: state.settings }), keyStatus: async () => ({ ok: true, value: { saved: state.saved } }),
    setSettings: async value => { calls.push(['set', value]); Object.assign(state.settings, value); return { ok: true, value: state.settings }; },
    keySave: async key => { calls.push(['save', key]); state.saved = true; return { ok: true, value: { saved: true } }; },
    keyClear: async () => { calls.push(['clear']); state.saved = false; return { ok: true, value: { saved: false } }; }, ...patch };
};

test('the page shows whether a key is saved and that Claude uses its own sign-in without one', async () => {
  const bridge = fake(); bridge.state.saved = true;
  const view = page(bridge);
  try {
    view.render(); await settle();
    assert.equal(view.status(), '已保存');
    assert.match(view.html(), /选 API 用保存的 API 密钥按量计费，密钥无效或余额用完时自动改用 Claude Code 自己的登录（Pro\/Max 套餐）；选订阅始终用 Claude Code 自己的登录/);
    assert.equal(view.select('Claude 的运行方式'), undefined, 'Claude runs one way: there is nothing to choose');
    assert.doesNotMatch(view.html(), /Codex 的界面/, 'Codex has only app-server, so there is nothing to choose');
    assert.equal(view.select('Codex 权限').props.className, 'runtime-select', 'its trigger is wide enough for “（默认）”');
    const css = readCss('src/features/settings/agent-runtime-settings.css');
    assertRule(css, '.setting-row .select-trigger.runtime-select', { width: '300px', 'max-width': '48%' });
    assert.equal(view.secret().props.value, '', 'the saved key is never shown, only that it is saved');
  } finally { view.done(); }
});

test('a failed key status explains why and can be retried without claiming that the key is missing', async t => {
  const bridge = fake({ keyStatus: async () => ({ ok: false, error: 'denied' }) }), view = page(bridge);
  t.after(() => view.done());
  bridge.state.settings.claudeBilling = 'api';
  view.render(); await settle();
  assert.equal(view.status(), '读取失败'); assert.equal(view.alert(), 'denied');
  assert.ok(view.select('Claude 计费方式').props.disabled && view.button('测试连接').props.disabled);
  assert.equal(view.button('去填写 API 密钥'), undefined);
  bridge.keyStatus = async () => ({ ok: true, value: { saved: true } });
  view.button('重试').props.onClick();
  assert.equal(view.status(), '正在读取…'); await settle();
  assert.equal(view.status(), '已保存'); assert.equal(view.alert(), undefined);
  assert.ok(!view.select('Claude 计费方式').props.disabled && !view.button('测试连接').props.disabled);
  bridge.keyStatus = async () => { throw new Error('offline'); };
  view.button('清除').props.onClick(); view.button('确认清除').props.onClick(); await settle();
  assert.equal(view.alert(), 'offline'); assert.equal(view.button('测试连接').props.disabled, true);
  bridge.keyStatus = async () => ({ ok: true, value: { saved: false } });
  view.button('重试').props.onClick(); await settle();
  assert.equal(view.status(), '未保存'); assert.equal(view.button('重试'), undefined);
});

test('a key is sent once, its field empties at once, it never shows again, and clearing it asks in place', async () => {
  const bridge = fake(), view = page(bridge);
  try {
    view.render(); await settle();
    assert.equal(view.status(), '未保存'); assert.equal(view.button('清除'), undefined, 'nothing to clear yet');
    view.secret().props.onChange({ target: { value: SECRET } });
    assert.equal(view.secret().props.value, SECRET); assert.equal(view.button('保存').props.disabled, false);
    view.button('保存').props.onClick();
    assert.equal(view.secret().props.value, '', 'the field is empty the moment it is sent');
    await settle();
    assert.deepEqual(bridge.calls, [['save', SECRET]]);
    assert.equal(view.status(), '已保存'); assert.ok(!view.html().includes(SECRET), 'the page never holds the key again');
    assert.equal(view.secret().props.placeholder, '输入新的密钥以替换');
    view.secret().props.onKeyDown({ key: 'Enter' }); assert.equal(bridge.calls.length, 1, 'Enter on an empty field sends nothing');
    assert.match(view.button('保存').props.className, /\bbutton secondary\b/); assert.equal(view.button('清除').props.className, 'text-button', 'clearing is the quieter action beside saving');
    view.button('清除').props.onClick(); view.button('确认清除').props.onClick(); await settle();
    assert.deepEqual(bridge.calls.at(-1), ['clear']); assert.equal(view.status(), '未保存');
  } finally { view.done(); }
});

test('what is known of the key stays while it is read again: after a save; what acts on the key waits for the answer', async () => {
  const bridge = fake(), view = page(bridge);
  try {
    view.render(); await settle();
    const reads = []; bridge.keyStatus = () => new Promise(resolve => reads.push(resolve));
    view.secret().props.onChange({ target: { value: SECRET } }); view.button('保存').props.onClick(); await settle();
    assert.deepEqual([view.status(), view.button('测试连接').props.disabled, view.button('清除').props.disabled], ['已保存', true, true]);
    reads[0]({ ok: true, value: { saved: true } }); await settle(); assert.deepEqual(['测试连接', '清除'].map(name => view.button(name).props.disabled), [false, false]);
  } finally { view.done(); }
});

test('the page opened again begins with what is known of the key, never at 正在读取…', async t => {
  let page = [], at = 0; const reads = [], answered = saved => reads.shift()({ ok: true, value: { saved } });
  const slot = make => page[at++] ??= make(), hooks = { useRef: current => slot(() => ({ current })), useEffect: run => slot(() => ({ undo: run() })),
    useState: initial => { const held = slot(() => ({ value: initial })); return [held.value, next => { held.value = typeof next === 'function' ? next(held.value) : next; }]; } };
  stubGlobals(t, { window: { agentrix: { nativeSession: fake({ keyStatus: () => new Promise(resolve => reads.push(resolve)) }) } } });
  const harness = hookHarness('src/features/settings/AgentRuntimeSettings.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill },
    './native-words': wordsStub, './native-store.ts': { usageChanged() {}, useUsageRevision: () => 0 }, './Select': { Select: () => null } }, hooks);
  const draw = () => { at = 0; return elements(harness.render('AgentRuntimeSettings', {}).result); };
  const status = () => draw().find(node => node.type === 'small' && node.props.role === 'status').props.children;
  const test = () => draw().find(node => node.type === 'button' && node.props.children === '测试连接').props.disabled;
  assert.equal(status(), '正在读取…'); await settle(); answered(true); await settle(); assert.deepEqual([status(), test()], ['已保存', false]);
  page = []; assert.deepEqual([status(), test()], ['已保存', true], 'what acts on the key still waits for the answer');
  await settle(); answered(false); await settle(); assert.equal(status(), '未保存');
});

test('a refused key shows the reason and the page keeps its state; Enter in the field sends too', async () => {
  const bridge = fake({ keySave: async key => { bridge.calls.push(['save', key]); return { ok: false, error: 'No secure storage on this system' }; } }), view = page(bridge);
  try {
    view.render(); await settle();
    view.secret().props.onChange({ target: { value: SECRET } });
    const before = bridge.calls.length;
    view.secret().props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true } }); await settle();
    assert.equal(bridge.calls.length, before);
    view.secret().props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: false } }); await settle();
    assert.deepEqual(bridge.calls, [['save', SECRET]]); assert.equal(view.alert(), 'No secure storage on this system'); assert.equal(view.status(), '未保存');
    assert.ok(!view.html().includes(SECRET));
  } finally { view.done(); }
});

test('the page has no budget field: nothing there takes a dollar amount', async () => {
  const bridge = fake(), view = page(bridge);
  try {
    view.render(); await settle();
    assert.equal(view.tree().filter(node => node.type === 'input' && node.props.inputMode === 'decimal').length, 0, 'no amount field');
    assert.doesNotMatch(view.html(), /预算|budget/i);
  } finally { view.done(); }
});

const LINES = [
  { id: 'key', tone: 'ok', label: '密钥', text: '有效 · 182 ms', hint: null, title: null },
  { id: 'cli', tone: 'bad', label: 'Claude Code', text: '版本过低', hint: '请升级 Claude Code。', title: null },
  { id: 'path', tone: 'warn', label: '新会话将使用', text: '未知', hint: null, title: null },
];
const answer = lines => ({ ok: true, value: { checkedAt: 1, lines } });

test('测试连接 waits for a saved key and for the owner’s click, shows its progress, then lists every line with a tone mark and the next step', async () => {
  let finish; const calls = [];
  const bridge = fake({ testConnection: (...args) => { calls.push(args); return new Promise(resolve => { finish = resolve; }); } }), view = page(bridge);
  try {
    view.render(); await settle();
    assert.equal(view.button('测试连接').props.disabled, true, 'no key saved, nothing to test'); assert.equal(view.button('测试连接').props.title, '先保存 API 密钥');
    view.secret().props.onChange({ target: { value: SECRET } }); view.button('保存').props.onClick(); await settle();
    assert.equal(view.button('测试连接').props.disabled, false); assert.equal(view.button('测试连接').props.title, undefined);
    assert.equal(calls.length, 0, 'saving a key runs no test: only a click does');
    view.button('测试连接').props.onClick();
    assert.ok(view.html().includes('正在测试连接…')); assert.equal(view.button('测试连接').props.disabled, true, 'one test at a time');
    assert.equal(view.secret().props.disabled, true); assert.equal(view.button('保存').props.disabled, true); assert.equal(view.button('清除').props.disabled, true);
    // The bridge call starts asynchronously; a disabled button cannot receive another browser click.
    await settle();
    assert.deepEqual(calls, [[undefined]], 'one owner click starts one test whose only argument is the project in use (none here), never a key');
    assert.equal(view.button('测试连接').props.disabled, true, 'the test stays pending until the bridge answers');
    finish(answer(LINES)); await settle();
    const html = view.html();
    assert.ok(!html.includes('正在测试连接…'));
    for (const text of ['<b>密钥</b><span>有效 · 182 ms</span>', '<b>Claude Code</b><span>版本过低<small>请升级 Claude Code。</small></span>', '<b>新会话将使用</b>', '检测于 09:00']) assert.ok(html.includes(text), text);
    assert.deepEqual(['is-ok', 'is-bad', 'is-warn'].map(tone => html.includes(`<li class="${tone}"`)), [true, true, true], 'each line has a tone class beside its mark');
    assert.equal((html.match(/runtime-test-mark/g) ?? []).length, 3, 'and a mark, so tone is not colour alone');
    assert.deepEqual(calls, [[undefined]], 'the call carries no key (only the project in use, none here): the key stays in the main process'); assert.ok(!html.includes(SECRET));
    // A line that compares two installs lays each out as a block: label, words, and the file on a line of its own.
    const TOOLS = String.raw`C:\Tools\claude.exe`;
    view.button('测试连接').props.onClick(); await settle();
    finish(answer([{ id: 'cli', tone: 'warn', label: 'Claude Code', text: '原生 · 版本 2.1.322', hint: '不是同一个', title: null,
      blocks: [{ label: '终端', text: '版本 2.1.300 · 来自 PATH', file: TOOLS }, { label: '原生', text: '版本 2.1.322 · 来自 官方安装器', file: null }] }])); await settle();
    const split = view.html();
    assert.ok(split.includes(`<span class="runtime-test-block"><b>终端</b><span>版本 2.1.300 · 来自 PATH<span class="runtime-test-file">${TOOLS}</span></span></span>`), 'the file sits in its own element under the words');
    assert.ok(split.includes('<span class="runtime-test-block"><b>原生</b><span>版本 2.1.322 · 来自 官方安装器</span></span>'), 'a block without a file has none');
    assert.equal((split.match(/runtime-test-split/g) ?? []).length, 1);
  } finally { view.done(); }
});

for (const [billing, path, expectedText, expectedHint, tone] of [
  [{ status: 'ok', source: 'ANTHROPIC_API_KEY' }, 'api', '保存的 API 密钥', null, 'ok'],
  [{ status: 'mismatch', source: 'apiKeyHelper' }, 'terminal', '密钥脚本提供的密钥', 'Claude Code 没有使用这个密钥。', 'bad'],
  [{ status: 'mismatch', source: '/login managed key' }, null, '登录时生成的密钥', 'Claude Code 没有使用这个密钥。 当前设置不允许启动新会话。', 'bad'],
  [{ status: 'unknown', source: null }, 'terminal', '未知', '无法确认 Claude Code 的计费来源，请重试。', 'warn'],
  [undefined, 'terminal', '未知', '无法确认 Claude Code 的计费来源，请重试。', 'warn'],
  [{ status: 'ok', source: SECRET }, null, '未知', '无法确认 Claude Code 的计费来源，请重试。', 'warn'],
  // A managed apiKeyHelper keeps apiKeySource=ANTHROPIC_API_KEY (real 2.1.322): the row names the helper and main's reason.
  [{ status: 'mismatch', source: 'ANTHROPIC_API_KEY', reported: { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'apiKeyHelper' },
    detail: { text: '托管策略配置了 apiKeyHelper。（{detail}）', values: { detail: 'tokenSource=apiKeyHelper' } } }, 'terminal', '密钥脚本提供的密钥', '托管策略配置了 apiKeyHelper。（tokenSource=apiKeyHelper）', 'bad'],
  [{ status: 'mismatch', source: null, reported: { apiKeySource: 'weird-source', tokenSource: null },
    detail: { text: 'Claude Code 报告的计费来源不是 ANTHROPIC_API_KEY。', values: {} } }, null, '未知来源', 'Claude Code 报告的计费来源不是 ANTHROPIC_API_KEY。 当前设置不允许启动新会话。', 'bad'],
  [{ status: 'unknown', source: null, detail: { text: 'Claude Code 初始化 {seconds} 秒仍未完成，无法确认计费来源。请稍后重试。', values: { seconds: 31 } } },
    'terminal', '未知', 'Claude Code 初始化 31 秒仍未完成，无法确认计费来源。请稍后重试。', 'warn'],
]) test(`the settings page renders the real billing-source words and mark (${billing?.status ?? 'older host'}, ${billing?.reported?.tokenSource ?? billing?.reported?.apiKeySource ?? (billing?.detail ? 'with reason' : 'plain')}, ${tone}, ${path})`, async () => {
  const wordsHarness = hookHarness('src/features/native-session/native-words.ts', { './i18n': { t: fill } });
  const value = { checkedAt: 1, key: { status: 'ok', detail: null, latencyMs: 10 }, models: ['synthetic-model'],
    cli: { status: 'ok', version: '2.1.318', required: '2.1.317' }, billing, path, reason: null };
  const bridge = fake({ testConnection: async () => ({ ok: true, value }) }); bridge.state.saved = true;
  const view = page(bridge, { clockWords: () => '09:00', connectionLines: test => wordsHarness.render('connectionLines', test).result });
  try {
    view.render(); await settle(); view.button('测试连接').props.onClick(); await settle();
    const row = view.tree().find(node => node.type === 'li' && node.props.children.some(child => child?.type === 'b' && child.props.children === '计费来源'));
    assert.ok(row); assert.equal(row.props.className, `is-${tone}`);
    const html = view.html();
    assert.ok(html.includes(`<b>计费来源</b><span>${expectedText}`));
    if (expectedHint) assert.ok(html.includes(expectedHint));
    assert.equal((html.match(/runtime-test-mark/g) || []).length, 5);
    assert.equal(html.includes(SECRET), false);
    assert.ok(html.indexOf('<b>Claude Code</b>') < html.indexOf('<b>计费来源</b>'));
    assert.ok(html.indexOf('<b>计费来源</b>') < html.indexOf('<b>新会话将使用</b>'));
  } finally { view.done(); wordsHarness.dispose(); }
});

test('a test that cannot finish says why, and a result goes stale when the key changes', async () => {
  const answers = [{ ok: false, error: 'bridge closed' }, answer(LINES)];
  const bridge = fake({ testConnection: async () => answers.shift() ?? Promise.reject(new Error('boom')) }); bridge.state.saved = true;
  const view = page(bridge);
  try {
    view.render(); await settle();
    view.button('测试连接').props.onClick(); await settle();
    assert.equal(view.alert(), '测试没有完成：bridge closed'); assert.ok(!view.html().includes('检测于'));
    view.button('测试连接').props.onClick(); await settle();
    assert.ok(view.html().includes('检测于 09:00')); assert.equal(view.alert(), undefined);
    view.button('清除').props.onClick(); view.button('确认清除').props.onClick(); await settle();
    assert.ok(!view.html().includes('检测于'), 'a cleared key leaves no result'); assert.equal(view.button('测试连接').props.disabled, true);
  } finally { view.done(); }
  const sync = page(fake({ testConnection: () => { throw new Error('no bridge call'); } }));
  try {
    sync.render(); await settle(); sync.secret().props.onChange({ target: { value: SECRET } }); sync.button('保存').props.onClick(); await settle();
    sync.button('测试连接').props.onClick(); await settle();
    assert.equal(sync.alert(), '测试没有完成：no bridge call', 'a bridge that throws is an error line, never a hang');
    assert.equal(sync.button('测试连接').props.disabled, false, 'and the owner can try again');
  } finally { sync.done(); }
});

test('a window without the bridge says so and offers nothing to change', () => {
  const view = page(null);
  try {
    assert.match(view.html(), /这个版本没有原生会话。/); assert.equal(view.tree().filter(node => node.type === 'input').length, 0);
  } finally { view.done(); }
});

test('the key goes only to keySave and is never read back, logged or stored; the page is a section of the settings dialog', async t => {
  const file = 'src/features/settings/AgentRuntimeSettings.tsx';
  const bridgeCalls = sourceNodes(file, node => typescript.isCallExpression(node)
    && typescript.isPropertyAccessExpression(node.expression)
    && typescript.isIdentifier(node.expression.expression) && node.expression.expression.text === 'bridge');
  assert.deepEqual([...new Set(bridgeCalls.map(node => node.expression.name.text))].sort(),
    ['getSettings', 'keyClear', 'keySave', 'keyStatus', 'setSettings', 'testConnection', 'usage']);
  assert.deepEqual(identifiers(file, ['console', 'localStorage', 'sessionStorage', 'keyGet', 'readKey']), []);
  const runtime = page(fake());
  try {
    runtime.render();
    await settle();
    assert.equal(runtime.secret().props.type, 'password');
  } finally { runtime.done(); }

  const app = appView(t);
  app.listeners.get('agentrix:open-settings')({ detail: { section: 'runtime', focus: true } });
  const opened = app.render().find(node => node.type === app.SettingsDialog);
  assert.deepEqual([opened.props.projectId, opened.props.initialSection, opened.props.focusOnOpen], [app.project.id, 'runtime', true]);

  const updates = [], dialog = settingsView(t);
  const props = { ...opened.props, settings: { codexPermissions: 'ask', claudeBackgroundTasks: true }, update: patch => updates.push(patch) };
  const tree = dialog.render(props);
  const nav = tree.find(node => node.props['data-settings-tab'] === 'runtime');
  assert.equal(nav.props['aria-current'], 'page');
  assert.equal(elementsText(nav), '运行方式');
  const { props: runtimeProps } = tree.find(node => node.type === dialog.AgentRuntimeSettings);
  assert.deepEqual([runtimeProps.projectId, runtimeProps.focusOnOpen, runtimeProps.codexPermissions, runtimeProps.claudeBackgroundTasks],
    [app.project.id, true, 'ask', true]);
  runtimeProps.onCodexPermissions('config');
  runtimeProps.onClaudeBackgroundTasks(false);
  assert.deepEqual(updates, [{ codexPermissions: 'config' }, { claudeBackgroundTasks: false }]);
});

test('Codex’s automatic reset is a switch that is off by default, saves alone without a path change or a stale test, and a refusal leaves it as it was', async () => {
  const bridge = fake(), view = page(bridge), reset = () => view.tree().find(node => node.type === 'input' && node.props.type === 'checkbox');
  try {
    view.render(); await settle();
    assert.equal(reset().props.checked, false, 'a setting main did not give is the default: off');
    assert.match(view.html(), /额度用完时自动使用重置次数[\s\S]*到达上限时自动用掉 1 次重置，用掉不能撤销/);
    reset().props.onChange({ target: { checked: true } }); await settle();
    assert.deepEqual(bridge.calls, [['set', { codexAutoReset: true }]], 'only this field is sent');
    assert.equal(reset().props.checked, true); assert.deepEqual(view.usage, [], 'it is not a path change: the usage card is not asked to read again');
    bridge.setSettings = async () => ({ ok: false, error: 'disk full' });
    reset().props.onChange({ target: { checked: false } });
    assert.equal(reset().props.checked, false, 'the switch moves at once, before main answers'); await settle();
    assert.equal(reset().props.checked, true); assert.equal(view.alert(), 'disk full');
  } finally { view.done(); }
  const stored = fake(); stored.state.settings.codexAutoReset = true;
  const again = page(stored);
  try { again.render(); await settle(); assert.equal(again.tree().find(node => node.type === 'input' && node.props.type === 'checkbox').props.checked, true, 'the saved choice is shown'); } finally { again.done(); }
});

test('the page’s spacing values are on the scale and its buttons keep a 32px hit area', () => {
  const css = readCss('src/features/settings/agent-runtime-settings.css'), scale = new Set([0, 2, 4, 8, 12, 16, 20, 24, 32, 40, 48, 64]);
  for (const { property, value } of css.declarations) {
    if (!/^(?:padding|margin|gap|column-gap|row-gap)(?:-\w+)?$/.test(property)) continue;
    for (const size of value.match(/-?\d+(?:\.\d+)?px/g) ?? []) assert.ok(scale.has(Math.abs(parseFloat(size))), `${property}: ${size}`);
  }
  assertRule(css, '.runtime-key .text-button', { 'min-height': '32px' });
});

test('every accepted change of the key (saved, cleared) makes the usage card read again; a refused one does not', async () => {
  const bridge = fake(), view = page(bridge);
  try {
    view.render(); await settle();
    view.secret().props.onChange({ target: { value: SECRET } }); view.button('保存').props.onClick(); await settle();
    assert.equal(view.usage.length, 1, 'a saved key');
    view.button('清除').props.onClick(); view.button('确认清除').props.onClick(); await settle();
    assert.equal(view.usage.length, 2, 'a cleared key');
  } finally { view.done(); }
  const refused = { ok: false, error: 'refused' };
  const bad = fake({ keySave: async () => refused, keyClear: async () => refused });
  bad.state.saved = true;
  const again = page(bad);
  try {
    again.render(); await settle();
    again.secret().props.onChange({ target: { value: SECRET } }); again.button('保存').props.onClick(); await settle();
    again.button('清除').props.onClick(); again.button('确认清除').props.onClick(); await settle();
    assert.deepEqual(again.usage, [], 'nothing was accepted, so nothing to read again');
  } finally { again.done(); }
});

test('the page says a change applies to running sessions, counts those waiting from main’s number only, and reads usage and the test for the current project', async () => {
  const bridge = fake({ testConnection: async (...args) => { bridge.calls.push(['test', ...args]); return answer([]); } }), view = page(bridge, wordsStub, { projectId: 'p7' });
  bridge.state.saved = true;
  try {
    view.render(); await settle();
    assert.match(view.html(), /同时应用到正在运行的会话/);
    assert.doesNotMatch(view.html(), /在等待切换/, 'no session waiting: the line is absent, not “0”');
    assert.deepEqual(bridge.reads, ['p7'], 'usage is read for the project in use');
    view.button('测试连接').props.onClick(); await settle();
    assert.deepEqual(bridge.calls.find(call => call[0] === 'test'), ['test', 'p7'], 'so is the connection test');
  } finally { view.done(); }
  for (const [value, shown] of [[{ switches: { waiting: 3 } }, '有 3 个会话在等待切换'], [{ switches: { waiting: 0 } }, null], [{}, null], [{ switches: { waiting: '2' } }, null]]) {
    const waiting = fake(); waiting.state.usageValue = value;
    const again = page(waiting);
    try {
      again.render(); await settle();
      const line = again.tree().find(node => node.props?.role === 'status' && node.type === 'p')?.props.children;
      assert.equal(line ? elementsText(line) : null, shown, JSON.stringify(value));
    } finally { again.done(); }
  }
  const failed = fake({ usage: async () => ({ ok: false, error: 'down' }) }), none = page(failed);
  try { none.render(); await settle(); assert.doesNotMatch(none.html(), /在等待切换/, 'a failed read claims nothing'); } finally { none.done(); }
});
const elementsText = node => (Array.isArray(node) ? node.map(elementsText).join('') : React.isValidElement(node) ? elementsText(node.props.children) : typeof node === 'string' ? node : '');
// The agents page over a fake main: `saved` is what keyStatus answers (null: it cannot say); Windows or not decides the installer's command.
function agentsPage(saved, { windows = true, visible = true } = {}) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window'), reads = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: {} } });
  const bridge = { keyStatus: async () => { reads.push(1); return saved === null ? { ok: false, error: 'x' } : { ok: true, value: { saved } }; } };
  const harness = hookHarness('src/features/agents/AgentsSettings.tsx', { './i18n': { t: fill }, './platform': { isWindows: windows },
    './native-words': { viaWords: via => via, installerCommand: win => (win ? 'irm-installer' : 'curl-installer') },
    './native-bridge.ts': { nativeBridge: () => bridge },
  });
  // The first render starts the key read, the second shows its answer.
  const render = async (claude, { codex = { installed: true }, agent = 'claude', detail = false } = {}) => {
    const props = { agents: { codex, claude, npm: true, installing: null, message: '', error: '' }, onChange() {}, visible };
    harness.render('AgentsSettings', props); await settle();
    const section = elements(harness.render('AgentsSettings', props).result).find(node => node.props?.className === 'agent-setting' && node.key === agent);
    const inside = elements(section.props.children);
    // A path is a PathText element (it may wrap after \ or /): `paths` are their texts, `markup` the rendered blocks.
    const smalls = inside.filter(node => node.type === 'small' && !node.props.role), hints = smalls.filter(node => node.props.className === 'agent-hint').map(node => elementsText(node.props.children));
    const pathBlocks = smalls.filter(node => node.props.className === 'agent-path'), statusNode = inside.find(node => node.type === 'small' && node.props.role === 'status');
    const base = { status: elementsText(statusNode.props.children), title: statusNode.props.title, hint: hints[0] ?? null,
      command: elementsText(inside.find(node => node.type === 'code')?.props.children), install: inside.some(node => node.type === 'button') };
    // `detail` adds what the Codex row shows around the status: every hint line, the paths and their rendered blocks.
    return detail ? { ...base, infoClass: inside.find(node => node.props.className === 'agent-info')?.props.className,
      statusClass: statusNode.props.className, hints, paths: pathBlocks.map(node => node.props.children.props.text),
      markup: pathBlocks.map(node => renderToStaticMarkup(node)) } : base;
  };
  return { render, reads, done() { harness.dispose(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; } };
}
const NPM_COMMAND = 'npm install -g @anthropic-ai/claude-code';

test('the agents page says how Codex was found and which file it runs, why its check printed no version, or where the search looked and what to do next', async () => {
  const view = agentsPage(true), codex = async value => view.render({ installed: true }, { codex: value, agent: 'codex', detail: true });
  const reason = (code, fields = {}) => ({ code, source: 'codex-runtime locator', observedAt: 1, ...fields });
  try {
    const bare = await codex({ installed: true });
    assert.deepEqual([bare.status, bare.title, bare.hints, bare.paths, bare.install], ['已安装', undefined, [], [], false]);
    assert.equal(bare.command, 'npm install -g @openai/codex');
    const file = '~\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\codex.exe';
    const found = await codex({ installed: true, version: '0.166.0', via: 'npm-vendor', fileShown: file });
    assert.deepEqual([found.status, found.statusClass, found.title, found.hints], ['已安装 · 版本 0.166.0 · 来自 npm 全局安装', 'agent-status', file, []]);
    assert.deepEqual(found.paths, [file], 'the found row shows the file, home as ~, on a line of its own');
    assert.equal(found.markup[0], '<small class="agent-path">~\\<wbr/>AppData\\<wbr/>Roaming\\<wbr/>npm\\<wbr/>node_modules\\<wbr/>@openai\\<wbr/>codex\\<wbr/>codex.exe</small>', 'a path may wrap after every backslash');
    assert.equal((await codex({ installed: true, version: '0.166.0', via: 'official-installer', fileShown: '~/bin/codex' })).status, '已安装 · 版本 0.166.0 · 来自官方安装器', 'a whole phrase, so English can read "from the official installer"');
    const silent = await codex({ installed: true, version: null, via: 'winget', fileShown: 'x', reason: reason('codex.unreadable') });
    assert.deepEqual([silent.status, silent.paths, silent.hints], ['已安装 · 版本未知 · 来自 WinGet', ['x'], ['Codex 没有报告版本号：输出里没有版本号']], 'the file, then that Codex did not report a version (not that it is broken)');
    const crashed = await codex({ installed: true, version: null, via: 'path', fileShown: 'x', reason: reason('codex.failed', { detail: 'exit 3' }) });
    assert.deepEqual(crashed.hints, ['Codex 没有报告版本号：运行它时出错（exit 3）'], 'the detail main saw is shown');
    assert.deepEqual((await codex({ installed: true, version: null, via: 'path', fileShown: 'x', reason: reason('codex.timeout') })).hints, ['Codex 没有在限定时间内报告版本号']);
    assert.equal((await codex({ installed: true, version: '0.1.0', via: 'npm-prefix', fileShown: 'x' })).status, '已安装 · 版本 0.1.0 · 来自 npm 全局目录', 'the npm folder is not always from .npmrc');
    const places = ['~\\AppData\\Roaming\\npm', '~\\AppData\\Local\\Microsoft\\WinGet\\Links', 'D:\\Tools; Old\\bin'];
    const missing = await codex({ installed: false, reason: reason('codex.not_found', { params: { pathFolders: 3, searched: places.join('; ') } }) });
    assert.deepEqual([missing.status, missing.install], ['未安装', true]);
    assert.deepEqual(missing.hints, ['没有找到 Codex。已查找 PATH 里的 3 个目录，以及以下位置。', '用下面的命令安装，装好后 Kapelo 会自己发现。'],
      'a whole sentence with the count, then the install as the only step: no folder to add to PATH');
    assert.deepEqual(missing.paths, places, 'each searched place has its own line, even one with "; " inside it');
    assert.equal(missing.command, 'npm install -g @openai/codex', 'the command the step points to is below it');
    // While the local drives are searched the row says so and nothing else; after it, that every drive was searched too.
    const searching = await codex({ installed: false, scan: 'running', reason: reason('codex.not_found', { params: { pathFolders: 3, searched: places.join('; ') } }) });
    assert.deepEqual([searching.status, searching.hints, searching.paths, searching.install, searching.command], ['正在搜索所有本地磁盘…', [], [], true, 'npm install -g @openai/codex']);
    const everywhere = await codex({ installed: false, scan: 'done', reason: reason('codex.not_found', { params: { pathFolders: 3, searched: places.join('; ') } }) });
    assert.deepEqual([everywhere.status, everywhere.hints, everywhere.paths], ['未安装', ['没有找到 Codex。已查找 PATH 里的 3 个目录，以及以下位置。', '也搜索了所有本地磁盘。用下面的命令安装，装好后 Kapelo 会自己发现。'], places]);
    assert.doesNotMatch(JSON.stringify([missing.hints, everywhere.hints]), /PATH。|加入 PATH/, 'no manual PATH step');
    // A scan a limit or its deadline cut short never claims every drive was searched.
    const partial = await codex({ installed: false, scan: 'partial', reason: reason('codex.not_found', { params: { pathFolders: 3, searched: places.join('; ') } }) });
    assert.deepEqual([partial.status, partial.hints, partial.paths], ['未安装', ['没有找到 Codex。已查找 PATH 里的 3 个目录，以及以下位置。', '已搜索部分本地磁盘，下次启动会再搜索一次。用下面的命令安装，装好后 Kapelo 会自己发现。'], places]);
    assert.doesNotMatch(JSON.stringify(partial.hints), /所有本地磁盘/);
    const scanned = await codex({ installed: true, version: '0.166.0', via: 'drive-scan', fileShown: 'E:\\my tools\\codex\\codex.exe' });
    assert.equal(scanned.status, '已安装 · 版本 0.166.0 · 来自本地磁盘搜索');
    const incomplete = await codex({ installed: false, reason: reason('codex.incomplete', { detail: 'D:\\nodejs' }) });
    assert.deepEqual([incomplete.hints, incomplete.paths], [['Codex 安装不完整'], []], 'no next step for a reason that is not a missing Codex');
    const unbroken = `D:\\${'N'.repeat(110)}`, long = await codex({ installed: false, reason: reason('codex.not_found', { params: { pathFolders: 1, searched: `${unbroken}; ~\\AppData\\Roaming\\npm` } }) });
    assert.deepEqual(long.paths, [unbroken, '~\\AppData\\Roaming\\npm']);
    assert.ok(long.markup[0].includes(`D:\\<wbr/>${'N'.repeat(110)}</small>`), 'the unbroken segment is a wrap unit of its own');
  } finally { view.done(); }
});

// A 110-character path with no break must not push the Install button out of the row. The render tree has no layout, so
// the stylesheet is checked for the rules that hold the row in: the text column shrinks (min-width: 0) and breaks inside a
// segment (overflow-wrap: anywhere), the button never shrinks, and the row aligns to the top. The acceptance shots measure the real layout.
test('the Codex row keeps its button inside the row however long a path is', async () => {
  const css = readCss('src/features/settings/settings.css');
  assertRule(css, '.agent-setting .agent-info', { 'min-width': '0', flex: '1' });
  assertRule(css, '.agent-setting .agent-info small', { 'overflow-wrap': 'anywhere' });
  assertRule(css, '.agent-setting .setting-row > .button', { flex: 'none' });
  assertRule(css, '.agent-setting .setting-row', { 'align-items': 'flex-start' });
  assertRule(css, '.agent-setting .agent-status', { color: 'var(--text-1)' });
  const view = agentsPage(false);
  try {
    const row = await view.render({ installed: true }, { codex: { installed: true, via: 'path', fileShown: '/long/' + 'x'.repeat(110) }, agent: 'codex', detail: true });
    assert.equal(row.infoClass, 'agent-info');
  } finally { view.done(); }
});

test('the terminal font inputs stand on the same fill as the dropdowns beside them', () => {
  const input = readCss('src/features/settings/settings.css').rule('.setting-row.terminal-font-row input');
  assert.equal(input.background, readCss('src/shared/Select.css').rule('.select-trigger').background);
});

// The Codex phrases the row builds from a table, not from literal t() calls, still need English (the coverage scan cannot see them).
test('the Codex via phrases have English that reads in the middle of a sentence', () => {
  const root = path.join(__dirname, '..'), additions = fs.readdirSync(root).filter(name => /^locale-additions-[\w-]+\.json$/.test(name));
  const english = Object.assign({ ...require('../electron/locales/en.json') }, ...additions.map(name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'))));
  const phrases = Object.values(CODEX_VIA_WORDS);
  assert.equal(phrases.length, require('../electron/features/codex-runtime/locator.cjs').VIAS.length, 'one phrase for each via');
  for (const phrase of phrases) assert.equal(typeof english[phrase], 'string', `${phrase} has an English entry (en.json or an additions file)`);
  for (const phrase of phrases) assert.match(english[phrase], /^from (PATH|WinGet|Scoop|Chocolatey|Volta|Bun|pnpm|Yarn|nvm-windows|fnm|the |an? |npm global install)/, phrase);
});

test('the agents page says where Claude Code was found beside 已安装, and only 已安装 when main gave nothing more', async () => {
  const view = agentsPage(true);
  try {
    assert.deepEqual(await view.render({ installed: true }), { status: '已安装', title: undefined, hint: null, command: NPM_COMMAND, install: false });
    const found = await view.render({ installed: true, version: '2.1.322', via: 'npm', fileShown: '~/x/claude.exe' });
    assert.deepEqual([found.status, found.title, found.hint], ['已安装 · 版本 2.1.322 · 来自 npm', '~/x/claude.exe', null]);
    assert.deepEqual(await view.render({ installed: false }), { status: '未安装', title: undefined, hint: null, command: NPM_COMMAND, install: true });
  } finally { view.done(); }
});

test('a split, an old install, a failed check and an incomplete npm install are told with a step the owner can take: the connection test with a key saved, without one the installer or saving the key', async () => {
  const test = '到「运行方式 › 测试连接」查看原因。', saveFirst = '检查没有通过。先在「运行方式」里保存 API 密钥，再点「测试连接」查看原因。';
  const split = { installed: true, version: '2.1.300', via: 'path', fileShown: 'x', notice: 'cli_split_versions', native: { version: '2.1.322', via: 'local-bin', fileShown: 'y' } };
  for (const saved of [true, false, null]) {
    const view = agentsPage(saved);
    try {
      const label = `key saved: ${saved}`;
      assert.deepEqual([(await view.render(split)).status, (await view.render(split)).hint], ['已安装 · 终端用版本 2.1.300 · 来自 path', '原生用的是另一份：版本 2.1.322 · 来自 local-bin'], label);
      assert.deepEqual(await view.render({ installed: true, version: '2.1.300', via: 'path', reason: 'too_old' }), { status: '版本 2.1.300 过低 · 来自 path', title: undefined, hint: '请升级 Claude Code。', command: NPM_COMMAND, install: false }, label);
      for (const reason of ['timeout', 'failed', 'unreadable']) {
        const failed = await view.render({ installed: true, reason });
        assert.deepEqual([failed.status, failed.hint, failed.install], ['已安装 · 检查未通过', saved === false ? saveFirst : test, false], `${label} ${reason}`);
      }
      // Incomplete: the page no longer offers the npm command that made it, but the official installer's; without a key it is in the hint too.
      const incomplete = await view.render({ installed: true, incomplete: true });
      assert.deepEqual([incomplete.status, incomplete.command, incomplete.install], ['安装不完整', 'irm-installer', false], label);
      assert.equal(incomplete.hint, saved === false ? 'npm 装了，但里面没有原生程序。请用官方安装器重新安装：irm-installer' : `npm 装了，但里面没有原生程序。${test}`, label);
    } finally { view.done(); }
  }
  const other = agentsPage(false, { windows: false });
  try { assert.equal((await other.render({ installed: true, incomplete: true })).command, 'curl-installer', 'elsewhere the shell installer'); } finally { other.done(); }
});

test('the agents page reads the saved key when it is shown, and not while it is hidden', async () => {
  const hidden = agentsPage(true, { visible: false });
  try { await hidden.render({ installed: true }); assert.equal(hidden.reads.length, 0); } finally { hidden.done(); }
  const shown = agentsPage(true);
  try { await shown.render({ installed: true }); assert.equal(shown.reads.length, 1); } finally { shown.done(); }
});

test('a page opened to deal with the connection gives its focus to the test button, or to the key field when no key is saved, and only when asked', async () => {
  for (const [saved, expected] of [[true, 'test'], [false, 'key']]) {
    const bridge = fake(), props = {}, view = page(bridge, wordsStub, props), focused = [];
    bridge.state.saved = saved;
    try {
      view.render(); await settle();
      // The refs belong to elements that are on screen once rendered: stand in for them, then ask for the focus.
      view.secret().props.ref.current = { focus: () => focused.push('key') }; view.button('测试连接').props.ref.current = { focus: () => focused.push('test') };
      view.render(); assert.deepEqual(focused, [], 'a page opened by the menu takes no focus');
      props.focusOnOpen = true; view.render();
      assert.deepEqual(focused, [expected], `key saved: ${saved}`);
    } finally { view.done(); }
  }
});

test('Codex permissions: three choices, full when unset or unreadable, and a choice is handed on as given', async () => {
  const chosen = [], onCodexPermissions = value => chosen.push(value);
  const select = props => { const view = page(fake(), wordsStub, { onCodexPermissions, ...props }); return view; };
  const view = select({});
  try {
    view.render(); await settle();
    const control = view.select('Codex 权限');
    assert.deepEqual(control.props.options.map(option => option.value), ['full', 'config', 'ask']);
    assert.deepEqual(control.props.options.map(option => option.label), ['全部放开（默认）', '按 Codex 配置', '先询问']);
    assert.equal(control.props.value, 'full', 'no key: full');
    assert.doesNotMatch(view.html(), /不询问，不使用沙箱/, 'the option description is in the menu only'); assert.match(view.html(), /\/permissions/); assert.match(view.html(), /成员不受影响/);
    for (const value of ['config', 'ask', 'full']) control.props.onChange(value);
    assert.deepEqual(chosen, ['config', 'ask', 'full']);
    control.props.onChange('bypass');
    assert.equal(chosen.at(-1), 'full', 'an unknown value is never passed on as itself');
  } finally { view.done(); }
  for (const [stored, shown, hint] of [['config', 'config', /config\.toml/], ['ask', 'ask', /工作目录里写文件/], ['bogus', 'full', /不使用沙箱/], [null, 'full', /不使用沙箱/], [42, 'full', /不使用沙箱/]]) {
    const page2 = select({ codexPermissions: stored });
    try {
      page2.render(); await settle();
      assert.equal(page2.select('Codex 权限').props.value, shown, `stored ${String(stored)}`);
      assert.match(String(page2.select('Codex 权限').props.options.find(option => option.value === shown).description), hint);
    } finally { page2.done(); }
  }
  const readonly = page(fake(), wordsStub, {});
  try { readonly.render(); await settle(); assert.equal(readonly.select('Codex 权限').props.disabled, true, 'without a writer the choice is shown but cannot change'); } finally { readonly.done(); }
});

test('the Codex permission row keeps its own note and does not repeat the selected option description above the menu', async () => {
  const hints = [
    '不询问，不使用沙箱：Codex 可以直接运行任何命令、修改任何文件。请用在你信任的项目上。',
    '沿用 Codex 自己 config.toml 里的设置。',
    '只能在工作目录里写文件；执行需要权限的操作前先问你。',
  ];
  const en = require('../electron/locales/en.json'), descriptions = hints.map(hint => en[hint]);
  assert.ok(descriptions.every(Boolean));
  const translate = (text, values) => hints.includes(text) ? en[text] : fill(text, values);
  const view = page(fake(), wordsStub, { codexPermissions: 'config' }, translate);
  try {
    view.render(); await settle();
    const { options } = view.select('Codex 权限').props;
    assert.deepEqual(options.map(option => option.description), descriptions);
    assert.equal(view.html().includes(options[1].description), false);
    assert.ok(view.html().includes('只影响之后新建的原生 Codex 会话'));
  } finally { view.done(); }
});

test('Antigravity permissions use the two shared values and the next start or resume', () => {
  const changes = [], view = page(fake(), wordsStub, { onAgyPermissions: value => changes.push(value) });
  try {
    const { props } = view.select('Antigravity 权限');
    assert.equal(props.value, 'full');
    assert.deepEqual(props.options.map(option => [option.value, option.label]), [['full', '自动允许（默认）'], ['ask', '先询问']]);
    assert.match(view.html(), /下次新建或续接 Antigravity 会话时生效/);
    props.onChange('ask');
    props.onChange('config');
    assert.deepEqual(changes, ['ask', 'full']);
  } finally { view.done(); }
});

test('Claude Code 权限: three values with 风险操作时询问 the default, each with its hint, when it applies, and an unknown value read as the default', () => {
  const changes = [], view = page(fake(), wordsStub, { onClaudePermissions: value => changes.push(value) });
  try {
    const { props } = view.select('Claude Code 权限');
    assert.equal(props.value, 'risky');
    assert.deepEqual(props.options.map(option => [option.value, option.label]), [['full', '全部放开'], ['risky', '风险操作时询问（默认）'], ['ask', '先询问']]);
    assert.match(String(props.options[0].description), /直接运行任何命令、修改任何文件.*请用在你信任的项目上/);
    assert.match(view.html(), /立即作用于你自己的 Claude Code 会话，本地和 SSH 都一样；正在运行的会话改为「先询问」时，从下一条消息起生效；成员不受影响/);
    props.onChange('full');
    props.onChange('bypass');
    assert.deepEqual(changes, ['full', 'risky']);
  } finally { view.done(); }
  const chosen = page(fake(), wordsStub, { claudePermissions: 'ask' });
  try { assert.equal(chosen.select('Claude Code 权限').props.value, 'ask'); } finally { chosen.done(); }
});

test('Claude Code background tasks: a switch that is off unless the setting says true, and a click is handed on as a boolean', async () => {
  const chosen = [], onClaudeBackgroundTasks = value => chosen.push(value);
  const box = view => view.tree().find(node => node.type === 'input' && node.props['aria-label'] === '允许 Claude Code 后台任务');
  for (const [stored, shown] of [[undefined, false], ['true', false], [1, false], [false, false], [true, true]]) {
    const view = page(fake(), wordsStub, { claudeBackgroundTasks: stored, onClaudeBackgroundTasks });
    try { view.render(); await settle(); assert.equal(box(view).props.checked, shown, String(stored)); assert.match(view.html(), /下一次启动的会话生效/); } finally { view.done(); }
  }
  const view = page(fake(), wordsStub, { claudeBackgroundTasks: false, onClaudeBackgroundTasks });
  try { view.render(); await settle(); box(view).props.onChange({ target: { checked: true } }); assert.deepEqual(chosen, [true]); } finally { view.done(); }
  const readonly = page(fake(), wordsStub, {});
  try { readonly.render(); await settle(); assert.equal(box(readonly).props.disabled, true); } finally { readonly.done(); }
});

test('Claude 计费方式: never chosen it shows what sessions do, a choice is sent alone and moves sessions without asking, and API without a key sends the owner to the key field', async () => {
  const BILLING = 'Claude 计费方式', hint = '选了 API，但还没有保存 API 密钥，现在用 Claude Code 自己的登录。';
  for (const [saved, stored, shown] of [[true, undefined, 'api'], [false, undefined, 'subscription'], [true, 'subscription', 'subscription'], [false, 'api', 'api'], [true, 'bogus', 'api']]) {
    const bridge = fake(); bridge.state.saved = saved;
    if (stored !== undefined) bridge.state.settings.claudeBilling = stored;
    const view = page(bridge);
    try {
      view.render(); await settle();
      assert.equal(view.select(BILLING).props.value, shown, `saved ${saved}, stored ${stored}`);
      assert.equal(view.html().includes(hint), shown === 'api' && !saved, `the missing-key hint, saved ${saved}, stored ${stored}`);
    } finally { view.done(); }
  }
  const bridge = fake({ testConnection: async () => answer(LINES) }); bridge.state.saved = true;
  const view = page(bridge);
  try {
    view.render(); await settle();
    const control = view.select(BILLING);
    assert.deepEqual(control.props.options.map(option => [option.value, option.label]), [['api', 'API'], ['subscription', '订阅']]);
    assert.match(String(control.props.options[1].description), /保存的 API 密钥保留但不使用/);
    assert.match(view.html(), /你自己的会话和派发的 Claude 角色都按这里计费。SSH 项目始终用服务器上 Claude Code 的登录/);
    assert.match(view.html(), /同时应用到正在运行的会话，不再询问/); assert.doesNotMatch(view.html(), /先问你/);
    view.button('测试连接').props.onClick(); await settle(); assert.ok(view.html().includes('检测于'));
    control.props.onChange('subscription'); await settle();
    assert.deepEqual(bridge.calls.at(-1), ['set', { claudeBilling: 'subscription' }], 'only the choice is sent');
    assert.equal(view.select(BILLING).props.value, 'subscription');
    assert.equal(view.usage.length, 1, 'the usage card reads the new path'); assert.ok(!view.html().includes('检测于'), 'an earlier test is stale');
    control.props.onChange('free'); await settle();
    assert.equal(bridge.calls.length, 1, 'an unknown value is never sent');
    bridge.setSettings = async () => ({ ok: false, error: 'disk full' });
    view.select(BILLING).props.onChange('api'); await settle();
    assert.equal(view.select(BILLING).props.value, 'subscription'); assert.equal(view.alert(), 'disk full');
  } finally { view.done(); }
  const missing = fake(); missing.state.settings.claudeBilling = 'api';
  const keyless = page(missing), focused = [];
  try {
    keyless.render(); await settle();
    keyless.secret().props.ref.current = { focus: () => focused.push('key') };
    keyless.button('去填写 API 密钥').props.onClick();
    assert.deepEqual(focused, ['key'], 'the hint’s button takes the owner to the key field');
  } finally { keyless.done(); }
});

test('the terminal font field commits only an Enter outside the IME composition', t => {
  const { hookHarness } = require('./helpers/hook-harness.cjs');
  const { elements } = require('./helpers/renderer-fixtures.cjs');
  const h = hookHarness('src/features/settings/TerminalFontSettings.tsx', { './i18n': { t: text => text }, './platform': { isMac: false },
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) });
  t.after(() => h.dispose());
  const updates = [], settings = { terminalFontFamily: '', terminalCjkFontFamily: '' };
  const tree = h.render('TerminalFontSettings', { settings, update: patch => updates.push(patch) }).result;
  const rows = elements(tree).filter(node => node.type === 'label').map(row => elements(row.props.children)[0].props.children[0].props.size);
  assert.deepEqual(rows, [19, 19], 'each font row opens with an icon of the other rows’ size, so its words line up with theirs');
  const field = elements(tree).find(node => node.props?.list === 'terminalCjkFontFamily-suggestions');
  const enter = (value, isComposing) => field.props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing }, currentTarget: { value } });
  enter('si yuan', true); assert.deepEqual(updates, []);
  enter('思源黑体', false); assert.deepEqual(updates, [{ terminalCjkFontFamily: '思源黑体' }]);
});
