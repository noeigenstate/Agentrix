const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { identifiers, sourceNodes } = require('./helpers/source-structure.cjs');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { timeoutScale, waitFor } = require('../scripts/wait.mjs');
const { githubActions } = require('../scripts/clipboard-policy.cjs');
const { hookHarness: harnessFor, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const hookHarness = (filename, overrides) => harnessFor(filename, { './routing-command.ts': routingCommand, ...overrides });

// The native session view: the model the events fold into, the store that keeps it, the view and its request cards, the words of a
// route, the grid cell it takes and the parent relay that no longer types. A fake bridge stands in for the main process everywhere: no real
// SDK, app-server, key or account is ever touched.
const src = path.join(__dirname, '..', 'src');


function makeLoader(overrides = {}) {
  const cache = new Map();
  const resolve = (from, name) => [name, `${name}.ts`, `${name}.tsx`].map(candidate => path.resolve(path.dirname(from), candidate)).find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
  function load(filename) {
    if (cache.has(filename)) return cache.get(filename).exports;
    const mod = new Module(filename, module);
    mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
    cache.set(filename, mod);
    const original = mod.require.bind(mod);
    mod.require = name => {
      if (Object.hasOwn(overrides, name)) return overrides[name];
      if (name.endsWith('.css')) return {};
      if (name.endsWith('.json')) return original(name);
      if (name === '@phosphor-icons/react') return new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
      return name.startsWith('.') ? load(resolve(filename, name)) : original(name);
    };
    mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, filename);
    return mod.exports;
  }
  return relative => load(path.join(src, relative));
}

// The heavy neighbours are stood in: Markdown by an element that says its text, the avatar and the width-fitting hook by plain ones.
const fit = { index: 0 };   // which hint the width-fitting hook says fits; one past the list is "none does"
const load = makeLoader({
  './Markdown': { Markdown: ({ text }) => React.createElement('div', { className: 'md' }, text) },
  '../../shared/UserAvatar': { UserAvatar: () => React.createElement('i', { className: 'avatar' }) },
  '../../shared/useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[fit.index] ?? '' },
  '../voice/voice-input': { dictateInto: () => () => {}, useVoice: () => ({ recording: null }), voiceBoxChanged: () => {} },
  '../voice/VoiceButton': { VoiceButton: ({ disabled, name }) => React.createElement('button', { type: 'button', className: 'icon-button voice-button', disabled, 'aria-label': `语音输入 ${name}` }) },
  '../voice/VoiceUndoBar': { VoiceUndoBar: () => null },
});
const routingCommand = load('shared/routing-command.ts');
const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
before(() => { Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: { dataset: {}, lang: '' }, getElementById: () => null,
  // The usage card pauses its minute's read while the page is hidden.
  visibilityState: 'visible', addEventListener() {}, removeEventListener() {} } }); load('shared/i18n.ts').applyLanguage('zh'); });
after(() => { if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument); else delete globalThis.document; });

const settle = async () => { for (let round = 0; round < 6; round++) await new Promise(resolve => setImmediate(resolve)); };
// Everything already answered is followed to its end; no clock and no event loop turn is waited for.
const turns = async () => { for (let round = 0; round < 24; round++) await null; };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
// The same, with the hook-free components below the first level run as well, so a card’s inner parts are seen.
const deep = node => Array.isArray(node) ? node.flatMap(deep) : React.isValidElement(node) ? (typeof node.type === 'function' ? deep(node.type(node.props)) : [node, ...deep(node.props.children)]) : [];
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);

// What main answers a /status or /usage query with, in the send receipt's `local` field (never an item of the conversation).
const statusLocal = (over = {}) => ({ command: 'status',
  session: { model: 'gpt-6.1-sol', effort: 'high', fast: true, approval: 'never', sandbox: 'readOnly', cwd: '/offline/project' },
  account: { provider: 'openai', kind: 'subscription' },
  tokens: { total: 130, input: 100, output: 30, cachedInput: 20, reasoning: 10, context: 60000, window: 200000 },
  limits: [{ id: '5h', usedPercent: 25, resetsAtMs: 2000000000000 }, { id: 'week', usedPercent: 100, resetsAtMs: 2000500000000 }], errors: [], ...over });
const nothingKnown = { command: 'status', session: {}, account: {}, tokens: {}, limits: [], errors: [] };

const NOW = 2000000000000;
const rowsOf = group => group.rows.map(row => [row.label, row.value, row.note]);
const readPanel = (agent, local) => load('features/native-session/panel-read.ts').readPanel(agent, { status: 'consumed', local }, NOW);

test('the Codex panels read main’s facts: the quota used up is the alert, the groups are quota bars, rows and chips, and what is not known reads 未知', () => {
  const { codexPanel } = load('features/native-session/panel-codex.ts'), panel = codexPanel(statusLocal(), NOW);
  assert.deepEqual([panel.agent, panel.title, panel.command], ['codex', 'Codex 状态', '/status']);
  assert.equal(panel.alert.strong, '每周额度已用完'); assert.match(panel.alert.text, /^，.+ 恢复$/);
  assert.deepEqual([panel.hero.value, panel.hero.unit, panel.hero.caption, panel.hero.percent], ['60k', '/ 200k', '上下文已用 30%', 30]);
  assert.deepEqual(panel.groups.map(group => [group.kind, group.title]), [['quota', '额度'], ['rows', '会话'], ['chips', '权限'], ['rows', '账号'], ['rows', '本会话 token']]);
  const [quota, session, permissions, account, tokens] = panel.groups;
  assert.deepEqual(quota.quotas.map(row => [row.name, row.used, row.full, row.percent]), [['5 小时', '25%', false, 25], ['每周', '100%', true, 100]]);
  assert.match(quota.quotas[0].when, /^重置于 /); assert.match(quota.quotas[1].when, /^恢复于 /, 'a quota at 100% is used up and says when it recovers');
  assert.deepEqual(rowsOf(session), [['模型', 'gpt-6.1-sol', undefined], ['思考强度', 'high', undefined], ['快速模式', '开', undefined], ['工作目录', '/offline/project', undefined]]);
  assert.deepEqual(permissions.chips, [{ text: '审批：从不询问' }, { text: '沙箱：只读', warn: false }]);
  const ultra = codexPanel(statusLocal({ session: { ...statusLocal().session, fast: 'ultrafast' } }), NOW).groups[1];
  assert.equal(rowsOf(ultra)[2][1], '极速', 'ultrafast is named apart from fast');
  assert.deepEqual(rowsOf(account), [['登录方式', 'ChatGPT 订阅', undefined], ['模型服务', 'OpenAI', undefined]]);
  assert.deepEqual(rowsOf(tokens), [['合计', '130', undefined], ['输入', '100', '其中缓存 20'], ['输出', '30', '其中推理 10']]);
  assert.deepEqual(codexPanel(statusLocal({ session: { ...statusLocal().session, sandbox: 'dangerFullAccess' } }), NOW).groups[2].chips[1], { text: '沙箱：完全访问', warn: true }, 'full access is the one chip that warns');

  const blank = codexPanel(nothingKnown, NOW);
  assert.deepEqual([blank.hero, blank.alert], [undefined, undefined]);
  for (const group of blank.groups.filter(group => group.kind === 'rows')) for (const row of group.rows) assert.equal(row.value, '未知', row.label);
  assert.deepEqual(blank.groups[2].chips.map(chip => chip.text), ['审批：未知', '沙箱：未知']);
  assert.ok(blank.groups[0].quotas.every(row => row.used === '未知' && row.when === '' && !row.full && row.percent === null), 'no zero and no guess');
  assert.equal(codexPanel({ command: 'compact' }, NOW), null); assert.equal(codexPanel(null, NOW), null);
  assert.equal(codexPanel(statusLocal({ tokens: { total: -1, input: 1.5, output: '3' } }), NOW).groups[4].rows[0].value, '未知', 'a count that is not a count is not known');
});

test('Codex /usage puts the used-up window first and says what the session used; a failed read is the alert and gives its reason, never main’s private message', () => {
  const { codexPanel } = load('features/native-session/panel-codex.ts'), usage = codexPanel(statusLocal({ command: 'usage' }), NOW);
  assert.deepEqual([usage.title, usage.command, usage.hero], ['Codex 额度', '/usage', undefined]);
  assert.deepEqual(usage.groups.map(group => group.title), ['额度', '本会话 token']);
  assert.deepEqual(usage.groups[0].quotas.map(row => row.name), ['每周', '5 小时'], 'the window that is used up comes first');
  assert.deepEqual(rowsOf(usage.groups[1]), [['合计', '130', undefined], ['上下文', '60k / 200k', '30%']]);
  const failed = codexPanel(statusLocal({ account: { provider: 'openai', kind: 'unknown' }, limits: [], errors: [{ source: 'account', reason: 'RPC -32603' }, { source: 'limits', reason: '请求超时' }] }), NOW);
  assert.deepEqual(failed.alert, { strong: '额度读取失败', text: '（请求超时）' });
  assert.equal(rowsOf(failed.groups[3])[0][1], '读取失败（RPC -32603）'); assert.deepEqual(failed.groups[0].quotas.map(row => row.used), ['读取失败（请求超时）', '读取失败（请求超时）']);
  assert.equal(codexPanel(statusLocal({ errors: [{ source: 'other', reason: 'x' }, { source: 'limits', reason: '' }] }), NOW).alert.strong, '每周额度已用完', 'a source or a reason that is none is dropped');
});

const contextLocal = { command: 'context', context: { model: 'claude-opus-5-5', tokens: 58400, window: 1000000, autoCompact: true, autoCompactThreshold: 830000,
  // The SDK’s own shape: `kind` says what counts as used, `id` names a part; a name is only shown when there is no known id.
  categories: [{ id: 'free-space', name: 'Free space', tokens: 941600, kind: 'free' }, { id: 'autocompact-buffer', name: 'Autocompact buffer', tokens: 33000, kind: 'buffer' }, { id: 'mcp-tools-deferred', name: 'MCP tools (deferred)', tokens: 5000, kind: 'deferred' },
    { id: 'messages', name: 'Messages', tokens: 25800, kind: 'used' }, { id: 'system-prompt', name: 'System prompt', tokens: 14200, kind: 'used' }, { id: 'system-tools', name: 'System tools', tokens: 12100, kind: 'used' },
    { id: 'memory-files', name: 'Memory files', tokens: 6300, kind: 'used' }, { name: 'Buffer files', tokens: 900, kind: 'used' }],
  memory: [{ name: 'MEMORY.md', tokens: 3100 }], mcp: [{ name: 'playwright', tokens: 6800 }], skills: [{ name: 'model-routing', tokens: 2400 }] } };

test('Claude /context: the number and its bar, the three biggest parts and the rest in a composition, and the biggest of each kind', () => {
  const panel = readPanel('claude', contextLocal);
  assert.deepEqual([panel.agent, panel.title, panel.command, panel.alert], ['claude', '上下文用量', '/context', undefined]);
  assert.deepEqual([panel.hero.value, panel.hero.unit, panel.hero.caption, Math.round(panel.hero.percent * 10)], ['58.4k', '/ 1M', '已用 6% · 自动压缩在 83% 触发', 58]);
  const [composition, biggest] = panel.groups;
  assert.deepEqual([composition.kind, composition.title, biggest.title], ['composition', '已用部分的构成', '占用最多的']);
  assert.deepEqual(composition.segments.map(part => [part.label, part.value]), [['对话消息', '25.8k'], ['系统提示', '14.2k'], ['工具定义', '12.1k'], ['其他', '7.2k']], 'only kind "used" is in the bar: free, buffer and deferred parts are not, and a used part whose name says "buffer" is');
  const renamed = categories => readPanel('claude', { ...contextLocal, context: { ...contextLocal.context, categories } }).groups.find(group => group.kind === 'composition')?.segments.map(part => part.label) ?? [];
  const used = (id, name, tokens) => ({ id, name, tokens, kind: 'used' });
  assert.deepEqual(renamed([used('brand-new', 'Brand new', 30), used('System_Prompt', 'Whatever', 20), used(undefined, 'No id', 10)]), ['Brand new', '系统提示', 'No id'], 'by id: an id not known or missing shows the SDK’s own name, a known one the owner’s word whatever its name');
  assert.deepEqual(renamed([{ id: 'messages', name: 'Messages', tokens: 30 }, { id: 'messages', name: 'Messages', tokens: 20, kind: 'free' }]), [], 'a part with no kind is not known to be used');
  assert.ok(Math.abs(composition.segments.reduce((sum, part) => sum + part.share, 0) - 100) < 1e-9);
  assert.deepEqual(rowsOf(biggest), [['外部工具', 'playwright', '6.8k'], ['记忆文件', 'MEMORY.md', '3.1k'], ['技能', 'model-routing', '2.4k']]);
  assert.equal(readPanel('claude', { ...contextLocal, context: { ...contextLocal.context, autoCompact: false } }).hero.caption, '已用 6% · 自动压缩已关闭');
  assert.equal(readPanel('claude', { ...contextLocal, context: { ...contextLocal.context, autoCompact: null } }).hero.caption, '已用 6%', 'a setting the SDK did not give is not told');
  assert.equal(readPanel('claude', { command: 'context', context: {} }), null, 'no context from the SDK is a failure to tell, not a window of unknowns');
});

test('Claude /cost: the spend of the session with the month beside it, the time and the models; what is not there is 未知 or left out', () => {
  const local = { command: 'cost', costUsdMicros: 1840000, durationMs: 1390000, apiDurationMs: 402000, month: { spentMicros: 36520000 },
    models: [{ model: 'claude-opus-5-5', costUsdMicros: 1620000, input: 412000, output: 9800, cacheRead: null, cacheWrite: null }, { model: 'claude-haiku-5-5', costUsdMicros: 220000, input: 188000, output: 4100, cacheRead: null, cacheWrite: null }] };
  const panel = readPanel('claude', local);
  assert.deepEqual([panel.title, panel.command, panel.hero.value, panel.hero.caption, panel.hero.percent], ['本会话花费', '/cost', '$1.84', 'API 计费 · 本月已用 $36.52', null], 'the month is information: no limit, no share');
  assert.equal(readPanel('claude', { ...local, month: { spentMicros: 36520000, budgetUsd: 100 } }).hero.caption, 'API 计费 · 本月已用 $36.52', 'a limit an older main still sends is ignored');
  assert.deepEqual(panel.groups.map(group => group.title), ['用时（本次打开以来）', '按模型']);
  assert.deepEqual(rowsOf(panel.groups[0]), [['总用时', '23 分 10 秒', undefined], ['API 用时', '6 分 42 秒', undefined]]);
  assert.deepEqual(rowsOf(panel.groups[1]), [['claude-opus-5-5', '$1.62', '输入 412k · 输出 9.8k'], ['claude-haiku-5-5', '$0.22', '输入 188k · 输出 4.1k']]);
  const bare = readPanel('claude', { command: 'cost', costUsdMicros: null, durationMs: null, apiDurationMs: null, models: [], month: { spentMicros: null } });
  assert.deepEqual([bare.hero.value, bare.hero.caption, bare.hero.percent, bare.groups], ['未知', 'API 计费', null, []], 'no spend is not $0.00, and nothing else is invented');
  assert.equal(readPanel('claude', { ...local, costUsdMicros: 3000 }).hero.value, '<$0.01');
});

test('Claude /status and /usage: the session and account rows, the spend of the month with its quota windows, and a notice or a failed read as the alert', () => {
  const status = readPanel('claude', { command: 'status', context: contextLocal.context, errors: [], account: { kind: 'api' },
    session: { model: 'claude-opus-5-5', effort: 'high', cwd: '/work', sessionId: 'abc-123', version: '2.1.318', permission: 'default', mcp: [{ name: 'playwright', status: 'connected' }] } });
  assert.deepEqual([status.title, status.command, status.alert, status.hero.value], ['Claude 状态', '/status', undefined, '58.4k']);
  assert.deepEqual(status.groups.map(group => group.title), ['会话', '账号', 'MCP 服务']);
  assert.deepEqual(rowsOf(status.groups[0]).map(row => row.slice(0, 2)), [['模型', 'claude-opus-5-5'], ['思考强度', 'high'], ['工作目录', '/work'], ['会话 ID', 'abc-123'], ['Claude Code 版本', '2.1.318'], ['权限模式', '先询问']]);
  assert.deepEqual([rowsOf(status.groups[1])[0].slice(0, 2), rowsOf(status.groups[2])[0].slice(0, 2)], [['登录方式', 'API 密钥'], ['playwright', '已连接']]);
  const failed = readPanel('claude', { command: 'status', context: null, errors: [{ source: 'context', reason: '原因未知' }], account: { kind: 'unknown' }, session: { model: null, effort: null, cwd: null, sessionId: null, version: null, permission: null, mcp: [] } });
  assert.deepEqual([failed.alert, failed.hero, failed.groups.map(group => group.title)], [{ strong: '上下文读取失败', text: '（原因未知）' }, undefined, ['会话', '账号']]);
  assert.deepEqual(rowsOf(failed.groups[0]).map(row => row[1]), ['未知', '未知', '未知', '未知'], 'what the session does not know is not left out of the core rows, and the optional ones are');
  assert.equal(rowsOf(failed.groups[1])[0][1], '未知');

  const local = { command: 'usage', month: { spentMicros: 36520000 }, today: { spentMicros: 1840000 }, tokens: { input: 600000, output: 13900, cacheRead: null, cacheWrite: null }, notice: null,
    limits: [{ id: 'five_hour', usedPercent: 100, resetsAtMs: NOW }, { id: 'seven_day', usedPercent: 40, resetsAtMs: NOW + 3600000 }] };
  const usage = readPanel('claude', local);
  assert.deepEqual([usage.title, usage.command, usage.hero.value, usage.hero.unit, usage.hero.caption, usage.hero.percent], ['Claude 用量', '/usage', '$36.52', undefined, '本月 API 花费', null]);
  assert.equal(usage.alert.strong, '5 小时额度已用完');
  assert.deepEqual(usage.groups.map(group => group.title), ['额度', '花费', '本会话 token']);
  assert.deepEqual(usage.groups[0].quotas.map(row => [row.name, row.used, row.full]), [['5 小时', '100%', true], ['每周', '40%', false]]);
  assert.deepEqual([rowsOf(usage.groups[1]).map(row => row.slice(0, 2)), rowsOf(usage.groups[2]).map(row => row.slice(0, 2))], [[['今天', '$1.84'], ['本月', '$36.52']], [['输入', '600,000'], ['输出', '13,900']]]);
  assert.deepEqual(readPanel('claude', { ...local, limits: [], notice: { code: 'credits_required', resetsAtMs: null } }).alert, { strong: 'API 余额不足', text: '' }, 'the notice the SDK gave is told in our words');
  const none = readPanel('claude', { command: 'usage', month: { spentMicros: null }, today: { spentMicros: null }, tokens: {}, limits: [], notice: null });
  assert.deepEqual([none.hero.value, none.hero.unit, none.hero.percent, none.alert, none.groups.map(group => group.title)], ['未知', undefined, null, undefined, ['花费']]);
});

test('a panel is also plain text for "copy all", and a receipt that answers nothing is no panel', () => {
  const { panelText, localOf } = load('features/native-session/native-panel.ts'), panel = readPanel('codex', statusLocal());
  const text = panelText(panel).split('\n');
  assert.equal(text[0], 'Codex 状态 /status'); assert.match(text[1], /^每周额度已用完，.+ 恢复$/);
  assert.ok(text.includes('模型  gpt-6.1-sol') && text.includes('输入  100 其中缓存 20') && text.includes('审批：从不询问 / 沙箱：只读'), 'rows, notes and chips each read as a line');
  assert.match(text.at(-1), /^\d{2}:\d{2} 读取$/);
  const { readPanel: read } = load('features/native-session/panel-read.ts');
  assert.deepEqual([read('codex', { status: 'consumed' }), read('claude', { local: { command: 'compact' } }), read('claude', null), localOf({ local: { command: 'cost' } }).command], [null, null, null, 'cost']);
});

test('a reset or recovery time reads 今天 HH:MM today and 11月13日 周四 16:26 on another day, in the alert and on the quota bar alike; English says Thu, Nov 13, 16:26', () => {
  const { resetWords } = load('features/native-session/native-panel.ts'), { codexPanel } = load('features/native-session/panel-codex.ts'), i18n = load('shared/i18n.ts');
  const now = new Date(2025, 10, 10, 9, 0).getTime(), today = new Date(2025, 10, 10, 19, 22).getTime(), thursday = new Date(2025, 10, 13, 16, 26).getTime(), tomorrow = new Date(2025, 10, 11, 0, 5).getTime();
  assert.deepEqual([resetWords(today, now), resetWords(thursday, now), resetWords(tomorrow, now)], ['今天 19:22', '11月13日 周四 16:26', '11月11日 周二 00:05']);
  const panel = codexPanel(statusLocal({ limits: [{ id: '5h', usedPercent: 0, resetsAtMs: today }, { id: 'week', usedPercent: 100, resetsAtMs: thursday }] }), now);
  assert.deepEqual([panel.alert.text, panel.groups[0].quotas.map(row => row.when)], ['，11月13日 周四 16:26 恢复', ['重置于 今天 19:22', '恢复于 11月13日 周四 16:26']], 'the alert and the bar say it the same way');
  i18n.applyLanguage('en');
  try {
    assert.deepEqual([resetWords(today, now), resetWords(thursday, now)], ['Today 19:22', 'Thu, Nov 13, 16:26']);
    assert.equal(codexPanel(statusLocal({ limits: [{ id: '5h', usedPercent: 0, resetsAtMs: today }, { id: 'week', usedPercent: 100, resetsAtMs: thursday }] }), now).alert.text, ', recovers Thu, Nov 13, 16:26');
  } finally { i18n.applyLanguage('zh'); }
});

test('the panel is the approved sheet: mark, title, command and three buttons; alert, number and bar; the five kinds of group; the footer; skeleton bars while asking', () => {
  const { NativePanel } = load('features/native-session/NativePanel.tsx');
  const html = state => renderToStaticMarkup(React.createElement(NativePanel, { state, onClose() {}, onRefresh() {} }));
  const ready = (agent, local) => html({ agent, command: local.command, state: 'ready', panel: readPanel(agent, local) });
  const sheet = ready('codex', statusLocal());
  assert.match(sheet, /<dialog open="" [^>]*class="native-panel"[^>]*aria-modal="true"[^>]*aria-label="Codex 状态"/);
  assert.match(sheet, /native-panel-mark"><svg[^>]*agent-brand-codex/, 'the app’s own brand mark, not a drawing of its own');
  assert.match(sheet, /<strong class="native-panel-title">Codex 状态<\/strong><code class="native-panel-cmd">\/status<\/code>/);
  assert.deepEqual([...sheet.matchAll(/<button type="button" class="icon-button" title="([^"]*)"/g)].map(match => match[1]), ['重新读取', '复制全部', '关闭（Esc）'], 'refresh, copy all, close');
  assert.match(sheet, /<div class="native-panel-alert" role="alert"><svg data-icon="WarningCircle"><\/svg><span><b>每周额度已用完<\/b>，[^<]+ 恢复<\/span>/);
  assert.match(sheet, /native-panel-big num" title="60k">60k<small>\/ 200k<\/small>/); assert.match(sheet, /native-panel-cap">上下文已用 30%/);
  assert.deepEqual([...sheet.matchAll(/<h3 class="native-panel-group-title">([^<]*)<\/h3>/g)].map(match => match[1]), ['额度', '会话', '权限', '账号', '本会话 token']);
  assert.equal([...sheet.matchAll(/native-panel-quota is-out/g)].length, 1, 'only the window that is used up is marked');
  assert.match(sheet, /native-panel-state"><svg data-icon="WarningCircle"><\/svg>已用完<\/span><b class="num">100%<\/b>/); assert.match(sheet, /native-panel-when">恢复于 /);
  assert.equal([...sheet.matchAll(/role="progressbar"/g)].length, 3, 'the number’s bar and the two windows');
  assert.match(sheet, /<dt title="模型">模型<\/dt><dd class="num" title="gpt-6\.1-sol">gpt-6\.1-sol<\/dd>/); assert.match(sheet, /native-panel-note">其中缓存 20/);
  assert.match(sheet, /native-panel-chip">审批：从不询问<\/span>/); assert.doesNotMatch(sheet, /native-panel-chip is-warn/, 'a read-only sandbox does not warn');
  assert.match(sheet, /<footer class="native-panel-foot"><span>\d{2}:\d{2} 读取<\/span><span class="native-panel-spacer"><\/span><span><kbd>Esc<\/kbd> 关闭<\/span><span><kbd>Ctrl<\/kbd> <kbd>C<\/kbd> 复制<\/span>/);
  assert.doesNotMatch(sheet, /<pre|reading-local-output|本地系统输出|reading-terminal/, 'it is a sheet, not the terminal popup and not a message');

  const context = ready('claude', contextLocal);
  assert.match(context, /native-panel-mark"><svg/); assert.doesNotMatch(context, /agent-brand-codex/);
  assert.match(context, /native-panel-meter is-stack" role="img"/); assert.deepEqual([...context.matchAll(/<i class="is-seg-(\d)"/g)].map(match => match[1]), ['1', '2', '3', '4', '1', '2', '3', '4'], 'a bar part and a legend swatch for each');
  assert.match(context, /<ul class="native-panel-legend"><li><i class="is-seg-1"><\/i><span title="对话消息">对话消息<\/span><b class="num">25\.8k<\/b>/);
  const warn = html({ agent: 'codex', command: 'status', state: 'ready', panel: readPanel('codex', statusLocal({ session: { ...statusLocal().session, sandbox: 'dangerFullAccess' } })) });
  assert.match(warn, /native-panel-chip is-warn"><i><\/i>沙箱：完全访问/);
  const suggest = html({ agent: 'codex', command: 'usage', state: 'ready', panel: { agent: 'codex', title: '无法识别的命令', command: '/usgae', groups: [{ kind: 'suggest', items: [{ command: '/usage', description: '查看额度' }] }], readAt: NOW } });
  assert.match(suggest, /<div class="native-panel-suggest"><button type="button"><code>\/usage<\/code><span>查看额度<\/span><\/button><\/div>/, 'the panel can offer commands to pick; no command offers them yet');

  const loading = html({ agent: 'claude', command: 'context', state: 'loading' });
  assert.match(loading, /aria-label="上下文用量"/); assert.match(loading, /role="status" aria-label="正在读取…"/); assert.equal([...loading.matchAll(/<i /g)].length, 7, 'bars where the number and three groups will be');
  assert.match(loading, /<button type="button" class="icon-button" title="重新读取"[^>]*disabled=""/); assert.match(loading, /title="复制全部"[^>]*disabled=""/);
  assert.doesNotMatch(loading, /native-panel-group-title|native-panel-rows|Ctrl/, 'asking is not a half-filled window');
  const failed = html({ agent: 'codex', command: 'status', state: 'failed', error: '会话正在切换，请稍后重试。' });
  assert.match(failed, /role="alert"><svg data-icon="WarningCircle"><\/svg><span><b>读取失败<\/b>（会话正在切换，请稍后重试。）<\/span>/); assert.match(failed, /title="复制全部"[^>]*disabled=""/);
  assert.doesNotMatch(failed, /title="重新读取"[^>]*disabled=""/, 'a failed read can be read again');
});

test('the panel’s style takes colours, radii and tokens from the app: no literal colour, the radii of the sheet, and every variable exists', () => {
  const css = readCss('src/features/native-session/native-panel.css');
  const sheets = [css, readCss('src/shared/styles/themes.css'), readCss('src/shared/styles/styles.css'), readCss('src/shared/styles/typography.css')];
  const literal = /#[0-9a-f]{3,8}\b|\brgba?\((?!0 0 0 \/ \.35\)|from var\(--text-1\) r g b)|\b(hsl|oklch|lab)\(/i;
  assert.deepEqual(css.declarations.filter(({ value }) => literal.test(value)), [], 'only the shadow’s black and ink derived from --text-1');
  const defined = new Set(sheets.flatMap(sheet => sheet.declarations.filter(({ property }) => property.startsWith('--')).map(({ property }) => property)));
  const used = css.declarations.flatMap(({ value }) => [...value.matchAll(/var\((--[\w-]+)/g)].map(match => match[1]));
  assert.deepEqual([...new Set(used)].filter(name => !defined.has(name)), [], 'no variable that nothing defines');
  const trackColors = css.declarations.filter(({ property, value }) => /^--(track|seg-\d)$/.test(property) && /#[0-9a-f]{3,8}/i.test(value));
  assert.deepEqual(trackColors, [], 'the track and the parts are mixed from existing tokens');
  assertRule(css, '.native-panel', { 'border-radius': '16px', width: 'min(520px, calc(100% - 32px))', 'max-height': 'calc(100% - 132px)' });
  // A low area: the gap above shrinks to the 12px below, and the panel scrolls whole under its head (drawn: the test at the end of this file).
  const low = '@container (max-height: 360px)';
  assertRule(css, '.native-panel-scrim', { 'container-type': 'size' });
  assert.deepEqual([css.rule('.native-panel', low), css.rule('.native-panel-head', low), css.rule('.native-panel-body', low)],
    [{ 'max-height': 'max(calc(100% - 132px), min(calc(100% - 24px), 228px))', 'overflow-y': 'auto' }, { position: 'sticky', top: '0', 'z-index': '1' }, { flex: 'none', overflow: 'visible' }]);
  for (const selector of ['.native-panel-cmd', '.native-panel-chip', '.native-toast', '.native-panel-meter']) assertRule(css, selector, { 'border-radius': '999px' });
  assertRule(css, '.native-panel-alert', { 'border-radius': 'var(--radius-control)' }); assertRule(css, '.native-panel-suggest button', { 'border-radius': 'var(--radius-control)' });
  assertRule(css, '.native-panel-rows', { 'grid-template-columns': '96px 1fr' });
  assert.ok(css.declarations.some(({ property, value }) => property === 'animation' && value === 'native-panel-rise var(--motion-dialog) var(--ease-out)'));
  assertRule(css, '.native-panel-scrim', { background: 'var(--scrim)' }, 'the scrim every dialog has');
  assertRule(css, '.native-panel-quota.is-out .native-panel-meter > i', { background: 'var(--danger)' });
  assertRule(css, '.native-panel-meter > i', { background: 'var(--usage)' });
});

// A window with the listeners, selection and size observers the panel needs; `close()` hands the globals back. A key goes to every key listener of the window in
// the order they were added, as on the real one: stopPropagation keeps it from the page below but not from the window's other listeners.
// `resized(at)` tells the panel made at that place that its box changed size (to nothing, when its node says so).
function panelWindow() {
  const listeners = [], observers = [], clipboard = [], state = { selection: '' }, saved = ['window', 'navigator', 'ResizeObserver'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, writable: true, value: class { constructor(run) { this.run = run; observers.push(this); } observe() {} disconnect() { observers.splice(observers.indexOf(this), 1); } } });
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }), removeEventListener: (type, fn) => listeners.splice(listeners.findIndex(row => row.fn === fn && row.type === type), 1), getSelection: () => ({ toString: () => state.selection }) } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: { clipboard: { writeText: async text => { clipboard.push(text); } } } });
  const key = init => {
    const calls = []; let halted = false;
    for (const row of listeners.filter(({ type }) => type.startsWith('key'))) if (!halted) row.fn({ target: {}, preventDefault: () => calls.push('prevent'), stopPropagation: () => calls.push('stop'), stopImmediatePropagation: () => { halted = true; }, ...init });
    return calls;
  };
  return { listeners, observers, clipboard, state, key, resized: at => observers[at].run(), close() { for (const [name, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; } };
}

// The panel's nodes, stood in: its dialog, inside the session view that holds it (with that view's message box), drawn or not, at its own place on the page.
function panelNodes(buttons = [], left = 0) {
  const inside = {}, box = {}, view = { contains: node => node === inside || node === box || node === dialog };
  const dialog = { drawn: true, focus() {}, contains: node => node === inside, querySelectorAll: () => buttons, closest: selector => selector === '[data-native-session]' ? view : null, getClientRects: () => dialog.drawn ? [{}] : [],
    getBoundingClientRect: () => dialog.drawn ? { left, top: 100, width: 400, height: 300 } : { left: 0, top: 0, width: 0, height: 0 } };
  return { dialog, inside, box, centre: [left + 200, 250] };
}

test('the panel closes on an Esc pressed in its own session view before the message box sees it, on a press of the backdrop and on its button; Tab stays among its buttons, Ctrl+C copies it all and refresh reads again', async () => {
  const closed = [], refreshed = [], win = panelWindow(), previousActive = document.activeElement;
  const harness = hookHarness('src/features/native-session/NativePanel.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill }, './feed-parts': { AgentMark() {} },
    './native-panel.ts': load('features/native-session/native-panel.ts'), './panel-keys.ts': load('features/native-session/panel-keys.ts'), './native-panel.css': {} });
  try {
    const props = { state: { agent: 'codex', command: 'status', state: 'ready', panel: readPanel('codex', statusLocal()) }, onClose: refocus => closed.push(refocus), onRefresh: () => refreshed.push(true) };
    const tree = () => harness.render('NativePanel', props).result, root = tree();
    assert.deepEqual(win.listeners.map(row => [row.type, row.capture]), [['keydown', true]], 'captured, so the box’s own Esc (which stops a running agent) never fires');
    const nodes = [0, 1, 2].map(at => ({ at, focus() { document.activeElement = this; } })), dialog = elements(root).find(node => node.type === 'dialog'), { inside, box, dialog: node } = panelNodes(nodes);
    dialog.props.ref.current = node;
    assert.deepEqual(win.key({ key: 'a', target: box }), []); assert.equal(closed.length, 0);
    for (const [target, where] of [[{}, 'another project’s box or a terminal'], [null, 'nothing at all']]) { assert.deepEqual(win.key({ key: 'Escape', target }), [], 'an Esc aimed at ' + where + ' is not the panel’s'); assert.equal(closed.length, 0); }
    assert.deepEqual(win.key({ key: 'Escape', target: box }), ['prevent', 'stop'], 'in its own view’s message box it comes first: the agent is not stopped'); assert.equal(closed.length, 1);
    assert.deepEqual(win.key({ key: 'Escape', target: inside }), ['prevent', 'stop']); assert.equal(closed.length, 2);
    closed.length = 1;
    const press = (target, button = 0) => { const calls = []; root.props.onMouseDown({ button, target, currentTarget: root, preventDefault: () => calls.push('prevent') }); return calls; };
    assert.deepEqual(press({}), []); assert.deepEqual(press(root, 2), []); assert.equal(closed.length, 1, 'a press inside, or with another button, does not close');
    assert.deepEqual(press(root), ['prevent']); assert.equal(closed.length, 2);
    const buttons = () => elements(root).filter(node => node.type === 'button'), [refresh, copy, close] = buttons();
    close.props.onClick(); assert.deepEqual(closed, [true, true, true], 'its own Esc, a press on its backdrop and its button all send the cursor back to its box'); refresh.props.onClick(); assert.equal(refreshed.length, 1);

    // Tab and Ctrl+C count only inside the dialog, which here is a stand-in node holding three buttons.
    assert.deepEqual(win.key({ key: 'Tab', target: box }), [], 'outside the dialog Tab is the page’s');
    document.activeElement = nodes[2]; assert.deepEqual(win.key({ key: 'Tab', target: inside }), ['prevent']); assert.equal(document.activeElement, nodes[0], 'after the last button comes the first');
    win.key({ key: 'Tab', target: inside }); assert.equal(document.activeElement, nodes[1]);
    document.activeElement = nodes[0]; win.key({ key: 'Tab', shiftKey: true, target: inside }); assert.equal(document.activeElement, nodes[2], 'before the first comes the last');
    document.activeElement = {}; win.key({ key: 'Tab', target: inside }); assert.equal(document.activeElement, nodes[0], 'from the dialog itself it enters at the first');
    assert.deepEqual(win.key({ key: 'c', ctrlKey: true, target: {} }), []); await settle(); assert.deepEqual(win.clipboard, [], 'outside the dialog Ctrl+C is the page’s');
    win.state.selection = 'some text'; assert.deepEqual(win.key({ key: 'c', ctrlKey: true, target: inside }), []); await settle(); assert.deepEqual(win.clipboard, [], 'a selection is copied as it is');
    win.state.selection = ''; assert.deepEqual(win.key({ key: 'C', ctrlKey: true, target: inside }), ['prevent']); await settle();
    assert.equal(win.clipboard.length, 1); assert.equal(win.clipboard[0], load('features/native-session/native-panel.ts').panelText(props.state.panel), 'the whole panel as plain text');
    copy.props.onClick(); await settle(); assert.equal(win.clipboard.length, 2);
    const done = tree(); assert.equal(elements(done).filter(node => node.type === 'button')[1].props.title, '已复制', 'the button says it was copied');
    harness.dispose(); assert.deepEqual([win.listeners.length, win.observers.length], [0, 0], 'the listener and the observer go with the window');
  } finally { document.activeElement = previousActive; win.close(); }
});

test('a panel left open in one project never takes the Esc pressed in another, and goes when its own project is hidden', () => {
  const win = panelWindow(), closed = { a: 0, b: 0 }, refocused = [], views = {};
  const open = name => {
    const harness = hookHarness('src/features/native-session/NativePanel.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill }, './feed-parts': { AgentMark() {} },
      './native-panel.ts': load('features/native-session/native-panel.ts'), './panel-keys.ts': load('features/native-session/panel-keys.ts'), './native-panel.css': {} });
    const root = harness.render('NativePanel', { state: { agent: 'claude', command: 'cost', state: 'loading' }, onClose: refocus => { closed[name]++; refocused.push(refocus); }, onRefresh() {} }).result;
    views[name] = panelNodes(); elements(root).find(node => node.type === 'dialog').props.ref.current = views[name].dialog;
    return harness;
  };
  const harnesses = [open('a'), open('b')];
  try {
    assert.deepEqual(win.key({ key: 'Escape', target: views.b.box }), ['prevent', 'stop']); assert.deepEqual(closed, { a: 0, b: 1 }, 'the Esc pressed in B closes B’s panel only, though A’s was opened first');
    assert.deepEqual(win.key({ key: 'Escape', target: {} }), []); assert.deepEqual(closed, { a: 0, b: 1 }, 'a terminal’s Esc reaches the terminal');
    win.resized(0); assert.equal(closed.a, 0, 'a resize of a panel that is drawn closes nothing');
    views.a.dialog.drawn = false; win.resized(0); assert.deepEqual(closed, { a: 1, b: 1 }, 'hiding A’s project closes the panel left open in it');
    assert.deepEqual(refocused, [true, false], 'and takes no focus for a box that is not there to see');
  } finally { for (const harness of harnesses) harness.dispose(); win.close(); }
});

// A page with several panels at once and nothing focused. What is drawn at a point is the overlay when one covers the page, else the inside of the panel
// whose centre it is. `open(name, left, onClose)` puts a real panel there; a closed one is taken off the page, as its view does.
function panelPage() {
  const shown = {}, harnesses = {}, overlay = {}, saved = ['body', 'elementFromPoint', 'activeElement'].map(name => [name, Object.hasOwn(document, name), document[name]]);
  let covered = false;
  document.body = {}; document.activeElement = document.body;
  document.elementFromPoint = (x, y) => covered ? overlay : Object.values(shown).find(nodes => nodes.dialog.drawn && nodes.centre[0] === x && nodes.centre[1] === y)?.inside ?? null;
  return { shown, cover(value) { covered = value; },
    open(name, left, onClose) {
      const harness = hookHarness('src/features/native-session/NativePanel.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill }, './feed-parts': { AgentMark() {} },
        './native-panel.ts': load('features/native-session/native-panel.ts'), './panel-keys.ts': load('features/native-session/panel-keys.ts'), './native-panel.css': {} });
      const root = harness.render('NativePanel', { state: { agent: 'codex', command: 'usage', state: 'loading' }, onClose: refocus => { harness.dispose(); delete shown[name]; delete harnesses[name]; onClose(refocus); }, onRefresh() {} }).result;
      shown[name] = panelNodes([], left); elements(root).find(node => node.type === 'dialog').props.ref.current = shown[name].dialog; harnesses[name] = harness;
    },
    close() {
      for (const harness of Object.values(harnesses)) harness.dispose();
      for (const [name, had, value] of saved) if (had) document[name] = value; else delete document[name];
    } };
}

test('with nothing focused (after a press on the panel’s text) one Esc closes one panel, the newest that nothing lies over, and a panel that does not take it leaves the key alone', () => {
  const win = panelWindow(), page = panelPage(), closed = { a: 0, b: 0 }, refocused = [];
  const open = (name, left) => page.open(name, left, refocus => { closed[name]++; refocused.push(refocus); }), press = target => win.key({ key: 'Escape', target });
  try {
    open('a', 0);
    assert.deepEqual(press(document.body), ['prevent', 'stop']); assert.deepEqual(closed, { a: 1, b: 0 }, 'the plain case: one panel, nothing over it');
    open('a', 0); open('b', 600);
    page.cover(true);
    assert.deepEqual(press(document.body), []); assert.deepEqual(closed, { a: 1, b: 0 }, 'under a guide, a dialog or a menu no panel takes the key, and none prevents or stops it');
    page.cover(false);
    assert.deepEqual(press(document.documentElement), ['prevent', 'stop']); assert.deepEqual(closed, { a: 1, b: 1 }, 'two panels in view: one press closes one, the newest');
    assert.deepEqual(press(document), ['prevent', 'stop']); assert.deepEqual(closed, { a: 2, b: 1 }, 'the next press closes the other');
    assert.deepEqual(press(document.body), []); assert.deepEqual(closed, { a: 2, b: 1 }, 'with no panel left the key is the page’s');
    open('a', 0); open('b', 600);
    page.shown.b.dialog.drawn = false;
    assert.deepEqual(press(document.body), ['prevent', 'stop']); assert.deepEqual(closed, { a: 3, b: 1 }, 'a panel that is not drawn is passed over, though it is the newer');
    page.shown.b.dialog.drawn = true;
    assert.deepEqual(win.key({ key: 'a', target: document.body }), []); assert.deepEqual(press({}), [], 'a key pressed in something else is still never a panel’s');
    assert.deepEqual([closed, refocused], [{ a: 3, b: 1 }, [false, false, false, false]], 'and a panel closed with nothing focused moves the focus nowhere');
  } finally { page.close(); win.close(); }
});

test('two panels in the grid with nothing focused: Esc, Esc closes both in order, interrupts no agent and leaves the focus on the page', async () => {
  const interrupts = [], bridge = { send: () => new Promise(() => {}), interrupt: async (...args) => { interrupts.push(args); return { ok: true, value: {} }; } };
  const working = ev => [ev('session.state', { state: 'running', reason: null })];
  const views = { a: sessionView(working, bridge, { provider: 'codex' }), b: sessionView(working, bridge, { provider: 'claude' }) }, boxes = {};
  const win = panelWindow(), page = panelPage(), order = [];
  window.agentrix = { nativeSession: bridge };
  // A key goes to the window first and, unless a panel stopped it there, to the message box that holds the focus.
  const escape = () => {
    const target = document.activeElement, calls = win.key({ key: 'Escape', target }), name = Object.keys(boxes).find(key => boxes[key] === target);
    if (name && !calls.includes('stop')) keyIn(views[name], 'Escape');
  };
  try {
    for (const [name, left] of [['a', 0], ['b', 600]]) {
      const view = views[name];
      boxes[name] = voiceBox(view, '/usage'); view.press(); view.tree();
      page.open(name, left, refocus => { order.push(name); view.panel().onClose(refocus); view.tree(); });
    }
    document.activeElement = document.body;
    escape(); assert.deepEqual([order, document.activeElement === document.body, views.a.panel() !== undefined, views.b.panel()], [['b'], true, true, undefined], 'the first Esc closes the newer panel and the focus stays on the page');
    escape(); await settle();
    assert.deepEqual([order, document.activeElement === document.body, views.a.panel(), interrupts], [['b', 'a'], true, undefined, []], 'the second closes the other: no agent was stopped');
    document.activeElement = boxes.b; escape(); await settle();
    assert.equal(interrupts.length, 1, 'an Esc the owner presses in a message box still stops that agent');
  } finally { page.close(); win.close(); views.b.done(); views.a.done(); }
});

test('the panel keeps refresh and copy shut while it asks and copy shut when it failed', () => {
  const win = panelWindow(), harness = hookHarness('src/features/native-session/NativePanel.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill }, './feed-parts': { AgentMark() {} },
    './native-panel.ts': load('features/native-session/native-panel.ts'), './panel-keys.ts': load('features/native-session/panel-keys.ts'), './native-panel.css': {} });
  try {
    const disabled = state => elements(harness.render('NativePanel', { state, onClose() {}, onRefresh() {} }).result).filter(node => node.type === 'button').map(node => !!node.props.disabled);
    assert.deepEqual(disabled({ agent: 'claude', command: 'cost', state: 'loading' }), [true, true, false]);
    assert.deepEqual(disabled({ agent: 'claude', command: 'cost', state: 'failed', error: 'x' }), [false, true, false]);
    assert.deepEqual(disabled({ agent: 'claude', command: 'context', state: 'ready', panel: readPanel('claude', contextLocal) }), [false, false, false]);
  } finally { harness.dispose(); win.close(); }
});

test('the window opens for Codex /status and /usage and for Claude /context, /cost, /status and /usage; arguments and other words stay messages', () => {
  const { composerAction } = load('features/native-session/native-composer.ts');
  for (const agent of ['codex', 'claude']) for (const command of ['status', 'usage']) assert.deepEqual(composerAction(`/${command}`, agent), { kind: 'panel', command });
  for (const command of ['context', 'cost']) assert.deepEqual([composerAction(`/${command}`, 'claude'), composerAction(`/${command}`, 'codex')], [{ kind: 'panel', command }, null], `${command} is Claude’s`);
  for (const agent of ['codex', 'claude']) for (const words of ['/status now', '/usage?', '/statuses', 'explain /status', '/prompts:mine', '/context now', '/cost x']) assert.equal(composerAction(words, agent), null, `${agent}: ${words}`);
});

test('a child user-side message shows its factual planner or owner avatar, with a neutral unknown planner', () => {
  const { ConversationFeed } = load('features/reading/ConversationFeed.tsx');
  const render = sender => renderToStaticMarkup(React.createElement(ConversationFeed, {
    entries: [{ id: 'u:brief', at: 1000, role: 'user', text: 'Same words', sender }], agent: 'codex', projectId: 'p', live: false, onError() {},
  }));
  const planner = render({ kind: 'planner', agent: 'claude', model: 'claude-opus-5-5' });
  assert.match(planner, /Opus 5\.5/); assert.doesNotMatch(planner, /class="avatar"|>你</);
  const unknown = render({ kind: 'planner', agent: null, model: null });
  assert.match(unknown, /主模型/); assert.doesNotMatch(unknown, /class="avatar"|>你</);
  const unreported = render({ kind: 'planner', agent: 'claude', model: null });
  assert.match(unreported, /主模型/); assert.doesNotMatch(unreported, /agent-brand-claude|class="avatar"/);
  const codex = render({ kind: 'planner', agent: 'codex', model: 'gpt-6.1-sol' });
  assert.match(codex, /GPT-6\.1-Sol/); assert.match(codex, /agent-brand-codex/); assert.doesNotMatch(codex, /class="avatar"|>你</);
  assert.match(render({ kind: 'owner' }), /class="avatar"/); assert.match(render(undefined), />你</);
});

// One runtime's event stream: sequence numbers count up; `extra` overrides any field of an event.
function stream(base = {}) {
  let n = 0;
  return (type, payload = {}, extra = {}) => ({ schemaVersion: 1, eventId: `e${++n}`, sequence: n, connectionEpoch: 'ep1', provider: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId: 't1',
    runtimeSessionId: 'rs1', providerSessionId: null, runId: null, turnId: 'turn1', itemId: null, receivedAtMs: 1000 + n, occurredAtMs: 1000 + n, replay: false, ...base, type, payload, ...extra });
}

// ---- the model ----------------------------------------------------------------------------------------------------------------------
test('events fold into one conversation: deltas stream, a completed snapshot replaces them, repeats change nothing, and what no event says stays null', () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const events = [
    ev('session.state', { state: 'running', reason: null }),
    ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'hi', clientMessageId: 'c1' } }, { itemId: 'u1' }),
    ev('item.delta', { channel: 'text', text: 'Hel' }, { itemId: 'a1' }),
    ev('item.delta', { channel: 'text', text: 'lo' }, { itemId: 'a1' }),
  ];
  const streamed = applyEvents(emptyModel(), events).model;
  assert.deepEqual([streamed.order, streamed.items.a1.kind, streamed.items.a1.deltas.text], [['u1', 'a1'], 'agent-message', 'Hello']);
  const done = applyEvents(streamed, [ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'Hello there' } }, { itemId: 'a1' })]).model;
  assert.deepEqual([done.items.a1.deltas.text, done.items.a1.content.text, done.order], ['', 'Hello there', ['u1', 'a1']], 'the completed snapshot replaces the streamed pieces');
  assert.deepEqual(applyEvents(done, events).model, done, 'events heard again change nothing');
  const bare = applyEvents(emptyModel(), [ev('session.state', { state: 'idle' })]).model;
  assert.deepEqual([bare.path, bare.error, bare.session.reason], [null, null, null], 'nothing is invented');
});

test('Codex running the normal tier after fast was asked for is told gently once per live notice; a replay is no news, and /status says fast is off', () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream({ provider: 'codex', transport: 'codex-app-server' });
  const routing = (reason, fast) => ({ declared: { model: 'gpt-6.2-sol', effort: 'high', fast: true }, effective: { model: 'gpt-6.2-sol', effort: 'high', fast }, observed: { model: null, effort: null, fast: null }, reason });
  const started = applyEvents(emptyModel(), [ev('routing.updated', routing(null, true))]).model;
  assert.equal(started.speedNotice, null, 'a fast session that runs fast says nothing');
  const fell = applyEvents(started, [ev('routing.updated', routing('fast_unsupported', false))]).model;
  assert.deepEqual([fell.speedNotice.sequence, fell.speedNotice.reason, fell.speedNotice.fast, fell.routingNotice, fell.model], [2, 'fast_unsupported', false, null, 'gpt-6.2-sol'], 'the live notice is kept by its sequence, and the model stays');
  assert.deepEqual(applyEvents(fell, [ev('routing.updated', routing(null, false))]).model.speedNotice, fell.speedNotice, 'a later plain update neither repeats nor clears it');
  const replayed = applyEvents(emptyModel(), [ev('routing.updated', routing('fast_unsupported', false), { replay: true })]).model;
  assert.equal(replayed.speedNotice, null, 'a replayed fallback is not told again');
  const ultra = (fast) => ({ ...routing('fast_unsupported', fast), declared: { model: 'gpt-6.2-sol', effort: 'high', fast: 'ultrafast' } });
  assert.deepEqual([true, false].map(fast => applyEvents(emptyModel(), [ev('routing.updated', ultra(fast))]).model.speedNotice.fast), [true, false],
    'the notice keeps the tier main runs instead: fast, or normal');

  const { NativeToast, fastFallbackText } = load('features/native-session/NativeToast.tsx');
  assert.deepEqual([false, true].map(fastFallbackText), ['当前模型或账号不支持快速模式，已自动按普通模式运行', '当前模型或账号不支持极速模式，已自动按快速模式运行'],
    'ultrafast that runs fast says so; fast or ultrafast that runs normal says normal');
  const toast = renderToStaticMarkup(React.createElement(NativeToast, { text: fastFallbackText(false) }));
  assert.match(toast, /role="status"/); assert.doesNotMatch(toast, /false|true|fast_unsupported/);
  const { codexPanel } = load('features/native-session/panel-codex.ts');
  assert.deepEqual(codexPanel(statusLocal({ session: { ...statusLocal().session, fast: false } }), NOW).groups[1].rows[2], { label: '快速模式', value: '关' }, '/status shows the fast main says is in effect');
});

test('a gap stops the fold and asks for a snapshot; another session or connection epoch is dropped and asked about once', () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const model = applyEvents(emptyModel(), [ev('session.state', { state: 'idle' })]).model;
  const gap = applyEvents(model, [ev('turn.started'), ev('session.state', { state: 'waiting' }, { sequence: 9 }), ev('session.state', { state: 'running' }, { sequence: 10 })]);
  assert.deepEqual([gap.resync, gap.model.lastSequence, gap.model.session.state], [true, 2, 'idle'], 'the events after the gap wait for the snapshot');
  for (const base of [{ connectionEpoch: 'ep2' }, { runtimeSessionId: 'rs2' }]) {
    const other = stream(base), delta = () => other('item.delta', { channel: 'text', text: 'x' }, { itemId: 'z' });
    const first = applyEvents(model, [delta()]), again = applyEvents(first.model, [delta()]);
    assert.deepEqual([first.resync, again.resync, first.model.items], [true, false, model.items], JSON.stringify(base));
  }
  const strict = applyEvents(emptyModel(), [ev('session.state', { state: 'idle' }, { sequence: 40 }), ev('session.state', { state: 'running' }, { sequence: 44 })], false);
  assert.deepEqual([strict.resync, strict.model.session.state], [false, 'running'], 'a snapshot’s own events may be compacted');
});

test('requests wait for the owner until they are resolved, an ended session has none, and receipts follow the runtime', () => {
  const { applyEvents, emptyModel, canSend, isOver } = load('features/native-session/native-model.ts'), ev = stream();
  const model = applyEvents(emptyModel(), [
    ev('session.state', { state: 'waiting', reason: null }),
    ev('request.opened', { requestId: 'r1', kind: 'command', blocking: true, title: 'Run npm test', preview: 'npm test', actions: [], providerData: {} }),
    ev('request.opened', { requestId: 'r1', kind: 'command', title: 'again' }),
    ev('request.opened', { requestId: 'r2', kind: 'question', title: 'Which?', questions: [{ id: 'q1', question: 'Which?', options: [{ label: 'A' }] }] }),
    ev('input.receipt', { clientMessageId: 'c9', status: 'queued' }),
    ev('input.receipt', { clientMessageId: 'c9', status: 'consumed' }),
  ]).model;
  assert.deepEqual(model.requests.map(request => [request.id, request.kind, request.title, request.questions.length]), [['r1', 'command', 'Run npm test', 0], ['r2', 'question', 'Which?', 1]]);
  assert.equal(model.receipts.c9, 'consumed');
  const resolved = applyEvents(model, [ev('request.resolved', { requestId: 'r1', resolution: 'allowed', reason: null })]).model;
  assert.deepEqual(resolved.requests.map(request => request.id), ['r2']);
  const over = applyEvents(resolved, [ev('session.state', { state: 'stopped', reason: 'user' })]).model;
  assert.deepEqual([over.requests, canSend(model), canSend(over), isOver(over)], [[], true, false, true]);
});

test('a reasoning summary, a diff and a plan are no part of the model, and a turn ends with its own status', () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const model = applyEvents(emptyModel(), [
    ev('turn.started', { origin: 'user', clientMessageId: 'c1' }),
    ev('item.delta', { channel: 'reasoning-summary', text: 'first ', index: 0 }, { itemId: 'th' }),
    ev('turn.diff', { diff: '+one' }), ev('turn.diff', { diff: '+one\n+two' }),
    ev('plan.updated', { explanation: 'x', steps: [{ step: 'A', status: 'pending' }] }), ev('plan.updated', { explanation: null, steps: [{ step: 'A', status: 'completed' }, { step: 'B', status: null }] }),
    ev('path.changed', { previous: 'api', selected: 'subscription', reason: 'credits_exhausted' }),
    ev('error', { code: 'rate', message: 'Too many requests', retryable: true, willRetry: true, stage: 'turn' }),
  ]).model;
  assert.deepEqual([model.items.th, model.order], [undefined, []], 'a thinking summary is kept nowhere: the conversation does not show it');
  assert.deepEqual(['diff', 'plan'].filter(key => key in model), [], 'the round’s diff and plan are the agent’s work, which the conversation does not show');
  assert.deepEqual([model.path.selected, model.path.reason, model.error.willRetry, model.turn.running], ['subscription', 'credits_exhausted', true, true]);
  const ended = applyEvents(model, [ev('turn.completed', { status: 'interrupted', error: null })]).model;
  assert.deepEqual([ended.turn, ended.error], [{ running: false, status: 'interrupted', error: null, end: { reason: null, message: null, durationMs: null, costUsdMicros: null, costEstimated: null, tokens: null } }, model.error]);
  const next = applyEvents(ended, [ev('turn.started', {})]).model;
  assert.equal(next.error, null, 'a new turn clears the last error');
});

test('a stream a newer message replaced is discarded whole: the half answer already heard goes, a late piece is dropped, and no entry is drawn for it', () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), { nativeEntries } = load('features/native-session/native-entries.ts'), ev = stream();
  const heard = applyEvents(emptyModel(), [ev('item.delta', { channel: 'text', text: 'half an ans', index: 0 }, { itemId: 'old:0' }), ev('item.delta', { channel: 'text', text: 'The whole', index: 0 }, { itemId: 'new:0' })]).model;
  assert.deepEqual(nativeEntries(heard).map(entry => entry.text), ['half an ans', 'The whole']);
  const dropped = applyEvents(heard, [ev('item.upsert', { kind: 'agent-message', status: 'interrupted', content: { text: '', discarded: true } }, { itemId: 'old:0' }), ev('item.delta', { channel: 'text', text: 'late', index: 0 }, { itemId: 'old:0' })]).model;
  assert.deepEqual(nativeEntries(dropped).map(entry => entry.text), ['The whole'], 'the discarded item is hidden and its late piece does not bring it back');
  assert.equal(dropped.items['old:0'].deltas.text, '');
});

// ---- the words ----------------------------------------------------------------------------------------------------------------------
test('words: receipts, routes, money and quota windows say what is known and "未知" for what is not', () => {
  const words = load('features/native-session/native-words.ts'), item = (kind, content = {}, extra = {}) => ({ id: 'i', kind, status: null, content, turnId: null, at: null, deltas: { text: '', output: '', plan: '' }, ...extra });
  assert.deepEqual(['queued', 'delivered', 'consumed', 'rejected', 'unknown', 'mystery', null].map(words.receiptWord), ['已排队', '已送达', '已被读取', '未送达', '送达状态未知', null, null]);
  assert.deepEqual([null, undefined, 0, 5, 1_234_567].map(words.money), ['未知', '未知', '$0.00', '<$0.01', '$1.23'], 'unknown is not zero, and zero is not unknown');
  assert.deepEqual(['credits_exhausted', 'rate_limited', 'account_limit', 'native_cli_required', 'no_key', 'something_new', 'a.b-c', null, '输入框里有未发送的文字', 'process exited'].map(words.reasonWords),
    ['API 额度已用完', 'API 被限流', 'API 用量已达上限', '未找到原生 Claude Code，无法通过 API 运行', '还没有保存 API 密钥', null, null, null, '输入框里有未发送的文字', 'process exited'],
    'a code we know is said in words, a code nobody mapped is not shown, and a sentence main wrote for the owner is shown as it is');
  assert.deepEqual(words.windowWords({ usedPercent: 40, windowDurationMins: 300, resetsAtMs: null }), { span: '5 小时', used: '40%', resets: '未知' });
  assert.deepEqual([words.windowWords(null), words.windowWords({ usedPercent: null, windowDurationMins: 10080, resetsAtMs: null }).used], [null, '未知']);
  assert.deepEqual(['in_progress', 'completed', 'failed', 'declined', null].map(status => words.itemState(item('command', {}, { status }))), ['running', 'done', 'failed', null, null]);
  assert.deepEqual([words.messageText(item('agent-message', { text: 'final' }, { deltas: { text: 'streamed', output: '', plan: '' } })), words.messageText(item('agent-message', { text: 'final' }))], ['streamed', 'final']);
  assert.deepEqual(words.commandOf(item('command', { command: ['npm', 'test'], exitCode: 1, durationMs: 1500, output: 'old' }, { deltas: { text: '', output: 'live', plan: '' } })),
    { command: 'npm test', phrase: null, cwd: null, exitCode: 1, durationMs: 1500, output: 'live' });
  assert.deepEqual(words.changedPaths(item('file-change', { path: 'a.ts', diff: '+x' })), ['a.ts']);
  assert.deepEqual(words.changedPaths(item('file-change', { changes: [{ path: 'a.ts', diff: '+x' }, { kind: 'add' }] })), ['a.ts', '']);
});

// ---- the store ----------------------------------------------------------------------------------------------------------------------
async function withBridge(bridge, run) {
  const store = load('features/native-session/native-store.ts'), saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { agentrix: { nativeSession: bridge } }) });
  try { await run(store); } finally { store.disposeNativeStore(); if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; }
}
// The hooks read the store without a browser: a server render takes the current snapshot.
const read = (use) => { let found; renderToStaticMarkup(React.createElement(() => { found = use(); return null; })); return found; };
const entriesOf = store => read(store.useNativeEntries);

test('the window subscribes first and asks for a snapshot after; events that arrive meanwhile are folded on top of it and a repeat drops', async () => {
  const ev = stream(), history = [ev('session.state', { state: 'idle' }), ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'hi', clientMessageId: 'c1' } }, { itemId: 'u1', replay: true })];
  const live = ev('item.delta', { channel: 'text', text: 'Hello' }, { itemId: 'a1' }), asked = [];
  let emit = null, release; const gate = new Promise(resolve => { release = resolve; });
  const bridge = { onEvent: listener => { emit = listener; return () => { emit = null; }; }, snapshot: async id => { asked.push(id); await gate; return { ok: true, value: { runtimeSessionId: 'rs1', lastSequence: 2, events: history } }; } };
  await withBridge(bridge, async store => {
    store.ensureNativeSession('t1');
    assert.ok(emit, 'events are subscribed before the snapshot is asked for'); assert.deepEqual(asked, ['t1']);
    emit(live); emit(history[1]);
    release(); await settle();
    const entry = entriesOf(store).get('t1');
    assert.deepEqual([entry.model.order, entry.model.items.a1.deltas.text, entry.model.lastSequence, asked], [['u1', 'a1'], 'Hello', 3, ['t1']]);
    assert.equal(store.nativeShown(entry), true);
  });
});

test('a gap in the sequence asks for one new snapshot, which covers the missing events', async () => {
  const ev = stream(), first = [ev('session.state', { state: 'idle' })], lost = ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'hi' } }, { itemId: 'u1' });
  const next = ev('item.delta', { channel: 'text', text: 'ok' }, { itemId: 'a1' });
  let emit = null, calls = 0;
  const bridge = { onEvent: listener => { emit = listener; return () => {}; }, snapshot: async () => ({ ok: true, value: ++calls === 1 ? { runtimeSessionId: 'rs1', lastSequence: 1, events: first } : { runtimeSessionId: 'rs1', lastSequence: 3, events: [...first, lost, next] } }) };
  await withBridge(bridge, async store => {
    store.ensureNativeSession('t1'); await settle();
    emit(next); await settle();
    assert.equal(calls, 1, 'the snapshot is asked for after a short pause, not at once');
    await sleep(400);
    assert.equal(calls, 2);
    assert.deepEqual([entriesOf(store).get('t1').model.order, entriesOf(store).get('t1').model.lastSequence], [['u1', 'a1'], 3]);
  });
});

test('a finished session’s view can be closed until another starts', async () => {
  const ev = stream(), second = stream({ runtimeSessionId: 'rs2' });
  const ended = [ev('session.state', { state: 'stopped', reason: 'user' })], next = [second('session.state', { state: 'idle' })];
  let emit = null, answer = { t1: ended };
  const bridge = { onEvent: listener => { emit = listener; return () => {}; }, snapshot: async id => ({ ok: true, value: { runtimeSessionId: answer[id][0].runtimeSessionId, lastSequence: answer[id].at(-1).sequence, events: answer[id] } }) };
  await withBridge(bridge, async store => {
    store.ensureNativeSession('t1'); await settle();
    assert.equal(store.nativeShown(entriesOf(store).get('t1')), true);
    store.dismissNative('t1');
    assert.equal(store.nativeShown(entriesOf(store).get('t1')), false, 'the owner closed the finished view');
    answer = { t1: next }; emit(next[0]); await sleep(400);
    assert.equal(store.nativeShown(entriesOf(store).get('t1')), true, 'a session that starts there shows again');
  });
});

test('the view follows main: a session that ended and main no longer holds goes, one still starting stays, and a new one shows', async () => {
  const ev = stream(), next = stream({ runtimeSessionId: 'rs2' }), other = stream({ terminalId: 't2', runtimeSessionId: 'rs3' });
  let emit = null;
  const answer = { t1: [ev('session.state', { state: 'failed', reason: 'process exited' })], t2: [other('session.state', { state: 'starting' })] };
  const bridge = { onEvent: listener => { emit = listener; return () => {}; },
    snapshot: async id => ({ ok: true, value: { runtimeSessionId: answer[id][0].runtimeSessionId, lastSequence: answer[id].at(-1).sequence, events: answer[id] } }) };
  const shown = id => store => store.nativeShown(entriesOf(store).get(id));
  await withBridge(bridge, async store => {
    store.ensureNativeSession('t1', 'rs1'); store.ensureNativeSession('t2', null); await settle();
    assert.equal(shown('t1')(store), true, 'an ended session main still holds keeps its view');
    assert.equal(shown('t2')(store), true, 'a session still starting is not named by main yet, and stays');
    store.ensureNativeSession('t1', null);
    assert.equal(shown('t1')(store), false, 'main holds none (a restart that failed): the conversation with its message box comes back');
    emit(other('session.state', { state: 'failed', reason: 'cannot connect' }));
    assert.equal(shown('t2')(store), false, 'an end that comes after main’s word follows it too');
    answer.t1 = [next('session.state', { state: 'idle' })]; store.refreshNativeSession('t1'); await settle();
    store.ensureNativeSession('t1', 'rs2');
    assert.equal(shown('t1')(store), true, 'a session that starts there shows');
  });
});

test('a start that failed for good, its failed state never heard, ends on main’s word after its error; an empty snapshot or an earlier word never ends a start', async () => {
  const ev = stream(), next = stream({ runtimeSessionId: 'rs2' });
  let emit = null, answer = { ok: true, value: { runtimeSessionId: 'rs1', lastSequence: 1, events: [ev('session.state', { state: 'starting' })] } };
  const bridge = { onEvent: listener => { emit = listener; return () => {}; }, snapshot: async () => answer };
  const shown = store => store.nativeShown(entriesOf(store).get('t1'));
  await withBridge(bridge, async store => {
    store.ensureNativeSession('t1', null); await settle();
    emit(ev('error', { code: 'rpc_timeout', message: 'slow', willRetry: true })); store.ensureNativeSession('t1', null);
    answer = { ok: true, value: null }; store.refreshNativeSession('t1'); await settle();
    assert.deepEqual([shown(store), entriesOf(store).get('t1').model.session.state], [true, 'starting'], 'an error main tries again and an empty snapshot end nothing');
    store.ensureNativeSession('t1', null);
    emit(ev('error', { code: 'history_unavailable', message: '暂时无法读取历史消息，可以继续对话。', willRetry: false }));
    assert.equal(shown(store), true, 'main’s word from before the error may be from before it named the session');
    store.ensureNativeSession('t1', 'rs1');
    assert.equal(shown(store), true, 'main still holds it: the start goes on');
    store.ensureNativeSession('t1', null);
    assert.equal(shown(store), false, 'main let it go after the error: the start ends and the way to start again comes back');
    answer = { ok: true, value: { runtimeSessionId: 'rs2', lastSequence: 1, events: [next('session.state', { state: 'starting' })] } };
    store.refreshNativeSession('t1'); await settle(); store.ensureNativeSession('t1', null);
    assert.equal(shown(store), true, 'a new start there shows');
  });
});

test('a replayed event never counts as news for the usage panel; a live one does, and a plain message does not', async () => {
  const ev = stream(), bridge = { onEvent: listener => { bridge.emit = listener; return () => {}; }, snapshot: async () => ({ ok: true, value: null }) };
  await withBridge(bridge, async store => {
    store.ensureNativeSession('t1'); await settle();
    const revision = () => read(store.useUsageRevision);
    bridge.emit(ev('usage.updated', { input: 1 }, { replay: true })); bridge.emit(ev('limits.updated', {}, { replay: true }));
    assert.equal(revision(), 0);
    bridge.emit(ev('usage.updated', { input: 2 })); assert.equal(revision(), 1);
    bridge.emit(ev('item.delta', { channel: 'text', text: 'x' }, { itemId: 'a' })); assert.equal(revision(), 1);
    bridge.emit(ev('turn.completed', { status: 'completed', error: null })); assert.equal(revision(), 2);
  });
});

test('a project’s usage change reaches only that project’s revision; a malformed one and a bridge without the call change nothing', async () => {
  const bridge = { onEvent: () => () => {}, snapshot: async () => ({ ok: true, value: null }), onUsageChanged: listener => { bridge.changed = listener; return () => { bridge.stopped = true; }; } };
  await withBridge(bridge, async store => {
    store.ensureNativeSession('t1'); await settle();
    const revisions = () => [read(() => store.useUsageRevision('a')), read(() => store.useUsageRevision('b')), read(() => store.useUsageRevision())];
    assert.deepEqual(revisions(), [0, 0, 0]);
    bridge.changed({ projectId: 'a' }); assert.deepEqual(revisions(), [1, 0, 0], 'project a read again, b and the window-wide revision did not');
    bridge.changed({}); bridge.changed(null); bridge.changed({ projectId: 7 }); assert.deepEqual(revisions(), [1, 0, 0]);
    store.usageChanged(); assert.deepEqual(revisions(), [2, 1, 1], 'a window-wide change still reaches every project');
  });
  assert.equal(bridge.stopped, true, 'disposing the store stops listening');
  await withBridge({ onEvent: () => () => {}, snapshot: async () => ({ ok: true, value: null }) }, async store => {
    store.ensureNativeSession('t1'); await settle();
    assert.equal(read(() => store.useUsageRevision('a')), 0, 'an older main never says it');
  });
});

test('codes a session start may give read as words, and a step the provider gives no kind of its own never shows its type', () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const { reasonWords, refusalWords } = load('features/native-session/native-words.ts'), { nativeEntries } = load('features/native-session/native-entries.ts');
  for (const code of ['capabilities_mismatch', 'handshake_failed', 'agy_session_in_use', 'ssh_worker_outdated', 'ENOENT']) assert.match(reasonWords(code) ?? '', /[一-鿿]/, code);
  assert.deepEqual(['agy_session_in_use', 'brand_new_code', 'busy'].map(error => refusalWords({ ok: false, error })), ['这段对话正在其他终端运行，请先在那边关闭再试。', '未能识别的问题', 'busy']);
  assert.deepEqual([{ ok: false, error: 'session_closed' }, { ok: true, value: { status: 'rejected', reason: 'session_closed' } }].map(refusalWords),
    ['会话已关闭', '会话已关闭'], 'a message to a stopped session says why it was not taken');
  const steps = ['enteredReviewMode', 'someNewItem'].map(providerType => ev('item.upsert', { kind: 'other', status: 'completed', content: { providerType } }, { itemId: providerType }));
  steps.push(ev('item.upsert', { kind: 'command', status: 'completed', content: { command: 'ls', exitCode: 0 } }, { itemId: 'ok' }));
  assert.deepEqual(nativeEntries(applyEvents(emptyModel(), steps).model).map(entry => [entry.tool.target, entry.tool.detail]), [['开始审查', ''], ['内置工具', ''], ['ls', '']], 'a clean exit says nothing');
});

test('the words of the route codes main gives for a path: the settings choices and the key and API refusals', () => {
  const { reasonWords } = load('features/native-session/native-words.ts');
  assert.deepEqual(['set_terminal', 'set_api', 'key_forbidden', 'api_unreachable', 'key_check_failed', 'cli_too_old', 'api_unavailable', 'no_key'].map(code => reasonWords(code)),
    ['按设置使用终端', '按设置只用 API', 'API 密钥没有调用权限。', '无法连接 Anthropic API。', '无法完成 API 连接检查。', 'Claude Code 版本过低，请升级到 2.1.317 或更高', 'Claude API 路径当前不可用。', '还没有保存 API 密钥']);
});

// ---- the view -----------------------------------------------------------------------------------------------------------------------
const richSession = ev => [
  ev('session.state', { state: 'running', reason: null }),
  ev('turn.started', { origin: 'user', clientMessageId: 'c1' }),
  ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'fix the test', clientMessageId: 'c1' } }, { itemId: 'u1' }),
  ev('input.receipt', { clientMessageId: 'c1', status: 'consumed' }),
  ev('item.upsert', { kind: 'reasoning-summary', status: 'completed', content: { text: 'Looking at the failing assertion' } }, { itemId: 'th1' }),
  ev('item.upsert', { kind: 'reasoning-summary', status: 'completed', content: {} }, { itemId: 'th2' }),
  ev('item.upsert', { kind: 'command', status: 'in_progress', content: { command: 'npm test', cwd: '/work' } }, { itemId: 'k1' }),
  ev('item.delta', { channel: 'output', text: 'FAIL a.test.js' }, { itemId: 'k1' }),
  ev('item.upsert', { kind: 'file-change', status: 'completed', content: { changes: [{ path: 'src/a.ts', kind: 'update', diff: '-old\n+new' }] } }, { itemId: 'f1' }),
  ev('item.delta', { channel: 'text', text: 'Done: ' }, { itemId: 'm1' }), ev('item.delta', { channel: 'text', text: 'it passes now.' }, { itemId: 'm1' }),
  ev('plan.updated', { explanation: null, steps: [{ step: 'Run tests', status: 'completed' }, { step: 'Fix', status: 'pending' }] }),
  ev('turn.diff', { diff: '+added line\n-removed line' }),
  ev('request.opened', { requestId: 'r1', kind: 'command', blocking: true, title: 'Run rm -rf build', preview: 'rm -rf build', actions: [], providerData: {} }),
];

// The draft handoff hook is tested on its own below; the views get this stand-in of it.
const handoffStub = () => ({ locked: false, incoming: null, offers: [], taken: 0, offer(draft) { this.offers.push(draft); }, take() { const draft = this.incoming; this.incoming = null; this.taken++; return draft; } });

async function viewHtml(build, base = {}) {
  const ev = stream(base), events = build(ev);
  let html = '';
  await withBridge({ onEvent: () => () => {}, snapshot: async () => ({ ok: true, value: { runtimeSessionId: events[0].runtimeSessionId, lastSequence: events.length, events } }) }, async store => {
    store.ensureNativeSession('t1'); await settle();
    html = renderToStaticMarkup(React.createElement(load('features/native-session/NativeSessionView.tsx').NativeSessionView, { terminalId: 't1', projectId: 'p1', handoff: handoffStub(), onError() {}, onOpenLink() {} }));
  });
  return html;
}

// The room's note main adds after the owner's message to the lead (electron/app/room-host.cjs claimNote) is for the lead: a record that kept it
// (a resumed Claude transcript) shows the owner's words alone, and words of the owner's own that only look alike stay.
test('the room’s note to the lead never shows in the owner’s own bubble', () => {
  const { nativeEntries, ownerWords } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const note = ['你不在场时的对话', '你 对 后端：查一下接口', '后端 对 你：已修好', '另有 2 条，请查项目记录。'].join('\n');
  const model = applyEvents(emptyModel(), [
    ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: `继续\n\n${note}`, clientMessageId: 'c1' } }, { itemId: 'u1' }),
    ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: note, clientMessageId: 'c2', images: ['data:image/png;base64,AAAA'] } }, { itemId: 'u2' }),
  ]).model;
  assert.deepEqual(nativeEntries(model).map(entry => [entry.text, entry.images ?? null]), [['继续', null], ['', ['data:image/png;base64,AAAA']]]);
  const alike = '我写的\n\n你不在场时的对话\n这一行不是记录';
  assert.equal(ownerWords(alike), alike, 'a line that is not the note’s stays');
});

// The same record keeps what main told the lead of a new team or mode with the owner's next message (routing/mode-notes.cjs).
test('a team or mode note to the lead shows neither in the owner’s bubble nor in the ↑ history', () => {
  const { nativeEntries, ownerWords, sentTexts } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const { modeNote, routingChangeNote } = require('../electron/features/routing/mode-notes.cjs');
  const roles = [{ id: 'frontend', name: '前端', enabled: true, definition: { description: 'Build the UI.', access: { mode: 'scoped' } } }], room = '你不在场时的对话\n你 对 后端：查一下接口';
  const team = routingChangeNote(roles), rules = routingChangeNote(roles, { rules: true, guidePath: 'C:/guide.md', ownerWords: true });
  const notes = [team, rules, routingChangeNote([]), modeNote(true, 'C:/guide.md', false, true, roles, true), modeNote(false), `${modeNote(false)}\n\n${team}`, `${rules}\n\n${room}`];
  const said = notes.map((_, n) => `删除旧对话 ${n}\n\n第二段`);
  const { model } = applyEvents(emptyModel(), notes.map((note, n) => ev('item.upsert', { kind: 'user-message', status: 'completed',
    content: { text: `${said[n]}\n\n${note}`, clientMessageId: `c${n}` } }, { itemId: `u${n}` })));
  const entries = nativeEntries(model);
  assert.deepEqual(entries.map(entry => entry.text), said);
  assert.deepEqual(sentTexts(entries, []).toSorted(), said);
  for (const own of ["看这句：\n\nAgentrix: the owner changed this team's roles. 这是什么意思？", `${team}\n\n这段是什么？`]) assert.equal(ownerWords(own), own, 'the owner’s own words about a note stay');
  // Codex keeps the note as a part of its own, and its replay joins the parts with one line break.
  const { itemPayload } = require('../electron/features/codex-app-server/events.cjs');
  const replayed = (...parts) => itemPayload({ type: 'userMessage', id: 'u1', content: parts.map(text => ({ type: 'text', text })) }, true).content.text;
  assert.deepEqual([team, room, `${team}\n\n${room}`].map(note => ownerWords(replayed('修一下', note))), ['修一下', '修一下', '修一下'], 'a reopened Codex conversation');
});

test('events become the reading view’s entries: your message and pictures, the reply, steps with their output and state, no plan or diff, and nothing made up', () => {
  const { nativeEntries } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const model = applyEvents(emptyModel(), [
    ...richSession(ev),
    ev('item.upsert', { kind: 'tool', status: 'completed', content: { name: 'Read', input: '{"file_path":"/a/b.ts"}', output: 'file text' } }, { itemId: 't1' }),
    ev('item.upsert', { kind: 'tool', status: 'failed', content: { tool: 'search', server: 'docs', arguments: { q: 1 }, output: 'nope' } }, { itemId: 't2' }),
    ev('item.upsert', { kind: 'command', status: 'completed', content: { command: 'npm test', exitCode: 1, durationMs: 1500, output: 'boom' } }, { itemId: 'k2' }),
    ev('item.upsert', { kind: 'file-change', status: 'completed', content: { name: 'Edit', input: '{"file_path":"src/b.ts"}' } }, { itemId: 'f2' }),
  ]).model;
  const entries = nativeEntries(model, [{ id: 'c1', text: '', images: ['data:image/png;base64,AAAA'], at: 0 }]);
  assert.deepEqual(entries.map(entry => [entry.role, entry.id]), [['user', 'u1'], ['tool', 'k1'], ['tool', 'f1'], ['assistant', 'm1'], ['tool', 't1'], ['tool', 't2'], ['tool', 'k2'], ['tool', 'f2']],
    'a thinking summary, the plan and the round’s diff are not part of the reading view’s conversation');
  const by = id => entries.find(entry => entry.id === id);
  assert.deepEqual([by('u1').text, by('u1').images], ['fix the test', ['data:image/png;base64,AAAA']]);
  assert.equal(by('m1').text, 'Done: it passes now.');
  assert.deepEqual([by('k1').tool.kind, by('k1').tool.target, by('k1').tool.done, by('k1').tool.failed, by('k1').tool.output], ['command', 'npm test', false, false, 'FAIL a.test.js'], 'a running command shows its output so far');
  assert.deepEqual([by('f1').tool.kind, by('f1').tool.target, by('f1').tool.written, by('f1').tool.done, by('f1').tool.output], ['edit', 'src/a.ts', ['src/a.ts'], true, ''],
    'a change keeps its files, not its diff');
  assert.deepEqual([by('t1').tool.kind, by('t1').tool.target, by('t1').tool.output], ['read', '/a/b.ts', 'file text'], 'a tool shows its result, never its input as JSON');
  assert.deepEqual([by('t2').tool.kind, by('t2').tool.target, by('t2').tool.failed, by('t2').tool.done], ['mcp', 'docs · search', true, true]);
  assert.deepEqual([by('k2').tool.failed, by('k2').tool.detail], [true, '未正常结束（代码 1） · 用时 1.5 秒'], 'a failed exit code fails the step; a folder nobody gave is not written');
  assert.deepEqual([by('f2').tool.target, by('f2').tool.written], ['src/b.ts', ['src/b.ts']], 'Claude names its edited file only in the input');
  const bare = nativeEntries(applyEvents(emptyModel(), [ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'hi' } }, { itemId: 'a1', occurredAtMs: null, receivedAtMs: 5 }), ev('item.upsert', { kind: 'agent-message', status: 'completed', content: {} }, { itemId: 'a2' })]).model);
  assert.deepEqual(bare.map(entry => [entry.id, entry.at]), [['a1', 5]], 'an empty message is no entry');
  const stopped = nativeEntries(applyEvents(emptyModel(), [ev('item.upsert', { kind: 'command', status: 'in_progress', content: { command: 'sleep 9' } }, { itemId: 'k' }), ev('session.state', { state: 'stopped', reason: 'user' })]).model);
  assert.deepEqual([stopped[0].tool.done, stopped[0].tool.failed], [true, true], 'a step of a finished session does not run for ever, and is not drawn as done');
});

test('D6 an unknown command result is settled without a failed count, while a real interruption remains failed', () => {
  const { nativeEntries } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts');
  for (const status of ['unknown', 'interrupted']) {
    const ev = stream(), model = applyEvents(emptyModel(), [
      ev('item.upsert', { kind: 'command', status, content: { command: 'echo result', exitCode: null } }, { itemId: 'command' }),
      ev('turn.completed', { status: status === 'unknown' ? 'completed' : 'interrupted', error: null }),
      ev('session.state', { state: 'idle' }),
    ]).model;
    const step = nativeEntries(model)[0].tool;
    assert.equal(step.done, true); assert.equal(step.failed, status === 'interrupted');
    assert.equal(step.detail.includes('已中断'), status === 'interrupted');
  }
});

test('tool steps read the structured fields first: the output, path, command and phrase, and a change’s files; JSON and pictures are never shown, and TodoWrite is no file change', () => {
  const { nativeEntries } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const upsert = (itemId, kind, content, status = 'completed') => ev('item.upsert', { kind, status, content }, { itemId });
  const big = '{"file_path":"' + 'x'.repeat(70000);
  const model = applyEvents(emptyModel(), [
    upsert('r', 'tool', { name: 'Read', path: '/a/b.ts', input: big, output: 'one\ntwo' }),
    upsert('g', 'tool', { name: 'Agent', input: '{"description":"find the bug","subagent_type":"x"}', output: [{ type: 'text', text: 'found it' }, { type: 'image', source: { data: 'QUJD' } }] }),
    upsert('m', 'tool', { name: 'lookup', server: 'docs', arguments: { q: 1 }, result: { content: [{ type: 'text', text: 'three hits' }], structuredContent: { hits: 3 } } }),
    upsert('i', 'tool', { name: 'Screenshot', output: '[Image result]' }),
    upsert('t', 'tool', { name: 'TodoWrite', input: '{"todos":[]}', output: 'Todos have been modified' }),
    upsert('w', 'file-change', { name: 'Write', path: 'src/big.ts', input: big, changes: [{ path: 'src/big.ts', kind: 'write', diff: 'line 1\nline 2' }], output: 'File created' }),
    upsert('e', 'file-change', { name: 'Edit', path: 'src/a.ts', changes: [{ path: 'src/a.ts', kind: 'edit', diff: 'old\n->\nnew' }] }),
    upsert('b', 'command', { name: 'Bash', command: 'npm test', phrase: '运行测试', input: big, output: 'ok' }),
  ]).model;
  const entries = nativeEntries(model), by = id => entries.find(entry => entry.id === id).tool;
  assert.deepEqual([by('r').kind, by('r').target, by('r').output], ['read', '/a/b.ts', 'one\ntwo'], 'the path is its own field, not read out of a cut-off JSON input');
  assert.deepEqual([by('g').kind, by('g').target, by('g').output], ['agent', 'find the bug', 'found it'], 'blocks give their text; a picture block gives nothing');
  assert.deepEqual([by('m').target, by('m').output], ['docs · lookup', 'three hits']);
  assert.equal(by('i').output, '[Image result]');
  for (const id of ['r', 'g', 'm', 'i', 't', 'w', 'e', 'b']) assert.doesNotMatch(by(id).output ?? '', /[{]["\s]|base64|QUJD/, `${id} shows no JSON or picture data`);
  assert.deepEqual([by('t').kind, by('t').written, by('t').output], ['other', undefined, 'Todos have been modified'], 'TodoWrite is a tool, not a change to a file');
  assert.deepEqual([by('w').kind, by('w').target, by('w').written, by('w').output], ['edit', 'src/big.ts', ['src/big.ts'], 'File created'], 'a large Write keeps its path and what the tool said');
  assert.deepEqual([by('e').target, by('e').output], ['src/a.ts', '']);
  assert.deepEqual([by('b').target, by('b').phrase, by('b').output], ['npm test', '运行测试', 'ok']);
});

test('a step with no result once its turn is over is interrupted, never running and never done: on an idle session, a stopped one, or by its own status', () => {
  const { nativeEntries, runningStep } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const steps = [
    ev('session.state', { state: 'running' }),
    ev('turn.started', { origin: 'user', clientMessageId: 'c' }),
    ev('item.upsert', { kind: 'command', status: 'in_progress', content: { command: 'sleep 9' } }, { itemId: 'k' }),
    ev('item.upsert', { kind: 'tool', status: 'completed', content: { name: 'Read', path: '/a' } }, { itemId: 'r' }),
    ev('item.upsert', { kind: 'tool', status: 'interrupted', content: { name: 'Glob' } }, { itemId: 'q' }),
  ];
  const marks = model => Object.fromEntries(nativeEntries(model).map(entry => [entry.id, [entry.tool.done, entry.tool.failed, entry.tool.detail]]));
  const running = applyEvents(emptyModel(), steps).model;
  assert.deepEqual(marks(running), { k: [false, false, ''], r: [true, false, ''], q: [true, true, '已中断'] }, 'while the turn runs a step runs; a step the provider interrupted is a cross');
  assert.equal(runningStep(nativeEntries(running)).target, 'sleep 9');
  const idleButTurn = applyEvents(running, [ev('session.state', { state: 'idle' })]).model;
  assert.deepEqual([idleButTurn.session.state, marks(idleButTurn).k[0]], ['idle', false], 'an idle state while a turn still runs does not end its steps');
  const idle = applyEvents(idleButTurn, [ev('turn.completed', { status: 'interrupted', error: null })]).model;
  const stopped = applyEvents(idle, [ev('session.state', { state: 'stopped', reason: 'user' })]).model;
  for (const [name, over] of [['idle', idle], ['stopped', stopped]]) {
    assert.deepEqual(marks(over), { k: [true, true, '已中断'], r: [true, false, ''], q: [true, true, '已中断'] }, name);
    assert.equal(runningStep(nativeEntries(over)), null, 'nothing is shown running once the turn is over');
  }
});

test('a drawn picture, the owner’s pictures and the note for omitted ones become entries of the reading view, and every item shows the time its record gives', () => {
  const { nativeEntries } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const model = applyEvents(emptyModel(), [
    ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'look', clientMessageId: 'u1', images: ['data:image/png;base64,AAAA'] } }, { itemId: 'u1', occurredAtMs: 111 }),
    ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'and this one', clientMessageId: 'u2', images: [], imagesOmitted: true } }, { itemId: 'u2', occurredAtMs: 222 }),
    ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: '', clientMessageId: 'u3', images: [], imagesOmitted: true } }, { itemId: 'u3', occurredAtMs: null, receivedAtMs: 333 }),
    ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '', generated: { path: '/p/generated_images/a.png', prompt: 'a red fox' }, images: ['data:image/jpeg;base64,BBBB'] } }, { itemId: 'g1', occurredAtMs: 444 }),
    ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '', generated: { path: '/p/generated_images/b.png', prompt: 'no thumbnail' }, images: [] } }, { itemId: 'g2' }),
  ]).model;
  const entries = nativeEntries(model, [{ id: 'u2', text: 'and this one', images: ['data:image/png;base64,CCCC'], at: 0 }]), by = id => entries.find(entry => entry.id === id);
  assert.deepEqual(entries.map(entry => [entry.id, entry.at]), [['u1', 111], ['u2', 222], ['u3', 333], ['g1', 444]], 'the record’s own time, the time heard when it gave none; a drawing with no picture to show is no entry');
  assert.deepEqual([by('u1').images, by('u1').imagesOmitted], [['data:image/png;base64,AAAA'], undefined]);
  assert.deepEqual([by('u2').images, by('u2').imagesOmitted], [['data:image/png;base64,CCCC'], undefined], 'the pictures this window still holds are shown, and then nothing was omitted');
  assert.deepEqual([by('u3').text, by('u3').images, by('u3').imagesOmitted], ['', undefined, true], 'omitted pictures leave the note, even with no words');
  assert.deepEqual([by('g1').role, by('g1').generated, by('g1').images], ['assistant', { path: '/p/generated_images/a.png', prompt: 'a red fox' }, ['data:image/jpeg;base64,BBBB']]);
  const replayed = applyEvents(emptyModel(), [ev('item.delta', { channel: 'text', text: 'Hel' }, { itemId: 'a', occurredAtMs: null, receivedAtMs: 900 }), ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'Hello' } }, { itemId: 'a', occurredAtMs: 500 })]).model;
  assert.equal(replayed.items.a.at, 500, 'a replayed record’s own time replaces the time it was first heard');
});

test('a message main sent the agent on its own (internal) is no bubble, no pending card and no line of the ↑↓ history; the answer to it stays', () => {
  const { nativeEntries, nativePending, sentTexts } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const user = (id, text, content = {}) => ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text, clientMessageId: id, ...content } }, { itemId: id });
  const model = applyEvents(emptyModel(), [user('c1', '改按钮'), user('w1', '角色已交回，请查看', { internal: true }), user('w2', 'CI 跑完了', { internal: true }),
    ev('input.receipt', { clientMessageId: 'w2', status: 'queued' }), ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '已看过' } }, { itemId: 'a1' })]).model;
  const entries = nativeEntries(model), pending = nativePending(model, []);
  assert.deepEqual(entries.map(entry => [entry.role, entry.text, !!entry.internal]), [['user', '改按钮', false], ['user', '角色已交回，请查看', true], ['assistant', '已看过', false]],
    'the wake-up stays an entry marked internal, as in a terminal conversation; the queued one is not in it yet');
  const { blocks, conversationTurns } = load('features/reading/useVisibleTail.ts');
  const drawn = list => conversationTurns(blocks(list, true), 0, true).map(turn => turn.kind === 'user' ? turn.entry.text : turn.blocks.map(block => block.entry.text));
  assert.deepEqual(drawn(entries), ['改按钮', ['已看过']], 'no bubble for it');
  assert.deepEqual(pending.prompts, [], 'a queued wake-up is no card of the owner’s');
  assert.deepEqual(sentTexts(entries, pending.prompts), ['改按钮']);
});

test('a wake-up after the round ended begins a round of its own: its answer is its own turn and the result quotes and resends nothing', () => {
  const { nativeEntries, shellRound } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const { latestResult, turnOpen } = load('features/reading/result-round.ts'), { blocks, conversationTurns } = load('features/reading/useVisibleTail.ts');
  const user = (id, text, content = {}) => ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text, clientMessageId: id, ...content } }, { itemId: id });
  const reply = (id, text) => ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text } }, { itemId: id });
  const model = applyEvents(emptyModel(), [user('c1', '发布了吗'), reply('a1', '还没发布'), user('w1', '[Agentrix] Role run r1 has ended.', { internal: true })]).model;
  assert.equal(turnOpen(nativeEntries(model)), false, 'the working line after it starts a turn of its own');
  const entries = nativeEntries(applyEvents(model, [reply('a2', '通知说的都处理过了')]).model);
  const turns = conversationTurns(blocks(entries, true), 0, true);
  assert.deepEqual(turns.map(turn => turn.kind === 'user' ? turn.entry.text : turn.blocks.map(block => block.entry.text)), ['发布了吗', ['还没发布'], ['通知说的都处理过了']]);
  const result = latestResult(entries, { idle: true, interrupted: false });
  assert.deepEqual([result.anchor, result.asks, result.request, shellRound(entries)], ['a2', [], '', false]);
});

test('Codex: a command reads its phrase from main, and its plan and diff are no entries', () => {
  const { nativeEntries } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream({ provider: 'codex', transport: 'codex-app-server' });
  const first = applyEvents(emptyModel(), [
    ev('turn.started', { origin: 'user', clientMessageId: 'c1' }),
    ev('item.upsert', { kind: 'command', status: 'completed', content: { command: ['npm', 'test'], phrase: '运行测试', exitCode: 0 } }, { itemId: 'k' }),
    ev('plan.updated', { explanation: null, steps: [{ step: 'A', status: 'completed' }] }), ev('turn.diff', { diff: '+x' }), ev('session.state', { state: 'idle' }),
  ]).model;
  assert.deepEqual(nativeEntries(first).map(entry => entry.id), ['k']);
  assert.equal(nativeEntries(first)[0].tool.phrase, '运行测试');
});

test('what the owner sent and the conversation does not show is pending: sending, queued, or refused and lost; an echoed one is a message, and unknown delivery is never offered again', () => {
  const { nativeEntries, nativePending } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const user = (id, text, content = {}) => ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text, clientMessageId: id, ...content } }, { itemId: id });
  const receipt = (id, status) => ev('input.receipt', { clientMessageId: id, status });
  const model = applyEvents(emptyModel(), [
    user('c2', 'refused while switching', { unsent: true, images: ['data:image/png;base64,BBBB'] }), user('c3', 'held in the queue'), receipt('c3', 'queued'), user('c4', 'delivered'), receipt('c4', 'consumed'),
    receipt('c6', 'rejected'), receipt('c7', 'unknown'), receipt('c8', 'delivered'),
  ]).model;
  const sent = [{ id: 'c4', text: 'delivered', at: 4 }, { id: 'c5', text: 'in flight', at: 5 }, { id: 'c6', text: 'turned away', at: 6 }, { id: 'c7', text: 'who knows', at: 7 }, { id: 'c8', text: 'read, not echoed', at: 8 }];
  assert.deepEqual(nativeEntries(model).map(entry => entry.id), ['c4'], 'only an ordinary message is in the conversation');
  const { prompts, queued, lost } = nativePending(model, sent);
  const sending = Object.fromEntries(prompts.map(prompt => [prompt.id, prompt.sending]));
  assert.deepEqual(sending, { c2: false, c3: false, c5: true, c6: false, c7: true, c8: false }, 'no receipt or an unknown one reads as sending: it is neither lost nor offered again');
  assert.deepEqual([[...queued], [...lost].sort()], [['c3'], ['c2', 'c6']]);
  assert.deepEqual(prompts.find(prompt => prompt.id === 'c2').images, ['data:image/png;base64,BBBB']);
  assert.deepEqual(nativePending(model, sent, new Set(['c2', 'c5'])).prompts.map(prompt => prompt.id).sort(), ['c3', 'c6', 'c7', 'c8']);
  assert.equal(nativePending(model, sent, new Set(['c2'])).lost.has('c2'), false, 'a dismissed card is gone with its mark');
});

test('the view is the reading view’s: its markup is the feed’s, the working line and the stop are the reading view’s, and nothing is native-only but the requests', async () => {
  const html = await viewHtml(richSession);
  assert.match(html, /<div class="reading-view" data-agent="claude" data-native-session="rs1">/);
  assert.match(html, /class="reading-step is-user/); assert.match(html, /<p class="is-folded">fix the test<\/p>/); assert.match(html, /class="reading-step is-agent is-claude/);
  assert.match(html, /<div class="md">Done: it passes now\.<\/div>/);
  assert.doesNotMatch(html, /reading-tools|运行 1 条命令|编辑 1 个文件|调用 1 个工具/, 'the conversation shows no step, plan or diff: the line under it says what it does');
  const running = await viewHtml(ev => [ev('session.state', { state: 'running' }), ev('item.upsert', { kind: 'command', status: 'in_progress', content: { command: 'npm test' } }, { itemId: 'k1' }), ev('item.delta', { channel: 'output', text: 'FAIL a.test.js' }, { itemId: 'k1' })]);
  assert.doesNotMatch(running, /<code title="npm test">|reading-tool-output|FAIL a\.test\.js/, 'a running step is no row and prints nothing here');
  assert.match(running, /正在运行 npm test/, 'only the working line');
  assert.match(html, /reading-status is-working is-claude/); assert.match(html, /正在运行 npm test/); assert.match(html, /Esc 中断/);
  assert.match(html, /title="中断（Esc）"/, 'the stop button is the reading view’s, in the composer'); assert.doesNotMatch(html, /<textarea[^>]*disabled/, 'and the message box stays usable');
  assert.match(html, /<div class="native-tail">/); assert.match(html, /Run rm -rf build/); assert.match(html, />允许本次</); assert.match(html, />拒绝</);
  assert.doesNotMatch(html, /native-head|native-state|native-runtime|native-stop|native-receipt|native-step|Claude · API|已被读取|会话已就绪|→/, 'no header, no receipt words, no native-only decoration');
  assert.doesNotMatch(html, /思考摘要|Looking at the failing/, 'a thinking summary is not drawn');
  assert.doesNotMatch(html, /Codex/);
});

test('the native view shows no step: no row, no reason, no output; a "!" card the owner ran stays', async () => {
  const html = await viewHtml(ev => [ev('session.state', { state: 'running' }),
    ev('item.upsert', { kind: 'command', status: 'completed', content: { command: 'npm run build', exitCode: 2, output: 'error TS1: first problem\nmore lines\nand more' } }, { itemId: 'k1' }),
    ev('item.upsert', { kind: 'tool', status: 'completed', content: { name: 'Read', input: '{"file_path":"/a/b.ts"}', output: 'FILE_TEXT_BODY' } }, { itemId: 't1' }),
    ev('item.upsert', { kind: 'command', status: 'completed', content: { command: 'ls -la', exitCode: 0, output: 'BANG_LISTING' } }, { itemId: 'shell:c1' }),
    ev('item.upsert', { kind: 'command', status: 'in_progress', content: { command: 'sleep 9' } }, { itemId: 'k3' })]); // a running step keeps the last group open
  assert.doesNotMatch(html, /FILE_TEXT_BODY|more lines|and more/, 'no output of a read or a command');
  assert.doesNotMatch(html, /npm run build|\/a\/b\.ts|error TS1|代码 2|<code title="sleep 9">/, 'no row, reason or exit code of the agent’s steps');
  assert.match(html, /正在运行 sleep 9/, 'what it does now is the working line');
  assert.equal((html.match(/class="reading-tools[ "]/g) || []).length, 1, 'one card, the owner’s own "!" command');
  assert.match(html, /<span>运行 1 条命令<\/span>/);
});

test('a finished session says why and offers a new conversation; a Codex session is the reading view’s Codex; an idle one has no stop and no line of its own before there is a reply', async () => {
  const ended = await viewHtml(ev => [ev('session.state', { state: 'failed', reason: 'native_cli_required' })]);
  assert.match(ended, /未找到原生 Claude Code，无法通过 API 运行/); assert.match(ended, /开始新的对话/); assert.match(ended, /<textarea[^>]*disabled/); assert.doesNotMatch(ended, /中断（Esc）/);
  const round = (ev, completed) => [ev('session.state', { state: 'idle', reason: null }), ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'hi', clientMessageId: 'c1' } }, { itemId: 'u1' }),
    ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'hello' } }, { itemId: 'a1' }), ev('turn.completed', completed)];
  const codex = await viewHtml(ev => round(ev, { status: 'completed', error: null }), { provider: 'codex', transport: 'codex-app-server' });
  assert.match(codex, /data-agent="codex"/); assert.match(codex, /<b class="reading-step-label">Codex<\/b>/); assert.match(codex, /class="result-status is-done"/, 'a finished round has the reading view’s result row'); assert.doesNotMatch(codex, /中断（Esc）/);
  assert.doesNotMatch(codex, /<textarea[^>]*disabled/); assert.doesNotMatch(codex, /本轮已完成|空闲|Codex · 原生/);
  const failed = await viewHtml(ev => round(ev, { status: 'failed', error: 'max_turns reached' }));
  assert.match(failed, /result-status is-failed/); assert.match(failed, /失败/, 'a turn that failed is not 已完成, whatever else the result says');
  const empty = await viewHtml(ev => [ev('session.state', { state: 'idle', reason: null })]);
  assert.doesNotMatch(empty, /会话已就绪|result-status|reading-step/, 'nothing yet: no line of its own');
});

test('Antigravity has its own reading identity, approval, usage and panels', () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts');
  const { NativeSession } = load('features/native-session/NativeSessionView.tsx');
  const render = build => {
    const events = build(stream({ provider: 'agy', transport: 'agy-acp' }));
    const { model } = applyEvents(emptyModel(), events);
    return renderToStaticMarkup(React.createElement(NativeSession, {
      terminalId: 't1', projectId: 'p1', entry: { model }, handoff: handoffStub(), onError() {}, onOpenLink() {},
    }));
  };
  const html = render(ev => [
    ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'hi' } }, { itemId: 'u1' }),
    ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'hello' } }, { itemId: 'a1' }),
    ev('usage.updated', { contextTokens: 400, contextWindow: 2000 }),
    ev('turn.completed', { status: 'completed', tokens: { input: 21, cachedInput: 10, cacheWrite: 4, output: 8 } }),
    ev('session.state', { state: 'idle' }),
  ]);
  assert.match(html, /data-agent="agy"/);
  assert.match(html, /agent-brand-agy/);
  assert.match(html, /reading-step-label">Antigravity/);
  assert.match(html, /^<div class="reading-view" data-agent="agy" data-native-session="[^"]+"><div class="reading-scroll-area">/, 'the conversation starts at the top, as in Codex');
  assert.doesNotMatch(html, /native-model|native-context|select-trigger|上下文/, 'no model, effort or context bar of its own: those are in the Agent panel');
  assert.doesNotMatch(html, /输入 35|输出 8/, 'the finished round’s header is its end time alone');
  const { composerAction } = load('features/native-session/native-composer.ts');
  for (const command of ['/usage', '/status', '/context']) assert.deepEqual(composerAction(command, 'agy'), { kind: 'panel', command: command.slice(1) });
  for (const command of ['/cost', '/permissions']) assert.equal(composerAction(command, 'agy'), null);
  assert.deepEqual(composerAction('/fast on', 'agy'), { kind: 'unsupported', reason: '此 CLI 不支持快速模式。' }, 'its adapter has no fast tier: told, never sent');
  assert.equal(readPanel('agy', statusLocal()).title, 'Antigravity 状态');
  assert.equal(readPanel('agy', contextLocal).title, '上下文用量');
  const approval = render(ev => [
    ev('session.state', { state: 'waiting' }),
    ev('request.opened', { requestId: 'r1', kind: 'tool', title: 'agy 工具审批', preview: 'write_file' }),
  ]);
  assert.match(approval, /agy 工具审批/);
  assert.match(approval, /允许本次/);
  for (const [code, message] of [
    ['agy_cli_required', /未找到 Google Antigravity CLI/],
    ['agy_cli_outdated', /版本过低/],
    ['agy_auth_required', /请先登录 Google Antigravity CLI/],
  ]) assert.match(render(ev => [ev('session.state', { state: 'failed', reason: code })]), message);
});

// The drafts a terminal keeps outlive its views (draft-handoff.ts): closing it lets them go, so no test finds another's.
function closeTerminal() {
  const { workspaceShown } = require('../src/shared/workspace-gone.ts'), here = [{ id: 'p1', terminals: [{ id: 't1' }] }];
  workspaceShown(here); workspaceShown([]); workspaceShown(here);
}
// The unsent drafts as the owner reads them: the words, and whom each was for with what goes along; and 取回 on one of them.
const unsentOf = view => elements(view.tree()).filter(node => node.type === 'li').map(({ props: { children: [words, about] } }) => [words?.props?.children ?? '', about.props.children]);
// What each unsent draft says of who refused it, in its own entry.
const whyOf = view => elements(view.tree()).filter(node => node.type === 'li').map(item => elements(item).find(node => node.props.className === 'reading-notice-why')?.props.children ?? null);
const takeBack = (view, at = 0) => { elements(view.tree()).filter(node => node.type === 'button' && node.props.children === '取回')[at].props.onClick(); view.tree(); };
// The session component with real hooks, the heavy neighbours stood in. `show` replaces the model's events; `change` is the terminal's SwitchState.
// base: the session's numbers, and what a test puts in place of a neighbour (the drafts' store, the handoff, the voice controller, main's room).
function sessionView(events, bridge, base = {}) {
  const model = require('../src/features/native-session/native-model.ts'), ev = stream(base), dismissed = [], refreshed = [], handoff = handoffStub(), toBottom = [];
  // The panes whose live room items a new conversation forgot, each with how many refreshes of the card came before it.
  const forgotten = [];
  let change = null, voice = null;
  const handoffOf = base.handoff ?? (() => handoff);
  const VoiceButton = () => null, NativePanel = function NativePanel() {}, NativeToast = function NativeToast() {}, NativeCutOff = function NativeCutOff() {};
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { agentrix: { nativeSession: bridge, room: base.room } }) });
  window.addEventListener('agentrix:new-conversation', event => forgotten.push([event.detail.projectId, event.detail.terminalId, refreshed.length]));
  const build = list => ({ model: model.applyEvents(model.emptyModel(), list).model, dismissed: null, handoff: null });
  const parts = { turnOpen: load('features/reading/result-round.ts').turnOpen,
    AgentMark() {}, PendingPromptEntries() {}, QuoteChip() {}, quoteExcerpt: load('features/reading/message-quote.ts').quoteExcerpt, withQuote: load('features/reading/message-quote.ts').withQuote, ResultActions() {}, ResultChecks() {}, ResultLead() {}, ResultStatus() {}, TimelineStep() {}, UserImages() {}, WorkingLine() {}, pastedPicture: load('features/reading/image-input.ts').pastedPicture, latestResult: load('features/reading/result-round.ts').latestResult, useStickToBottom: () => ({ stuck: true, unseen: 0, toBottom: () => toBottom.push(true), ready: true }) };
  // The follow state: at the end unless the test scrolled up; each jump to the end is recorded with how it moves (true: as the view's default).
  parts.useStickToBottom = () => ({ stuck: !base.scrolledUp, unseen: 0, toBottom: (behavior = true) => toBottom.push(behavior), ready: true });
  // The message box's helpers are the reading view's real ones, run on the same hooks as the view (the harness is made just below).
  const readingFile = file => harness.load(`src/features/reading/${file}`);
  Object.defineProperties(parts, {
    missedWords: { get: () => load('features/reading/PendingPromptEntries.tsx').missedWords },
    splitQuote: { value: load('features/reading/message-quote.ts').splitQuote }, ownWords: { value: load('features/reading/message-quote.ts').ownWords },
    isCommandDraft: { get: () => readingFile('useCommandPalette.ts').isCommandDraft },
    useComposerHistory: { get: () => readingFile('useComposerHistory.ts').useComposerHistory }, useCommandPalette: { get: () => readingFile('useCommandPalette.ts').useCommandPalette },
    useMentions: { get: () => readingFile('useMentions.ts').useMentions }, MentionPalette: { get: () => harness.load('src/features/reading/MentionPalette.tsx').MentionPalette },
    commandList: { get: () => readingFile('CommandList.tsx').commandList }, composerAria: { get: () => readingFile('CommandList.tsx').composerAria },
  });
  // The marks of the members a message goes to are stood in; the room's sending is the real one, and the room's live source draws its bubble.
  Object.assign(parts, { MentionTargets: function MentionTargets() {}, ...require('../src/features/reading/room-mentions.ts') });
  Object.defineProperties(parts, { blocks: { get: () => readingFile('useVisibleTail.ts').blocks }, useVisibleTail: { get: () => readingFile('useVisibleTail.ts').useVisibleTail } });
  // The lead's speaker as the feed names it (role and model mark); its rule is the feed's own and tests/speaker-names.test.cjs reads it.
  const feed = { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, RoleStepLabel() {},
    latestModel: entries => [...entries].reverse().find(entry => entry.model)?.model ?? null,
    useLeadSpeaker: (projectId, agent, model) => ({ name: '总指挥', detail: model, mark: { agent, model } }) };
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', {
    './routing-command.ts': routingCommand,
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill, currentLanguage: () => 'zh' }, './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[fit.index] },
    './action-text': { actionText: tool => `${tool.kind}:${tool.target}` }, './ConversationFeed': feed, './feed-parts': parts,
    // The @ list draws each member's mark.
    './Timeline': { AgentMark() {} },
    './native-entries.ts': base.entries ?? load('features/native-session/native-entries.ts'),
    './NewConversationAsk': {}, './native-pictures.ts': load('features/native-session/native-pictures.ts'), './native-bridge.ts': load('features/native-session/native-bridge.ts'), './mention-tokens': load('features/reading/mention-tokens.ts'), './NativeRequestCard': { NativeRequestCard() {} }, './TaskLine': { TaskLine() {} }, './NativePanel': { NativePanel }, './NativeToast': { NativeToast, fastFallbackText: () => '快速模式不可用' },'./panel-read.ts': load('features/native-session/panel-read.ts'), './native-billing-link.ts': load('features/native-session/native-billing-link.ts'), './native-session.css': {},
    './native-store.ts': { dismissNative: id => dismissed.push(id), refreshNativeSession: id => refreshed.push(id), nativeItem: (terminal, id) => entry.model.items[id], nativeShown: () => true, useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined, resolveSwitch: terminal => terminal },
    ...(base.handoffs && { './draft-handoff.ts': base.handoffs }), './NativeCutOff': { NativeCutOff }, './native-composer.ts': load('features/native-session/native-composer.ts'),
    './native-notices.ts': load('features/native-session/native-notices.ts'),
    // The hook of the Claude commands runs on the same hooks as the view (the harness is made just below).
    './useComposerActions.ts': { get useComposerActions() { return harness.load('src/features/native-session/useComposerActions.ts').useComposerActions; } },
    './voice-input': base.voice ?? { dictateInto: (id, insert, options) => { const binding = { id, insert, options }; voice = binding; return () => { if (voice === binding) voice = null; }; }, voiceBoxChanged: () => {} },
    './VoiceButton': { VoiceButton }, './VoiceUndoBar': { VoiceUndoBar: () => null },
    './SwitchNotice': { asksChoice: state => (state?.phase === 'awaiting-choice' || state?.phase === 'waiting-background') && !!state.requestId, SwitchLine() {}, SwitchQuestion() {},
      asksMode: state => !!state?.requestId, ModeQuestion() {} }, './native-words': words(),
  });
  let entry = build(events(ev));
  const tree = () => harness.render('NativeSession', { terminalId: base.terminalId ?? 't1', projectId: base.projectId ?? 'p1', entry, autoFocus: base.autoFocus ?? false,
    switchState: change, handoff: handoffOf(), ...base.waits, onError() {}, onOpenLink() {} }).result;
  const find = predicate => elements(tree()).find(predicate), box = () => find(node => node.type === 'textarea');
  return {
    ev, find, box, tree, dismissed, refreshed, forgotten, handoff, parts, toBottom, NativeCutOff, show(list) { entry = build(list); }, switching(state) { change = state; },
    // Folds more events on the model, as the store does: what they leave unchanged keeps its identity.
    fold(list) { entry = { ...entry, model: model.applyEvents(entry.model, list).model }; },
    // The result window the view shows (props: state, onClose, onRefresh) and the note after a setting was changed.
    panel: () => find(node => node.type === NativePanel)?.props, toasts: () => elements(tree()).filter(node => node.type === NativeToast).map(node => node.props.text),
    voice: () => { tree(); return voice; }, voiceButton: () => find(node => node.type === VoiceButton)?.props,
    prompts: () => {
      const shown = (find(node => node.type === feed.ConversationFeed).props.inserts ?? []).map(insert => insert.node).filter(node => node?.type === parts.PendingPromptEntries);
      return shown.length ? { ...shown[0].props, prompts: shown.flatMap(node => node.props.prompts) } : { prompts: [] };
    }, decorations: () => find(node => node.props?.value?.frame).props.value, feed: () => find(node => node.type === feed.ConversationFeed).props,
    type: value => box().props.onChange({ target: { value } }),
    press: (init = {}) => { const prevented = []; box().props.onKeyDown({ key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false }, preventDefault: () => prevented.push(true), stopPropagation() {}, ...init }); return prevented.length; },
    leave: () => harness.dispose(),
    done() { harness.dispose(); closeTerminal(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; },
  };
}
const idle = ev => [ev('session.state', { state: 'idle', reason: null })];
const stopButton = view => view.find(node => node.type === 'button' && node.props['aria-label'] === '中断（Esc）');

// The window has no clock that redraws views: the provider's limit notice ends at the recovery time it gave, by the view's own timer.
test('a limit notice goes when the provider said the limit recovers, woken once by the view itself, and no timer without a recovery time', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: NOW });
  const timeout = globalThis.setTimeout, armed = [];
  globalThis.setTimeout = (run, delay, ...rest) => { armed.push(delay); return timeout(run, delay, ...rest); };
  const limited = resetsAtMs => ev => [...idle(ev), ev('limits.updated', { scopeId: 's', notice: { code: 'rate_limited', message: '已达到使用上限。', resetsAtMs } })];
  const notice = view => view.find(node => node.type === 'p' && node.props.className === 'reading-status native-limit' && /使用上限/.test(node.props.children[1]));
  const view = sessionView(limited(NOW + 30_000), {}), plain = sessionView(limited(null), {});
  try {
    assert.match(notice(view).props.children[1], /^已达到使用上限。 · 约 .+ 恢复$/);
    assert.ok(armed.includes(30_000), 'the view asks to be woken when the limit recovers');
    t.mock.timers.tick(30_000);
    assert.equal(notice(view), undefined, 'recovered: the notice is gone without another event');
    armed.length = 0;
    assert.ok(notice(plain), 'no recovery time: the notice stays');
    t.mock.timers.tick(3_600_000); plain.tree();
    assert.equal(armed.includes(3_600_000) || armed.some(delay => delay > 60_000), false, 'and nothing waits for a time nobody gave');
  } finally { globalThis.setTimeout = timeout; plain.done(); view.done(); }
});

// A card hidden behind an expanded project (paused) draws nothing again and keeps no clock; what comes is drawn the moment it shows.
test('a hidden card keeps the conversation it drew, its working line’s clock and its wake-up wait, and shown again it draws what came at once', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const timeout = globalThis.setTimeout, armed = [];
  globalThis.setTimeout = (run, delay, ...rest) => { armed.push(delay); return timeout(run, delay, ...rest); };
  const running = ev => [ev('session.state', { state: 'running', reason: null }), ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'hi' } }, { itemId: 'u1' }),
    ev('limits.updated', { scopeId: 's', notice: { code: 'rate_limited', message: '已达到使用上限。', resetsAtMs: NOW + 30_000 } })];
  const card = { paused: false }, view = sessionView(running, {}, { waits: card });
  const line = () => [...elements(view.decorations().status), ...elements(view.tree())].find(node => node?.type === view.parts.WorkingLine);
  try {
    view.tree(); card.paused = true; armed.length = 0;
    const hidden = view.decorations();
    assert.equal(line().props.paused, true, 'the working line’s clock waits');
    view.show([...running(view.ev), view.ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'hello' } }, { itemId: 'a1' })]);
    assert.deepEqual([view.decorations() === hidden, view.feed().entries.length, armed.includes(30_000)], [true, 1, false], 'nothing is made again, nothing is woken');
    card.paused = false;
    assert.deepEqual([view.feed().entries.map(entry => entry.text), line().props.paused, armed.includes(30_000)], [['hi', 'hello'], false, true], 'shown again, at once');
  } finally { globalThis.setTimeout = timeout; view.done(); }
});

test('a question that came while the card was shown rises in once: hidden and shown again, it is simply there, and a later one still rises in', () => {
  const card = { paused: false }, view = sessionView(idle, {}, { waits: card });
  const ask = id => view.ev('request.opened', { requestId: id, kind: 'command', blocking: true, title: 'Run ls', preview: 'ls', actions: [], providerData: {} });
  const entering = () => elements(view.tree()).filter(node => node.props?.className === 'native-request-slot').map(node => node.props['data-enter']);
  try {
    view.tree(); view.fold([ask('r1')]);
    assert.deepEqual(entering(), ['card']);
    card.paused = true; view.tree(); card.paused = false;
    assert.deepEqual(entering(), [undefined], 'shown again, its entrance does not play again');
    view.fold([ask('r2')]);
    assert.deepEqual(entering(), [undefined, 'card']);
  } finally { view.done(); }
});

// What a hidden card sends from (its pending messages, the ↑ history, the lead's word on its sends and main's copy of the drafts) is not worked through
// for each streamed piece: it waits for the card to show or a switch to begin, and then comes at once.
test('a hidden card works through no streamed piece of a long conversation, and catches up at once when a switch begins or it shows', t => {
  const real = load('features/native-session/native-entries.ts'), handoffs = require('../src/features/native-session/draft-handoff.ts'), calls = { pending: 0, sent: 0, heard: 0 };
  const entries = { ...real, nativePending: (...args) => { calls.pending++; return real.nativePending(...args); }, sentTexts: (...args) => { calls.sent++; return real.sentTexts(...args); } };
  const piece = ev => ev('item.delta', { channel: 'text', text: 'x' }, { itemId: 'live' });
  const long = ev => [ev('session.state', { state: 'running', reason: null }), piece(ev), ...Array.from({ length: 500 }, (_, index) =>
    ev('item.upsert', { kind: index % 2 ? 'agent-message' : 'user-message', status: 'completed', content: { text: `message ${index}` } }, { itemId: `m${index}` }))];
  const card = { paused: false }, view = sessionView(long, {}, { waits: card, entries, handoffs: { ...handoffs, hearLead: (...args) => { calls.heard++; return handoffs.hearLead(...args); } } });
  try {
    view.tree(); card.paused = true; view.tree();
    const offers = view.handoff.offers.length, started = performance.now();
    Object.assign(calls, { pending: 0, sent: 0, heard: 0 });
    for (let count = 0; count < 60; count++) { view.fold([piece(view.ev)]); view.tree(); }
    t.diagnostic(`60 pieces while hidden: ${(performance.now() - started).toFixed(1)} ms`);
    assert.deepEqual([calls.pending, calls.sent, calls.heard, view.handoff.offers.length - offers], [0, 0, 0, 0]);
    // Main gives back a message of another window it never took, while the card is hidden: a switch that begins hands it on before the card shows.
    view.fold([view.ev('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text: 'keep me', clientMessageId: 'c9', unsent: true } }, { itemId: 'c9' })]);
    view.handoff.locked = true; view.tree();
    assert.deepEqual(view.handoff.offers.at(-1).undelivered.map(message => message.text), ['keep me']);
    view.handoff.locked = false; card.paused = false;
    assert.deepEqual(view.prompts().prompts.map(prompt => prompt.text), ['keep me'], 'shown again, at once');
  } finally { view.done(); }
});

// The room's history (src/features/room): drawn once, first in the scroll and before the conversation, loaded apart.
test('the native view draws the room once at the top of its scroll, before its own conversation', () => {
  const view = sessionView(idle, {});
  try {
    const all = elements(view.tree()), scroll = all.find(node => node.props?.className === 'reading-scroll');
    const [first, second] = React.Children.toArray(scroll.props.children), rooms = all.filter(node => node.props?.scroller);
    assert.equal(rooms.length, 1, 'one room per pane');
    assert.equal(first.type, React.Suspense, 'loaded apart: the new session is never kept waiting');
    assert.equal(first.props.children, rooms[0]);
    assert.deepEqual([rooms[0].props.scroller, rooms[0].props.terminalId], [scroll.props.ref, 't1']);
    assert.ok(second.props.value.frame, 'the conversation, with its decorations, comes after it');
    assert.deepEqual([rooms[0].props.held, second.props.value.hasEarlier], [false, false], 'an idle session shown whole lets the room come');
    assert.equal(typeof rooms[0].props.autoLoad, 'boolean', 'the room pages by itself only as the view says');
    assert.equal(all.filter(node => node.props?.onInserts).length, 1, 'the room’s live items come from one source, loaded apart');
    assert.deepEqual(view.feed().inserts, [], 'the conversation takes them as its inserts');
  } finally { view.done(); }
});

function voiceBox(view, value = '', at = value.length, end = at) {
  const node = { value, selectionStart: at, selectionEnd: end, focus() { document.activeElement = node; }, setSelectionRange(start, finish) { node.selectionStart = start; node.selectionEnd = finish; } };
  view.box().props.ref.current = node; document.activeElement = node;
  view.type(value); return node;
}

for (const provider of ['claude', 'codex']) test(`${provider}: native dictation inserts at the caret and never sends, even when ended with Enter; pictures stay attached and go with the owner’s own Enter`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sends = [], view = sessionView(idle, { send: async (...args) => { sends.push(args); return { ok: true, value: {} }; } }, { provider });
  const reader = globalThis.FileReader;
  globalThis.FileReader = class { readAsDataURL(file) { Promise.resolve().then(() => { this.result = `data:${file.type};base64,${file.body}`; this.onload(); }); } };
  try {
    const node = voiceBox(view, 'before after', 7);
    assert.ok(view.voice(), 'native composer registers with the existing dictation controller');
    assert.deepEqual([view.voice().id, view.voiceButton().disabled], ['t1', false]);
    assert.equal(view.voice().insert.length, 1, 'the controller hands over the words only: there is no submit flag');
    view.box().props.onPaste({ clipboardData: { getData: () => '', items: [{ kind: 'file', type: 'image/png', getAsFile: () => ({ type: 'image/png', body: 'AAAA', size: 4 }) }] }, preventDefault() {} });
    await settle();
    view.voice().insert('spoken '); view.tree();
    assert.equal(view.box().props.value, 'before spoken after');
    assert.equal(node.selectionStart, 14);
    node.value = view.box().props.value; node.selectionStart = node.selectionEnd = node.value.length;
    view.voice().insert(' next'); view.tree();
    t.mock.timers.tick(5000); await settle();
    assert.deepEqual(sends, [], 'nothing is sent by dictation, however long it waits');
    assert.equal(view.box().props.value, 'before spoken after next');
    view.press(); await settle();
    assert.equal(sends.length, 1); assert.equal(sends[0][3], 'before spoken after next'); assert.deepEqual(sends[0][4], ['data:image/png;base64,AAAA']);
    view.voiceButton().onError('麦克风访问被拒绝，请在 Windows 设置中允许桌面应用使用麦克风。');
    assert.match(view.find(node => node.props.role === 'alert').props.children, /麦克风访问被拒绝/);
  } finally { globalThis.FileReader = reader; document.activeElement = null; view.done(); }
});

test('native dictation stays registered through a temporary input block and discards results from a replaced session', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sends = [], view = sessionView(idle, { send: async (...args) => { sends.push(args); return { ok: true, value: {} }; } });
  try {
    voiceBox(view);
    view.show([view.ev('session.state', { state: 'running' })]);
    assert.equal(view.voiceButton().disabled, false, 'work still takes owner input');
    const previous = view.voice(); previous.insert('held'); view.tree();
    view.handoff.locked = true; view.tree();
    assert.equal(view.voiceButton().disabled, false, 'a switch leaves the box to the owner'); assert.equal(view.voice().options.available(), true);
    view.handoff.locked = false; view.show([view.ev('session.state', { state: 'stopping' })]); view.tree();
    assert.equal(view.voiceButton().disabled, true); assert.equal(view.voice().options.available(), false);
    assert.equal(view.voice(), previous);
    view.show([view.ev('session.state', { state: 'running' })]); view.tree();
    assert.equal(view.voice(), previous);
    previous.insert('resumed'); view.tree(); t.mock.timers.tick(500); await settle();
    assert.equal(view.box().props.value, 'resumed'); assert.deepEqual(sends, []);
    const oldSession = view.voice(), other = stream({ runtimeSessionId: 'replacement' });
    view.show([other('session.state', { state: 'idle' })]); view.tree();
    oldSession.insert('OLD_SESSION'); view.tree();
    assert.doesNotMatch(view.box().props.value, /OLD_SESSION/);
    view.show([other('session.state', { state: 'closed' })]); view.tree();
    assert.equal(view.voiceButton().disabled, true); assert.equal(view.voice().options.available(), false);
    t.mock.timers.tick(500); await settle(); assert.deepEqual(sends, []);
  } finally { document.activeElement = null; view.done(); }
});

test('an autofocus native composer gets focus when a temporary input block is lifted, and a switch takes none away', () => {
  const stopping = ev => [ev('session.state', { state: 'stopping', reason: null })], view = sessionView(stopping, {}, { autoFocus: true });
  try {
    const box = voiceBox(view);
    document.activeElement = null;
    assert.equal(view.box().props.disabled, true);
    view.show(idle(view.ev));
    assert.equal(view.box().props.disabled, false);
    assert.equal(document.activeElement, box);
    document.activeElement = null;
    for (const locked of [true, false]) { view.handoff.locked = locked; assert.deepEqual([view.box().props.disabled, document.activeElement], [false, null]); }
  } finally { document.activeElement = null; view.done(); }
});

test('Enter sends the trimmed message at once and shows it as sending until the runtime echoes it; Shift+Enter, IME and an empty box send nothing', async () => {
  const sends = [], view = sessionView(idle, { send: async (...args) => { sends.push(args); return { ok: true, value: {} }; } });
  try {
    view.press(); view.type('   '); view.press(); view.type('hello'); view.press({ shiftKey: true }); view.press({ nativeEvent: { isComposing: true } });
    assert.deepEqual(sends, []);
    view.type('  hello  ');
    assert.equal(view.press(), 1, 'Enter is taken so it adds no line'); await settle();
    assert.equal(sends.length, 1); const [terminal, session, id, text] = sends[0];
    assert.deepEqual([terminal, session, typeof id, text], ['t1', 'rs1', 'string', 'hello']);
    assert.equal(view.box().props.value, '', 'the box emptied');
    assert.deepEqual(view.prompts().prompts.map(prompt => [prompt.text, prompt.sending]), [['hello', true]], 'until a receipt arrives it reads as being sent, as the reading view’s pending message');
    const echo = status => [...idle(view.ev), view.ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'hello', clientMessageId: id } }, { itemId: id }), view.ev('input.receipt', { clientMessageId: id, status })];
    view.show(echo('consumed'));
    assert.deepEqual(view.prompts().prompts, [], 'the echoed message is in the conversation, not also pending');
    assert.deepEqual(view.feed().entries.map(entry => [entry.role, entry.text]), [['user', 'hello']]);
    view.show(echo('queued'));
    assert.deepEqual([view.prompts().prompts.length, view.prompts().queued(view.prompts().prompts[0]), view.feed().entries.length], [1, true, 0], 'held in the runtime’s queue it waits, as a queued message does in the reading view');
    const [waiting] = view.feed().inserts, [prompt] = view.prompts().prompts;
    assert.deepEqual([waiting.key, waiting.at, waiting.keep], [`pending:${id}`, prompt.at, true], 'it is an insert of the feed, placed by when it was sent, never after what came later');
  } finally { view.done(); }
});

// A message the runtime held in its queue is delivered later, its record perhaps stamped then: the time it left this box decides its place, pending
// and once in the conversation, so a message sent at 17:33 never drops below a 17:34 @ to a role.
test('a message the runtime queued keeps the time it was sent from here, pending and once delivered; a message sent elsewhere keeps its record’s time', () => {
  const { nativeEntries, nativePending } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const user = status => [ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'later', clientMessageId: 'c1' } }, { itemId: 'c1', occurredAtMs: 5000 }),
    ev('input.receipt', { clientMessageId: 'c1', status })];
  const sent = [{ id: 'c1', text: 'later', at: 1000 }];
  assert.equal(nativePending(applyEvents(emptyModel(), user('queued')).model, sent).prompts[0].at, 1000, 'waiting, it stands where it was sent');
  const delivered = applyEvents(emptyModel(), user('consumed')).model;
  assert.deepEqual(nativeEntries(delivered, sent).map(entry => [entry.id, entry.at]), [['c1', 1000]], 'delivered, it stays there');
  assert.deepEqual(nativeEntries(delivered).map(entry => entry.at), [5000], 'one not sent from here keeps its record’s time');
  assert.equal(nativeEntries(delivered, [{ ...sent[0], at: 9000 }])[0].at, 5000, 'the earlier of the two');
});

test('a picture pasted or dropped joins the next message, and pictures alone can be sent; what the runtime would refuse is refused first, with the reason', async () => {
  const sends = [], view = sessionView(idle, { send: async (...args) => { sends.push(args); return { ok: true, value: {} }; } });
  const reader = globalThis.FileReader;
  globalThis.FileReader = class { readAsDataURL(file) { setImmediate(() => { this.result = `data:${file.type};base64,${file.body}`; this.onload(); }); } };
  const file = (type, body = 'AAAA', size = 4) => ({ type, body, size });
  const attached = () => elements(view.tree()).find(node => node.type === view.parts.UserImages)?.props.images;
  const sendButton = () => elements(view.tree()).find(node => node.type === 'button' && /reading-send/.test(node.props.className ?? ''));
  const paste = (items, text = '') => { const prevented = []; view.box().props.onPaste({ clipboardData: { getData: () => text, items }, preventDefault: () => prevented.push(true) }); return prevented.length; };
  const item = (picture, type = picture.type) => ({ kind: 'file', type, getAsFile: () => picture });
  const root = () => elements(view.tree()).find(node => node.props?.['data-native-session']).props;
  const drop = (files, types = ['Files']) => { const prevented = [], dataTransfer = { types, files }; root().onDrop({ dataTransfer, preventDefault: () => prevented.push(true) }); return prevented.length; };
  const error = () => elements(view.tree()).find(node => node.props?.role === 'alert')?.props.children;
  try {
    assert.equal(sendButton().props.disabled, true, 'nothing to send yet');
    assert.equal(paste([item(file('image/png'))], 'copied words'), 0, 'a paste with words is the box’s own');
    assert.equal(paste([{ kind: 'string', type: 'text/plain' }]), 0);
    assert.equal(paste([item(file('image/png', 'AAAA'))]), 1, 'a pasted picture is taken from the box');
    await settle(); view.tree();
    assert.deepEqual(attached(), ['data:image/png;base64,AAAA']);
    assert.equal(sendButton().props.disabled, false, 'a picture alone can be sent');
    paste([item(file('image/gif'))]); await settle();
    assert.deepEqual([attached().length, error()], [1, '只能附加 PNG、JPEG 或 WebP 图片。'], 'a format the runtime refuses is refused before it is attached');
    paste([item(file('image/webp', 'W', 6 * 1024 * 1024))]); await settle();
    assert.deepEqual([attached().length, error()], [1, '图片太大（超过 5 MB），请压缩后再附加。']);
    assert.equal(drop([file('image/jpeg', 'BBBB')]), 1, 'the drop is taken so the window does not open the file'); await settle(); view.tree();
    assert.deepEqual([attached(), error()], [['data:image/png;base64,AAAA', 'data:image/jpeg;base64,BBBB'], undefined], 'a drop adds to the pictures and clears the earlier error');
    assert.equal(drop([], ['text/plain']), 0, 'a drag that carries no file is left alone');
    drop([file('image/png', 'C'), file('image/png', 'D'), file('image/png', 'E')]); await settle(); view.tree();
    assert.deepEqual([attached().length, error()], [4, '最多附加 4 张图片，请先移除一张。'], 'four pictures at most');
    view.press(); await settle(); view.tree();
    assert.equal(sends.length, 1, 'Enter with only pictures sends them');
    assert.deepEqual([sends[0][3], sends[0][4].length], ['', 4], 'pictures alone need no words');
    assert.equal(attached(), undefined, 'the pictures left with the message');
    view.type('look at this'); paste([item(file('image/png', 'F'))]); await settle(); view.tree(); view.press(); await settle();
    assert.deepEqual([sends[1][3], sends[1][4]], ['look at this', ['data:image/png;base64,F']], 'words and a picture go together');
  } finally { globalThis.FileReader = reader; view.done(); }
});

test('while the box is shut a drop is taken and nothing is attached', async () => {
  const view = sessionView(ended => [...idle(ended), ended('session.state', { state: 'stopped', reason: 'user' })], {});
  try {
    const prevented = [];
    elements(view.tree()).find(node => node.props?.['data-native-session']).props.onDrop({ dataTransfer: { types: ['Files'], files: [{ type: 'image/png', size: 1 }] }, preventDefault: () => prevented.push(true) });
    await settle();
    assert.deepEqual([prevented.length, elements(view.tree()).some(node => node.type === view.parts.UserImages)], [1, false]);
  } finally { view.done(); }
});

test('a message the main process refuses waits whole among the unsent ones with the reason, and the box is left to what is typed meanwhile', async () => {
  const answers = [{ ok: false, error: 'no such session' }, { ok: false, error: 'busy' }], view = sessionView(idle, { send: async () => answers.shift() });
  const mine = [['please retry', '发给 总指挥']], alert = () => view.find(node => node.props?.role === 'alert')?.props.children;
  try {
    view.type('please retry'); view.press(); await settle();
    assert.deepEqual([view.box().props.value, unsentOf(view), whyOf(view), alert(), view.prompts().prompts], ['', mine, ['总指挥 未送达：no such session'], undefined, []],
      'nothing is shown as sent, and the reason is said once, on the draft');
    takeBack(view); view.press(); view.type('something else'); await settle();
    assert.deepEqual([view.box().props.value, unsentOf(view), whyOf(view), alert()], ['something else', mine, ['总指挥 未送达：busy'], undefined]);
  } finally { view.done(); }
});

test('a refusal that comes once its session is gone leaves the words among the terminal’s unsent ones', async () => {
  const answer = Promise.withResolvers(), old = sessionView(idle, { send: () => answer.promise });
  old.type('sent at the last moment'); old.press(); old.tree(); old.leave();
  const view = sessionView(idle, {}, { runtimeSessionId: 'rs2' });
  try {
    answer.resolve({ ok: false, error: 'closed' }); await turns();
    assert.deepEqual([view.box().props.value, unsentOf(view)], ['', [['sent at the last moment', '发给 总指挥']]]);
  } finally { view.done(); old.done(); }
});

test('a message sent while the switch freezes the input is shown as unsent, never as sent; sending it again is the owner’s click, and one refused again waits among the unsent ones', async () => {
  const sends = [], answers = [{ ok: true, value: {} }, { ok: false, error: 'frozen' }];
  const view = sessionView(idle, { send: async (...args) => { sends.push(args); return answers.shift(); } });
  try {
    view.type('while frozen'); view.press(); await settle();
    const id = sends[0][2];
    // Main took the call and refused the message: an unsent item with the same id, and no receipt of delivery.
    view.show([...idle(view.ev), view.ev('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text: 'while frozen', clientMessageId: id, unsent: true } }, { itemId: id })]);
    view.tree(); const mine = [['while frozen', '发给 总指挥']];
    assert.deepEqual([view.prompts().prompts, view.feed().entries, unsentOf(view)], [[], [], mine], 'in one place, and not as a message of the conversation');
    assert.deepEqual(view.handoff.offers.at(-1).undelivered.map(message => message.text), ['while frozen'], 'a switch carries it as unsent');
    takeBack(view); assert.equal(sends.length, 1); view.press(); await settle();
    assert.deepEqual([sends.length, sends[1][3], sends[1][2] === id], [2, 'while frozen', false], 'sent again as a new message, by the owner');
    assert.deepEqual([view.prompts().prompts, unsentOf(view)], [[], mine]);
  } finally { view.done(); }
});

test('a refused message this window has no send of is a card, drawn as not delivered; its click sends it again, and one refused again waits among the unsent ones', async () => {
  const sends = [], view = sessionView(idle, { send: async (...args) => { sends.push(args); return { ok: false, error: 'frozen' }; } });
  try {
    view.show([...idle(view.ev), view.ev('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text: 'from before', clientMessageId: 'm1', unsent: true } }, { itemId: 'm1' })]);
    const shown = view.prompts();
    assert.deepEqual([shown.prompts.map(prompt => prompt.text), shown.undelivered(shown.prompts[0]), shown.queued(shown.prompts[0]), unsentOf(view)], [['from before'], true, false, []]);
    assert.deepEqual(view.handoff.offers.at(-1).undelivered, [{ clientMessageId: 'm1', text: 'from before', images: undefined }]);
    shown.onResend(shown.prompts[0]); await settle();
    assert.deepEqual([sends.length, sends[0][3], sends[0][2] === 'm1'], [1, 'from before', false]);
    assert.deepEqual([view.prompts().prompts, unsentOf(view)], [[], [['from before', '发给 总指挥']]]);
  } finally { view.done(); }
});

test('引用 on a message that is only "> " lines quotes those lines', () => {
  const view = sessionView(idle, {});
  try {
    view.decorations().quote.pick('你', '> npm ERR! 404');
    assert.deepEqual(view.find(node => node.type === view.parts.QuoteChip)?.props.quote, { who: '你', excerpt: 'npm ERR! 404' });
  } finally { view.done(); }
});

test('a failed round asked with pictures alone can be sent again', () => {
  const { latestResult, resultActions } = load('features/reading/result-round.ts');
  const round = ask => [{ id: 'u1', role: 'user', at: 1, ...ask }, { id: 'a1', role: 'assistant', at: 2, text: 'half' }];
  const retry = ask => resultActions(latestResult(round(ask), { idle: true, interrupted: true }), { canSend: true })[0];
  assert.deepEqual(retry({ text: '', images: ['data:image/png;base64,AAAA'] }), { id: 'retry', disabled: false });
  assert.deepEqual(retry({ text: '' }), { id: 'retry', disabled: true }, 'nothing to send');
});

test('a quoted message waits above the box and goes before the words of the next message only, as in the reading view; a refused send keeps it with them', async () => {
  const sends = [], answers = [{ ok: false, error: 'busy' }, { ok: true, value: {} }];
  const view = sessionView(idle, { send: async (...args) => { sends.push(args); return answers.shift(); } });
  try {
    const quote = () => view.find(node => node.type === view.parts.QuoteChip)?.props.quote;
    assert.equal(view.decorations().quote.disabled, null);
    const words = ['the plan', 'is this'].join('\n'), sent = ['> **Claude Code**：', '> the plan', '> is this', '', 'ok'].join('\n');
    view.decorations().quote.pick('Claude Code', words); view.tree();
    assert.deepEqual(quote(), { who: 'Claude Code', excerpt: words });
    view.type('ok'); view.press(); await settle();
    assert.deepEqual([sends[0][3], quote(), unsentOf(view)], [sent, undefined, [['ok', '发给 总指挥 · 带引用']]]);
    takeBack(view); assert.equal(quote().who, 'Claude Code', 'it comes back with the words');
    view.press(); await settle();
    assert.equal(sends[1][3], sent); assert.equal(quote(), undefined, 'a quote goes with one message');
  } finally { view.done(); }
});

test('Stop is the composer’s button while it works, Esc does the same, neither is offered when idle; a finished session takes no message and can be closed', async () => {
  const interrupts = [], bridge = { interrupt: async (...args) => { interrupts.push(args); return { ok: true, value: {} }; }, send: async () => assert.fail('nothing to send') };
  const working = sessionView(ev => [...idle(ev), ev('turn.started', { origin: 'user', clientMessageId: null })], bridge);
  try {
    stopButton(working).props.onClick(); await settle();
    working.box().props.onKeyDown({ key: 'Escape', nativeEvent: { isComposing: false }, preventDefault() {} }); await settle();
    assert.deepEqual(interrupts, [['t1', 'rs1'], ['t1', 'rs1']]);
    working.show(idle(working.ev));
    assert.equal(stopButton(working), undefined, 'idle: no Stop');
    working.box().props.onKeyDown({ key: 'Escape', nativeEvent: { isComposing: false }, preventDefault() {} }); await settle();
    assert.equal(interrupts.length, 2, 'and Esc interrupts nothing');
  } finally { working.done(); }
  const ended = sessionView(ev => [ev('session.state', { state: 'stopped', reason: 'user' })], bridge);
  try {
    assert.equal(ended.box().props.disabled, true);
    ended.type('too late'); ended.press(); await settle();
    ended.find(node => node.type === 'button' && node.props.children === '开始新的对话').props.onClick();
    assert.deepEqual(ended.dismissed, ['t1']);
  } finally { ended.done(); }
});

test('the owner’s stop clears the queue and a queued card’s 立刻发 keeps it: interrupt without options, then with { keepQueue: true }', async () => {
  const interrupts = [], view = sessionView(ev => [...idle(ev), ev('turn.started', { origin: 'user', clientMessageId: null }),
    ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'next', clientMessageId: 'q1' } }, { itemId: 'q1' }),
    ev('input.receipt', { clientMessageId: 'q1', status: 'queued' })], { interrupt: async (...args) => { interrupts.push(args); return { ok: true, value: {} }; } });
  try {
    const [queued] = view.feed().inserts;
    assert.deepEqual([queued.key, queued.pending, queued.keep], ['pending:q1', true, true], 'a waiting message reaches the feed as pending');
    queued.node.props.onSendNow(); await settle();
    stopButton(view).props.onClick(); await settle();
    assert.deepEqual(interrupts, [['t1', 'rs1', { keepQueue: true }], ['t1', 'rs1']]);
  } finally { view.done(); }
});

test('a message sent brings the conversation to its end, even when the owner had scrolled up, before main answers; a refused one leaves them where they were reading', async () => {
  let answer, stuck = false;
  const view = sessionView(idle, { send: () => new Promise(resolve => { answer = resolve; }) }), moves = [];
  view.parts.useStickToBottom = () => ({ stuck, unseen: 0, ready: true, toBottom: () => { stuck = true; moves.push('end'); }, following: () => stuck, holdPosition: () => { stuck = false; moves.push('hold'); } });
  try {
    view.find(node => node.props?.className === 'reading-scroll').props.ref.current = { scrollTop: 300, scrollTo: ({ top }) => moves.push(top), querySelector: () => null };
    view.type('hello'); view.press();
    assert.deepEqual(moves, ['end'], 'at once');
    answer({ ok: true, value: {} }); await settle(); assert.deepEqual(moves, ['end'], 'and it stays there');
    stuck = false; moves.length = 0; view.type('again'); view.press(); view.tree();
    answer({ ok: false, error: 'refused' }); await settle();
    assert.deepEqual(moves, ['end', 'hold', 300]);
  } finally { view.done(); }
});

test('a message refused before the jump to the end was drawn still goes back to where the owner was reading; the follow state is read as it is, not as last drawn', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const view = sessionView(idle, { send: async () => ({ ok: false, error: 'refused' }) }), moves = [];
  // The hook's own rule: what it drew last (stuck) changes only with the next render, the state it keeps at once.
  let now = false;
  view.parts.useStickToBottom = () => ({ stuck: false, unseen: 0, ready: true, toBottom: () => { now = true; moves.push('end'); }, following: () => now, holdPosition: () => { now = false; moves.push('hold'); } });
  try {
    view.find(node => node.props?.className === 'reading-scroll').props.ref.current = { scrollTop: 300, scrollTo: ({ top }) => moves.push(top), querySelector: () => null };
    view.type('hello'); view.press(); await settle();
    assert.deepEqual(moves, ['end', 'hold', 300]);
  } finally { view.done(); }
  const scroller = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400, scrollTo({ top }) { this.scrollTop = top; }, addEventListener() {}, removeEventListener() {} };
  const saved = ['ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'window'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  Object.assign(globalThis, { ResizeObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: () => 1, cancelAnimationFrame() {}, window: new EventTarget() });
  const harness = hookHarness('src/features/reading/useStickToBottom.ts');
  try {
    const drawn = harness.render('useStickToBottom', { current: scroller }, { current: {} }, [], 's1').result;
    drawn.holdPosition(); assert.equal(drawn.following(), false); drawn.toBottom(); assert.equal(drawn.following(), true, 'before any render');
  } finally { harness.dispose(); for (const [name, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; }
});

test('a stop is told the moment it is asked, until the round ends; a refused one takes it back', async () => {
  let answer;
  const view = sessionView(ev => [...idle(ev), ev('turn.started', { origin: 'user', clientMessageId: null })], { interrupt: () => new Promise(resolve => { answer = resolve; }) });
  const told = () => [stopButton(view).props['aria-busy'], view.find(node => node.type === view.parts.WorkingLine).props.label];
  try {
    assert.deepEqual(told(), [false, '正在思考']);
    stopButton(view).props.onClick(); assert.deepEqual(told(), [true, '正在停止'], 'before main answers');
    assert.equal(stopButton(view).props.disabled, false, 'a stop that does not come can be asked again');
    answer({ ok: true, value: {} }); await settle(); assert.deepEqual(told(), [true, '正在停止'], 'the round still goes on');
    stopButton(view).props.onClick(); answer({ ok: false, error: 'no' }); await settle(); assert.deepEqual(told(), [false, '正在思考']);
  } finally { view.done(); }
});

test('only the newest stop counts, one with no answer in ten seconds can be pressed again, and none is carried into the next round', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answers = [], working = ev => [ev('session.state', { state: 'running', reason: null })];
  const view = sessionView(working, { interrupt: () => new Promise(resolve => answers.push(resolve)) }), busy = () => stopButton(view)?.props['aria-busy'];
  const press = () => { stopButton(view).props.onClick(); view.tree(); };
  try {
    press(); press(); answers[0]({ ok: false, error: 'late' }); await settle();
    assert.deepEqual([busy(), alertOf(view)], [true, undefined], 'the first one’s failure says nothing of the second');
    t.mock.timers.tick(9_999); assert.equal(busy(), true); t.mock.timers.tick(1); assert.equal(busy(), false);
    answers[1]({ ok: false, error: 'no' }); await settle(); assert.equal(alertOf(view), 'no', 'its reason is still told');
    press(); answers[2]({ ok: true, value: {} }); await settle(); t.mock.timers.tick(60_000);
    assert.equal(busy(), true, 'an answered stop stays until the round ends');
    view.show(idle(view.ev)); assert.equal(busy(), undefined);
    view.show(working(view.ev)); assert.equal(busy(), false, 'a round without a number is a new one too');
  } finally { view.done(); }
});

test('the working line is the round’s: each round counts from its own start, any sign of work keeps it moving, and 120 s of none is told gently', () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const first = applyEvents(emptyModel(), [ev('session.state', { state: 'running' }), ev('turn.started', {}, { turnId: 'a' })]).model;
  assert.deepEqual(first.round, { id: 'a', startedAt: 1002, lastActivityAt: 1002 });
  const moved = applyEvents(first, [ev('item.delta', { channel: 'reasoning-summary', text: '…' }, { itemId: 'r' }), ev('turn.diff', { diff: '+x' })]).model;
  assert.deepEqual([moved.round.startedAt, moved.round.lastActivityAt], [1002, 1004], 'a reasoning summary and a diff are signs of work');
  const answered = applyEvents(moved, [ev('request.opened', { requestId: 'q1' }), ev('request.resolved', { requestId: 'q1' })]).model;
  assert.deepEqual([answered.round.startedAt, answered.round.lastActivityAt], [1002, 1006], 'resolving a waiting request resets silence');
  const ended = applyEvents(answered, [ev('turn.completed', { status: 'completed' })]).model;
  assert.equal(ended.round, null);
  assert.deepEqual(applyEvents(ended, [ev('turn.started', {}, { turnId: 'b' })]).model.round, { id: 'b', startedAt: 1008, lastActivityAt: 1008 });

  const view = sessionView(ev => [...idle(ev), ev('turn.started', { origin: 'user', clientMessageId: null })], {});
  try {
    const line = () => view.find(node => node.type === view.parts.WorkingLine);
    const one = line();
    assert.deepEqual([one.props.startedAt, one.props.lastActivityAt], [1002, 1002]);
    view.show([...idle(view.ev), view.ev('turn.completed', { status: 'completed' }), view.ev('turn.started', { origin: 'user', clientMessageId: null }, { turnId: 'turn2' })]);
    assert.notEqual(line().key, one.key, 'a new round is a new line, counting from its own start');
    assert.ok(line().props.startedAt > one.props.startedAt);
  } finally { view.done(); }

  const { WorkingLine } = load('features/reading/ResultCard.tsx'), now = Date.now();
  const drawn = quiet => renderToStaticMarkup(React.createElement(WorkingLine, { agent: 'claude', label: '正在思考', startedAt: now - 200000, lastActivityAt: now - quiet }));
  assert.match(drawn(130000), /3:20 · Esc 中断.*已有 2 分钟没有新动静，可以再等等，也可以按 Esc 中断。/s);
  assert.doesNotMatch(drawn(100000), /没有新动静/, 'under 120 s it says nothing more');
});

// The three waits the window knows: a question that does not hold the lead up, a message for the owner to decide, a role waiting for approval.
// Each drawing here is a new mount, as the line is when the owner's answer moves it to the end of the conversation.
for (const wait of ['question', 'decision', 'role']) test(`the working line tells of no silence while the owner is waited for (${wait}), and counts it again from the end of the wait`, t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: NOW });
  const { WorkingLine } = load('features/reading/ResultCard.tsx'), QUIET = /没有新动静/;
  const running = ev => [ev('session.state', { state: 'running' }), ev('turn.started', { origin: 'user', clientMessageId: null }, { receivedAtMs: NOW })];
  const asking = ev => [...running(ev), ev('request.opened', { requestId: 'q1', kind: 'question', blocking: false }, { receivedAtMs: NOW })];
  const waits = { decision: wait === 'decision' ? { id: 'native:rs1:a1', at: NOW, excerpt: '' } : null, roleAwaiting: wait === 'role' };
  const view = sessionView(wait === 'question' ? asking : running, {}, { runtimeSessionId: `wait-${wait}`, waits });
  const drawn = () => renderToStaticMarkup(React.createElement(WorkingLine, view.find(node => node.type === view.parts.WorkingLine).props));
  try {
    drawn(); t.mock.timers.tick(130_000);
    assert.doesNotMatch(drawn(), QUIET, 'it is the owner’s turn, not a silence');
    view.show(running(view.ev)); Object.assign(waits, { decision: null, roleAwaiting: false });
    assert.doesNotMatch(drawn(), QUIET, 'the wait just ended');
    t.mock.timers.tick(119_000); assert.doesNotMatch(drawn(), QUIET);
    t.mock.timers.tick(1_000); assert.match(drawn(), /已有 2 分钟没有新动静，可以再等等，也可以按 Esc 中断。/, 'the same 120 s, from the end of the wait');
  } finally { view.done(); }
});

// A session cut off while it ran (its process exited, its connection broke) still has its conversation at the provider: the way back is to reconnect
// to the same one, never a new conversation. One that failed while its conversation is known has both ways; the owner's own stop keeps its line.
const CONVERSATION = '0f8fad5b-d9cb-469f-a165-70867728950e';
test('a cut-off session keeps its conversation number; only a disconnected one is cut off, not the owner’s stop or a failed start', () => {
  const model = require('../src/features/native-session/native-model.ts'), ev = stream({ provider: 'agy', transport: 'agy-acp' });
  const fold = state => model.applyEvents(model.emptyModel(), [ev('session.state', { state: 'idle' }, { providerSessionId: CONVERSATION }),
    ev('session.state', { state, reason: 'process_exited' })]).model;
  assert.equal(fold('disconnected').conversation, CONVERSATION, 'an event without the number keeps the one given before');
  assert.deepEqual(['disconnected', 'stopped', 'failed', 'idle'].map(state => model.isCutOff(fold(state))), [true, false, false, false]);
  const { cutOffWords } = words();
  assert.deepEqual([cutOffWords('process_exited', 'Antigravity'), cutOffWords('rpc_timeout', 'Antigravity'), cutOffWords('disconnected', 'Antigravity'),
    cutOffWords('agy_mystery_code', 'Antigravity'), cutOffWords(null, 'Antigravity'), cutOffWords('agy_auth_required', 'Antigravity')],
  ['Antigravity 的后台程序意外退出了。', 'Antigravity 很久没有回应，连接已断开。', '和 Antigravity 的连接断开了。',
    '和 Antigravity 的连接意外断开了。', '和 Antigravity 的连接意外断开了。', '请先登录 Google Antigravity CLI（agy）。'], 'a code is told in plain words, never as the code');
  assert.equal(cutOffWords('cancel_timeout', 'Antigravity'), 'Antigravity 取消当前回复超时，连接已断开。', 'a stop the agent never answered closes the connection');
});

test('a session cut off offers 重新连接此对话 with its own conversation, and no 开始新的对话', () => {
  const view = sessionView(ev => [ev('session.state', { state: 'idle' }, { providerSessionId: CONVERSATION }), ev('session.state', { state: 'disconnected', reason: 'process_exited' })],
    {}, { provider: 'agy', transport: 'agy-acp' });
  try {
    const cut = view.find(node => node.type === view.NativeCutOff);
    assert.deepEqual(cut?.props, { terminalId: 't1', agent: 'agy', name: 'Antigravity', reason: 'process_exited', conversation: CONVERSATION, children: false });
    assert.equal(view.find(node => node.type === 'button' && node.props.children === '开始新的对话'), undefined, 'no new conversation is offered');
    assert.equal(view.box().props.disabled, true);
    assert.equal(view.box().props.placeholder, '连接已断开，重新连接后可以继续发消息', 'the box says how to go on, not that the session is over');
  } finally { view.done(); }
  const stopped = sessionView(ev => [ev('session.state', { state: 'stopped', reason: 'user' })], {}, { provider: 'agy', transport: 'agy-acp' });
  try {
    assert.equal(stopped.find(node => node.type === stopped.NativeCutOff), undefined, 'the owner’s stop is not a cut-off');
    assert.ok(stopped.find(node => node.type === 'button' && node.props.children === '开始新的对话'));
  } finally { stopped.done(); }
});

// Claude Code starts with the first message after a reopen: main ends the session with a bare code, and the sentence comes as an error and as the send's refusal.
test('a failed session whose conversation is known offers 重新连接此对话 beside 开始新的对话 and tells its error once; without a number, or stopped by the owner, it keeps its line', async () => {
  const words = 'Claude Code 启动后退出（退出码 1），尚未发送消息。错误输出：ECONNREFUSED', known = { providerSessionId: CONVERSATION };
  const failedWith = (ev, extra) => [ev('session.state', { state: 'idle' }, extra), ev('error', { code: 'sdk_start_failed', message: words, retryable: false, willRetry: false, stage: 'startup' }),
    ev('session.state', { state: 'failed', reason: 'sdk_start_failed' })];
  const fresh = view => view.find(node => node.type === 'button' && node.props.children === '开始新的对话'), cut = view => view.find(node => node.type === view.NativeCutOff)?.props;
  const errorsOf = view => elements(view.tree()).filter(node => node.props?.className === 'form-error native-error');
  const view = sessionView(ev => [ev('session.state', { state: 'idle' }, known)], { send: async () => ({ ok: false, error: words }) });
  try {
    view.type('hello'); view.press(); await settle();
    assert.deepEqual([errorsOf(view).length, whyOf(view)], [0, [`总指挥 未送达：${words}`]], 'a session that goes on says why once, on the draft');
    view.show(failedWith(stream(), known));
    assert.deepEqual([cut(view).agent, cut(view).reason, cut(view).conversation], ['claude', words, CONVERSATION]);
    assert.deepEqual([errorsOf(view), alertOf(view), whyOf(view)], [[], undefined, ['总指挥 未送达']], 'the line with the way back is the one place that says it');
    assert.equal(view.box().props.placeholder, '连接已断开，重新连接后可以继续发消息');
    assert.ok(fresh(view)); fresh(view).props.onClick(); assert.deepEqual(view.dismissed, ['t1']);
  } finally { view.done(); }
  for (const [name, events] of [['no number', ev => failedWith(ev)], ['stopped', ev => [ev('session.state', { state: 'stopped', reason: null }, known)]]]) {
    const other = sessionView(events, {});
    try {
      assert.deepEqual([cut(other), !!fresh(other), other.box().props.placeholder], [undefined, true, '会话已结束，不能再发消息'], name);
    } finally { other.done(); }
  }
  // Too narrow for the line, the box shows as much of it as fits, never a character cut in two.
  for (const [index, line] of [[1, '会话已结束，不能再发消…'], [6, '会话已结束…'], [11, '会…']]) {
    fit.index = index;
    const narrow = sessionView(ev => [ev('session.state', { state: 'stopped', reason: null })], {});
    try { assert.equal(narrow.box().props.placeholder, line); } finally { fit.index = 0; narrow.done(); }
  }
  const odd = sessionView(ev => [ev('session.state', { state: 'mystery' }, known)], {});
  try { assert.deepEqual([cut(odd), fresh(odd)], [undefined, undefined], 'a state the window does not know ends nothing'); } finally { odd.done(); }
});

test('重新连接此对话 resumes the same agent and conversation, shows it is under way, and a refusal says main’s reason and can be tried again', async () => {
  const calls = [], refreshed = [], answers = [];
  const bridge = { resume: (...args) => { calls.push(args); return new Promise(resolve => answers.push(resolve)); } };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: { nativeSession: bridge } } });
  const reconnect = makeLoader({ './native-store.ts': { refreshNativeSession: id => refreshed.push(id) } })('features/native-session/native-reconnect.ts');
  const harness = hookHarness('src/features/native-session/NativeCutOff.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill },
    './native-reconnect.ts': reconnect, './native-words': words() });
  const props = { terminalId: 't1', agent: 'agy', name: 'Antigravity', reason: 'process_exited', conversation: CONVERSATION };
  const tree = () => elements(harness.render('NativeCutOff', props).result), button = () => tree().find(node => node.type === 'button');
  const text = () => renderToStaticMarkup(harness.render('NativeCutOff', props).result);
  assert.match(renderToStaticMarkup(harness.render('NativeCutOff', { ...props, children: 'NEW' }).result), /<\/span><div><button[^>]*>[^<]*<\/button>NEW<\/div><\/div>$/, 'two ways on stand together');
  const told = reason => renderToStaticMarkup(harness.render('NativeCutOff', { ...props, reason }).result).match(/role="status">([^<]*?) *对话内容还在/)[1];
  assert.deepEqual(['这个会话已经结束', 'This session has ended', '它停下了。'].map(told), ['这个会话已经结束。', 'This session has ended.', '它停下了。'], 'the reason ends as a sentence');
  try {
    assert.match(text(), /Antigravity 的后台程序意外退出了。 对话内容还在，可以重新连接后接着聊。/);
    assert.equal(button().props.children, '重新连接此对话');
    button().props.onClick(); await settle();
    assert.deepEqual(calls, [['t1', { agent: 'agy', sessionId: CONVERSATION }]], 'the same agent and conversation number');
    assert.equal(button().props.disabled, true); assert.match(text(), /正在重新连接…/);
    answers.shift()({ ok: false, error: '读取 Antigravity 的历史对话超时，请重试。' }); await settle();
    assert.match(text(), /<span class="form-error" role="alert"> 读取 Antigravity 的历史对话超时，请重试。<\/span>/, 'main’s reason, as main said it');
    assert.deepEqual([button().props.disabled, button().props.children, refreshed], [false, '重新连接此对话', []], 'it can be tried again; the view stays');
    button().props.onClick(); await settle();
    answers.shift()({ ok: false, error: 'Antigravity 的后台程序意外退出了。' }); await settle();
    assert.equal(text().match(/后台程序意外退出了/g).length, 1, 'a refusal that is the sentence already told is told once');
    assert.equal(button().props.disabled, false);
    button().props.onClick(); await settle();
    answers.shift()({ ok: true, value: { runtimeSessionId: 'rs2' } }); await settle();
    assert.deepEqual([calls.length, refreshed], [3, ['t1']], 'a reconnection that works reads the new session in');
    assert.doesNotMatch(text(), /form-error/);
  } finally { harness.dispose(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; }
});

// Main no longer keeps a session that failed to start; one the window still shows as failed is put away, leaving the conversation and its box.
test('a failed Codex session is put away by its button and never shows a bare code', async () => {
  const calls = [], view = sessionView(ev => [ev('error', { code: 'rpc_timeout', message: 'rpc_timeout', willRetry: false }),
    ev('session.state', { state: 'failed', reason: 'rpc_timeout' })],
  { newConversation: async (...args) => { calls.push(args); return { ok: true, value: {} }; } }, { provider: 'codex' });
  try {
    const words = [], gather = node => {
      if (typeof node === 'string') words.push(node);
      else if (Array.isArray(node)) node.forEach(gather);
      else if (node?.props) gather(node.props.children);
    };
    gather(view.tree());
    assert.ok(words.includes('开始新的对话'));
    assert.doesNotMatch(words.join(' '), /rpc_timeout/);
    view.find(node => node.type === 'button' && node.props.children === '开始新的对话').props.onClick();
    await settle();
    assert.deepEqual(calls, []);
    assert.deepEqual(view.dismissed, ['t1']);
  } finally { view.done(); }
});

test('a refused send during Codex startup keeps the draft among the unsent ones', async () => {
  const error = '会话正在启动，请稍后重试。';
  const view = sessionView(ev => [ev('session.state', { state: 'starting' })], { send: async () => ({ ok: false, error }) }, { provider: 'codex' });
  try {
    view.type('keep this'); view.press(); await settle();
    assert.deepEqual([unsentOf(view), whyOf(view)], [[['keep this', '发给 总指挥']], [`总指挥 未送达：${error}`]]);
    assert.equal(view.find(node => node.props?.className === 'form-error native-error'), undefined, 'the reason is not said again over the box');
  } finally { view.done(); }
});

// ---- the message box: the reading view's ↑↓ history, "/" command list and "@" files, on the same code -------------------------------------
// A stand-in for the textarea the key is pressed in: the caret and the selection, as the reading view's history reads them.
const caretAt = (start, end = start) => ({ selectionStart: start, selectionEnd: end, parentElement: null, focus() {}, setSelectionRange(from, to) { this.selectionStart = from; this.selectionEnd = to; } });
const keyIn = (view, key, init = {}) => {
  const prevented = [];
  view.box().props.onKeyDown({ key, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, currentTarget: caretAt(0), nativeEvent: { isComposing: false }, preventDefault: () => prevented.push(true), ...init });
  return prevented.length;
};
// Typing as the owner does: the box takes the words, the view draws them, and what it asked for meanwhile has been answered.
const typeIn = async (view, value) => { view.type(value); view.tree(); await settle(); view.tree(); };
const userMessage = (ev, id, text, extra = {}) => ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text, clientMessageId: id } }, { itemId: id, ...extra });
const listbox = view => elements(view.tree()).find(node => node.props?.role === 'listbox');
const options = view => elements(listbox(view)).filter(node => node.props?.role === 'option');
const optionNames = view => options(view).map(node => elements(node).find(child => child.type === 'code').props.children);

test('↑ at the start of the box takes the message sent before, ↓ at the end the one after, and past the newest the draft that was not sent; the history replayed after a switch is in it', () => {
  const view = sessionView(ev => [...idle(ev), userMessage(ev, 'c1', 'first', { replay: true }),
    userMessage(ev, 'c2', '> **Claude Code**：\n> quoted\n\nsecond', { replay: true }), userMessage(ev, 'c3', 'third')], {});
  try {
    view.type('my draft');
    const body = () => view.box().props.value, caret = caretAt(0), press = (key, init) => keyIn(view, key, { currentTarget: caret, ...init });
    assert.equal(press('ArrowUp', { shiftKey: true }) + press('ArrowUp', { ctrlKey: true }) + press('ArrowUp', { altKey: true }) + press('ArrowUp', { metaKey: true }), 0, 'with a modifier the arrow is the box’s own');
    caret.selectionEnd = 5; assert.equal(press('ArrowUp'), 0, 'with words selected it is the box’s own'); caret.selectionEnd = 0;
    caret.selectionStart = caret.selectionEnd = 3; assert.equal(press('ArrowUp'), 0, 'not at the start: the caret moves up a line'); caret.selectionStart = caret.selectionEnd = 0;
    assert.equal(press('ArrowDown'), 0, 'before any ↑, ↓ is the box’s own');
    assert.equal(press('ArrowUp'), 1); assert.equal(body(), 'third'); assert.equal(caret.selectionStart, 0, 'the caret waits at the start so ↑ goes on');
    assert.equal(press('ArrowUp'), 1); assert.equal(body(), 'second', 'a quote it carried is not part of what is brought back');
    press('ArrowUp'); assert.equal(body(), 'first', 'the replayed history is reachable');
    press('ArrowUp'); assert.equal(body(), 'first', 'the oldest stays');
    assert.equal(press('ArrowDown', { currentTarget: caretAt(0) }), 0, 'in the middle of the words ↓ is the box’s own');
    press('ArrowDown', { currentTarget: caretAt(5) }); assert.equal(body(), 'second'); press('ArrowDown', { currentTarget: caretAt(6) }); assert.equal(body(), 'third');
    press('ArrowDown', { currentTarget: caretAt(5) }); assert.equal(body(), 'my draft', 'past the newest: the draft that was not sent');
    assert.equal(press('ArrowDown', { currentTarget: caretAt(8) }), 0, 'and the walk is over');
    view.type('other'); press('ArrowUp', { currentTarget: caretAt(0) }); press('ArrowUp', { currentTarget: caretAt(0) }); view.type('edited'); press('ArrowUp', { currentTarget: caretAt(0) }); press('ArrowDown', { currentTarget: caretAt(5) });
    assert.equal(body(), 'edited', 'typing leaves the walk: the arrows start from the newest again, and the draft is what was typed');
    assert.equal(keyIn(view, 'ArrowUp', { currentTarget: caretAt(0), nativeEvent: { isComposing: true } }), 0, 'a composing input method gets its own keys');
  } finally { view.done(); }
});

test('what was sent here but is not echoed yet, and only the last 50, are in the history; with nothing sent ↑ stays the box’s own', async () => {
  const none = sessionView(idle, {});
  try { assert.equal(keyIn(none, 'ArrowUp'), 0, 'nothing sent'); } finally { none.done(); }
  const { sentTexts } = load('features/native-session/native-entries.ts'), many = Array.from({ length: 60 }, (_, index) => ({ role: 'user', text: `m${index}` }));
  assert.deepEqual(sentTexts(many, [{ text: 'pending' }]).slice(-2), ['m59', 'pending']); assert.equal(sentTexts(many, []).length, 50);
  assert.deepEqual(sentTexts([{ role: 'user', text: '' }, { role: 'assistant', text: 'reply' }, { role: 'user', text: ' hi ' }], []), ['hi'], 'pictures alone and replies are no words to bring back');
  assert.deepEqual(sentTexts([{ role: 'user', text: '> npm ERR! 404\n这是什么意思' }], [{ text: '> only this' }]), ['> npm ERR! 404\n这是什么意思', '> only this'],
    'a "> " line that names nobody is words the owner typed');
  const view = sessionView(idle, { send: async () => ({ ok: true, value: {} }) });
  try {
    view.type('sent now'); view.press(); await settle(); view.type('');
    assert.equal(keyIn(view, 'ArrowUp'), 1); assert.equal(view.box().props.value, 'sent now', 'a message still being sent is in the history');
  } finally { view.done(); }
});

test('the box is the reading view’s: its aria says what is open over it, the caret is followed for @, and the file panel stands in the composer', () => {
  const view = sessionView(idle, {});
  try {
    const box = view.box().props;
    assert.deepEqual([box['aria-expanded'], box['aria-controls'], box['aria-activedescendant']], [false, undefined, undefined]);
    assert.equal(typeof box.onSelect, 'function');
    assert.ok(elements(view.tree()).some(node => node.type === view.parts.MentionPalette));
  } finally { view.done(); }
});

const COMMANDS = [{ name: '/compact', description: 'Compact the conversation', source: 'builtin', view: 'reading' }, { name: '/review', description: 'Review', source: 'builtin', view: 'reading' },
  { name: '/security-review', description: 'Security review', source: 'skill', view: 'reading' }, { name: '/resume', description: 'Resume', source: 'builtin', view: 'reading' }, { name: '/fix-issue', description: 'Fix', source: 'project', view: 'reading' }];

test('"/" lists the session’s commands as the reading view does: the one named first, then those it begins, then those that contain it; ↑↓ choose and wrap, Tab completes, Esc closes', async () => {
  const reads = [], view = sessionView(idle, { commands: async (...args) => { reads.push(args); return { ok: true, value: COMMANDS }; } });
  try {
    await typeIn(view, 'hello'); assert.deepEqual([reads.length, listbox(view)], [0, undefined], 'nothing is read until a command is started');
    await typeIn(view, '/');
    assert.deepEqual(reads, [['t1', 'rs1']]); assert.deepEqual(optionNames(view), COMMANDS.map(command => command.name), 'the whole list for a bare /');
    const box = () => view.box().props;
    assert.deepEqual([box()['aria-expanded'], box()['aria-controls'], box()['aria-activedescendant']], [true, listbox(view).props.id, options(view)[0].props.id]);
    await typeIn(view, '/re');
    assert.deepEqual(optionNames(view), ['/review', '/resume', '/security-review'], 'prefix matches precede contained matches, case ignored');
    await typeIn(view, '/REVIEW'); assert.deepEqual(optionNames(view), ['/review', '/security-review'], 'the command named exactly comes first');
    await typeIn(view, '/re');
    const selected = () => options(view).findIndex(node => node.props['aria-selected']);
    assert.equal(selected(), 0); assert.equal(keyIn(view, 'ArrowDown'), 1); assert.equal(selected(), 1);
    keyIn(view, 'ArrowDown'); keyIn(view, 'ArrowDown'); assert.equal(selected(), 0, 'it wraps round'); keyIn(view, 'ArrowUp'); assert.equal(selected(), 2);
    assert.equal(box()['aria-activedescendant'], options(view)[2].props.id);
    assert.equal(keyIn(view, 'Tab'), 1); assert.equal(box().value, '/security-review ', 'Tab puts the chosen command in the box');
    assert.equal(listbox(view), undefined, 'and the list closes once a word follows');
    await typeIn(view, '/re'); options(view)[1].props.onClick(); assert.equal(view.box().props.value, '/resume ', 'a click chooses too');
    await typeIn(view, '/c'); assert.equal(keyIn(view, 'Escape'), 1); assert.equal(listbox(view), undefined, 'Esc closes the list and leaves the words');
    assert.equal(view.box().props.value, '/c'); await typeIn(view, '/co'); assert.ok(listbox(view), 'typing opens it again');
  } finally { view.done(); }
});

test('Enter completes a partial command and sends a whole one as a message; a command the list does not have is sent as a message too; Esc closes the list before it stops the agent', async () => {
  const sends = [], interrupts = [], view = sessionView(ev => [...idle(ev), ev('turn.started', { origin: 'user', clientMessageId: null })], {
    commands: async () => ({ ok: true, value: COMMANDS }), send: async (...args) => { sends.push(args); return { ok: true, value: {} }; }, interrupt: async (...args) => { interrupts.push(args); return { ok: true, value: {} }; } });
  try {
    await typeIn(view, '/rev'); assert.equal(keyIn(view, 'Enter'), 1);
    assert.deepEqual([view.box().props.value, sends.length], ['/review ', 0], 'Enter on a partial command only completes it');
    await typeIn(view, '/review'); assert.equal(keyIn(view, 'Enter'), 1); await settle();
    assert.deepEqual(sends.map(send => send[3]), ['/review'], 'a command written in full is sent, as text and to no terminal'); assert.equal(view.box().props.value, '');
    await typeIn(view, '/unknown-thing'); assert.equal(listbox(view), undefined, 'no match: no empty panel');
    keyIn(view, 'Enter'); await settle(); assert.deepEqual(sends.map(send => send[3]), ['/review', '/unknown-thing']);
    await typeIn(view, '/fix-issue 42'); assert.equal(listbox(view), undefined, 'a command with arguments has no list'); keyIn(view, 'Enter'); await settle();
    assert.equal(sends.at(-1)[3], '/fix-issue 42');
    await typeIn(view, '/c'); keyIn(view, 'Escape'); assert.deepEqual(interrupts, [], 'the first Esc closes the list');
    keyIn(view, 'Escape'); await settle(); assert.deepEqual(interrupts, [['t1', 'rs1']], 'the next stops the agent');
    view.type(''); const before = sends.length; keyIn(view, 'Enter'); await settle(); assert.equal(sends.length, before, 'an empty box sends nothing');
  } finally { view.done(); }
});

test('a command taken back from the history with ↑ opens no list and is sent as it is; typing it again does', async () => {
  const sends = [], view = sessionView(ev => [...idle(ev), userMessage(ev, 'c1', '/review')], { commands: async () => ({ ok: true, value: COMMANDS }), send: async (...args) => { sends.push(args); return { ok: true, value: {} }; } });
  try {
    keyIn(view, 'ArrowUp'); await settle(); assert.equal(view.box().props.value, '/review'); assert.equal(listbox(view), undefined, 'no list over a recalled command');
    assert.equal(keyIn(view, 'ArrowUp', { currentTarget: caretAt(0) }), 1, '↑ goes on through the history, not the list');
    keyIn(view, 'Enter'); await settle(); assert.deepEqual(sends.map(send => send[3]), ['/review']);
    await typeIn(view, '/review'); assert.ok(listbox(view), 'typed by hand it lists');
  } finally { view.done(); }
});

test('the command list is read when a command is started and again when the session state changes; a read that fails, a main without the call or no bridge leaves the box alone', async () => {
  let mode = 'ok', reads = 0;
  const view = sessionView(idle, { commands: async () => { reads++; if (mode === 'throw') throw new Error('boom'); return mode === 'ok' ? { ok: true, value: COMMANDS } : { ok: false, error: 'no' }; } });
  const running = () => [view.ev('session.state', { state: 'running', reason: null })];
  try {
    await typeIn(view, '/'); assert.deepEqual([reads, optionNames(view).length], [1, 5]);
    await typeIn(view, '/c'); assert.equal(reads, 1, 'typing on does not read again');
    view.show(running()); view.tree(); await settle(); assert.equal(reads, 2, 'a new state asks again');
    mode = 'throw'; view.show(idle(view.ev)); view.tree(); await settle(); assert.equal(reads, 3);
    assert.deepEqual(optionNames(view), ['/compact', '/security-review'], 'a failed read keeps what was known'); assert.equal(view.find(node => node.props?.role === 'alert'), undefined, 'and says nothing');
    mode = 'refused'; view.show(running()); view.tree(); await settle(); assert.equal(reads, 4); assert.equal(view.find(node => node.props?.role === 'alert'), undefined);
  } finally { view.done(); }
  const old = sessionView(idle, { send: async () => ({ ok: true, value: {} }) });
  try {
    await typeIn(old, '/'); assert.equal(listbox(old), undefined, 'a main without the call is an empty list: no panel'); assert.equal(old.box().props['aria-expanded'], false);
    await typeIn(old, '/help'); assert.equal(keyIn(old, 'Enter'), 1, 'and the command is a plain message');
  } finally { old.done(); }
  const rejected = sessionView(idle, { commands: async () => { throw new Error('ipc closed'); } });
  try { await typeIn(rejected, '/'); assert.equal(listbox(rejected), undefined); assert.equal(rejected.find(node => node.props?.role === 'alert'), undefined); } finally { rejected.done(); }
  const bare = sessionView(idle, null);
  try { await typeIn(bare, '/'); assert.equal(listbox(bare), undefined); } finally { bare.done(); }
});

test('while the box is shut no list and no file panel opens and nothing is read; during a switch no command list does', async () => {
  let reads = 0, searched = 0;
  const ended = sessionView(ev => [ev('session.state', { state: 'stopped', reason: 'user' })], { commands: async () => { reads++; return { ok: true, value: COMMANDS }; } });
  globalThis.window.agentrix.findFiles = async () => { searched++; return { ok: true, value: [] }; };
  try {
    await typeIn(ended, '/'); ended.type('@s'); await sleep(120); await settle(); assert.deepEqual([reads, searched, listbox(ended)], [0, 0, undefined]);
  } finally { ended.done(); }
  const view = sessionView(idle, { commands: async () => { reads++; return { ok: true, value: COMMANDS }; } });
  try {
    await typeIn(view, '/'); assert.ok(listbox(view)); view.handoff.locked = true;
    assert.equal(listbox(view), undefined, 'main takes no command meanwhile'); assert.equal(view.box().props.disabled, false);
  } finally { view.done(); }
});

test('"@" lists the project’s files as in the reading view: the panel follows the caret, Tab completes the file, Esc closes it, and a "/" command has none', async () => {
  const searches = [], view = sessionView(idle, {});
  globalThis.window.agentrix.findFiles = async (project, query) => { searches.push([project, query]); return { ok: true, value: [{ path: 'src/a.ts', kind: 'file' }, { path: 'src/lib', kind: 'dir' }] }; };
  try {
    const node = caretAt(3); view.tree(); view.box().props.ref.current = node;
    const mention = () => elements(view.tree()).find(element => element.type === view.parts.MentionPalette).props.mentions;
    view.type('@sr'); view.tree(); await sleep(150); view.tree();
    assert.deepEqual(searches, [['p1', 'sr']]); assert.deepEqual(mention().files.map(file => file.path), ['src/a.ts', 'src/lib']); assert.equal(mention().open, true);
    const box = () => view.box().props;
    assert.equal(box()['aria-expanded'], true); assert.equal(box()['aria-controls'], mention().listId);
    assert.equal(keyIn(view, 'ArrowDown'), 1); assert.equal(mention().selection, 1);
    assert.equal(keyIn(view, 'Escape'), 1); assert.equal(mention().open, false, 'Esc closes the file panel');
    node.selectionStart = node.selectionEnd = 4; await typeIn(view, '@src'); await sleep(150); view.tree();
    assert.equal(mention().open, true, 'a changed word opens it again'); keyIn(view, 'ArrowDown');
    assert.equal(keyIn(view, 'Tab'), 1); view.tree(); assert.equal(box().value, '@src/lib/', 'a folder keeps the token open to go on into it');
    view.type('/x'); node.selectionStart = node.selectionEnd = 2; view.tree(); await sleep(150); view.tree(); assert.equal(mention().open, false, 'a command has no file panel');
  } finally { view.done(); }
});

const member = (seat, name, extra = {}) => ({ seat, name, model: 'claude-opus-5-5', agent: 'claude', running: [], lastRunId: null, billing: 'subscription', ...extra });
const TEAM = [member('lead', '总指挥'), member('backend', '后端', { running: [{ runId: 'r-b', title: 'API' }] }), member('frontend', '前端'), member('test', '测试')];
const delivered = seat => ({ ok: true, value: { messageId: 'm1', deliveries: [{ target: { seat }, runId: 'r-b', status: 'delivered' }] } });

test('@ a member in the native box: the mark goes with the words to main’s room at once, even while the lead works; nothing goes to the lead, and a refusal brings it all back', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sends = [], talks = [];
  let answer = delivered('backend');
  const view = sessionView(ev => [ev('session.state', { state: 'running', reason: null })], { send: async (...args) => { sends.push(args); return { ok: true, value: {} }; } },
    { room: { members: async () => ({ ok: true, value: TEAM }), send: async (...args) => { talks.push(args);
      return answer.ok ? { ok: true, value: { ...answer.value, messageId: args[2].messageId } } : answer; } } });
  globalThis.window.agentrix.findFiles = async () => ({ ok: true, value: [{ path: 'src/a.ts', kind: 'file' }] });
  const marks = () => view.find(node => node.type === view.parts.MentionTargets)?.props.targets.map(target => target.seat);
  const pick = async name => { view.box().props.ref.current = caretAt(name.length + 1); view.type(`@${name}`); view.tree(); t.mock.timers.tick(100); await settle(); keyIn(view, 'Enter'); view.tree(); };
  try {
    await pick('后');
    assert.deepEqual([marks(), view.box().props.value], [['backend'], ''], 'the member is a mark, not words');
    view.type('check the API'); assert.equal(view.press(), 1); await settle();
    const [{ messageId }] = talks.map(args => args[2]); assert.match(messageId, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, 'the window names the message');
    assert.deepEqual(talks, [['p1', 't1', { messageId, text: 'check the API', images: undefined, targets: [{ seat: 'backend' }] }]], 'sent at once while the lead works');
    assert.deepEqual(sends, [], 'nothing goes to the lead');
    assert.deepEqual([view.box().props.value, marks()], ['', undefined]);
    const bubble = view.parts.roomSent('t1').at(-1);
    assert.deepEqual([bubble.messageId, bubble.to, bubble.text, bubble.deliveries], [messageId, ['后端'], 'check the API', [{ name: '后端', seat: 'backend', status: 'delivered' }]]);

    answer = { ok: false, error: '房间暂时不可用' };
    await pick('后'); view.type('again'); view.press(); await settle(); view.tree();
    assert.deepEqual([view.box().props.value, marks(), unsentOf(view)], ['', undefined, [['again', '发给 后端']]], 'whole among the unsent ones; the box is left alone');
    assert.deepEqual([whyOf(view), view.find(node => node.props?.role === 'alert')], [['后端 未送达：房间暂时不可用'], undefined], 'the reason on the draft alone');

    takeBack(view); assert.deepEqual([view.box().props.value, marks()], ['again', ['backend']], 'the words and the mark come back together');
    view.find(node => node.type === view.parts.MentionTargets).props.onRemove('backend'); view.tree();
    view.type('to the lead'); view.press(); await settle();
    assert.deepEqual([talks.length, sends.length, sends[0][3]], [2, 1, 'to the lead'], 'without a mark the message goes to the lead as before');
  } finally { view.done(); }
});

test('@总指挥 in the native box: alone it goes the lead’s way and never to main’s room; with a role it goes both ways; when neither takes it all comes back', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sends = [], talks = [];
  let answer = delivered('backend'), took = { ok: true, value: {} };
  const view = sessionView(ev => [ev('session.state', { state: 'running', reason: null })], { send: async (...args) => { sends.push(args); return took; } },
    { room: { members: async () => ({ ok: true, value: TEAM }), send: async (...args) => { talks.push(args); return answer; } } });
  globalThis.window.agentrix.findFiles = async () => ({ ok: true, value: [] });
  const marks = () => view.find(node => node.type === view.parts.MentionTargets)?.props.targets.map(target => target.seat);
  const pick = async name => {
    view.box().props.ref.current = caretAt(name.length + 1); view.type(`@${name}`); view.tree();
    t.mock.timers.tick(100); await settle(); keyIn(view, 'Enter'); view.tree();
  };
  try {
    await pick('总');
    assert.deepEqual([marks(), view.box().props.value], [['lead'], ''], 'the lead is a mark, not words');
    view.type('to you'); view.press(); await settle(); view.tree();
    assert.deepEqual([talks, sends.map(args => args[3]), marks(), view.box().props.value], [[], ['@总指挥 to you'], undefined, ''],
      'only the lead: its own way with its mark before the words, as the box showed it; the mark gone from the box');
    await pick('总'); await pick('后');
    assert.deepEqual(marks(), ['lead', 'backend']);
    const drawn = () => view.parts.roomSent('t1').filter(message => !message.lead).length, bubbles = drawn();
    view.type('both of you'); view.press(); await settle(); view.tree();
    assert.deepEqual(talks.map(([,, { messageId, ...input }]) => input), [{ text: 'both of you', images: undefined, targets: [{ seat: 'backend' }], withLead: true }],
      'the room gets the role once, never the lead, and records it as the lead’s message too');
    assert.deepEqual([sends.map(args => args[3]), marks(), view.box().props.value], [['@总指挥 to you', '@总指挥 @后端 both of you'], undefined, ''],
      'the lead’s words carry both marks: its message is the one message of the send; the room’s carry none');
    assert.equal(drawn(), bubbles, 'no second bubble of the owner’s: the message is kept for the lead’s bubble alone');

    answer = { ok: false, error: '房间暂时不可用' }; took = { ok: false, error: '会话不可用' };
    await pick('总'); await pick('后'); view.type('lost'); view.press(); await settle(); view.tree();
    assert.deepEqual([talks.length, sends.length, view.box().props.value, unsentOf(view)], [2, 3, '', [['lost', '发给 总指挥、后端']]]);
    takeBack(view); assert.deepEqual([view.box().props.value, marks()], ['lost', ['lead', 'backend']], 'neither took it: the words and both marks come back');
  } finally { view.done(); }
});

// The team list beside the conversation (agentrix:room-mention) marks members in its own project's box only; the words stay and nothing is sent.
test('the team list marks a member in the native box of its own project: add, toggle, any number, clear shows the newest; the words stay', async () => {
  const sends = [], talks = [], team = [...TEAM, member('review', '审查'), member('test', '测试')];
  const view = sessionView(ev => [ev('session.state', { state: 'running', reason: null })], { send: async (...args) => { sends.push(args); return { ok: true, value: {} }; } },
    { room: { members: async () => ({ ok: true, value: team }), send: async (...args) => { talks.push(args); return delivered('backend'); } } });
  const marks = () => view.find(node => node.type === view.parts.MentionTargets)?.props.targets.map(target => target.seat) ?? [];
  const ask = async detail => { globalThis.window.dispatchEvent(new CustomEvent('agentrix:room-mention', { detail })); await settle(); view.tree(); };
  let focused = 0;
  try {
    view.tree(); view.box().props.ref.current = { ...caretAt(0), focus: () => { focused++; } };
    view.type('half a thought');
    await ask({ projectId: 'p1', action: 'add', seat: 'backend' });
    await ask({ projectId: 'p1', action: 'add', seat: 'backend' });
    assert.deepEqual([marks(), view.box().props.value, focused], [['backend'], 'half a thought', 2], 'added once, the words kept, the box focused');
    await ask({ projectId: 'other', action: 'add', seat: 'frontend' });
    assert.deepEqual(marks(), ['backend'], 'another project’s request changes nothing');
    await ask({ projectId: 'p1', action: 'toggle', seat: 'lead' });
    assert.deepEqual(marks(), ['backend', 'lead'], 'the lead is marked like any member');
    await ask({ projectId: 'p1', action: 'toggle', seat: 'lead' });
    assert.deepEqual(marks(), ['backend'], 'and toggled away');
    for (const seat of ['frontend', 'review']) await ask({ projectId: 'p1', action: 'toggle', seat });
    await ask({ projectId: 'p1', action: 'add', seat: 'test' });
    await ask({ projectId: 'p1', action: 'add', seat: 'lead' });
    assert.deepEqual(marks(), ['backend', 'frontend', 'review', 'test', 'lead'], 'a fourth and a fifth are marked: the whole team');
    assert.equal(view.find(node => node.props?.role === 'alert'), undefined, 'no limit is reported');
    await ask({ projectId: 'p1', action: 'toggle', seat: 'frontend' });
    assert.deepEqual(marks(), ['backend', 'review', 'test', 'lead'], 'toggle takes a marked member away');
    const before = view.toBottom.length;
    await ask({ projectId: 'p1', action: 'clear' });
    assert.deepEqual([marks(), view.box().props.value, view.toBottom.length > before], [[], 'half a thought', true], 'clear drops every mark and shows the newest');
    assert.deepEqual([sends, talks], [[], []], 'nothing is sent');
  } finally { view.done(); }
});

test('the working line says the step in hand, the result belongs to a round that has ended, and a waiting session says it waits', () => {
  const user = ev => ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'go', clientMessageId: 'c1' } }, { itemId: 'u1' });
  const view = sessionView(ev => [...idle(ev), ev('turn.started', { origin: 'user', clientMessageId: 'c1' }), user(ev), ev('item.upsert', { kind: 'command', status: 'in_progress', content: { command: 'npm test' } }, { itemId: 'k1' })], {});
  try {
    const status = view.decorations().status, working = status.props.children;
    assert.deepEqual([status.props.terminalId, status.props.sessionId], ['t1', 'rs1'], 'the to-do list beside it is this session’s');
    assert.equal(working.type, view.parts.WorkingLine); assert.deepEqual([working.props.agent, working.props.label], ['claude', '正在command:npm test']);
    assert.equal(view.decorations().running, true); assert.equal(view.decorations().anchor, undefined, 'no result while it works');
    view.show([...idle(view.ev), view.ev('turn.started', { origin: 'user', clientMessageId: 'c1' }), user(view.ev)]);
    assert.equal(view.find(node => node.type === view.parts.WorkingLine).props.label, '正在思考', 'no step: it is thinking, on a step of its own after your message');
    const thinking = view.find(node => node.type === view.parts.TimelineStep && node.props.state === 'running');
    assert.equal(thinking.props.who, '总指挥', 'the line speaks as the lead, never as the CLI');
    view.show([...idle(view.ev), user(view.ev), view.ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'done' } }, { itemId: 'a1' }), view.ev('turn.completed', { status: 'completed', error: null })]);
    assert.deepEqual([view.decorations().status, view.decorations().anchor, view.feed().live], [null, 'a1', false], 'the round ended: the result stands on its reply');
    view.show([...idle(view.ev), view.ev('session.state', { state: 'waiting', reason: null })]);
    assert.equal(view.find(node => node.props?.className === 'reading-status is-waiting').props.role, 'status');
  } finally { view.done(); }
});

test('each pending request gets its card, for this session; a stopped session has none', () => {
  const view = sessionView(ev => [...idle(ev), ev('request.opened', { requestId: 'r1', kind: 'command', title: 'one' }), ev('request.opened', { requestId: 'r2', kind: 'file-change', title: 'two' })], {});
  try {
    const cards = elements(view.tree()).filter(node => node.props?.request);
    assert.deepEqual(cards.map(node => [node.props.request.id, node.props.terminalId, node.props.sessionId]), [['r1', 't1', 'rs1'], ['r2', 't1', 'rs1']]);
    view.show([...idle(view.ev), view.ev('request.opened', { requestId: 'r3', kind: 'command', title: 'x' }), view.ev('session.state', { state: 'stopped', reason: 'user' })]);
    assert.equal(elements(view.tree()).filter(node => node.props?.request).length, 0);
  } finally { view.done(); }
});

// ---- the request cards --------------------------------------------------------------------------------------------------------------
function cardView(request, bridge) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { agentrix: { nativeSession: bridge } }) });
  const harness = hookHarness('src/features/native-session/NativeRequestCard.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill } });
  const tree = () => deep(harness.render('NativeRequestCard', { request, terminalId: 't1', sessionId: 'rs1' }).result);
  const button = label => tree().find(node => node.type === 'button' && node.props.children === label), input = index => tree().filter(node => node.type === 'input')[index];
  return { tree, button, input, done() { harness.dispose(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; } };
}
const request = (patch = {}) => ({ id: 'r1', kind: 'command', blocking: true, title: 'Run npm test', preview: 'npm test', questions: [], at: 1, ...patch });

test('a request is allowed once or denied by the owner’s click only, shut while the answer goes and open again with the reason when refused', async () => {
  const answers = [], results = [{ ok: true, value: {} }, { ok: false, error: 'already answered' }];
  const view = cardView(request(), { answer: async (...args) => { answers.push(args); return results.shift(); } });
  try {
    assert.equal(view.tree().find(node => node.type === 'pre').props.children, 'npm test');
    assert.equal(answers.length, 0, 'it waits: nothing is answered by itself');
    view.button('允许本次').props.onClick(); view.button('允许本次').props.onClick(); await settle();
    assert.deepEqual(answers, [['t1', 'rs1', 'r1', { decision: 'allow' }]], 'one click, one answer');
    assert.equal(view.button('拒绝').props.disabled, true, 'shut until the main process resolves it');
  } finally { view.done(); }
  const again = cardView(request(), { answer: async (...args) => { answers.push(args); return { ok: false, error: 'already answered' }; } });
  try {
    again.button('拒绝').props.onClick(); await settle();
    assert.deepEqual(answers.at(-1), ['t1', 'rs1', 'r1', { decision: 'deny' }]);
    assert.equal(again.tree().find(node => node.props?.role === 'alert').props.children, 'already answered');
    assert.equal(again.button('拒绝').props.disabled, false, 'and it can be answered again');
  } finally { again.done(); }
});

test('a question card says it has a question and shows only the question and its options: never the tool’s name or its raw input; the tool has no step of its own', () => {
  const questions = [{ id: 'q1', question: 'Which database?', options: [{ label: 'SQLite' }] }];
  const view = cardView(request({ id: 'r3', kind: 'question', title: 'AskUserQuestion', preview: '{"questions":[{"question":"Which database?"}]}', questions }), {});
  try {
    assert.equal(view.tree().find(node => node.type === 'strong').props.children, '它有问题要问你');
    assert.equal(view.tree().some(node => node.type === 'pre'), false, 'no raw input under the question');
  } finally { view.done(); }
  const { nativeEntries } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const model = applyEvents(emptyModel(), [ev('item.upsert', { kind: 'tool', status: 'completed', content: { name: 'AskUserQuestion', input: '{"questions":[]}' } }, { itemId: 'q' }), ev('item.upsert', { kind: 'tool', status: 'completed', content: { name: 'Read', path: '/a' } }, { itemId: 'r' })]).model;
  assert.deepEqual(nativeEntries(model).map(entry => entry.id), ['r']);
});

test('questions are answered one by one with options, your own words or a secret, and the answer goes only once every question has one', async () => {
  const sent = [], questions = [
    { id: 'q1', question: 'Which database?', options: [{ label: 'SQLite', description: 'file based' }, { label: 'Postgres' }] },
    { id: 'q2', question: 'Which features?', multiSelect: true, options: [{ label: 'auth' }, { label: 'search' }] },
    { id: 'q3', question: 'API token?', isSecret: true },
  ];
  const view = cardView(request({ id: 'r2', kind: 'question', title: 'Questions', preview: '', questions }), { answer: async (...args) => { sent.push(args); return { ok: true, value: {} }; } });
  try {
    const radios = () => view.tree().filter(node => node.props?.role === 'radio'), boxes = () => view.tree().filter(node => node.props?.role === 'checkbox');
    assert.equal(view.button('提交回答').props.disabled, true, 'nothing answered yet');
    assert.equal(view.input(2).props.type, 'password', 'a secret is a password field');
    assert.equal(view.input(0).props.type, 'text');
    radios()[1].props.onClick(); boxes()[0].props.onClick(); boxes()[1].props.onClick(); boxes()[0].props.onClick();
    assert.deepEqual([radios()[1].props['aria-checked'], boxes().map(node => node.props['aria-checked'])], [true, [false, true]], 'a pick, and a multiple pick that can be undone');
    assert.equal(view.button('提交回答').props.disabled, true, 'the secret is still empty');
    view.input(2).props.onChange({ target: { value: 'tok-123' } });
    view.input(0).props.onChange({ target: { value: ' MySQL ' } });
    assert.equal(view.button('提交回答').props.disabled, false);
    view.button('提交回答').props.onClick(); await settle();
    assert.deepEqual(sent, [['t1', 'rs1', 'r2', { answers: { q1: 'MySQL', q2: ['search'], q3: 'tok-123' } }]], 'your own words win over a pick of a single question');
    sent.length = 0;
    const skip = cardView(request({ id: 'r3', kind: 'question', questions }), { answer: async (...args) => { sent.push(args); return { ok: true, value: {} }; } });
    try { skip.button('不回答').props.onClick(); await settle(); assert.deepEqual(sent, [['t1', 'rs1', 'r3', { decision: 'deny' }]], 'the owner can decline to answer'); } finally { skip.done(); }
  } finally { view.done(); }
});

test('a single question has one answer at a time: your own words un-pick the option, a pick empties them, and the arrows move the pick and the focus', async () => {
  const sent = [], questions = [{ id: 'q1', question: 'Which database?', options: [{ label: 'SQLite' }, { label: 'Postgres' }, { label: 'MySQL' }] }];
  const view = cardView(request({ id: 'r5', kind: 'question', questions }), { answer: async (...args) => { sent.push(args); return { ok: true, value: {} }; } });
  try {
    const radios = () => view.tree().filter(node => node.props?.role === 'radio'), checked = () => radios().map(node => node.props['aria-checked']);
    const tabs = () => radios().map(node => node.props.tabIndex), focused = [];
    const key = (index, name) => {
      const options = { children: [0, 1, 2].map(at => ({ focus: () => focused.push(at) })) };
      const event = { key: name, prevented: false, preventDefault() { this.prevented = true; }, currentTarget: { parentElement: options } };
      radios()[index].props.onKeyDown(event);
      return event.prevented;
    };
    assert.deepEqual(tabs(), [0, -1, -1], 'Tab reaches the group once, at its first option');
    radios()[0].props.onClick(); view.input(0).props.onChange({ target: { value: 'Oracle' } });
    assert.deepEqual([checked(), view.button('提交回答').props.disabled], [[false, false, false], false], 'your own words are the answer: no option stays checked');
    radios()[1].props.onClick();
    assert.deepEqual([checked(), view.input(0).props.value], [[false, true, false], ''], 'a pick is the answer: your words go');
    assert.deepEqual([key(1, 'ArrowDown'), checked(), tabs(), focused], [true, [false, false, true], [-1, -1, 0], [2]], 'an arrow picks the next option and moves the focus to it');
    key(2, 'ArrowRight'); key(0, 'ArrowUp');
    assert.deepEqual([checked(), focused, key(2, 'Enter')], [[false, false, true], [2, 0, 2], false], 'and wraps at either end; another key is left alone');
    view.button('提交回答').props.onClick(); await turns();
    assert.deepEqual(sent, [['t1', 'rs1', 'r5', { answers: { q1: 'MySQL' } }]]);
  } finally { view.done(); }
});

test('a question or kind named like what every object has (constructor, toString) opens empty and is answered as any other', async () => {
  const sent = [], questions = [{ id: 'constructor', question: 'Which database?', options: [{ label: 'SQLite' }] }, { id: 'toString', question: 'Why?' }];
  const view = cardView(request({ id: 'r4', kind: 'question', questions }), { answer: async (...args) => { sent.push(args); return { ok: true, value: {} }; } });
  try {
    assert.deepEqual([view.input(0).props.value, view.input(1).props.value, view.button('提交回答').props.disabled], ['', '', true]);
    view.tree().find(node => node.props?.role === 'radio').props.onClick(); view.input(1).props.onChange({ target: { value: 'speed' } });
    view.button('提交回答').props.onClick(); await settle();
    assert.deepEqual(sent, [['t1', 'rs1', 'r4', { answers: { constructor: 'SQLite', toString: 'speed' } }]]);
  } finally { view.done(); }
  const odd = cardView(request({ kind: 'toString', title: '' }), {});
  try { assert.equal(odd.tree().find(node => node.type === 'strong').props.children, '它在等你的回答'); } finally { odd.done(); }
});

// ---- the grid cell ------------------------------------------------------------------------------------------------------------------
function gridMarkup(terminals, { focused = false, native = [], moved = [], handoffs = [], roleNotice } = {}) {
  const marker = (name, props) => React.createElement('div', { className: name, 'data-terminal': props.terminalId ?? props.id, 'data-phase': props.switchState?.phase ?? '' });
  const load = makeLoader({
    './LeadStart': { LeadStart: props => marker('start-stub', props) }, './TerminalPane': { TerminalPane: props => marker('pane-stub', props) },
    '../workspace/useProjectReorder': { TERMINAL_SPLITS: {}, useReorder: () => ({}) },
    '../native-session/NativeSessionView': { NativeSessionView: props => marker('native-stub', props) }, '../native-session/NativePathNote': { NativePathNote: props => marker('note-stub', props) },
    '../native-session/draft-handoff.ts': { useHandoff: (id, session, state) => { handoffs.push([id, session, state?.phase ?? null]); return {}; } },
    '../native-session/native-store.ts': { useNativeValue: select => select(new Map(native.map(id => [id, { shown: true }]))), nativeShown: entry => !!entry?.shown, ensureNativeSession() {} },
  });
  return renderToStaticMarkup(React.createElement(load('features/terminal/ProjectTerminals.tsx').ProjectTerminals, { project: { id: 'p', name: 'P', kind: 'local', terminals }, roleNotice, focused, fontSize: 13, activeId: null, setActiveId() {}, onExpand() { throw new Error('expanded'); }, onAction: async () => {}, onError() {}, onOpenLink() {} }));
}
const terminal = (id, patch = {}) => ({ id, title: id, sessionId: null, status: 'stopped', cliActive: false, agentStarting: false, needsInput: null, ...patch });

test('a native session takes the card’s cell where a terminal would, with no lead start; a running terminal shows its terminal', () => {
  const small = gridMarkup([terminal('t1')], { native: ['t1'] });
  assert.match(small, /class="native-stub" data-terminal="t1"/); assert.doesNotMatch(small, /start-stub|pane-stub/); assert.match(small, /data-reading="true"/);
  assert.match(gridMarkup([terminal('t1')]), /start-stub/, 'without a session the lead start stays');
  const back = gridMarkup([terminal('t1', { sessionId: 's1', cliActive: true })], { native: ['t1'] });
  assert.match(back, /pane-stub/); assert.match(back, /class="note-stub" data-terminal="t1"/); assert.doesNotMatch(back, /native-stub/, 'a terminal that runs shows the terminal, not the old native view');
  const both = gridMarkup([terminal('t1'), terminal('t2')], { focused: true, native: ['t2'] });
  assert.deepEqual([(both.match(/native-stub/g) ?? []).length, (both.match(/start-stub/g) ?? []).length], [1, 1], 'an expanded project: the native split beside the one still to be started');
});

test('the notice of the first role stands over its own card, above the end of the conversation and never over the message box', () => {
  const grid = gridMarkup([terminal('t1'), terminal('t2')], { focused: true, native: ['t1', 't2'], roleNotice: { terminalId: 't2', message: '角色说明', dismiss() {} } });
  assert.match(grid, /data-terminal="t2" data-phase=""><\/div><div class="native-toast native-toast-dismissible" role="status">/, 'right in its split, where the rule below places it');
  assert.equal(grid.match(/native-toast-dismissible/g).length, 1);
  assertRule(readCss('src/features/native-session/native-panel.css'), '.terminal-split-body > .native-toast', { bottom: 'calc(anchor(--conversation-end bottom, 0px) + 12px)' });
});

test('why a switch failed wraps in the path note and is never cut', () => {
  const words = readCss('src/features/native-session/native-session.css').rule('.native-path-summary > span');
  assert.deepEqual(['overflow', 'text-overflow', 'white-space'].map(property => words[property]), [undefined, undefined, undefined]);
  assert.equal(words['overflow-wrap'], 'anywhere');
});

// ---- guards -------------------------------------------------------------------------------------------------------------------------
test('the native view writes to no terminal, never expands a project, and reaches the main process only through the bridge file', () => {
  const folder = 'src/features/native-session';
  const files = fs.readdirSync(path.join(src, 'features/native-session')).filter(file => /\.tsx?$/.test(file));
  const forbidden = ['writeTerminal', 'startTerminal', 'closeTerminal',
    'readClipboard', 'onExpand', 'expandProject', 'console', 'localStorage', 'sessionStorage'];
  // The copies of unsent drafts that outlive a reload and a restart are the one thing kept in the page's storage, and only that file writes them.
  const allowed = file => file === 'draft-keep.ts' ? ['sessionStorage', 'localStorage'] : [];
  for (const file of files) assert.deepEqual(identifiers(folder + '/' + file, forbidden.filter(name => !allowed(file).includes(name))), [], file);
  const windowBridge = node => ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
    && node.expression.text === 'window' && node.name.text === 'agentrix';
  assert.deepEqual(files.filter(file => sourceNodes(folder + '/' + file, windowBridge).length), ['native-bridge.ts']);
});

test('interventions have no planner relay sender or mounted renderer listener', () => {
  assert.equal(fs.existsSync(path.join(src, 'features/agents/parent-relay.ts')), false);
  assert.deepEqual(identifiers('src/App.tsx', ['startParentRelay']), []);
});

test('a failed switch offers its unsent text for copying without submitting it or claiming delivery', async () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const text = 'keep this draft\n保留原文', copied = [], dismissed = [];
  const model = applyEvents(emptyModel(), [
    ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'already sent' } }, { itemId: 'old' }),
    ev('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text, clientMessageId: 'draft', unsent: true } }, { itemId: 'draft' }),
    ev('input.receipt', { clientMessageId: 'draft', status: 'rejected' }),
  ]).model;
  const entry = { model, dismissed: null, handoff: null }, failed = switchState({ phase: 'rolling-back', reason: '终端没有启动' });
  let shown = true;
  const harness = hookHarness('src/features/native-session/NativePathNote.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill }, './native-session.css': {},
    './native-store.ts': { useNativeEntries: () => new Map([['t1', entry]]), useNativeEntry: id => (id === 't1' ? entry : undefined),
      resolveSwitch: load('features/native-session/native-store.ts').resolveSwitch, useSwitchNoteShown: () => shown, dismissSwitchNote: id => dismissed.push(id) },
    './native-words': words(), './native-bridge.ts': { copyNativeText: async value => { copied.push(value); return { ok: true }; } },
  });
  try {
    const nodes = () => elements(harness.render('NativePathNote', { terminalId: 't1', switchState: failed }).result);
    const box = nodes().find(node => node.type === 'textarea');
    assert.equal(box.props.readOnly, true); assert.equal(box.props.value, text);
    assert.equal(nodes().filter(node => node.type === 'textarea').length, 1, 'sent messages are not recovery drafts');
    assert.equal(model.receipts.draft, 'rejected');
    nodes().find(node => node.type === 'button' && node.props.children === '复制未发送的消息').props.onClick(); await settle();
    assert.deepEqual(copied, [text]); assert.equal(model.receipts.draft, 'rejected', 'copying never changes delivery');
    nodes().find(node => node.type === 'button' && node.props.title === '知道了').props.onClick();
    assert.deepEqual(dismissed, ['t1']);
    shown = false; assert.equal(harness.render('NativePathNote', { terminalId: 't1', switchState: failed }).result, null);
  } finally { harness.dispose(); }
});

// ---- the acceptance fixes -----------------------------------------------------------------------------------------------------------
test('the requests and the switch question stand at the end of the timeline on the agent’s own content edge, and a request grows in the conversation instead of scrolling inside its card', async () => {
  const html = await viewHtml(richSession), content = html.slice(html.indexOf('reading-content'), html.indexOf('class="reading-composer"'));
  assert.match(content, /<div class="native-tail">/); assert.ok(content.indexOf('reading-step is-agent') < content.indexOf('native-tail'), 'the request waits at the end of the conversation');
  assert.doesNotMatch(html, /reading-choice-host|native-summary|native-requests/, 'no host below the conversation whose card would scroll inside it');
  const css = readCss('src/features/native-session/native-session.css');
  assertRule(css, '.native-tail', { 'margin-left': 'var(--reading-inset)' }, 'the same left edge as the reply text and the tool pills');
  assertRule(css, '.native-tail .native-request', { 'max-height': 'none', overflow: 'visible' }, 'the base card’s 45vh cap and scrollbar are off');
  assert.doesNotMatch(await viewHtml(ev => [ev('session.state', { state: 'idle', reason: null })]), /native-tail/, 'nothing to show, no empty wrapper');
});

test('only what the reading view does not have stays in native-session.css', () => {
  const css = readCss('src/features/native-session/native-session.css');
  const classes = new Set(css.blocks.flatMap(({ selector }) => selector.match(/\.native-[a-z-]+/g) ?? []));
  assert.deepEqual([...classes].sort(), ['.native-ask', '.native-ended', '.native-error', '.native-limit', '.native-path-note', '.native-path-summary', '.native-preview', '.native-request', '.native-switch', '.native-switch-question', '.native-switch-text', '.native-tail', '.native-unsent'].sort(),
    'no header, step, receipt, diff or plan style of its own');
});

test('a new request pulls the view to it even when the owner had scrolled up; an ordinary step does not', () => {
  const view = sessionView(idle, {});
  try {
    view.tree(); assert.equal(view.toBottom.length, 0);
    view.show([...idle(view.ev), view.ev('item.delta', { channel: 'text', text: 'one' }, { itemId: 'a1' })]); view.tree();
    assert.equal(view.toBottom.length, 0, 'an ordinary step is followed only by the reading view’s own stick-to-bottom');
    view.show([...idle(view.ev), view.ev('request.opened', { requestId: 'r1', kind: 'command', title: 'Run it' })]); view.tree();
    assert.equal(view.toBottom.length, 1, 'a request waiting for the owner is brought into view');
  } finally { view.done(); }
});

test('跳到最新消息 goes there at once, whatever the motion setting; the feed draws the groups the window counts, grouped once', () => {
  const view = sessionView(ev => [...idle(ev), ev('item.delta', { channel: 'text', text: 'one' }, { itemId: 'a1' })], {}, { scrolledUp: true });
  const root = document.documentElement.dataset, before = root.motion;
  try {
    const jump = () => view.find(node => node.type === 'button' && node.props['aria-label'] === '跳到最新消息').props.onClick();
    for (const motion of ['smooth', 'off']) { root.motion = motion; jump(); }
    assert.equal(view.toBottom.length, 2);
    const { entries, grouped } = view.feed();
    assert.deepEqual([grouped, view.feed().grouped === grouped], [view.parts.blocks(entries, true), true], 'the window’s own groups, kept while the conversation stays');
  } finally { view.done(); if (before === undefined) delete root.motion; else root.motion = before; }
});

test('a "!" command’s folder reads as its last two parts on one line with the whole path as the tooltip of its card’s line', async () => {
  const { shortPath } = words(), cwd = '/home/someone/work/very/long/path/to/the/project';
  assert.deepEqual([shortPath('/work'), shortPath('C:\\Users\\someone\\work\\very\\long\\path\\project\\sub'), shortPath(cwd)], ['/work', '…\\project\\sub', '…/the/project']);
  const html = await viewHtml(ev => [ev('session.state', { state: 'running', reason: null }),
    ev('item.upsert', { kind: 'command', status: 'in_progress', content: { command: 'npm test', cwd } }, { itemId: 'shell:k' })]);
  assert.ok(html.includes('…/the/project')); assert.doesNotMatch(html.replace(/ title="[^"]*"/g, ''), /\/home\/someone/, 'the folder’s head is not drawn');
});

test('the message box’s hint is the longest that fits, never a cut one; its name stays when none does', async () => {
  try {
    fit.index = 0; assert.match(await viewHtml(ev => idle(ev)), /placeholder="给它发消息 · Enter 发送，Shift\+Enter 换行"/);
    fit.index = 9; assert.match(await viewHtml(ev => idle(ev)), /<textarea(?=[^>]* placeholder="")[^>]* aria-label="[^"]+"/);
  } finally { fit.index = 0; }
});

// ---- the API usage card -------------------------------------------------------------------------------------------------------------
const words = () => load('features/native-session/native-words.ts');
const usageOf = (patch = {}) => ({
  month: '2026-11', apiRecords: true, todayUsdMicros: 1_230_000, monthUsdMicros: 12_400_000, estimated: true,
  agents: {
    claude: { path: 'api', reason: null, next: { path: 'api', reason: null }, connection: { kind: 'api', source: 'session init: ANTHROPIC_API_KEY', observedAt: 1 }, limits: { state: 'ready', limitsById: {}, ordinaryUsageAllowed: true } },
    codex: { path: 'native', reason: null, next: { path: 'native', reason: null }, connection: { kind: 'subscription', source: 'account/read: ChatGPT login', observedAt: 1 }, limits: { state: 'ready', ordinaryUsageAllowed: true, limitsById: { codex: { limitName: 'Codex', primary: { usedPercent: 40, windowDurationMins: 300, resetsAtMs: Date.now() + 3600_000 }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAtMs: null } } } } },
  }, ...patch,
});

// The terminal in view when none runs an agent: no current agent, so no section has a context length or a round.
const quietTerminal = { id: 't1', agent: 'claude', cliActive: false, sessionId: null, agentUsage: null };
async function usageHtml(bridge, terminal = quietTerminal, projectId = 'p1') {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: bridge ? { nativeSession: bridge } : {} } });
  const harness = hookHarness('src/features/agents/ApiUsage.tsx', { './i18n': { t: fill }, './native-store.ts': { useUsageRevision: () => 0 }, './native-words': words(), './Metric': load('features/agents/Metric.tsx'), './native-billing-link.ts': load('features/native-session/native-billing-link.ts'), './activity-pane.css': {} });
  try {
    harness.render('ApiUsage', { terminal, projectId }); await sleep(30);
    return renderToStaticMarkup(harness.render('ApiUsage', { terminal, projectId }).result);
  } finally { harness.dispose(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; }
}

// What the block no longer shows for any agent: a connection row, its words or its source.
const NO_CONNECTION = /<dt>连接<\/dt>|已连接 API|订阅（Claude Code 登录）|ChatGPT 订阅|Antigravity 登录|account\/read|session init/;
const usageSection = (html, agent) => {
  const section = html.match(new RegExp(`<section class="api-agent" aria-label="${agent}">([\\s\\S]*?)</section>`));
  assert.ok(section, `${agent} has its own named section`);
  return section[1];
};

test('a quota change reported for one project makes only that project’s usage card read again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window'), store = load('features/native-session/native-store.ts');
  const bridge = { onEvent: () => () => {}, snapshot: async () => ({ ok: true, value: null }), usage: async id => { reads.push(id); return { ok: true, value: usageOf() }; }, onUsageChanged: listener => { bridge.changed = listener; return () => {}; } }, reads = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { agentrix: { nativeSession: bridge } }) });
  const mount = projectId => {
    const harness = hookHarness('src/features/agents/ApiUsage.tsx', { './i18n': { t: fill }, './native-store.ts': { useUsageRevision: id => read(() => store.useUsageRevision(id)) }, './native-words': words(), './Metric': load('features/agents/Metric.tsx'), './native-billing-link.ts': load('features/native-session/native-billing-link.ts'), './activity-pane.css': {} });
    harness.render('ApiUsage', { terminal: quietTerminal, projectId }); return harness;
  };
  try {
    store.ensureNativeSession('t1'); await settle();
    const [a, b] = [mount('a'), mount('b')];
    t.mock.timers.tick(0); await settle();
    assert.deepEqual(reads.sort(), ['a', 'b'], 'each card reads once when it opens');
    reads.length = 0; bridge.changed({ projectId: 'a' });
    for (const harness of [a, b]) harness.render('ApiUsage', { terminal: quietTerminal, projectId: harness === a ? 'a' : 'b' });
    t.mock.timers.tick(1000); await settle();
    assert.deepEqual(reads, ['a'], 'project b did not read again for project a’s report');
    a.dispose(); b.dispose();
  } finally { store.disposeNativeStore(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; }
});

test('a burst of quota changes is read at most once a second and never moves the minute timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window'), store = load('features/native-session/native-store.ts'), reads = [];
  const bridge = { onEvent: () => () => {}, snapshot: async () => ({ ok: true, value: null }), usage: async () => { reads.push(Date.now()); return { ok: true, value: usageOf() }; }, onUsageChanged: listener => { bridge.changed = listener; return () => {}; } };
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { agentrix: { nativeSession: bridge } }) });
  const harness = hookHarness('src/features/agents/ApiUsage.tsx', { './i18n': { t: fill }, './native-store.ts': { useUsageRevision: id => read(() => store.useUsageRevision(id)) }, './native-words': words(), './Metric': load('features/agents/Metric.tsx'), './native-billing-link.ts': load('features/native-session/native-billing-link.ts'), './activity-pane.css': {} });
  const render = () => harness.render('ApiUsage', { terminal: quietTerminal, projectId: 'a' });
  try {
    store.ensureNativeSession('t1'); await settle(); render();
    t.mock.timers.tick(0); await settle();
    assert.equal(reads.length, 1, 'the card reads when it opens');
    // Ten changes, 300 ms apart: the first waits out the window opened by the opening read, then at most one read per second.
    for (let n = 0; n < 10; n++) { t.mock.timers.tick(300); bridge.changed({ projectId: 'a' }); render(); await settle(); }
    t.mock.timers.tick(1000); await settle();
    const burst = reads.slice(1);
    assert.ok(burst.length >= 2, `the burst was read ${burst.length} times`);
    assert.ok(burst.every((at, index) => index === 0 ? at - reads[0] >= 1000 : at - burst[index - 1] >= 1000), 'two reads are never closer than a second');
    assert.ok(burst.length <= 4, 'ten changes in three seconds do not cost ten reads');
    // The minute timer started with the card: it fires at 60 s whatever the changes did.
    reads.length = 0; t.mock.timers.tick(60_000 - 4000); await settle();
    assert.deepEqual(reads, [60_000], 'the 60 s read comes on time, as if no change had happened');
  } finally { harness.dispose(); store.disposeNativeStore(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; }
});

test('Codex shows no connection row while legacy terminal snapshots require app-server restoration', async () => {
  const usage = async () => ({ ok: true, value: usageOf() });
  for (const sessionId of ['legacy-pty', null]) {
    const html = await usageHtml({ usage }, terminal('codex-billing', { agent: 'codex', cliActive: true, sessionId }));
    const codex = usageSection(html, 'Codex');
    assert.doesNotMatch(codex, NO_CONNECTION);
    assert.doesNotMatch(codex, /<span>终端<\/span>/);
    assert.match(codex, sessionId ? /需用原生模式恢复/ : /<span>原生模式<\/span>/);
    assert.doesNotMatch(codex, /app-server|SDK/);
  }
});

test('the usage block groups Claude and Codex separately: only a channel row, and one spend row under an API connection, the subscription bars under a subscription, the last switch under its agent', async () => {
  const asked = [];
  const html = await usageHtml({ usage: async projectId => { asked.push(projectId); return { ok: true, value: usageOf() }; } });
  const claude = usageSection(html, 'Claude'), codex = usageSection(html, 'Codex');
  const labels = section => [...section.matchAll(/<dt>([^<]+)<\/dt>/g)].map(match => match[1]);
  assert.deepEqual(asked, ['p1'], 'the read is scoped to the project in view');
  assert.match(html, /<h3 class="activity-card-title">运行方式与额度<\/h3>/);
  assert.match(claude, /<h4[^>]*><svg[^>]*agent-brand-claude[^>]*>.*<\/svg>Claude<\/h4>/);
  assert.match(codex, /<h4[^>]*><svg[^>]*agent-brand-codex[^>]*>.*<\/svg>Codex<\/h4>/);
  assert.deepEqual(labels(claude), ['通道']); assert.deepEqual(labels(codex), ['通道']);
  assert.ok(codex.includes('<dt>通道</dt><dd><span>原生模式</span></dd>'), 'who pays and which way it runs are told apart');
  assert.ok(claude.includes('<dt>通道</dt><dd><span>原生模式</span></dd>'));
  assert.doesNotMatch(html, /最近切换/, 'the owner asked for no last-switch row, even after a switch');
  assert.doesNotMatch(html, /新会话/, 'the new-session row is gone, and so is the route it showed');
  assert.doesNotMatch(claude + codex, NO_CONNECTION, 'the connection row is gone, and its source with it');
  // An API connection: the spend of today and this month as one row of information, with no bar and no limit, never the subscription windows.
  assert.match(claude, /<span class="activity-metric-label">API 花费<\/span><small>今天 \$1\.23 · 本月 \$12\.40<\/small>/);
  assert.doesNotMatch(claude, /role="meter"|月预算|未设置|今日|估算|在控制台核对/, 'no budget, no bar, and no standalone console button');
  assert.doesNotMatch(claude, /5 小时额度|每周额度|额度来自/);
  // A subscription: the two windows as the same bars, never spend.
  assert.match(codex, /<span class="activity-metric-label">5 小时额度<\/span>[\s\S]*?aria-valuenow="40"[\s\S]*?<b[^>]*>40%<\/b><small>[^<]+ 重置<\/small>/);
  assert.match(codex, /<span class="activity-metric-label">每周额度<\/span>[\s\S]*?aria-valuenow="10"[\s\S]*?<b[^>]*>10%<\/b>/);
  assert.doesNotMatch(codex, /API 花费|最近切换/);
});

test('the usage block says 未知 for what nobody gave and keeps a real zero as $0.00', async () => {
  // Connection not known (an older main, or nothing running): the allowance says so, no channel is guessed, and nothing is measured.
  const unknown = await usageHtml({ usage: async () => ({ ok: true, value: usageOf({ todayUsdMicros: 0, monthUsdMicros: null, agents: {
    claude: { path: null, reason: null, next: { path: null, reason: null }, limits: null }, codex: { path: 'terminal', reason: null, limits: { state: 'rate_limited' } } } }) }) });
  for (const agent of ['Claude', 'Codex']) {
    const section = usageSection(unknown, agent);
    assert.doesNotMatch(section, /<dt>(?:连接|通道)<\/dt>/, 'no connection row, and no channel nobody gave');
    assert.match(section, /<dt>额度<\/dt><dd><span>未知<\/span><\/dd>/, 'not connected or not known: 额度 未知');
    assert.doesNotMatch(section, /activity-metrics|role="meter"|API 花费|5 小时额度/);
  }
  assert.doesNotMatch(unknown, /最近切换|还没有切换过|新会话/);
  // An API connection: a real zero is $0.00; a missing amount is 未知; the spend never has a bar.
  const api = patch => usageHtml({ usage: async () => ({ ok: true, value: usageOf({ ...patch }) }) });
  const none = await api({ todayUsdMicros: 0, monthUsdMicros: null });
  assert.match(none, /<span class="activity-metric-label">API 花费<\/span><small>今天 \$0\.00 · 本月 未知<\/small>/); assert.doesNotMatch(usageSection(none, 'Claude'), /role="meter"|月预算|未设置/);
  assert.match(await api({ todayUsdMicros: null, monthUsdMicros: 12_400_000 }), /<small>今天 未知 · 本月 \$12\.40<\/small>/);
  // However large the month is, nothing turns it into a share or a warning: nothing is measured against a limit.
  assert.doesNotMatch(usageSection(await api({ monthUsdMicros: 4_500_000_000 }), 'Claude'), /is-warn|role="meter"/);
  // A rate-limited subscription with no window says so rather than a number.
  const limited = usageOf({  }); limited.agents.codex.limits = { state: 'rate_limited', limitsById: {} };
  assert.match(usageSection(await usageHtml({ usage: async () => ({ ok: true, value: limited }) }), 'Codex'), /<small>已限流，恢复时间未知<\/small>/);
});

test('the usage block distinguishes no API records from records with unknown or zero spend, and Codex on the API has none to show', async () => {
  const html = await usageHtml({ usage: async () => ({ ok: true, value: usageOf({ apiRecords: false, todayUsdMicros: null, monthUsdMicros: null }) }) });
  assert.doesNotMatch(usageSection(html, 'Claude'), /API 花费|API 用量记录|估算|今日|本月|role="meter"|最近切换/);
  assert.doesNotMatch(usageSection(html, 'Codex'), /API 用量记录/);
  // Codex through the API: the same words and no spend row (there is no spend record of its own).
  const codexApi = usageOf({  }); codexApi.agents.codex.connection = { kind: 'api', source: 'account/read: API key', observedAt: 1 };
  const codex = usageSection(await usageHtml({ usage: async () => ({ ok: true, value: codexApi }) }), 'Codex');
  assert.doesNotMatch(codex, /API 花费|API 用量记录|5 小时额度|每周额度|role="meter"/);
});

test('the allowance of each agent follows its connection: the current session’s agent shows its windows and no round, windows come from main with the session’s own as fallback', async () => {
  const future = Date.now() + 3600_000, tokens = { input: 496000, cached: 476000, output: 5100 };
  const current = (agent, extra = {}) => ({ id: 't1', agent, cliActive: true, sessionId: null, agentStartedAt: 1, agentUsage: { provider: null, limits: [], context: { used: 170000, window: 1000000 }, round: tokens, total: null, ...extra } });
  const usage = usageOf(), sub = { kind: 'subscription', source: null, observedAt: 1 };
  usage.agents.claude = { ...usage.agents.claude, connection: sub, limits: null };
  // The session's agent without windows from main falls back to what its own records gave; the other agent has neither context nor round.
  const fallback = await usageHtml({ usage: async () => ({ ok: true, value: usage }) }, current('claude', { limits: [{ minutes: 300, percent: 20, resetsAt: future }, { minutes: 10080, percent: 26, resetsAt: future }], limitsAt: Date.now(), limitsFrom: 'Claude Code' }));
  const claude = usageSection(fallback, 'Claude'), codex = usageSection(fallback, 'Codex');
  const order = ['<dt>通道</dt><dd><span>原生模式</span>', '5 小时额度', '每周额度'].map(text => claude.indexOf(text));
  assert.ok(order.every((position, i) => position >= 0 && (!i || position > order[i - 1])), 'the channel, then the two windows');
  assert.doesNotMatch(claude, /本轮|本次对话/, 'no round or conversation row');
  assert.doesNotMatch(claude, /额度来自|本次对话的总量/, 'no line says where the numbers come from or that the total is in earlier records');
  assert.match(claude, /aria-valuenow="20"/); assert.match(claude, /aria-valuenow="26"/); assert.doesNotMatch(claude, /aria-valuenow="17"|上下文长度/, 'no context length');
  assert.doesNotMatch(claude, /API 花费/, 'a subscription has no spend');
  assert.doesNotMatch(codex, /上下文长度|>本轮<|>本次对话</, 'the other agent has no context or round');
  assert.match(codex, /5 小时额度/);
  // Windows from main come first: the session's own numbers do not replace them.
  const main = usageOf({  }); main.agents.claude = { ...main.agents.claude, connection: sub, limits: { state: 'ready', observedAtMs: Date.now(), limitsById: { five: { primary: { usedPercent: 33, windowDurationMins: 300, resetsAtMs: future }, secondary: null } } } };
  const preferred = usageSection(await usageHtml({ usage: async () => ({ ok: true, value: main }) }, current('claude', { limits: [{ minutes: 300, percent: 20, resetsAt: future }] })), 'Claude');
  assert.match(preferred, /aria-valuenow="33"/); assert.doesNotMatch(preferred, /aria-valuenow="20"/); assert.doesNotMatch(preferred, /额度来自/);
  // A window nobody measured or past its reset time shows 未知 while it waits for a fresh reading.
  const odd = usageOf({  }); odd.agents.codex.limits = { state: 'stale', limitsById: { a: { primary: { usedPercent: null, windowDurationMins: 300, resetsAtMs: null }, secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAtMs: Date.now() - 1000 } } } };
  const staleHtml = usageSection(await usageHtml({ usage: async () => ({ ok: true, value: odd }) }), 'Codex');
  assert.match(staleHtml, /<span class="activity-metric-label">5 小时额度<\/span><b[^>]*>未知<\/b>/); assert.doesNotMatch(staleHtml, /<b[^>]*>0%<\/b>/);
  assert.match(staleHtml, /<span class="activity-metric-label">每周额度<\/span><b>未知<\/b><small>已到重置时间，等待更新<\/small>/);
  assert.doesNotMatch(staleHtml, /已重置，等待更新/, 'a reset time alone is no reset'); assert.match(staleHtml, /数据可能已过期/);
  // Not connected: 额度 未知 and nothing to measure, even for the session's own agent.
  const idle = usageOf({  }); idle.agents.codex = { ...idle.agents.codex, connection: { kind: 'none', source: null, observedAt: 1 }, limits: null };
  const none = usageSection(await usageHtml({ usage: async () => ({ ok: true, value: idle }) }), 'Codex');
  assert.doesNotMatch(none, /<dt>连接<\/dt>|未连接/); assert.match(none, /<dt>额度<\/dt><dd><span>未知<\/span><\/dd>/); assert.doesNotMatch(none, /role="meter"|5 小时额度/);
  assert.equal(words().nextPathWord, undefined, 'the route of the next session is not drawn any more, so its words are gone');
});

test('Claude’s channel says it runs natively, or that a session in view still holding an older terminal needs restoring; no agent has a connection row', async () => {
  assert.equal(words().connectionWord, undefined, 'the connection words are gone with their row');
  const c = kind => ({ kind, source: 'terminal: Claude Code login', observedAt: 1 });
  const channel = async (next, terminal) => {
    const html = await usageHtml({ usage: async () => ({ ok: true, value: usageOf({ agents: {
      claude: { path: next, reason: null, next: { path: next, reason: null }, limits: null, connection: c('subscription') },
      codex: { path: 'native', reason: null, next: { path: 'native', reason: null }, limits: null, connection: c('api') } } }) }) }, terminal);
    assert.doesNotMatch(html, NO_CONNECTION);
    return /<dt>通道<\/dt><dd><span>([^<]+)<\/span>/.exec(usageSection(html, 'Claude'))?.[1] ?? null;
  };
  const session = sessionId => ({ id: 't1', agent: 'claude', cliActive: true, sessionId, nativeMode: sessionId ? undefined : 'claude-sdk', agentUsage: { limits: [] } });
  assert.equal(await channel('api', session('s1')), '需用原生模式恢复', 'a session in view from an older version still holds a terminal');
  assert.equal(await channel('api', session(null)), '原生模式');
  assert.equal(await channel('api'), '原生模式');
  assert.equal(await channel(null), null, 'nobody said: no channel row');
});

test('an account signed in while the agent has no main session names its plan and never claims 已连接; none and unknown never read as signed in; the bars and spend stay, the context and tokens are not made up', async () => {
  const c = (kind, active) => ({ kind, source: 'src', observedAt: 1, ...(active === undefined ? {} : { active }) });
  const base = usageOf(), idle = usageOf({ agents: {
    claude: { ...base.agents.claude, connection: c('api', false) },
    codex: { ...base.agents.codex, connection: c('subscription', false), limits: { ...base.agents.codex.limits, observedAtMs: Date.now() - 60_000 } } } });
  const html = await usageHtml({ usage: async () => ({ ok: true, value: idle }) }), claude = usageSection(html, 'Claude'), codex = usageSection(html, 'Codex');
  assert.doesNotMatch(claude + codex, NO_CONNECTION, 'the plan is told by its bars or spend, not by a connection row');
  assert.doesNotMatch(html, /未开会话/, 'a sub-agent may be running on this account, so no session is not something the pane can say');
  assert.match(codex, /5 小时额度[\s\S]*?aria-valuenow="40"/); assert.match(codex, /每周额度/); assert.doesNotMatch(codex, /额度来自/);
  assert.match(claude, /API 花费/); assert.doesNotMatch(claude, /月预算/);
  assert.doesNotMatch(claude + codex, /上下文长度|本轮|本次对话|<dt>额度<\/dt>/, 'these signed-in accounts have no session: no context, no round, no empty row');
  const signed = { ...base.agents.codex, connection: c('api', false) }, codexApi = usageSection(await usageHtml({ usage: async () => ({ ok: true, value: usageOf({ agents: { ...base.agents, codex: signed } }) }) }), 'Codex');
  assert.doesNotMatch(codexApi, /API 用量记录|API 花费|activity-metrics/);
});

test('in English a connection test lists models and searched folders with commas, not the Chinese separator', () => {
  const i18n = load('shared/i18n.ts'), { connectionLines } = words();
  i18n.applyLanguage('en');
  try {
    const lines = connectionLines({ checkedAt: 1, key: { status: 'ok', detail: null, latencyMs: 1 }, models: ['a', 'b', 'c', 'd', 'e', 'f'],
      cli: { status: 'missing', version: null, required: '2.1.317', reason: 'not_found', searched: ['one', 'two'] }, path: 'api', reason: null });
    assert.equal(lines[1].text, 'a, b, c, d, e (6 in all)');
    assert.match(lines[2].title, /one, two/);
  } finally { i18n.applyLanguage('zh'); }
});

test('a connection test reads as four lines, each with a tone and a next step for what failed, and nothing in it can carry the key', () => {
  const { connectionLines } = words(), required = '2.1.317';
  const good = { checkedAt: 1, key: { status: 'ok', detail: null, latencyMs: 182.4 }, models: ['claude-opus-5-5', 'a', 'b', 'c', 'd', 'e', 'f'], cli: { status: 'ok', version: '2.1.317', required }, path: 'api', reason: null };
  const lines = connectionLines(good);
  assert.deepEqual(lines.map(line => [line.id, line.tone, line.label, line.text, line.hint]), [
    ['key', 'ok', '密钥', '有效 · 182 ms', null], ['models', 'ok', '可用模型', 'claude-opus-5-5、a、b、c、d 等 7 个', null],
    ['cli', 'ok', 'Claude Code', '版本 2.1.317（满足 ≥ 2.1.317）', null], ['path', 'ok', '新会话将使用', 'API 密钥', null]]);
  const bad = connectionLines({ ...good, key: { status: 'invalid', detail: 'The key was refused.', latencyMs: 40 }, models: null,
    cli: { status: 'too_old', version: '2.0.0', required }, path: 'subscription', reason: 'invalid_key' });
  assert.deepEqual(bad.map(line => [line.id, line.tone, line.text]), [['key', 'bad', '无效'], ['models', 'warn', '未知'], ['cli', 'bad', '版本 2.0.0 过低（需要 ≥ 2.1.317）'],
    ['path', 'warn', 'Claude Code 自己的登录（Pro/Max 套餐） · API 密钥无效']], 'a refused key is not the route: the sign-in is, and the line says why');
  assert.match(bad[0].hint, /检查密钥/); assert.equal(bad[0].title, 'The key was refused.'); assert.equal(bad[2].hint, '请升级 Claude Code。');
  const hint = (status, detail = null) => connectionLines({ ...good, key: { status, detail, latencyMs: null } })[0];
  assert.deepEqual(['missing', 'forbidden', 'rate_limited', 'unreachable', 'error'].map(status => [hint(status).tone, hint(status).hint !== null]), [['bad', true], ['bad', true], ['warn', true], ['bad', true], ['bad', true]]);
  assert.match(hint('forbidden').hint, /权限/); assert.match(hint('unreachable').hint, /网络/); assert.match(hint('error', 'boom').hint, /boom/);
  assert.equal(hint('rate_limited').text, '被限流', 'a failed check shows no latency');
  const odd = connectionLines({ ...good, models: [], cli: { status: 'missing', version: null, required }, path: null });
  assert.deepEqual(odd.map(line => [line.tone, line.text]), [['ok', '有效 · 182 ms'], ['warn', '没有可用模型'], ['bad', '未找到'], ['warn', '未知']]);
  assert.match(odd[2].hint, /^请安装 Claude Code 2\.1\.317 或更新的版本，装好后重新测试连接。$/);
  // Anthropic's own reason follows the refusal; a key that may not list models but answered the token count reads as working.
  const refused = connectionLines({ ...good, key: { status: 'forbidden', detail: 'x', latencyMs: 1, error: 'permission_error: key is disabled' }, models: null })[0];
  assert.equal(refused.text, '无权限'); assert.match(refused.hint, /检查网络和代理（所在地区可能不受支持）。 Anthropic：permission_error: key is disabled$/);
  const unlisted = connectionLines({ ...good, models: null, modelsForbidden: true, modelsError: 'permission_error: no list' });
  assert.deepEqual([unlisted[0].tone, unlisted[1].tone, unlisted[1].text], ['ok', 'warn', '无列表权限']);
  assert.equal(unlisted[1].hint, '这个密钥不能读取模型列表，但能正常通过验证。 Anthropic：permission_error: no list');
  assert.equal(connectionLines({ ...good, models: null, modelsForbidden: true, modelsError: null, unavailableModel: 'claude-x-1' })[1].hint,
    '这个密钥不能读取模型列表，但能正常通过验证。 模型 claude-x-1 对这个密钥不可用。');
  // A CLI that was found but failed its check says how, with the file, instead of 未找到.
  const file = 'C:\\Users\\u\\.local\\bin\\claude.exe', cliLine = cli => connectionLines({ ...good, cli: { status: 'missing', version: null, required, ...cli } })[2];
  assert.deepEqual([cliLine({ reason: 'timeout', found: file }).text, cliLine({ reason: 'timeout', found: file }).title], ['检查失败', `找到 ${file}，但运行 claude --version 超时。`]);
  assert.equal(cliLine({ reason: 'timeout', found: file }).hint, 'Claude Code 很久没有回应，请稍后重新测试连接。');
  assert.equal(cliLine({ reason: 'timeout', found: file, elapsedMs: 11500 }).title, `找到 ${file}，但运行 claude --version 12 秒后仍没有结束。`);
  assert.equal(cliLine({ reason: 'failed', found: file, error: 'EPERM' }).title, `找到 ${file}，但无法运行它（EPERM）。`);
  assert.equal(cliLine({ reason: 'failed', found: file }).hint, '请重新安装 Claude Code，或检查安全软件是否拦截。', 'one thing to do; what was found is in the tooltip');
  assert.equal(cliLine({ reason: 'unreadable', found: file }).title, `找到 ${file}，但它没有输出版本号。`);
  assert.equal(cliLine({ reason: 'failed' }).hint, '检查 Claude Code 时出错，请重试。');
  assert.deepEqual([cliLine({ reason: 'not_found' }).text, cliLine({ reason: 'not_found' }).title], ['未找到', null]);
  // None found says where main looked; an npm package without its native program says why and how to install the native one.
  const searched = ['~\\.local\\bin', '~\\.claude\\local', '~\\AppData\\Local\\Microsoft\\WinGet\\Links'];
  assert.equal(cliLine({ reason: 'not_found', pathFolders: 14, searched }).title,
    '已查找 PATH 里的 14 个目录，以及 ~\\.local\\bin、~\\.claude\\local、~\\AppData\\Local\\Microsoft\\WinGet\\Links。');
  assert.equal(cliLine({ reason: 'not_found', searched: ['~/.local/bin'] }).title, '已查找 ~/.local/bin。');
  const incomplete = 'D:\\nodejs22\\node_modules\\@anthropic-ai\\claude-code', npm = cliLine({ reason: 'not_found', pathFolders: 14, searched, incomplete });
  assert.deepEqual([npm.text, npm.tone], ['安装不完整', 'bad']);
  assert.equal(npm.title, `找到用 npm 安装的 Claude Code（${incomplete}），但里面没有原生程序：npm 跳过了它的安装步骤（npm 12 默认跳过，--ignore-scripts 或 --omit=optional 也会）。`);
  assert.equal(npm.hint, '请改用官方安装器安装 Claude Code：在 PowerShell 运行 irm https://claude.ai/install.ps1 | iex，装好后重新测试连接。');
  assert.match(cliLine({ reason: 'not_found', incomplete: '~/.npm-global/lib/node_modules/@anthropic-ai/claude-code' }).hint, /在终端运行 curl -fsSL https:\/\/claude\.ai\/install\.sh \| bash，/);
  // A found CLI says where it came from and its file (main writes home as ~); a via this view does not know reads 其他位置.
  const okLine = cli => connectionLines({ ...good, cli: { status: 'ok', version: '2.1.322', required, ...cli } })[2];
  const home = String.raw`~\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`, tools = String.raw`C:\Tools\claude.exe`;
  assert.deepEqual([okLine({}).text, okLine({}).hint, okLine({}).tone], ['版本 2.1.322（满足 ≥ 2.1.317）', null, 'ok']);
  const npmLine = okLine({ via: 'npm', fileShown: home });
  assert.deepEqual([npmLine.text, npmLine.hint, npmLine.title, npmLine.tone], ['版本 2.1.322（满足 ≥ 2.1.317） · 来自 npm 全局安装', home, home, 'ok']);
  assert.deepEqual(['path', 'npm', 'platform-package', 'local-bin', 'claude-local', 'winget', 'registry-path', 'system', 'someday'].map(via => okLine({ via }).text.split(' · ')[1]),
    ['来自 PATH', '来自 npm 全局安装', '来自 npm 平台包', '来自 官方安装器', '来自 旧版本地安装', '来自 WinGet', '来自 系统 PATH（注册表）', '来自 系统目录', '来自 其他位置']);
  // The terminal runs another install than native mode: a warning whose main line is the native one, the reason in a sentence,
  // and each install a block of its own (label, version and way, file on its own line).
  const split = okLine({ via: 'local-bin', fileShown: '~/.local/bin/claude', notice: 'cli_split_versions', split: { terminal: { version: '2.1.200', via: 'path', fileShown: tools } } });
  assert.deepEqual([split.tone, split.text], ['warn', '原生 · 版本 2.1.322（满足 ≥ 2.1.317） · 来自 官方安装器']);
  assert.equal(split.hint, '终端和原生用的不是同一个 Claude Code：终端的版本低于 2.1.317，原生改用了另一份安装');
  assert.deepEqual(split.blocks, [{ label: '终端', text: '版本 2.1.200 · 来自 PATH', file: tools }, { label: '原生', text: '版本 2.1.322 · 来自 官方安装器', file: '~/.local/bin/claude' }]);
  assert.equal(okLine({ via: 'path', fileShown: 'x', split: { terminal: { version: null, via: 'path', fileShown: 'y' } } }).blocks, undefined, 'a split without the notice is not announced');
  assert.deepEqual(okLine({ notice: 'cli_split_versions', split: { terminal: { version: null, via: 'npm', fileShown: 'y' } } }).blocks.map(block => [block.label, block.text, block.file]),
    [['终端', '版本未知 · 来自 npm 全局安装', 'y'], ['原生', '版本 2.1.322', null]]);
  assert.equal(connectionLines({ ...good, cli: { status: 'missing', version: null, required, reason: 'failed' }, path: 'api', reason: 'native_cli_unverified' })[3].text,
    'API 密钥 · Claude Code 检查没有通过，无法通过 API 运行');
  // The billing line says why and what to check; the path line only the consequence, so the card says the reason once.
  const why = { text: 'Claude Code 的托管策略配置了 apiKeyHelper。（{detail}）', values: { detail: 'tokenSource=apiKeyHelper' } };
  const billed = connectionLines({ ...good, billing: { status: 'mismatch', source: 'ANTHROPIC_API_KEY', reported: { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'apiKeyHelper' }, detail: why },
    path: 'api', reason: 'billing_identity_mismatch' });
  assert.deepEqual([billed[3].tone, billed[3].text, billed[3].title, billed[3].hint], ['bad', '密钥脚本提供的密钥', 'apiKeyHelper', 'Claude Code 的托管策略配置了 apiKeyHelper。（tokenSource=apiKeyHelper）']);
  assert.equal(billed[4].text, 'API 密钥 · Claude Code 没有使用这个密钥');
  assert.equal(JSON.stringify(billed).split('托管策略').length, 2, 'the reason appears once');
  const unread = connectionLines({ ...good, billing: { status: 'unknown', source: null, detail: { text: '没有找到能用的 Claude Code，无法确认计费来源。', values: {} } }, path: 'api', reason: 'billing_unconfirmed' });
  assert.deepEqual([unread[3].text, unread[3].hint, unread[4].text], ['未知', '没有找到能用的 Claude Code，无法确认计费来源。', 'API 密钥 · 无法确认 Claude Code 的计费来源']);
  assert.doesNotMatch(JSON.stringify([lines, bad, odd]), /sk-ant/);
});

test('in English the sentences main writes for a console balance and a billing mismatch are English wherever they show', () => {
  const words = load('features/native-session/native-words.ts'), i18n = load('shared/i18n.ts'), zh = /[一-鿿]/;
  const credits ='控制台余额不足，请到 Claude Console 的 Billing 充值。';
  const mismatch = 'Claude API 计费身份不符（apiKeySource=missing）。', managed = 'Claude Code 没有使用 API 密钥，可能在用 claude.ai 登录或云服务商的凭据。请检查 Claude Code 的登录方式和环境变量。（apiKeySource=none）';
  const test = patch => ({ checkedAt: 1, key: { status: 'ok', detail: null, latencyMs: 1 }, models: ['m'], cli: { status: 'ok', version: '2.1.317', required: '2.1.317' }, path: 'api', reason: null, ...patch });
  i18n.applyLanguage('en');
  try {
    assert.deepEqual([credits, mismatch, managed].map(words.reasonWords), [
      'Your Claude Console credit balance is too low. Add credits under Billing in the Claude Console.', 'Claude API billing identity mismatch (apiKeySource=missing).',
      'Claude Code uses no API key; it may be using a claude.ai login or a cloud provider\'s credentials. Check how Claude Code signs in and its environment variables. (apiKeySource=none)']);
    const failed = words.switchNote({ phase: 'stable', outcome: 'failed', current: 'api', reason: credits });
    assert.doesNotMatch(failed, zh, 'a failed switch tells the balance in English');
    const balance = words.connectionLines(test({ key: { status: 'error', detail: credits, latencyMs: null }, path: 'api', reason: credits }));
    assert.doesNotMatch(JSON.stringify(balance), zh, 'the balance line, its hint, its tooltip and the path line are English');
    const billed = words.connectionLines(test({ billing: { status: 'mismatch', source: 'none', reported: { apiKeySource: 'none' }, detail: { text: 'Claude API 计费身份不符（{detail}）。', values: { detail: 'apiKeySource=none' } } }, path: null, reason: 'billing_identity_mismatch' }));
    assert.equal(billed[3].hint, 'Claude API billing identity mismatch (apiKeySource=none). The current settings allow no new session.');
  } finally { i18n.applyLanguage('zh'); }
});

test('when main gives no usage (a read that failed or has not come back, a project it cannot answer for, no bridge) the current session’s channel and bars stay, and the allowance reads 未知', async () => {
  const future = Date.now() + 3600_000, round = { input: 496000, cached: 476000, output: 5100 };
  const session = { id: 't1', agent: 'claude', cliActive: true, sessionId: null, agentStartedAt: 1, agentUsage: { provider: null, limits: [{ minutes: 300, percent: 20, resetsAt: future }], limitsAt: Date.now(), limitsFrom: 'Claude Code', context: { used: 170000, window: 1000000 }, round, total: null } };
  for (const bridge of [{ usage: async () => ({ ok: false, error: 'native sessions are local only' }) }, { usage: async () => new Promise(() => {}) }, null]) {
    const html = await usageHtml(bridge, session), claude = usageSection(html, 'Claude'), codex = usageSection(html, 'Codex');
    assert.match(claude, /<dt>通道<\/dt><dd><span>原生模式<\/span>/); assert.match(claude, /5 小时额度/); assert.doesNotMatch(claude, /本轮|本次对话/, 'its channel and bar are the session’s own, with no round row');
    assert.doesNotMatch(claude + codex, /上下文长度|<dt>连接<\/dt>/); assert.doesNotMatch(codex, />本轮</); assert.match(codex, /<dt>额度<\/dt><dd><span>未知<\/span>/);
    assert.equal((html.match(/role="alert"/g) ?? []).length, bridge?.usage.toString().includes('local only') ? 1 : 0, 'an error is one line, not the whole block');
  }
  assert.match(await usageHtml({ usage: async () => ({ ok: false, error: 'locked' }) }), /role="alert">无法读取额度：locked/, 'a failed read says so');
  assert.equal(await usageHtml(null), '', 'a window without the bridge and without a session shows no card');
  const unanswered = await usageHtml(null, { ...session, agentUsage: null });
  assert.match(unanswered, /<dt>通道<\/dt><dd><span>原生模式<\/span>/, 'a session that has not answered yet still names its channel');
  assert.doesNotMatch(unanswered, /上下文长度|第一次回复后显示/);
});

test('a failed read says so, a window without the bridge shows no card, and limits read as their provider gave them', async () => {
  assert.match(await usageHtml({ usage: async () => ({ ok: false, error: 'locked' }) }), /role="alert">无法读取额度：locked/);
  assert.equal(await usageHtml(null), '');
  const { limitLines } = load('features/agents/ApiUsage.tsx'), soon = Date.now() + 3600_000;
  assert.match(limitLines({ state: 'rate_limited', limitsById: { api: { primary: { usedPercent: 100, windowDurationMins: 60, resetsAtMs: soon } } } })[0], /^已限流，约 .+ 恢复$/);
  assert.deepEqual(limitLines({ ordinaryUsageAllowed: false }), ['已限流，恢复时间未知']);
  assert.deepEqual(limitLines({ state: 'unavailable' }), ['暂时读不到']);
  assert.deepEqual(limitLines(null), ['未知']);
  assert.deepEqual(limitLines({ state: 'stale', limitsById: { a: { primary: { usedPercent: 5, windowDurationMins: 60, resetsAtMs: null } } } }), ['1 小时 · 已用 5% · 未知 重置', '数据可能已过期']);
});

// ---- the run-mode switch (r12) -------------------------------------------------------------------------------------------------------
const switchState = (patch = {}) => ({ changeId: 3, current: 'api', target: 'native', phase: 'waiting-turn', background: { count: null, known: false }, requestId: null, reason: null, ...patch });

test('switch words: the line says the session is being stopped and where the change goes, a failure says the session stayed, and an unknown background count is never a number', () => {
  const words = load('features/native-session/native-words.ts'), line = patch => words.switchLine(switchState(patch));
  assert.equal(line(), '正在停止当前会话，随后切换到 原生模式');
  assert.equal(line({ current: 'native', target: 'native' }), '正在停止当前会话，随后切换到 原生模式'); assert.equal(line({ target: 'api' }), '正在停止当前会话，随后切换到 API');
  assert.equal(line({ reason: '输入框里有未发送的文字' }), '输入框里有未发送的文字', 'a reason from main is the line');
  assert.equal(line({ phase: 'waiting-background' }), '等后台任务结束后再切到 原生模式');
  assert.deepEqual(['preparing', 'switching'].map(phase => line({ phase })), ['正在切换到 原生模式', '正在切换到 原生模式']);
  assert.equal(line({ phase: 'preparing', reason: '新运行方式连接失败，正在恢复原会话。' }), '新运行方式连接失败，正在恢复原会话。', 'a restore under way says so, not where the failed change went');
  assert.deepEqual(['stable', 'awaiting-choice', 'rolling-back'].map(phase => line({ phase })), [null, null, null], 'nothing under way, the question has its card and a failure its note');
  assert.equal(words.switchLine(null), null);
  // Both a move to another CLI and a change on the same one are told all through, with the model, thinking level and fast tier main names.
  const cross = { current: 'native', target: 'native', fromAgent: 'claude', toAgent: 'codex', toModel: 'gpt-6.2-sol' };
  assert.deepEqual(['waiting-turn', 'preparing', 'switching'].map(phase => line({ ...cross, phase, toEffort: 'high', toFast: true })),
    ['正在停止当前会话，随后切换到 Codex · gpt-6.2-sol · 高 · 快速', '正在切换到 Codex · gpt-6.2-sol · 高 · 快速', '正在切换到 Codex · gpt-6.2-sol · 高 · 快速']);
  const same = { current: 'native', target: 'native', fromAgent: 'claude', toAgent: 'claude' };
  assert.equal(line({ ...same, toModel: 'opus', toEffort: 'default', toFast: false }), '正在停止当前会话，随后切换到 opus · 默认 · 普通');
  assert.equal(line({ ...same, phase: 'switching', toFast: 'ultrafast' }), '正在切换到 极速', 'only what changes is named');
  const live = renderToStaticMarkup(React.createElement(load('features/native-session/SwitchNotice.tsx').SwitchLine, { state: switchState({ phase: 'preparing' }) }));
  assert.match(live, /role="status" aria-live="polite"/, 'each step of the switch is read out');
  const failure = patch => words.switchNote(switchState({ phase: 'rolling-back', ...patch }));
  assert.equal(failure(), '没有切换成功，仍使用 API'); assert.equal(failure({ reason: 'native_cli_required' }), '没有切换成功，仍使用 API · 未找到原生 Claude Code，无法通过 API 运行');
  const settled = patch => words.switchNote(switchState({ phase: 'stable', ...patch }));
  assert.equal(settled({ outcome: 'failed', reason: '终端没有启动' }), '没有切换成功，仍使用 API · 终端没有启动', 'only the outcome failed says the switch failed');
  assert.equal(settled({ reason: '终端没有启动' }), null, 'a reason alone is not a failure: an ended change that gives no outcome says nothing');
  const kept = '运行方式切换失败，已保留原会话。';
  assert.equal(settled({ outcome: 'failed', reason: kept, cause: 'terminal_agent_exited' }), `没有切换成功，仍使用 API · ${kept} · Claude Code 在终端里启动后就退出了`, 'a cause we know is told in words after the reason');
  assert.equal(settled({ outcome: 'failed', reason: kept, cause: 'ENOENT' }), `没有切换成功，仍使用 API · ${kept} · 找不到要运行的程序或文件`, 'a system error reads in words');
  assert.equal(settled({ outcome: 'failed', reason: kept, cause: 'brand_new_code' }), `没有切换成功，仍使用 API · ${kept} · 未能识别的问题`, 'a code nobody mapped is never shown raw');
  assert.deepEqual(['low', 'medium', 'high', 'xhigh', 'max', 'someday'].map(toEffort => line({ ...same, phase: 'switching', toModel: 'opus', toEffort })),
    ['低', '中', '高', '超高', '最高', 'someday'].map(word => `正在切换到 opus · ${word}`), 'each thinking level has its own word');
  assert.equal(settled({ outcome: 'switched', reason: '旧进程没有正常退出', cause: 'ENOENT' }), '旧进程没有正常退出', 'only a failure tells a cause');
  assert.equal(settled({ outcome: 'switched', reason: '旧进程没有正常退出' }), '旧进程没有正常退出', 'switched with a reason is a switch that worked, told as the warning it is');
  assert.deepEqual([settled({ outcome: 'switched' }), settled({ outcome: 'restored' }), settled({ outcome: 'stopped' })], [null, null, null], 'no reason, nothing to tell');
  assert.deepEqual([settled({ outcome: 'restored', reason: '已恢复到原来的会话' }), settled({ outcome: 'stopped', reason: '会话已停止，没有切换' })], ['已恢复到原来的会话', '会话已停止，没有切换'], 'a restore or a stop says its reason, not that it failed');
  assert.doesNotMatch(String(settled({ outcome: 'switched', reason: 'native_cli_required' })), /没有切换成功/);
  assert.deepEqual([failure({ phase: 'waiting-turn', reason: '输入框里有未发送的文字' }), words.switchNote(switchState({ phase: 'waiting-turn', outcome: 'failed', reason: 'x' })), words.switchNote(null)], [null, null, null], 'a change still waiting is not an ended one');
  const background = (count, known) => words.backgroundWords({ count, known });
  assert.equal(background(2, true), '切换会结束 2 个后台任务。'); assert.equal(background(0, true), '切换会结束 0 个后台任务。', 'a real zero is a zero');
  for (const unknown of [background(null, false), background(3, false), background(null, true)]) { assert.match(unknown, /还不知道/); assert.doesNotMatch(unknown, /\d/, 'unknown is not a number'); }
});

test('resolveSwitch: ProjectTerminal’s state and the event stream’s are one state; the newer change wins, then the later phase, and a finished session has none', () => {
  const { resolveSwitch } = load('features/native-session/native-store.ts'), entry = (state, session = { state: 'running', reason: null }) => ({ model: { switchState: state, session } });
  const a = switchState({ phase: 'waiting-turn' }), b = switchState({ phase: 'preparing' }), later = switchState({ changeId: 4, phase: 'waiting-turn' });
  assert.deepEqual([resolveSwitch(null, undefined), resolveSwitch(a, undefined), resolveSwitch(undefined, entry(b)), resolveSwitch(null, entry(null))], [null, a, b, null]);
  assert.equal(resolveSwitch(a, entry(b)), b, 'inside one change the later phase is the newer copy, from either side');
  assert.equal(resolveSwitch(b, entry(a)), b);
  assert.equal(resolveSwitch(later, entry(switchState({ phase: 'switching' }))), later, 'a newer change beats an older change’s later phase');
  assert.equal(resolveSwitch(a, entry(later)), later);
  assert.equal(resolveSwitch(null, entry(b, { state: 'stopped', reason: 'user' })), null, 'a finished session is not on its way anywhere');
});

test('the store folds switch.updated and a snapshot’s switch state into the entry, and main’s copy of the drafts is on it until it is taken off', async () => {
  const ev = stream(), waiting = switchState(), prepare = switchState({ phase: 'preparing' }), stable = switchState({ phase: 'stable' });
  const first = [ev('session.state', { state: 'idle' }), ev('switch.updated', waiting)];
  const draft = { version: 2, text: 'keep me', images: [], undelivered: [{ clientMessageId: 'c1', text: 'never sent' }] };
  let emit = null, calls = 0, reply = () => ({ ok: true, value: { runtimeSessionId: 'rs1', lastSequence: first.length, events: first, state: 'idle' } });
  const bridge = { onEvent: listener => { emit = listener; return () => {}; }, snapshot: async () => { calls++; return reply(); } };
  await withBridge(bridge, async store => {
    store.ensureNativeSession('t1'); await settle();
    assert.deepEqual([entriesOf(store).get('t1').model.switchState.phase, calls], ['waiting-turn', 1]);
    emit(ev('switch.updated', prepare)); await settle();
    assert.deepEqual([entriesOf(store).get('t1').model.switchState.phase, calls], ['preparing', 1], 'a live update changes the state without asking again');
    reply = () => ({ ok: true, value: { runtimeSessionId: 'rs1', lastSequence: 4, events: [...first, ev('session.state', { state: 'idle' })], state: 'idle', switchState: stable, handoff: { changeId: 3, draft } } });
    store.refreshNativeSession('t1'); await settle();
    assert.equal(entriesOf(store).get('t1').model.switchState.phase, 'stable'); assert.deepEqual(entriesOf(store).get('t1').handoff.draft, draft);
    assert.deepEqual(store.takeHandoff('t1'), draft); assert.equal(store.takeHandoff('t1'), null, 'its pictures are not kept twice');
    assert.equal(calls, 2);
  });
});

test('a live switch.updated moves the usage count of waiting sessions; a replayed one does not', async () => {
  const ev = stream(), bridge = { onEvent: listener => { bridge.emit = listener; return () => {}; }, snapshot: async () => ({ ok: true, value: null }) };
  await withBridge(bridge, async store => {
    store.ensureNativeSession('t1'); await settle();
    bridge.emit(ev('switch.updated', switchState(), { replay: true })); assert.equal(read(store.useUsageRevision), 0);
    bridge.emit(ev('switch.updated', switchState({ phase: 'preparing' }))); assert.equal(read(store.useUsageRevision), 1);
  });
});

function noticeView(bridge) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { agentrix: { nativeSession: bridge } }) });
  const harness = hookHarness('src/features/native-session/SwitchNotice.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill }, './native-session.css': {}, './native-store.ts': { resolveSwitch: (terminal, entry) => terminal ?? entry?.model.switchState ?? null, useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined },
    './native-words': words(), './native-bridge.ts': { nativeBridge: () => bridge },
  });
  const question = (state, sessionId = 'rs1') => elements(harness.render('SwitchQuestion', { terminalId: 't1', sessionId, state }).result);
  const button = (state, label, sessionId) => question(state, sessionId).find(node => node.type === 'button' && node.props.children === label);
  const modeQuestion = state => elements(harness.render('ModeQuestion', { terminalId: 't1', sessionId: 'rs1', state }).result);
  return { harness, question, button, modeQuestion, done() { harness.dispose(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; } };
}
const asking = (patch = {}) => switchState({ phase: 'awaiting-choice', requestId: 'rq1', background: { count: 2, known: true }, ...patch });

test('the question card shows only while main asks, says what a switch ends, and sends the owner’s choice with the change and request it was asked for', async () => {
  const answers = [], view = noticeView({ answer: async (...args) => { answers.push(args); return { ok: true, value: {} }; } });
  try {
    for (const state of [null, switchState(), asking({ requestId: null }), asking({ phase: 'waiting-background', requestId: null }), asking({ phase: 'stable' })]) assert.deepEqual(view.question(state), [], JSON.stringify(state));
    const nodes = view.question(asking());
    assert.equal(nodes.find(node => node.type === 'section').props.className, 'reading-choice native-request native-switch-question', 'the request card’s look');
    assert.equal(nodes.find(node => node.type === 'strong').props.children, '现在切到 原生模式？'); assert.equal(nodes.find(node => node.props?.className === 'native-switch-text').props.children, '切换会结束 2 个后台任务。');
    assert.deepEqual(nodes.filter(node => node.type === 'button').map(node => node.props.children), ['等它们结束', '现在切换']);
    assert.equal(answers.length, 0, 'it waits for the owner’s click');
    view.button(asking(), '等它们结束').props.onClick(); await settle();
    assert.deepEqual(answers, [['t1', 'rs1', 'rq1', { switch: { changeId: 3, requestId: 'rq1', action: 'wait' } }]]);
    assert.equal(view.button(asking(), '现在切换').props.disabled, true, 'shut while the answer is with main'); view.button(asking(), '现在切换').props.onClick(); await settle();
    assert.equal(answers.length, 1, 'one answer per question');
    assert.equal(view.button(asking({ phase: 'waiting-background' }), '现在切换').props.disabled, false, 'after 等它们结束 the same request in the waiting phase can still switch now');
    assert.equal(view.button(asking({ requestId: 'rq2' }), '现在切换').props.disabled, false, 'a new question is a new card');
    view.button(asking({ requestId: 'rq2' }), '现在切换').props.onClick(); await settle();
    assert.deepEqual(answers.at(-1), ['t1', 'rs1', 'rq2', { switch: { changeId: 3, requestId: 'rq2', action: 'now' } }]);
    assert.deepEqual(view.question(asking({ phase: 'waiting-background' })).filter(node => node.type === 'button').map(node => node.props.children), ['现在切换'], 'while it waits for the tasks, the owner can still switch now');
    view.button(asking({ phase: 'waiting-background', requestId: 'rq9' }), '现在切换').props.onClick(); await settle();
    assert.deepEqual(answers.at(-1), ['t1', 'rs1', 'rq9', { switch: { changeId: 3, requestId: 'rq9', action: 'now' } }]);
    const bare = view.question(asking({ background: { count: 0, known: false } })).find(node => node.props?.className === 'native-switch-text').props.children;
    assert.match(bare, /还不知道/); assert.doesNotMatch(bare, /\d/, 'unknown background state is not “0 tasks”');
    view.button(asking({ requestId: 'rq3' }), '现在切换', null).props.onClick(); await settle();
    assert.equal(answers.at(-1)[1], 't1', 'a terminal session has no runtime id: main finds it by the terminal');
  } finally { view.done(); }
});

test('the model holds the mode change main is asking about, each event replacing it whole, until main settles it', () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const held = { changeId: 7, requestId: 'mq1', phase: 'awaiting-choice', background: { count: 2, known: true }, reason: null };
  assert.equal(emptyModel().modeChange, null);
  const asked = applyEvents(emptyModel(), [ev('session.state', { state: 'running', reason: null }), ev('mode.updated', held)]).model;
  assert.deepEqual(asked.modeChange, held);
  const waiting = applyEvents(asked, [ev('mode.updated', { ...held, phase: 'waiting-background', background: { count: 1, known: true } })]).model;
  assert.deepEqual([waiting.modeChange.phase, waiting.modeChange.background.count], ['waiting-background', 1]);
  assert.equal(applyEvents(waiting, [ev('mode.updated', { ...held, phase: 'stable', requestId: null })]).model.modeChange, null);
});

test('a mode switch held by background work asks on the same card: stop and switch, or wait, and the answer names the mode change', async () => {
  const answers = [], view = noticeView({ answer: async (...args) => { answers.push(args); return { ok: true, value: { accepted: true } }; } });
  const held = (patch = {}) => ({ changeId: 7, requestId: 'mq1', phase: 'awaiting-choice', background: { count: 2, known: true }, reason: null, ...patch });
  const press = (state, label) => view.modeQuestion(state).find(node => node.type === 'button' && node.props.children.includes(label)).props.onClick();
  try {
    for (const state of [null, held({ phase: 'stable', requestId: null }), held({ requestId: null })]) assert.deepEqual(view.modeQuestion(state), [], JSON.stringify(state));
    const nodes = view.modeQuestion(held());
    assert.equal(nodes.find(node => node.type === 'section').props.className, 'reading-choice native-request native-switch-question', 'the lead switch’s card');
    assert.equal(nodes.find(node => node.type === 'strong').props.children, '后台任务还在运行，现在切换模式？');
    assert.equal(nodes.find(node => node.props?.className === 'native-switch-text').props.children, '2 个后台任务正在运行。现在切换会停止它们和正在进行的这一轮。');
    assert.deepEqual(nodes.filter(node => node.type === 'button').map(node => [node.props.children].flat().join('')), ['等它们结束', '停止并切换']);
    assert.equal(nodes.some(node => node.props?.role === 'alert'), false);
    press(held(), '等它们结束'); await settle();
    assert.deepEqual(answers, [['t1', 'rs1', 'mq1', { mode: { changeId: 7, requestId: 'mq1', action: 'wait' } }]]);
    const waiting = view.modeQuestion(held({ phase: 'waiting-background' }));
    assert.equal(waiting.find(node => node.type === 'strong').props.children, '等后台任务结束后切换模式');
    assert.deepEqual(waiting.filter(node => node.type === 'button').map(node => [node.props.children].flat().join('')), ['停止并切换'], 'while it waits the owner can still stop them');
    press(held({ phase: 'waiting-background' }), '停止并切换'); await settle();
    assert.deepEqual(answers.at(-1), ['t1', 'rs1', 'mq1', { mode: { changeId: 7, requestId: 'mq1', action: 'now' } }]);
    const again = view.modeQuestion(held({ requestId: 'mq2', reason: 'stop_unconfirmed', background: { count: null, known: false } }));
    assert.equal(again.find(node => node.props?.role === 'alert').props.children, '后台任务没有确认停止，还在运行。');
    assert.match(again.find(node => node.props?.className === 'native-switch-text').props.children, /还不知道有几个/);
  } finally { view.done(); }
});

test('a refused answer opens the question again with the reason', async () => {
  const view = noticeView({ answer: async () => ({ ok: false, error: 'the change has moved on' }) });
  try {
    view.button(asking(), '等它们结束').props.onClick(); await settle();
    assert.equal(view.question(asking()).find(node => node.props?.role === 'alert').props.children, 'the change has moved on');
    assert.equal(view.button(asking(), '等它们结束').props.disabled, false, 'and it can be answered again');
  } finally { view.done(); }
  const thrown = noticeView({ answer: async () => { throw new Error('ipc closed'); } });
  try { thrown.button(asking(), '现在切换').props.onClick(); await settle(); assert.equal(thrown.question(asking()).find(node => node.props?.role === 'alert').props.children, 'ipc closed'); } finally { thrown.done(); }
});

test('an answer main ignores as late ({accepted: false}) is not an answer taken: the card opens again and says so', async () => {
  const view = noticeView({ answer: async () => ({ ok: true, value: { accepted: false } }) });
  try {
    view.button(asking(), '现在切换').props.onClick(); await settle();
    assert.equal(view.question(asking()).find(node => node.props?.role === 'alert').props.children, '这个选择已经过期，没有生效。');
    assert.equal(view.button(asking(), '现在切换').props.disabled, false);
  } finally { view.done(); }
});

test('the switch line and the question stand at the end of the timeline, not in a header, and neither is a request', () => {
  const view = sessionView(idle, {});
  try {
    assert.equal(elements(view.tree()).some(node => node.props?.className === 'native-tail'), false, 'nothing under way: nothing is added');
    view.switching(switchState({ phase: 'waiting-turn' }));
    const nodes = elements(view.tree()), tail = nodes.find(node => node.props?.className === 'native-tail');
    assert.ok(tail, 'a line under way has its place in the conversation'); assert.equal(elements(tail.props.children).filter(node => node.props?.state?.phase === 'waiting-turn').length, 2, 'the line and the question read the state');
    assert.equal(nodes.some(node => node.props?.request), false, 'the question is not a request');
    view.switching(asking());
    const asked = elements(view.tree()).find(node => node.props?.className === 'native-tail');
    assert.ok(asked, 'the question has its place in the conversation'); assert.equal(elements(asked.props.children).filter(node => node.props?.state?.phase === 'awaiting-choice').length, 2);
    view.switching(asking({ phase: 'waiting-background' }));
    assert.equal(elements(view.tree()).some(node => node.props?.className === 'native-tail'), true, 'while it waits, the owner can still switch now');
    assert.equal(view.decorations().status, null, 'a switch under way is no round in progress'); assert.equal(view.toBottom.length, 1, 'the question is brought into view once');
  } finally { view.done(); }
});

test('a draft main alone knows (the window was loaded meanwhile) is put in the box once, with its messages among the unsent ones; nothing is sent, and no later copy is read', async () => {
  const sends = [], view = sessionView(idle, { send: async (...args) => { sends.push(args.slice(3)); return { ok: true, value: {} }; } });
  const attached = () => elements(view.tree()).find(node => node.type === view.parts.UserImages)?.props.images;
  const bring = draft => { view.handoff.incoming = { version: 1, undelivered: [], ...draft }; view.tree(); view.tree(); };
  try {
    bring({ text: 'half a thought', images: [PICTURE('A')], undelivered: [{ clientMessageId: 'u1', text: 'refused earlier' }, { clientMessageId: 'u2', text: 'second', images: [PICTURE('B')] }] });
    assert.deepEqual([view.box().props.value, attached()], ['half a thought', [PICTURE('A')]]);
    assert.deepEqual(unsentOf(view), [['refused earlier', '发给 总指挥'], ['second', '发给 总指挥 · 1 张图片']]);
    assert.deepEqual(sends, [], 'arrival sends nothing');
    takeBack(view);
    const now = [['refused earlier', undefined], [['second', '发给 总指挥 · 1 张图片'], ['half a thought', '发给 总指挥 · 1 张图片']]];
    assert.deepEqual([[view.box().props.value, attached()], unsentOf(view)], now, 'no picture joins other words; what the box held took its place');
    bring({ text: 'an older copy', images: [], undelivered: [{ clientMessageId: 'u3', text: 'older' }] });
    assert.deepEqual([[view.box().props.value, attached()], unsentOf(view), view.handoff.taken], [now[0], now[1], 2], 'taken off the entry all the same');
    view.press(); await turns(); takeBack(view); view.press(); await turns();
    assert.deepEqual(sends, [['refused earlier', undefined], ['second', [PICTURE('B')]]]);
    bring({ text: 'after all was sent', images: [] }); assert.equal(view.box().props.value, '');
  } finally { view.done(); }
});

test('a draft that comes back to the box it left is nothing new: the box stays as the owner has it, and a message still here as a card is not listed again', async () => {
  const view = sessionView(idle, {}), id = 'm1';
  try {
    view.show([...idle(view.ev), view.ev('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text: 'refused', clientMessageId: id, unsent: true } }, { itemId: id })]);
    view.type('half a thought, and more'); view.tree();
    view.handoff.incoming = { version: 3, text: 'half a thought', images: [PICTURE('A')], undelivered: [{ clientMessageId: id, text: 'refused' }] }; view.tree();
    assert.deepEqual([view.box().props.value, unsentOf(view), view.prompts().prompts.map(prompt => prompt.id)], ['half a thought, and more', [], [id]]);
  } finally { view.done(); }
});

test('the native view offers its draft to a switch: the words, the pictures and only the messages main refused; and a switch under way shuts sending, not the box', async () => {
  const view = sessionView(idle, { send: async () => ({ ok: true, value: {} }) });
  try {
    view.tree(); view.type('draft one'); view.tree();
    assert.deepEqual(view.handoff.offers.at(-1), { text: 'draft one', images: [], undelivered: [] });
    view.type('sent words'); view.tree(); view.press(); await settle(); view.tree();
    assert.deepEqual(view.handoff.offers.at(-1), { text: '', images: [], undelivered: [] }, 'a message in flight is not offered: it may arrive');
    view.handoff.locked = true; view.tree();
    assert.equal(view.box().props.disabled, false); assert.equal(view.box().props.placeholder, '正在切换运行方式，稍后继续');
    view.type('typed meanwhile'); view.tree(); assert.equal(view.handoff.offers.at(-1).text, 'typed meanwhile');
  } finally { view.done(); }
});

test('while the old session is stopped for a switch, the box says where it goes and keeps the draft; no message and no answer to its requests reaches it', async () => {
  const sends = [], view = sessionView(ev => [...idle(ev), ev('request.opened', { requestId: 'r1', kind: 'command', blocking: true, title: 'Run ls', preview: 'ls', actions: [], providerData: {} })],
    { send: async (...args) => { sends.push(args); return { ok: true, value: {} }; } });
  const slot = () => view.find(node => node.props?.className === 'native-request-slot');
  try {
    assert.equal(slot().props.inert, false, 'the owner answers a request as usual');
    view.switching(switchState({ current: 'native', target: 'native', toModel: 'opus', toEffort: 'high' })); view.handoff.locked = true;
    assert.deepEqual([view.box().props.placeholder, slot().props.inert], ['正在停止当前会话，随后切换到 opus · 高', true]);
    view.type('one more thing'); view.press(); await settle();
    assert.deepEqual([sends, view.box().props.value, view.box().props.disabled], [[], 'one more thing', false], 'the draft waits whole for the new session');
    view.switching(switchState({ phase: 'stable', outcome: 'switched' })); view.handoff.locked = false; view.press(); await settle();
    assert.deepEqual(sends.map(args => args[3]), ['one more thing'], 'the owner’s own Enter sends it once the switch is done');
  } finally { view.done(); }
});

test('a card nobody offers a draft for (the raw terminal) hands main an empty draft, so its switch is never left preparing; a picture main would refuse stays out of the draft, which says one is missing, instead of stopping it', async () => {
  const answers = [], hook = handoffHook({ answer: async (...args) => { answers.push(args); return { ok: true, value: { changeId: 3, version: 0, accepted: true } }; } }, { state: switchState({ phase: 'preparing' }), identity: { runtimeSessionId: 'rs7' } });
  try {
    hook.render(); await settle();
    assert.deepEqual(answers, [['t1', 'rs7', 'handoff-3', { handoff: { changeId: 3, draft: { version: 0, text: '', images: [], undelivered: [] } } }]], 'with no view, an empty draft; the session is the one the window knows');
    assert.equal(hook.render().locked, true);
  } finally { hook.done(); }
  const seen = [], pictures = handoffHook({ answer: async (...args) => { seen.push(args[3]); return { ok: true, value: {} }; } }, { state: switchState({ phase: 'waiting-turn' }) });
  try {
    pictures.render().offer({ text: 'x', images: ['data:image/gif;base64,AAAA', 'data:image/png;base64,BBBB'], undelivered: [{ clientMessageId: 'u', text: 'y', images: ['data:image/gif;base64,AAAA'] }] });
    pictures.set({ state: switchState({ phase: 'preparing' }) }); pictures.render(); await settle();
    const lacking = { seats: [], withLead: true, missingImages: 1 };
    assert.deepEqual(seen.at(-1).handoff.draft, { version: 1, text: '', images: [], undelivered: [],
      rooms: [{ key: 'box', text: 'x', images: ['data:image/png;base64,BBBB'], box: true, ...lacking }, { key: 'u', text: 'y', images: [], ...lacking }] });
  } finally { pictures.done(); }
});

function handoffHook(bridge, current) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window'), taken = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { agentrix: { nativeSession: bridge } }) });
  const harness = hookHarness('src/features/native-session/draft-handoff.ts', {
    './native-bridge.ts': { nativeBridge: () => bridge },
    './native-store.ts': { resolveSwitch: terminal => terminal, useNativeEntry: id => (id === 't1' ? { model: { identity: current.identity, switchState: current.eventState }, handoff: current.incoming ? { changeId: current.incomingChange ?? 9, draft: current.incoming } : null } : undefined), takeHandoff: id => { taken.push(id); const draft = current.incoming; current.incoming = null; return draft; } },
  });
  return { module: harness.load('src/features/native-session/draft-handoff.ts'), render: () => harness.render('useHandoff', 't1', current.runtimeId ?? null, current.state).result, taken, set(patch) { Object.assign(current, patch); }, done() { harness.dispose(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; } };
}

const PICTURE = body => `data:image/png;base64,${body.repeat(4)}`;
// One terminal's card across switches between CLIs: the real draft handoff and each session's real view. The test moves main's state on; main
// holds the draft it accepted and gives it back (`bring`). sends: each message the lead got, with its pictures; talks: the same with the members main's
// room took it for; ids: the id each message to members went out with, which main answers with. `main`, `lead` and `role` answer for each and can be replaced.
// The conversation main has the terminal in, and the one each message of the room was said in: by its id, else by its part of the history, else the one it is in
// when main first has it. ahead: /new began it, and its room was not replaced yet.
const MAIN = { at: 1, ahead: false, said: new Map() };
const saidIn = (...names) => {
  const known = names.map(name => MAIN.said.get(name)).find(Boolean) ?? MAIN.at;
  for (const name of names) if (name && !MAIN.said.has(name)) MAIN.said.set(name, known);
  return `talk-${known}`;
};
function switchCard(t) {
  Object.assign(MAIN, { at: 1, ahead: false, said: new Map() });
  const { validHandoff } = require('../electron/features/native-session/validate.cjs');
  const sends = [], talks = [], ids = [], views = [], held = {}, state = (phase, patch) => switchState({ phase, fromAgent: 'claude', toAgent: 'codex', ...patch });
  const took = (log, entry, result) => { if (result.ok && result.value.status !== 'rejected') log.push(entry); return result; };
  const card = { sends, talks, ids, held, members: async () => ({ ok: true, value: TEAM }), lead: async () => ({ ok: true, value: { status: 'delivered' } }), role: async seats => delivered(seats[0]), main: async ({ changeId, draft }) => {
    held[changeId] = structuredClone(draft);
    return { ok: true, value: { changeId, version: draft.version, accepted: true } };
  } };
  const answer = async (_id, _session, _request, { handoff }) => { assert.equal(validHandoff({ handoff }), true); return card.main(handoff); };
  const hook = card.hook = handoffHook({ answer }, { state: null, runtimeId: 'rs1' });
  const send = async (_id, _session, message, text, images = []) => took(sends, [text, images], await card.lead(message));
  const talk = async (_project, _terminal, { messageId, targets, text, images = [] }) => {
    const seats = targets.map(target => target.seat); ids.push(messageId); saidIn(messageId);
    const answer = await card.role(seats); if (answer.ok) answer.value.messageId = messageId;
    return took(talks, [seats, text, images], answer);
  };
  const draw = async view => { for (let round = 0; round < 3; round++) { view?.tree(); hook.render(); await turns(); } };
  const move = async (view, phase, patch) => { const next = state(phase, patch); hook.set({ state: next }); view?.switching(next); await draw(view); };
  const part = (view, name) => view.find(node => node.type === view.parts[name])?.props;
  t.after(() => { views.reverse().forEach(view => view.done()); hook.done(); });
  return Object.assign(card, { draw, move, unsent: unsentOf, takeBack,
    // base: another terminal or project, or the voice controller (sessionView).
    open: (runtimeSessionId, base) => {
      const room = { members: (...args) => card.members(...args), send: talk };
      const view = sessionView(idle, { send, shell: () => card.shell() }, { runtimeSessionId, handoffs: hook.module, handoff: hook.render, room, ...base });
      views.push(view); return view;
    },
    // Main takes the draft and the switch fails: the box opens again. `cross`: it goes through, and the new session's view takes over.
    async fail(view) { await move(view, 'preparing'); await move(view, 'stable', { outcome: 'failed', reason: 'x' }); },
    async cross(view, id, patch) {
      await move(view, 'preparing', patch); await move(view, 'switching', patch);
      const next = card.open(id); hook.set({ runtimeId: id });
      await move(next, 'switching', patch); await move(next, 'stable', { ...patch, outcome: 'switched' });
      return next;
    },
    // /new: main begins another conversation, and the new session's view takes over.
    async renew(view, id) {
      window.agentrix.nativeSession.newConversation = async () => { MAIN.at++; MAIN.ahead = true; return { ok: true, value: { runtimeSessionId: id } }; };
      await card.post(view, '/new'); const next = card.open(id); hook.set({ runtimeId: id }); await draw(next);
      return next;
    },
    bring: async (view, changeId = 3) => { hook.set({ incoming: structuredClone(held[changeId]), incomingChange: changeId }); await draw(view); },
    async mark(view, seat) {
      view.box().props.ref.current = { ...caretAt(0), focus() {} };
      window.dispatchEvent(new CustomEvent('agentrix:room-mention', { detail: { projectId: 'p1', action: 'add', seat } })); await draw(view);
    },
    // The words with a quoted message and @后端, marked as the team list marks a member; `picture` pastes one, read once `read` settles.
    async write(view, text) {
      await draw(view); view.type(text); view.tree(); view.decorations().quote.pick('前端', 'the plan'); view.tree();
      await card.mark(view, 'backend');
    },
    async picture(view, body, read) {
      const reader = globalThis.FileReader;
      globalThis.FileReader = class { readAsDataURL() { this.result = PICTURE(body); Promise.resolve(read).then(() => this.onload()); } };
      const file = { type: 'image/png', size: 4 };
      try { view.box().props.onPaste({ clipboardData: { getData: () => '', items: [{ kind: 'file', type: file.type, getAsFile: () => file }] }, preventDefault() {} }); await draw(view); }
      finally { globalThis.FileReader = reader; }
    },
    strip(view) { part(view, 'MentionTargets').onRemove('backend'); view.tree(); part(view, 'QuoteChip').onRemove(); view.tree(); },
    async post(view, text) { if (text !== undefined) { view.type(text); view.tree(); } view.press(); await turns(); view.tree(); },
    shown: view => [view.box().props.value, part(view, 'MentionTargets')?.targets.map(target => target.seat) ?? [], part(view, 'QuoteChip')?.quote.excerpt ?? null,
      part(view, 'UserImages')?.images ?? []] });
}
const QUOTED = '> **前端**：\n> the plan\n\n';
const WHOLE = text => [text, ['backend'], 'the plan', []], MARKED = '发给 后端 · 带引用', TO_BACKEND = (text, images = []) => [['backend'], `${QUOTED}${text}`, images];

test('a message a role refuses waits whole among the unsent ones, once, and nothing of it joins what the owner writes meanwhile', async t => {
  const card = switchCard(t), view = card.open('rs1'), answer = Promise.withResolvers(), { role } = card;
  await card.write(view, 'old'); await card.picture(view, 'A'); await card.fail(view);
  card.role = () => answer.promise; await card.post(view); view.type('for lead'); view.tree();
  answer.resolve({ ok: false, error: 'offline' }); await card.draw(view); await card.bring(view);
  assert.deepEqual([card.shown(view), card.unsent(view)], [['for lead', [], null, []], [['old', '发给 后端 · 1 张图片 · 带引用']]]);
  card.role = role; await card.post(view); card.takeBack(view); await card.post(view);
  assert.deepEqual([card.sends, card.talks, card.unsent(view)], [[['for lead', []]], [TO_BACKEND('old', [PICTURE('A')])], []]);
});

test('a message sent while a mark is still checked waits for the answer, goes once and to whom it names; not borne out, nothing goes and the words stay in the box', async t => {
  const card = switchCard(t), view = card.open('rs1'); await card.draw(view); await card.mark(view, 'backend');
  const check = async () => { const read = Promise.withResolvers(); card.members = () => read.promise; await card.mark(view, 'frontend'); return read; };
  let read = await check(); await card.post(view, 'look'); await card.post(view);
  assert.deepEqual([card.talks, card.shown(view)[0], view.toBottom.length > 0], [[], 'look', true]);
  read.resolve({ ok: true, value: TEAM }); await card.draw(view);
  assert.deepEqual([card.talks, card.sends, card.shown(view)], [[[['backend', 'frontend'], 'look', []]], [], ['', [], null, []]], 'two presses, one message');
  card.members = async () => ({ ok: true, value: TEAM }); await card.mark(view, 'backend');
  read = await check(); await card.post(view, 'again'); read.resolve({ ok: true, value: TEAM.slice(0, 2) }); await card.draw(view);
  assert.deepEqual([card.talks.length, card.shown(view), alertOf(view)], [1, ['again', ['backend'], null, []], '会话或路由已变化，请查看当前模型路由。']);
  card.members = async () => ({ ok: true, value: TEAM }); await card.mark(view, 'test');
  read = await check(); await card.post(view); view.type('again, and more'); view.tree(); read.resolve({ ok: true, value: TEAM }); await card.draw(view);
  assert.deepEqual([card.talks.length, card.shown(view)[0]], [1, 'again, and more'], 'words written meanwhile are the owner’s to send');
});

test('a picture taken off or attached while a mark is still checked keeps the message in the box, a refused one with its reason; one being read before goes along', async t => {
  const card = switchCard(t), view = card.open('rs1'), all = { ok: true, value: TEAM };
  const check = async () => { const read = Promise.withResolvers(); card.members = () => read.promise; await card.mark(view, 'frontend'); return read; };
  const unmark = async () => { view.find(node => node.type === view.parts.MentionTargets).props.onRemove('frontend'); await card.draw(view); };
  const pictures = () => view.find(node => node.type === view.parts.UserImages).props, answer = async read => { read.resolve(all); await card.draw(view); };
  await card.draw(view); await card.mark(view, 'backend'); await card.picture(view, 'A');
  let read = await check(); await card.post(view); pictures().onRemove(0); view.tree(); await answer(read);
  assert.deepEqual([card.talks, card.shown(view)], [[], ['', ['backend', 'frontend'], null, []]], 'no empty message');
  await unmark(); read = await check(); await card.post(view, 'look'); await card.picture(view, 'A'); await answer(read);
  assert.deepEqual([card.talks, card.shown(view)], [[], ['look', ['backend', 'frontend'], null, [PICTURE('A')]]]);
  await unmark(); read = await check(); await card.post(view);
  const large = { type: 'image/png', size: 50 * 1024 * 1024 };
  view.box().props.onPaste({ clipboardData: { getData: () => '', items: [{ kind: 'file', type: large.type, getAsFile: () => large }] }, preventDefault() {} });
  await card.draw(view); const reason = alertOf(view); assert.ok(reason); await answer(read);
  assert.deepEqual([card.talks, alertOf(view)], [[], reason]);
  await unmark(); const reading = Promise.withResolvers(); await card.picture(view, 'B', reading.promise);
  read = await check(); await card.post(view); reading.resolve(); await card.draw(view); await answer(read);
  assert.deepEqual(card.talks, [[['backend', 'frontend'], 'look', [PICTURE('A'), PICTURE('B')]]]);
});

test('a draft that came back stays the message it was, its reason included, when marks put on it are taken back', async t => {
  const card = switchCard(t), view = card.open('rs1'), { role, members } = card, { draftsOf } = card.hook.module;
  await card.draw(view); await card.mark(view, 'backend'); card.role = async () => ({ ok: false, error: 'offline' });
  // Refused twice, so the draft also is the second send of the first message.
  await card.post(view, 'look'); card.takeBack(view); await card.post(view); card.takeBack(view); card.role = role;
  const { box, rooms } = draftsOf('t1'), read = Promise.withResolvers(); assert.ok(box.from?.send.resendOf && box.why.backend);
  card.members = () => read.promise; await card.mark(view, 'frontend'); await card.mark(view, 'test');
  assert.equal(draftsOf('t1').box.from, undefined, 'to others as well it is another message');
  read.resolve({ ok: true, value: TEAM.slice(0, 2) }); await card.draw(view); card.members = members;
  const after = draftsOf('t1');
  assert.deepEqual([after.box.from === box.from, after.box.why, after.box.targets.map(({ seat }) => seat), after.rooms], [true, box.why, ['backend'], rooms]);
});

test('taking a draft back changes places with what the box holds, even when that is only a quote and a member', async t => {
  for (const marked of [true, false]) {
    const card = switchCard(t), view = card.open('rs1'), { role, lead } = card;
    card.role = card.lead = async () => ({ ok: false, error: 'offline' });
    await card.write(view, 'old'); if (!marked) card.strip(view); await card.post(view); Object.assign(card, { role, lead });
    await card.mark(view, 'frontend'); view.decorations().quote.pick('测试', 'new quote'); view.tree();
    assert.deepEqual([card.shown(view), card.unsent(view)], [['', ['frontend'], 'new quote', []], [['old', marked ? MARKED : '发给 总指挥']]]);
    card.takeBack(view);
    assert.deepEqual([card.shown(view), card.unsent(view)], [marked ? WHOLE('old') : ['old', [], null, []], [['new quote', '发给 前端 · 带引用']]]);
    await card.post(view);
    assert.deepEqual([card.sends, card.talks], marked ? [[], [TO_BACKEND('old')]] : [[['old', []]], []]);
    card.takeBack(view); await card.post(view, 'and this');
    assert.deepEqual(card.talks.at(-1), [['frontend'], '> **测试**：\n> new quote\n\nand this', []]);
  }
});

// Loads the window anew for the terminal: its store holds nothing for it any more, and main still has the copy it took.
const reload = closeTerminal;

test('the draft stays whole in the box through a switch that goes through, fails, is tried again or is called off, and main’s copy changes nothing', async t => {
  const on = { changeId: 4 }, off = { changeId: 4, fromAgent: undefined, toAgent: undefined };
  const ends = {
    'goes through': (card, view) => card.cross(view, 'rs2'),
    'fails': async (card, view) => { await card.fail(view); return view; },
    // The source still shows while a cached snapshot already holds its draft; then the change is called off.
    'is called off': async (card, view) => { await card.move(view, 'preparing'); await card.bring(view); await card.move(view, 'stable', off); return view; },
    'is tried again before the copy is back': async (card, view) => { await card.fail(view); return card.cross(view, 'rs2', on); },
  };
  for (const [name, end] of Object.entries(ends)) {
    const card = switchCard(t), old = card.open('rs1');
    await card.write(old, 'old'); await card.picture(old, 'A');
    const view = await end(card, old), whole = ['old', ['backend'], 'the plan', [PICTURE('A')]];
    for (const change of [3, 4, 3]) if (card.held[change]) await card.bring(view, change);
    assert.deepEqual([card.shown(view), card.unsent(view)], [whole, []], `${name}: in the box once`);
    assert.deepEqual([card.sends, card.talks], [[], []], `${name}: nothing sends itself`);
    await card.post(view); for (const change of [3, 4]) if (card.held[change]) await card.bring(view, change);
    assert.deepEqual([card.sends, card.talks, card.shown(view), card.unsent(view)], [[], [TO_BACKEND('old', [PICTURE('A')])], ['', [], null, []], []], `${name}: sent once, and no copy brings it back`);
  }
});

test('what the owner makes of the draft after a failed switch is what stays: trying again at once brings no older one', async t => {
  const card = switchCard(t), view = card.open('rs1');
  await card.write(view, 'old'); await card.fail(view);
  card.strip(view); await card.post(view, 'new');
  const next = await card.cross(view, 'rs2', { changeId: 4 });
  await card.bring(next, 4); await card.bring(next, 3);
  assert.deepEqual([card.sends, card.talks, card.shown(next), card.unsent(next)], [[['new', []]], [], ['', [], null, []], []]);
});

test('quick switches with their receipts in the wrong order, and a session that came and went undrawn, leave one draft', async t => {
  const card = switchCard(t), old = card.open('rs1'), on = { changeId: 4 }, receipts = [];
  const { main } = card;
  card.main = handoff => new Promise(resolve => receipts.push(() => resolve(main(handoff))));
  await card.write(old, 'old'); await card.picture(old, 'A'); await card.move(old, 'preparing'); await card.move(old, 'switching'); card.hook.set({ runtimeId: 'rs2' });
  for (const [phase, patch] of [['stable', { outcome: 'switched' }], ['preparing', on]]) await card.move(null, phase, patch);
  assert.equal(receipts.length, 2, 'the second change is answered though the first receipt is still out');
  receipts[1](); await card.draw(null); receipts[0](); await card.draw(null);
  await card.move(null, 'switching', on);
  const restored = card.open('rs3'); card.hook.set({ runtimeId: 'rs3' });
  await card.move(restored, 'stable', { ...on, outcome: 'restored' }); await card.bring(restored, 3); await card.bring(restored, 4);
  assert.deepEqual([card.shown(restored), card.unsent(restored)], [['old', ['backend'], 'the plan', [PICTURE('A')]], []]);
});

test('the box is written in all through a switch and only sending waits, also when the new session’s snapshot comes after the change is told done', async t => {
  const card = switchCard(t), old = card.open('rs1');
  await card.draw(old); old.type('old');
  await card.move(old, 'preparing'); await card.move(old, 'switching');
  assert.deepEqual([old.box().props.disabled, old.box().props.placeholder], [false, '正在切换到 Codex'], 'the box says where the switch goes');
  await card.write(old, 'old extra'); await card.picture(old, 'A');
  old.press(); await card.draw(old);
  assert.equal(old.find(node => /reading-send/.test(node.props?.className ?? '')).props.disabled, true);
  assert.deepEqual([card.sends, card.talks], [[], []], 'Enter sends nothing while main takes no message');
  await card.move(old, 'stable', { outcome: 'switched' });
  old.type('old extra, and more'); old.tree();
  const view = card.open('rs2'); card.hook.set({ runtimeId: 'rs2' }); await card.move(view, 'stable', { outcome: 'switched' }); await card.bring(view);
  assert.deepEqual([card.shown(view), card.unsent(view)], [['old extra, and more', ['backend'], 'the plan', [PICTURE('A')]], []]);
  await card.post(view);
  assert.deepEqual([card.sends, card.talks], [[], [TO_BACKEND('old extra, and more', [PICTURE('A')])]]);
});

test('a window loaded again during a switch takes main’s copy once, and what is typed then is not lost to a later copy', async t => {
  const card = switchCard(t), before = card.open('rs1');
  card.role = async () => ({ ok: false, error: 'offline' }); await card.write(before, 'refused'); await card.post(before); card.role = async seats => delivered(seats[0]);
  await card.draw(before); before.type('before'); await card.picture(before, 'A'); await card.move(before, 'preparing'); await card.move(before, 'switching');
  reload();
  const view = card.open('rs1'); await card.move(view, 'switching'); await card.bring(view);
  assert.deepEqual([card.shown(view), card.unsent(view)], [['before', [], null, [PICTURE('A')]], [['refused', MARKED]]], 'the words and pictures, with the quote and the member of the one that has them');
  await card.write(view, 'before, during');
  const next = card.open('rs2'); card.hook.set({ runtimeId: 'rs2' }); await card.move(next, 'stable', { outcome: 'switched' }); await card.bring(next);
  assert.deepEqual([card.shown(next), card.unsent(next).length], [['before, during', ['backend'], 'the plan', [PICTURE('A')]], 1]);
});

test('main’s copy carries whom a draft goes to, its quote and the message it sends again: after a reload during a switch it is sent to who refused it alone, as that message', async t => {
  const card = switchCard(t), before = card.open('rs1'); let named = sendsNamed(), room = liveRoom(t); room.run(before);
  card.role = async () => roomAnswer({ backend: 'failed' });
  await card.write(before, 'old'); await card.mark(before, 'lead'); await card.post(before); const [id] = card.ids;
  const refused = more => room.push(id, { backend: 'failed' }, { ...SAID, withLead: true, ...more });
  refused(); assert.deepEqual([card.sends.length, card.unsent(before)], [1, [['old', MARKED]]]);
  await card.write(before, 'in the box'); await card.mark(before, 'frontend');
  await card.move(before, 'preparing'); await card.move(before, 'switching'); reload();
  const view = card.open('rs2'); card.hook.set({ runtimeId: 'rs2' }); await card.move(view, 'switching'); await card.bring(view); await card.move(view, 'stable', { outcome: 'switched' });
  assert.deepEqual([card.shown(view), card.unsent(view)], [['in the box', ['backend', 'frontend'], 'the plan', []], [['old', MARKED]]], 'by their names, and refused as it was');
  room = liveRoom(t); room.run(view); named = sendsNamed(); refused({ earlier: true });
  assert.deepEqual([card.unsent(view), /重新发送/.test(room.html(view))], [[['old', MARKED]], false], 'one way to send it again');
  card.role = async () => delivered('backend'); card.takeBack(view); await card.post(view);
  assert.deepEqual([card.sends.length, named], [1, [TO_AGAIN(id)]], 'the lead has it already');
});

test('a message the lead got that a member refuses late is on no copy: after a reload during a switch the room alone offers it, to that member', async t => {
  const card = switchCard(t), before = card.open('rs1'); let room = liveRoom(t); room.run(before);
  card.role = async () => roomAnswer({ backend: 'queued' }); await card.write(before, 'old'); await card.mark(before, 'lead'); await card.post(before);
  const tell = (status, more) => room.push(card.ids[0], { backend: status }, { ...SAID, withLead: true, ...more }); tell('queued'); tell('failed'); await card.draw(before);
  await card.move(before, 'preparing'); await card.move(before, 'switching'); reload();
  const view = card.open('rs2'); card.hook.set({ runtimeId: 'rs2' }); await card.move(view, 'switching'); await card.bring(view); await card.move(view, 'stable', { outcome: 'switched' });
  room = liveRoom(t); room.run(view); tell('failed', { earlier: true });
  assert.deepEqual([card.held[3].undelivered, card.unsent(view), room.html(view).match(/重新发送/g).length], [[], [], 1]);
});

test('a member marked while the team is still being read goes to the draft it was asked for, wherever that is by then', async t => {
  const card = switchCard(t), view = card.open('rs1'), team = Promise.withResolvers();
  card.role = async () => ({ ok: false, error: 'offline' }); await card.write(view, 'old'); await card.picture(view, 'A'); await card.post(view);
  card.role = async seats => delivered(seats[0]); view.type('new'); view.tree();
  card.members = () => team.promise; await card.mark(view, 'frontend');
  card.takeBack(view); team.resolve({ ok: true, value: TEAM }); await card.draw(view);
  assert.deepEqual([card.shown(view), card.unsent(view)], [['old', ['backend'], 'the plan', [PICTURE('A')]], [['new', '发给 前端']]]);
  await card.post(view); card.takeBack(view);
  // The next answer comes once this view is gone: the draft is still the terminal's.
  const late = Promise.withResolvers(); card.members = () => late.promise; await card.mark(view, 'backend'); view.leave();
  const next = card.open('rs2'); late.resolve({ ok: true, value: TEAM }); await card.draw(next);
  await card.post(next);
  assert.deepEqual([card.sends, card.talks], [[], [TO_BACKEND('old', [PICTURE('A')]), [['frontend', 'backend'], 'new', []]]]);
});

test('a clear from the team list voids a member still being read for the same draft, never for one moved out of the box', async t => {
  const card = switchCard(t), view = card.open('rs1'), first = Promise.withResolvers(), second = Promise.withResolvers();
  const clear = async () => { window.dispatchEvent(new CustomEvent('agentrix:room-mention', { detail: { projectId: 'p1', action: 'clear' } })); await card.draw(view); };
  await card.draw(view); view.type('for lead'); view.tree();
  card.members = () => first.promise; await card.mark(view, 'backend'); await clear();
  first.resolve({ ok: true, value: TEAM }); await card.draw(view); await card.post(view);
  assert.deepEqual([card.sends, card.talks], [[['for lead', []]], []], 'cleared after it was asked: the lead alone gets it');
  card.members = async () => ({ ok: true, value: TEAM }); card.role = async () => ({ ok: false, error: 'offline' }); await card.write(view, 'old'); await card.post(view);
  view.type('new'); view.tree(); card.members = () => second.promise; await card.mark(view, 'frontend');
  card.takeBack(view); await clear(); second.resolve({ ok: true, value: TEAM }); await card.draw(view);
  assert.deepEqual([card.shown(view), card.unsent(view)], [['old', [], 'the plan', []], [['new', '发给 前端']]]);
});

test('a member still being read when a new conversation begins is marked in none: the next message goes to the lead; through a switch of the model it still comes', async t => {
  const card = switchCard(t), view = card.open('rs1'), before = Promise.withResolvers(), during = Promise.withResolvers();
  await card.draw(view); view.type('/new'); view.tree();
  card.members = () => before.promise; await card.mark(view, 'backend');
  const next = await card.renew(view, 'rs2');
  next.type('hello'); next.tree(); before.resolve({ ok: true, value: TEAM }); await card.draw(next); await card.post(next);
  assert.deepEqual([card.sends, card.talks], [[['hello', []]], []], 'asked in the conversation left: the lead alone gets the new one’s message');
  next.type('switched'); next.tree(); card.members = () => during.promise; await card.mark(next, 'backend');
  const after = await card.cross(next, 'rs3'); during.resolve({ ok: true, value: TEAM }); await card.draw(after); await card.post(after);
  assert.deepEqual([card.sends.length, card.talks], [1, [[['backend'], 'switched', []]]], 'the same conversation in another model: the draft keeps it');
});

test('a picture read late joins the draft it was dropped on: in the box, among the unsent ones, or none once that was sent', async t => {
  for (const meanwhile of ['nothing', 'taken back', 'sent']) {
    const card = switchCard(t), view = card.open('rs1'), read = Promise.withResolvers();
    card.role = async () => ({ ok: false, error: 'offline' }); await card.write(view, 'old'); await card.post(view); card.role = async seats => delivered(seats[0]);
    view.type('new'); view.tree(); await card.picture(view, 'B', read.promise);
    if (meanwhile === 'taken back') card.takeBack(view);
    if (meanwhile === 'sent') { await card.post(view); view.type('next'); view.tree(); }
    read.resolve(); await card.draw(view);
    const mine = { nothing: ['new', [], null, [PICTURE('B')]], 'taken back': WHOLE('old'), sent: ['next', [], null, []] }[meanwhile];
    assert.deepEqual([card.shown(view), card.unsent(view)], [mine, [meanwhile === 'taken back' ? ['new', '发给 总指挥 · 1 张图片'] : ['old', MARKED]]], meanwhile);
  }
});

test('dictated words go to the draft the recording began in, also when another is in the box by then', async t => {
  const card = switchCard(t), view = card.open('rs1');
  card.role = async () => ({ ok: false, error: 'offline' }); await card.write(view, 'old'); await card.post(view);
  const node = voiceBox(view, 'new');
  view.find(element => element.type?.name === 'DictationStart').props.onStart();
  card.takeBack(view); node.value = 'old'; view.voice().insert(' words'); view.tree();
  assert.deepEqual([card.shown(view), card.unsent(view)], [WHOLE('old'), [['new words', '发给 总指挥']]]);
  document.activeElement = null;
});

test('a message both refuse, the lead by a rejected receipt, waits whole among the unsent ones, with no card of its words beside it', async t => {
  const card = switchCard(t), view = card.open('rs1'), seen = [];
  card.lead = async id => {
    seen.push(id);
    view.show([...idle(view.ev), ...seen.map(itemId => view.ev('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text: 'baked', clientMessageId: itemId, unsent: true } }, { itemId }))]);
    return { ok: true, value: { status: 'rejected', reason: 'switch_in_progress' } };
  };
  card.role = async () => ({ ok: false, error: 'offline' });
  await card.write(view, 'old'); await card.mark(view, 'lead'); await card.picture(view, 'A'); await card.post(view);
  const both = [['old', '发给 后端、总指挥 · 1 张图片 · 带引用']];
  assert.deepEqual([card.shown(view), card.unsent(view), view.prompts().prompts], [['', [], null, []], both, []]);
  await card.draw(view); view.type('for the lead alone'); view.tree(); await card.post(view);
  assert.deepEqual([card.unsent(view).at(-1), view.prompts().prompts], [['for the lead alone', '发给 总指挥'], []], 'one the lead alone was to get is no different');
  assert.deepEqual([whyOf(view).at(-1), view.find(node => node.props?.role === 'alert')], ['总指挥 未送达：会话正在切换，请稍后重试。', undefined]);
  const next = await card.cross(view, 'rs2');
  assert.equal(card.unsent(next).length, 2, 'once each in the next session');
  card.lead = async () => ({ ok: true, value: { status: 'queued' } }); card.role = async seats => delivered(seats[0]);
  card.takeBack(next); await card.post(next);
  assert.deepEqual([card.sends, card.talks], [[[`${QUOTED}@总指挥 @后端 old`, [PICTURE('A')]]], [TO_BACKEND('old', [PICTURE('A')])]]);
});

test('a reason an unsent message says is never said again over the box: a picture a member cannot take, and a member the lead’s message never reached', async t => {
  const card = switchCard(t), view = card.open('rs1'), alerts = () => elements(view.tree()).filter(node => node.props?.role === 'alert').map(({ props }) => props.children);
  card.role = async () => ({ ok: false, error: '这个角色收不了图片' });
  await card.write(view, 'look'); await card.picture(view, 'A'); await card.post(view);
  assert.deepEqual([whyOf(view), alerts()], [['后端 未送达：这个角色收不了图片'], []], 'refused whole by main: on the draft alone');
  card.role = async () => ({ ok: true, value: { deliveries: [{ target: { seat: 'backend' }, status: 'failed', reason: 'offline' }] } });
  await card.mark(view, 'lead'); await card.mark(view, 'backend'); await card.post(view, 'both');
  assert.deepEqual([whyOf(view).at(-1), alerts()], ['后端 未送达：offline', []], 'the lead took it and the member did not: on its draft alone');
});

test('each unsent message says in its own entry who refused it and why: told anew when it is refused again, and gone once its words are the owner’s again', async t => {
  const card = switchCard(t), view = card.open('rs1'); card.role = async () => OFFLINE;
  const refuse = async (error, words, ...seats) => { card.lead = async () => ({ ok: false, error }); for (const seat of seats) await card.mark(view, seat); await card.post(view, words); };
  await refuse('busy', 'one'); await refuse('', 'two', 'backend'); await refuse('full', 'three', 'lead', 'backend');
  const LEAD = '总指挥 未送达：', ROLE = '后端 未送达：offline';
  assert.deepEqual(whyOf(view), [`${LEAD}busy`, ROLE, `${LEAD}full；${ROLE}`]);
  card.takeBack(view); await refuse('closed');
  assert.deepEqual([card.unsent(view).map(([words]) => words), whyOf(view)], [['two', 'three', 'one'], [ROLE, `${LEAD}full；${ROLE}`, `${LEAD}closed`]]);
  card.takeBack(view, 2); card.takeBack(view); assert.equal(whyOf(view).at(-1), `${LEAD}closed`, 'looked at and left as it was');
  card.takeBack(view, 1); view.type('one, changed'); view.tree(); card.takeBack(view);
  assert.deepEqual([card.unsent(view).at(-1), whyOf(view).at(-1)], [['one, changed', '发给 总指挥'], null]);
});

test('a reason main gives after the refusal itself still comes to the entry: with its answer, from its room, and on a draft taken back and left meanwhile', async t => {
  const card = switchCard(t), view = card.open('rs1'), answer = Promise.withResolvers(), rejected = id => view.ev('input.receipt', { clientMessageId: id, status: 'rejected' });
  card.lead = id => { view.show([...idle(view.ev), rejected(id)]); return answer.promise; };
  await card.post(view, 'one'); assert.deepEqual(whyOf(view), ['总指挥 未送达'], 'the event alone gives none');
  card.role = () => new Promise(() => {}); await card.mark(view, 'backend'); await card.post(view, 'two'); assert.equal(whyOf(view).length, 1);
  tellRoom(card.ids[0], { status: 'failed', reason: 'gave up' });
  assert.deepEqual(whyOf(view), ['总指挥 未送达', '后端 未送达：gave up']);
  card.takeBack(view); card.takeBack(view);
  answer.resolve({ ok: true, value: { status: 'rejected', reason: 'switch_in_progress' } }); await card.draw(view);
  assert.deepEqual([card.unsent(view), whyOf(view)], [[['one', '发给 总指挥']], ['总指挥 未送达：会话正在切换，请稍后重试。']]);
});

test('spaces and line breaks alone are a draft too: taking another back puts them among the unsent ones', async t => {
  const card = switchCard(t), view = card.open('rs1');
  card.role = async () => ({ ok: false, error: 'offline' }); await card.write(view, 'old'); await card.post(view);
  view.type(' \n  '); view.tree(); card.takeBack(view);
  assert.deepEqual([card.shown(view), card.unsent(view)], [WHOLE('old'), [[' \n  ', '发给 总指挥']]]);
  card.takeBack(view);
  assert.equal(view.box().props.value, ' \n  ');
});

test('a message main refused later goes from its card to the unsent drafts once another session is drawn, once, and stays discarded when the owner discarded it', async t => {
  const card = switchCard(t), view = card.open('rs1'), ids = ['kept', 'dropped'];
  const lost = shown => shown.show([...idle(shown.ev), ...ids.map(id => shown.ev('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text: id, clientMessageId: id, unsent: true } }, { itemId: id }))]);
  lost(view); await card.draw(view);
  assert.deepEqual([view.prompts().prompts.map(prompt => prompt.id), card.unsent(view)], [ids, []], 'cards of their own conversation');
  view.prompts().onDiscard(view.prompts().prompts[1]);
  const next = await card.cross(view, 'rs2'); lost(next); await card.draw(next); await card.bring(next);
  assert.deepEqual([card.unsent(next), next.prompts().prompts], [[['kept', '发给 总指挥']], []], 'also when the restored conversation holds them still');
});

test('a closed terminal keeps no draft, no unsent one and no card, an answer that comes late takes none back, and another terminal keeps its own', async t => {
  const card = switchCard(t), view = card.open('rs1'), { workspaceShown } = require('../src/shared/workspace-gone.ts'), drafts = card.hook.module, answer = Promise.withResolvers();
  const both = [{ id: 'p1', terminals: [{ id: 't1' }] }, { id: 'p2', terminals: [{ id: 't2' }] }]; workspaceShown(both);
  card.role = async () => ({ ok: false, error: 'offline' }); await card.write(view, 'refused'); await card.post(view);
  drafts.writeBox('t2', { text: 'theirs' });
  card.role = () => answer.promise; await card.write(view, 'on its way'); await card.post(view); await card.write(view, 'in the box');
  workspaceShown(both.slice(1)); answer.resolve({ ok: false, error: 'closed' }); await turns();
  workspaceShown(both);
  assert.deepEqual([card.shown(view), card.unsent(view)], [['', [], null, []], []]);
  assert.equal(drafts.draftsOf('t2').box.text, 'theirs');
  workspaceShown(both.slice(0, 1)); assert.equal(drafts.draftsOf('t2').box.text, '', 'its project removed');
});

// Main's refusal of the lead's message as its router gives it: the item marked unsent and the receipt (told), then the answer to the send.
const refuseLead = (view, id, told = true) => {
  if (told) view.show([...idle(view.ev), view.ev('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text: 'baked', clientMessageId: id, unsent: true } }, { itemId: id }),
    view.ev('input.receipt', { clientMessageId: id, status: 'rejected' })]);
  return { ok: true, value: { status: 'rejected', reason: 'switch_in_progress' } };
};
const DOUBT = ' · 送达状态未知，重发可能重复';
const OFFLINE = { ok: false, error: 'offline' }, FOR = (names, more = '') => [['old', `发给 ${names} · 1 张图片 · 带引用${more}`]];
// A send to @后端 and @总指挥 with a picture and a quote; `lead` and `role` answer it when the test says so.
async function sendToBoth(t) {
  const card = switchCard(t), view = card.open('rs1'), lead = Promise.withResolvers(), role = Promise.withResolvers();
  await card.write(view, 'old'); await card.mark(view, 'lead'); await card.picture(view, 'A');
  const usual = { lead: card.lead, role: card.role };
  Object.assign(card, { lead: async id => (await lead.promise)(id), role: () => role.promise });
  await card.post(view);
  // lead(): it takes the message; lead(told): it refuses it, with main's card or without.
  return { card, view, role: answer => role.resolve(answer), usual: () => Object.assign(card, usual),
    lead: told => lead.resolve(id => (told === undefined ? usual.lead(id) : refuseLead(view, id, told))) };
}

test('a send both refuse is one whole draft for both, whichever answers first and whichever session is drawn by then, and goes out again once', async t => {
  for (const crossing of ['before', 'between', 'after']) for (const first of ['lead', 'role']) for (const told of [true, false]) {
    const { card, view: old, usual, ...answer } = await sendToBoth(t), name = `${crossing}, the ${first} first, ${told ? 'with' : 'without'} main's card`;
    let view = old;
    const cross = async at => { if (at === crossing) view = await card.cross(old, 'rs2'); };
    const refuse = async who => { if (who === 'lead') answer.lead(told); else answer.role(OFFLINE); await card.draw(old); await card.draw(view); };
    await cross('before'); await refuse(first);
    await cross('between'); await refuse(first === 'lead' ? 'role' : 'lead'); await cross('after');
    assert.deepEqual([card.shown(view), card.unsent(view), view.prompts().prompts], [['', [], null, []], FOR('后端、总指挥'), []], name);
    usual(); card.takeBack(view);
    assert.deepEqual(card.shown(view), ['old', ['backend', 'lead'], 'the plan', [PICTURE('A')]], name);
    await card.post(view);
    assert.deepEqual([card.sends, card.talks, card.unsent(view)], [[[`${QUOTED}@总指挥 @后端 old`, [PICTURE('A')]]], [TO_BACKEND('old', [PICTURE('A')])], []], name);
  }
});

test('a send only some refuse is one whole draft for those alone, and who took it never gets it again', async t => {
  for (const crossed of [false, true]) for (const told of [true, false, undefined]) {
    const { card, view: old, usual, ...answer } = await sendToBoth(t), name = `${crossed ? 'another session, ' : ''}main's card: ${told}`, byLead = told !== undefined;
    answer.role(byLead ? delivered('backend') : OFFLINE); await card.draw(old); answer.lead(told); await card.draw(old);
    const view = crossed ? await card.cross(old, 'rs2') : old;
    assert.deepEqual([card.unsent(view), byLead ? view.prompts().prompts : []], [FOR(byLead ? '总指挥' : '后端'), []], name);
    const before = [card.sends.length, card.talks.length];
    usual(); card.takeBack(view); await card.post(view);
    assert.deepEqual([card.sends.slice(before[0]), card.talks.slice(before[1]), card.unsent(view)],
      [byLead ? [[`${QUOTED}@总指挥 old`, [PICTURE('A')]]] : [], byLead ? [] : [TO_BACKEND('old', [PICTURE('A')])], []], name);
  }
  // Roles alone: the room takes the message for one of two.
  const card = switchCard(t), view = card.open('rs1');
  await card.write(view, 'old'); await card.mark(view, 'frontend');
  card.role = async () => ({ ok: true, value: { messageId: 'm2', deliveries: [{ target: { seat: 'backend' }, status: 'started' }, { target: { seat: 'frontend' }, status: 'failed', reason: 'x' }] } });
  await card.post(view);
  assert.deepEqual(card.unsent(view), [['old', '发给 前端 · 带引用']]);
});

test('an answer that never comes loses no draft: what was refused waits for those who refused it, and the lead’s stands as unknown once its session is gone; another conversation leaves those there as the owner’s own', async t => {
  const one = await sendToBoth(t);
  one.lead(true); await one.card.draw(one.view);
  assert.deepEqual(one.card.unsent(one.view), FOR('总指挥'), 'the role never answers');
  const switched = await one.card.cross(one.view, 'rs2');
  assert.deepEqual(one.card.unsent(switched), FOR('总指挥'), 'the lead switched: main still tells of the role');
  assert.deepEqual(one.card.unsent(await one.card.renew(switched, 'rs3')), FOR('总指挥'), 'its answer is still awaited');
  const two = await sendToBoth(t); let next = await two.card.cross(two.view, 'rs2');
  assert.deepEqual(two.card.unsent(next), FOR('总指挥', DOUBT), 'nothing else shows the lead’s in the new session');
  next = await two.card.renew(next, 'rs3'); two.role(OFFLINE); two.lead(); await two.card.draw(next);
  assert.deepEqual([two.card.unsent(next), two.card.shown(next)], [[...FOR('总指挥'), ...FOR('后端')], EMPTY[0]],
    'the owner’s own stays as it is, and who refused it only now has one beside it');
  const late = await sendToBoth(t), after = await late.card.cross(late.view, 'rs2'); late.lead(); await late.card.draw(after);
  assert.deepEqual(late.card.unsent(after), [], 'it took it after all: the draft is over');
  const ended = await sendToBoth(t);
  ended.view.show([ended.view.ev('session.state', { state: 'stopped', reason: 'user' })]); await ended.card.draw(ended.view);
  ended.view.find(node => node.type === 'button' && node.props.children === '开始新的对话').props.onClick();
  assert.deepEqual([ended.card.unsent(ended.view), ended.view.dismissed], [[], ['t1']], 'another conversation begun from an ended session says nothing of what is still awaited');
  // Main's receipt stands in for an answer to the lead's send that never comes.
  const three = await sendToBoth(t); let id;
  three.card.lead = message => { id = message; return new Promise(() => {}); }; three.card.role = async () => delivered('backend');
  await three.card.post(three.view, 'again');
  three.view.show([...idle(three.view.ev), three.view.ev('input.receipt', { clientMessageId: id, status: 'consumed' })]); await three.card.draw(three.view);
  assert.deepEqual(three.card.unsent(await three.card.cross(three.view, 'rs2')).filter(([words]) => words === 'again'), []);
});

test('a late answer changes nothing the owner took over: a draft edited or sent again keeps its words and members, and the one still refused gets a draft of its own', async t => {
  for (const taken of ['edited', 'sent again']) {
    const { card, view, usual, ...answer } = await sendToBoth(t);
    answer.lead(true); await card.draw(view); card.takeBack(view);
    const { role } = card; usual();
    if (taken === 'edited') { view.type('for the lead now'); view.tree(); } else await card.post(view);
    card.role = role; answer.role(OFFLINE); await card.draw(view);
    assert.deepEqual([card.shown(view)[0], card.shown(view)[1], card.unsent(view)], [...taken === 'edited' ? ['for the lead now', ['lead']] : ['', []], FOR('后端')], taken);
  }
});

test('a message main refuses after taking it goes back as the draft it was sent as, for the lead alone', async t => {
  const card = switchCard(t), view = card.open('rs1'), ids = [];
  card.lead = async id => { ids.push(id); return { ok: true, value: { status: 'queued' } }; };
  await card.write(view, 'old'); await card.mark(view, 'lead'); await card.picture(view, 'A'); await card.post(view);
  refuseLead(view, ids[0]); await card.draw(view);
  assert.deepEqual([view.prompts().prompts, card.unsent(view)], [[], FOR('总指挥')], 'at once, with no card beside it');
  card.lead = async id => { ids.push(id); return OFFLINE; };
  card.takeBack(view); await card.post(view); await card.draw(view);
  assert.deepEqual([ids.length, view.prompts().prompts, card.unsent(view)], [2, [], FOR('总指挥')], 'sent again and refused');
  const other = switchCard(t), left = other.open('rs1'), sent = [];
  other.lead = async id => { sent.push(id); return { ok: true, value: { status: 'queued' } }; };
  await other.write(left, 'old'); await other.mark(left, 'lead'); await other.picture(left, 'A'); await other.post(left);
  refuseLead(left, sent[0]); await other.draw(left);
  assert.deepEqual(other.unsent(await other.cross(left, 'rs2')), FOR('总指挥'), 'its conversation is gone');
});

test('who refuses a send after its conversation is gone has a draft apart, and the one there is the owner’s to change; both are messages of their own', async t => {
  const { card, view, lead, role } = await sendToBoth(t); lead(true); await card.draw(view);
  assert.deepEqual(card.unsent(view), FOR('总指挥'));
  const next = await card.renew(view, 'rs2');
  card.takeBack(next); next.type('new'); next.tree(); role(OFFLINE); await card.draw(next);
  assert.deepEqual([card.shown(next), card.unsent(next)], [['new', ['lead'], 'the plan', [PICTURE('A')]], FOR('后端')]);
});

// Every way the window gets into another conversation, with main in it too.
const LEAVES = {
  'main answers /new': (card, view) => card.renew(view, 'rs2'),
  'main replaces the room': async (card, view, room) => { room.replace(); await card.draw(view); return view; },
  'begun from an ended session': async (card, view) => {
    view.show([view.ev('session.state', { state: 'stopped', reason: 'user' })]); await card.draw(view);
    MAIN.at++; MAIN.ahead = true; view.find(node => node.type === 'button' && node.props.children === '开始新的对话').props.onClick(); await card.draw(view); return view;
  },
};
test('a send not answered yet when another conversation begins still hears its answer: what never went out comes back whole, as a message of its own; what main took leaves nothing', async t => {
  const TAKEN = [[false, false, '后端、总指挥'], [true, false, '后端'], [false, true, '总指挥'], [true, true, null]];
  for (const [way, leave] of Object.entries(LEAVES)) for (const [lead, role, names] of TAKEN) {
    const { card, view, usual, ...answer } = await sendToBoth(t), room = liveRoom(t), name = `${way}; refused by ${names}`; room.run(view);
    const next = await leave(card, view, room);
    assert.deepEqual([card.shown(next), card.unsent(next)], EMPTY, `${name}: nothing is said of it meanwhile`);
    answer.role(role ? delivered('backend') : OFFLINE); answer.lead(lead ? undefined : false); await card.draw(next);
    const back = names ? FOR(names) : []; assert.deepEqual([card.shown(next), card.unsent(next)], [EMPTY[0], back], name);
    room.push(card.ids[0], { backend: 'failed' }, { withLead: true }); await card.draw(next);
    assert.deepEqual([card.unsent(next), /重新发送/.test(room.html(next))], [back, false], `${name}: what the old room says later is nobody’s`);
    if (role || !way.startsWith('main answers')) continue;
    usual(); const named = sendsNamed(); card.takeBack(next); await card.post(next); assert.deepEqual([named, card.unsent(next)], [[TO_AGAIN(undefined)], []], name);
  }
});

test('a message main cannot tell the fate of is not a delivered one: it waits as unknown at once, also when only the connection says so, and nobody else is in doubt', async t => {
  for (const told of [true, false]) {
    const card = switchCard(t), view = card.open('rs1'), ids = [];
    card.lead = async id => {
      ids.push(id);
      view.show([...idle(view.ev), ...told ? [view.ev('input.receipt', { clientMessageId: id, status: 'unknown' })] : [],
        view.ev('session.state', { state: 'disconnected', reason: 'input_delivery_unknown' })]);
      return { ok: true, value: { clientMessageId: id, status: told ? 'unknown' : 'queued' } };
    };
    if (!told) card.role = async () => ({ ok: true, value: { messageId: 'm1', deliveries: [{ target: { seat: 'backend' }, status: 'queued' }] } });
    await card.write(view, 'old'); await card.mark(view, 'lead'); await card.picture(view, 'A'); await card.post(view); await card.draw(view);
    assert.deepEqual([card.unsent(view), view.prompts().prompts], [FOR('总指挥', DOUBT), []], told ? 'main says so' : 'the connection alone');
    if (!told) continue;
    const next = await card.cross(view, 'rs2'); await card.bring(next);
    assert.deepEqual([ids.length, card.talks.length, card.shown(next), card.unsent(next)], [1, 1, EMPTY[0], FOR('总指挥', DOUBT)]);
  }
});

test('the roles of a send are told by the answer to it, name by name, however many bubbles came after; one the answer leaves out stays pending', async t => {
  const card = switchCard(t), view = card.open('rs1'), answer = Promise.withResolvers(), { sendToRoom, roomSent } = view.parts;
  card.role = () => answer.promise;
  await card.write(view, 'old'); await card.picture(view, 'A'); await card.mark(view, 'frontend'); await card.mark(view, 'test'); await card.post(view);
  const first = roomSent('t1').at(-1).messageId; card.role = async () => delivered('backend');
  for (let at = 0; at < 50; at++) await sendToRoom({ projectId: 'p1', terminalId: 't1', targets: [TEAM[1]], text: `later ${at}` });
  assert.ok(roomSent('t1').length === 50 && !roomSent('t1').some(message => message.messageId === first));
  answer.resolve({ ok: true, value: { deliveries: [{ target: { seat: 'backend' }, status: 'delivered' }, { target: { seat: 'frontend' }, status: 'failed', reason: 'offline' }] } });
  await card.draw(view);
  assert.deepEqual(card.unsent(view), FOR('前端'));
});

test('a new conversation asked for before its terminal closed is nobody’s once main began it: the room of the one shown again stays and nothing is read anew', async t => {
  const card = switchCard(t), view = card.open('rs1'), begun = Promise.withResolvers();
  window.agentrix.nativeSession.newConversation = () => begun.promise;
  await card.post(view, '/new'); assert.equal(view.box().props.disabled, true); view.leave();
  showTerminals(...REOPENED); const next = card.open('rs3'); await card.draw(next);
  let push; window.agentrix.room.onEntries = listener => { push = listener; return () => {}; };
  const { usePaneEntries } = rendererLoader({ react: { useEffect: effect => effect(), useMemo: make => make(), useSyncExternalStore: (_, read) => read() },
    './workspace-gone.ts': require('../src/shared/workspace-gone.ts'),
    './room-types.ts': require('../src/shared/room-types.ts') }, /^\./)('src/features/room/useRoomLive.ts');
  const shown = () => [...usePaneEntries('p1', 't1').keys()]; shown();
  push({ projectId: 'p1', terminalId: 't1', entries: [{ id: 'new', speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: 'new' }] }] });
  assert.deepEqual(shown(), ['new']);
  begun.resolve({ ok: true, value: { runtimeSessionId: 'rs2' } }); await card.draw(next);
  assert.deepEqual([next.forgotten, view.refreshed, shown()], [[], [], ['new']]);
});

test('a message the lead had in its queue and then gave back joins the draft of who refused it, at once and with no card of its own', async t => {
  const card = switchCard(t), view = card.open('rs1'); let id;
  card.lead = async message => { id = message; return { ok: true, value: { status: 'queued' } }; }; card.role = async () => OFFLINE;
  await card.write(view, 'old'); await card.mark(view, 'lead'); await card.picture(view, 'A'); await card.post(view);
  const queue = [...idle(view.ev), view.ev('input.receipt', { clientMessageId: id, status: 'queued' }),
    view.ev('item.upsert', { kind: 'user-message', status: 'completed', content: { clientMessageId: id, text: `${QUOTED}@总指挥 @后端 old`, images: [PICTURE('A')] } }, { itemId: id })];
  view.show(queue); await card.draw(view);
  assert.deepEqual(card.unsent(view), FOR('后端'));
  view.show([...queue, view.ev('input.receipt', { clientMessageId: id, status: 'rejected' })]); await card.draw(view);
  assert.deepEqual([card.unsent(view), view.prompts().prompts], [FOR('后端、总指挥'), []]);
  assert.deepEqual(card.unsent(await card.cross(view, 'rs2')), FOR('后端、总指挥'));
});

// A hidden card works through no streamed piece, but what main refused meanwhile is handed on, as by a card that shows, wherever the drafts go on without
// the view: another session takes the terminal with no switch (/new, a reconnection after the process exited), or the session is cut off.
for (const paused of [false, true]) {
  const where = paused ? 'hidden' : 'shown', unsent = (text, id) => view => view.ev('item.upsert', { kind: 'user-message', status: 'interrupted',
    content: { text, clientMessageId: id, unsent: true } }, { itemId: id });
  test(`what main refused while the card was ${where} waits among the unsent drafts once another session takes the terminal: another window’s card and this one’s send alike`, async t => {
    const card = switchCard(t), cell = { paused: false }, view = card.open('rs1', { waits: cell }); let id;
    card.lead = async message => { id = message; return { ok: true, value: { status: 'delivered' } }; };
    view.type('mine'); await card.post(view); cell.paused = paused; view.tree();
    view.fold([unsent('other', 'c9')(view), view.ev('input.receipt', { clientMessageId: 'c9', status: 'rejected' }), unsent('mine', id)(view)]);
    view.tree(); view.leave();
    const next = card.open('rs2', { waits: cell }); await card.draw(next);
    assert.deepEqual([unsentOf(next).map(([words]) => words).sort(), card.sends.length], [['mine', 'other'], 1], 'handed on once, and nothing sent again');
  });
  test(`a send main gave back while the card was ${where} is refused, not in doubt, once the session is cut off`, async t => {
    const card = switchCard(t), cell = { paused: false }, view = card.open('rs1', { waits: cell }); let id;
    card.lead = message => { id = message; return new Promise(() => {}); };
    view.type('mine'); await card.post(view); cell.paused = paused; view.tree();
    view.fold([unsent('mine', id)(view), view.ev('session.state', { state: 'disconnected', reason: 'process_exited' })]);
    view.tree();
    assert.deepEqual(unsentOf(view), [['mine', '发给 总指挥']]);
  });
}

// What main's room says of one member of a message, as the room tells it in the window the moment it comes.
const tellRoom = (messageId, delivery) => window.dispatchEvent(new CustomEvent('agentrix:room-told', { detail: { terminalId: 't1',
  messages: [{ messageId, deliveries: require('../src/shared/room-types.ts').hearWords('t1', messageId, [{ target: { seat: 'backend' }, ...delivery }]) }] } }));
test('a role main keeps the message for is neither sent to nor refused until its room says more, also when the lead switches: a late refusal makes no draft, and another conversation ends the wait', async t => {
  const KEPT = [{ status: 'waiting', reason: 'offline' }, { status: 'queued', blockedBy: { seat: 'test', name: '测试' } }], ENDS = { started: [], queued: [], withdrawn: [], failed: [], unknown: FOR('后端', DOUBT) };
  for (const kept of KEPT) for (const [later, unsent] of Object.entries(ENDS)) for (const then of ['stays', 'cross', 'renew']) {
    const card = switchCard(t), view = card.open('rs1');
    card.role = async () => ({ ok: true, value: { deliveries: [{ target: { seat: 'backend' }, ...kept }] } });
    await card.write(view, 'old'); await card.picture(view, 'A'); await card.post(view); view.leave();
    const again = card.open('rs1'); await card.draw(again); tellRoom(card.ids[0], kept);
    const next = then === 'stays' ? again : await card[then](again, 'rs2'), name = `${kept.status}, ${then}, ${later}`;
    assert.deepEqual(card.unsent(next), [], name);
    tellRoom(card.ids[0], { status: later });
    assert.deepEqual(card.unsent(next), then === 'renew' ? [] : unsent, name);
    if (then !== 'renew') assert.deepEqual(card.unsent(await card.renew(next, 'rs3')), later === 'unknown' ? FOR('后端') : [], `${name}: the owner’s own in another conversation`);
  }
});

test('a message in the inbox of a role at work is taken: it is on no unsent draft, also once the lead switched or another conversation began', async t => {
  for (const then of ['cross', 'renew']) {
    const card = switchCard(t), view = card.open('rs1');
    card.role = async () => ({ ok: true, value: { deliveries: [{ target: { seat: 'backend' }, runId: 'r-b', status: 'queued' }] } });
    await card.write(view, 'old'); await card.post(view);
    assert.deepEqual([view.parts.roomSent('t1').at(-1).deliveries.map(({ status }) => status), card.unsent(view)], [['queued'], []]);
    assert.deepEqual(card.unsent(await card[then](view, 'rs2')), [], then);
  }
});

// The room's real live source beside a view, handed what the view hands it and run again only for what changed. `push` is main's room:entries for the
// owner's messages (id, each member's status, and more of the entry); `html` is what the conversation draws of them.
function liveRoom(t) {
  let push, effects = [], at = 0, clicks = []; const TEXT = `${QUOTED}old`;
  const useEffect = (run, deps) => { const index = at++; if (deps.some((value, each) => value !== effects[index]?.[each])) run(); effects[index] = deps; };
  const hooks = { ...React, useEffect, useMemo: make => make(), useRef: current => ({ current }), useSyncExternalStore: (_, read) => read() };
  const runtime = require('react/jsx-runtime'), jsx = make => (type, props, ...rest) => { if (props?.children === '重新发送') clicks.push(props.onClick); return make(type, props, ...rest); };
  const source = rendererLoader({ react: hooks, 'react/jsx-runtime': { ...runtime, jsx: jsx(runtime.jsx), jsxs: jsx(runtime.jsxs) }, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
    './Markdown': { Markdown: ({ text }) => text }, './Timeline': { TimelineStep: ({ children }) => React.createElement('section', null, children) }, './i18n': { t: fill, currentLanguage: () => 'zh' },
    './useSeatNames.ts': { useTeam: () => ({ names: new Map(TEAM.map(({ seat, name }) => [seat, { name, custom: true }])), lead: 'lead' }) },
    './room-mentions.ts': require('../src/features/reading/room-mentions.ts'), './workspace-gone.ts': require('../src/shared/workspace-gone.ts'),
    // One count of conversations for the room and the drafts, as in the window.
    './room-types.ts': require('../src/shared/room-types.ts') }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  const { RoomLiveSource } = source('src/features/room/RoomLive.tsx'), { showInHistory } = source('src/features/room/room-shown.ts');
  t.after(() => showInHistory('p1', 't1', []));
  const run = view => {
    let drawn = []; at = 0; const { props } = view.find(node => node.props?.onInserts);
    window.agentrix.room.onEntries ??= listener => { push = listener; return () => {}; };
    RoomLiveSource({ ...props, onInserts: list => { drawn = list; } }); view.tree();
    return { drawn, props };
  };
  const html = view => { clicks = []; return run(view).drawn.map(({ node }) => renderToStaticMarkup(node)).join('\n'); };
  // press: the owner's click on each 重新发送 it draws.
  return { run, html, above: (...ids) => showInHistory('p1', 't1', ids), press: view => { html(view); clicks.forEach(click => click()); },
    push: (id, each, more) => push({ projectId: 'p1', terminalId: 't1', conversation: `talk-${MAIN.at}`, entries: [{ id: `s:room:${id}`, at: 1, speaker: { kind: 'owner' },
      conversation: saidIn(id, more?.segmentId),
      blocks: [{ kind: 'text', text: TEXT }, { kind: 'images', items: [{ status: 'ready', src: PICTURE('A') }] }], targets: Object.keys(each).map(seat => ({ seat })),
      deliveries: Object.entries(each).map(([seat, status]) => ({ target: { seat }, runId: null, status })), ...more }] }),
    // Main began another conversation: every pane drops its entries.
    replace: () => { if (!MAIN.ahead) MAIN.at++; MAIN.ahead = false; push({ projectId: 'p1', terminalId: 't1', entries: [], replace: true, conversation: `talk-${MAIN.at}` }); } };
}
const roomAnswer = each => ({ ok: true, value: { deliveries: Object.entries(each).map(([seat, status]) => ({ target: { seat }, runId: null, status })) } });

test('a member main gave up on a day later is on no draft: the room offers the message once, also when the lead took it or changed and the history above draws it', async t => {
  const both = switchCard(t), view = both.open('rs1'), room = liveRoom(t); room.run(view);
  both.role = async () => roomAnswer({ backend: 'waiting' });
  await both.write(view, 'old'); await both.mark(view, 'lead'); await both.picture(view, 'A'); await both.post(view);
  room.push(both.ids[0], { backend: 'waiting' }, { withLead: true }); room.run(view);
  assert.deepEqual([both.sends.length, both.unsent(view)], [1, []], 'the lead has it, and the member is still awaited');
  room.push(both.ids[0], { backend: 'failed' }, { withLead: true });
  assert.deepEqual([room.html(view).match(/重新发送/g)?.length, both.unsent(view)], [1, []]);

  const alone = switchCard(t), first = alone.open('rs1'), later = liveRoom(t); later.run(first);
  alone.role = async () => roomAnswer({ backend: 'waiting' });
  await alone.write(first, 'old'); await alone.picture(first, 'A'); await alone.post(first);
  const [id] = alone.ids; later.push(id, { backend: 'waiting' }); assert.match(later.html(first), /等后端上线/);
  const next = await alone.cross(first, 'rs2'); later.above(`s:room:${id}`);
  later.push(id, { backend: 'failed' });
  assert.deepEqual([later.html(next).match(/重新发送/g)?.length, alone.unsent(next)], [1, []]);
});

// The lead's message that went to an offline member as well is the one bubble of the send: the member's receipt and 撤回 are on it, by the id of the room's message.
test('the lead’s bubble of a message to an offline member as well carries the member’s receipt and 撤回, waiting for the lead and in the conversation alike', async t => {
  const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t), withdrawn = []; room.run(view);
  window.agentrix.room.withdraw = async (...args) => { withdrawn.push(args); return { ok: true, value: undefined }; };
  card.role = async () => roomAnswer({ backend: 'waiting' });
  await card.write(view, 'old'); await card.mark(view, 'lead'); await card.post(view); room.run(view);
  const [id] = card.ids, { prompts: [bubble], receipts } = view.prompts(), said = receipts(bubble);
  assert.deepEqual(said.map(({ name, status }) => [name, status]), [['后端', 'waiting']], 'on the bubble still waiting for the lead');
  said.withLead.onWithdraw(said[0]); await card.draw(view); room.run(view);
  assert.deepEqual(withdrawn, [['p1', 't1', id, { seat: 'backend' }]], 'main takes back the room’s message for that member alone');
  view.show([...idle(view.ev), view.ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'old', clientMessageId: bubble.id } }, { itemId: 'u1' })]);
  const echoed = view.feed().entries.find(entry => entry.role === 'user');
  assert.deepEqual([echoed.deliveries.map(({ status }) => status), typeof echoed.deliveries.withLead.onWithdraw], [['withdrawn'], 'function'], 'in the conversation, main’s newest word');
  const asked = () => view.feed().entries.find(entry => entry.role === 'user');
  view.fold([view.ev('item.delta', { channel: 'text', text: 'On it' }, { itemId: 'a1' })]);
  assert.equal(asked(), echoed, 'a streamed piece of the answer leaves the message as it is, so its bubble is not drawn again');
});

test('a role’s last word finds its send whenever it comes, before main’s answer too; one main cannot tell of stands as unknown, and its bubble says so with no 重新发送', async t => {
  const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t), answer = Promise.withResolvers(); room.run(view);
  card.role = () => answer.promise;
  await card.write(view, 'old'); await card.mark(view, 'frontend'); await card.picture(view, 'A'); await card.post(view);
  const [id] = card.ids; room.push(id, { backend: 'failed', frontend: 'waiting' }); room.run(view);
  assert.deepEqual(card.unsent(view), FOR('后端'), 'at once, by the id the message went out with'); assert.doesNotMatch(room.html(view), /发送中/);
  answer.resolve(roomAnswer({ backend: 'waiting', frontend: 'waiting' })); await card.draw(view); room.run(view);
  assert.deepEqual(card.unsent(view), FOR('后端'), 'the older word of the answer undoes nothing');
  room.push(id, { backend: 'failed', frontend: 'unknown' });
  const html = room.html(view);
  assert.match(html, /前端 送达状态未知.*后端 未送达/); assert.doesNotMatch(html, /重新发送/);
  assert.deepEqual(card.unsent(view), FOR('后端、前端', DOUBT));
});

test('重新发送 is on the bubble only of a message this window has no record of: sent once however often it is clicked, and refused again it waits among the unsent drafts', async t => {
  const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t), asked = [], buttons = () => room.html(view).match(/重新发送/g)?.length ?? 0; room.run(view);
  card.role = async seats => { asked.push(seats); return roomAnswer({ backend: 'failed' }); };
  room.push('m4', { backend: 'failed', test: 'waiting' }); assert.equal(buttons(), 1, 'as after a reload');
  const again = () => room.run(view).props.resend.send('m4', { text: `${QUOTED}old`, images: [PICTURE('A')] }, [{ name: '后端', seat: 'backend', status: 'failed' }]);
  card.members = async () => ({ ok: false, error: 'no team' }); again(); await card.draw(view);
  assert.deepEqual([asked, buttons()], [[], 1], 'the team could not be read: nothing went and the button stays');
  card.members = async () => ({ ok: true, value: TEAM }); again(); again(); await card.draw(view);
  assert.deepEqual([asked, card.unsent(view), buttons()], [[['backend']], [['old', '发给 后端 · 1 张图片 · 带引用']], 0]);
  room.push('m4', { backend: 'failed', test: 'failed' }); assert.equal(buttons(), 1, 'a member no record stands for keeps it');
  // Fifty bubbles later the room's own copy of the message is drawn, and the record still decides.
  const [id] = card.ids; room.push(id, { backend: 'failed' }); card.role = async () => delivered('backend');
  for (let count = 0; count < 50; count++) await view.parts.sendToRoom({ projectId: 'p1', terminalId: 't1', targets: [TEAM[1]], text: `later ${count}` });
  assert.ok(!view.parts.roomSent('t1').some(({ messageId }) => messageId === id));
  assert.match(room.html(view), new RegExp(`data-room-entry="s:room:${id}".*未送达`)); assert.equal(buttons(), 1);
});

test('the answer to a send is main’s record too: who has the message by it has it for good, also when the room later names them by the run the answer gave', async t => {
  for (const [runId, target] of [[null, { seat: 'backend' }], ['run-answered', { runId: 'run-answered' }]]) {
    const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t); room.run(view);
    card.role = async () => ({ ok: true, value: { deliveries: [{ target: { seat: 'backend' }, runId, status: 'delivered' }] } });
    await card.write(view, 'old'); await card.post(view);
    room.push(card.ids[0], {}, { ...SAID, targets: [target], deliveries: [{ target, runId: null, status: 'failed', reason: 'x' }] }); await card.draw(view);
    const html = room.html(view); assert.match(html, /已送达/); assert.doesNotMatch(html, /未送达|重新发送/); assert.deepEqual(card.unsent(view), []);
  }
});

test('every way to send a message again tells main which one it was: a draft taken back and the room’s 重新发送; a message of its own names none', async t => {
  const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t), named = [], { send } = window.agentrix.room; room.run(view);
  window.agentrix.room.send = (project, terminal, input) => { named.push('resendOf' in input ? input.resendOf : null); return send(project, terminal, input); };
  card.role = async () => roomAnswer({ backend: 'failed' });
  await card.write(view, 'old'); await card.picture(view, 'A'); await card.post(view); card.takeBack(view); await card.post(view);
  card.takeBack(view); await card.post(view, 'something else');
  room.push('m4', { backend: 'failed' });
  room.run(view).props.resend.send('m4', { text: 'old', images: [] }, [{ name: '后端', seat: 'backend', status: 'failed' }]); await card.draw(view);
  assert.deepEqual(named, [null, card.ids[0], null, 'm4']);
});

test('a draft in doubt sent again: one everybody has by now leaves the first message alone and no draft; sent, refused for now or with an id in use it goes as any send', async t => {
  const refusal = error => async () => ({ ok: false, error }), DOUBTED = ['old', ['unknown']];
  for (const [name, answer, bubbles, left] of [
    ['everybody has it', async first => ({ ok: true, value: { ...roomAnswer({ backend: 'delivered' }).value, messageId: first } }), [['old', ['delivered']]], []],
    ['one did not', async (_, messageId) => ({ ok: true, value: { ...roomAnswer({ backend: 'delivered' }).value, messageId } }), [DOUBTED, ['old', ['delivered']]], []],
    ['the original cannot be read', refusal('项目记录暂时读不了'), [DOUBTED], [['old', MARKED]]], ['the id is in use', refusal('留言编号重复。'), [DOUBTED], [['old', MARKED]]]]) {
    const card = switchCard(t), view = card.open('rs1'), drawn = () => view.parts.roomSent('t1').slice(from)
      .map(({ text, deliveries }) => [text.split('\n').at(-1), deliveries.map(({ status }) => status)]);
    const from = view.parts.roomSent('t1').length;
    card.role = async () => roomAnswer({ backend: 'unknown' }); await card.write(view, 'old'); await card.post(view);
    window.agentrix.room.send = (_project, _terminal, { messageId, resendOf }) => { assert.equal(resendOf, card.ids[0]); return answer(resendOf, messageId); };
    card.takeBack(view); await card.post(view); await card.draw(view);
    assert.deepEqual([drawn(), card.unsent(view)], [bubbles, left], name);
  }
});

// What the room has of the owner's message in words alone, and what went to main's room by each send: the members, the words and the message it sends again.
const SAID = { blocks: [{ kind: 'text', text: `${QUOTED}old` }] }, TO_AGAIN = id => [['backend'], `${QUOTED}old`, id];
function sendsNamed() {
  const named = [], { send } = window.agentrix.room;
  window.agentrix.room.send = (project, terminal, input) => { named.push([input.targets.map(({ seat }) => seat), input.text, input.resendOf]); return send(project, terminal, input); };
  return named;
}

test('the room’s 重新发送 refused at once waits as a whole draft, its quote apart; taken back, it names the newest message main has, by the answer or by the mark on the one before', async t => {
  for (const marked of [false, true]) {
    const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t); room.run(view); const named = sendsNamed();
    card.role = async () => roomAnswer({ backend: 'failed' });
    room.push('m1', { backend: 'failed' }, SAID); room.press(view); await card.draw(view);
    assert.deepEqual(card.unsent(view), [['old', MARKED]]);
    if (marked) room.push('m1', {}, { ...SAID, deliveries: [{ target: { seat: 'backend' }, runId: null, status: 'failed', resentAs: card.ids[0] }] });
    card.takeBack(view); assert.deepEqual(card.shown(view), WHOLE('old'));
    await card.post(view); assert.deepEqual(named, [TO_AGAIN('m1'), TO_AGAIN(card.ids[0])]);
  }
});

test('sent again from the room and refused late, a message is on no draft: the room offers the new one, once', async t => {
  const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t); room.run(view);
  card.role = async () => roomAnswer({ backend: 'queued' });
  room.push('m1', { backend: 'failed' }, SAID); room.press(view); await card.draw(view);
  assert.doesNotMatch(room.html(view), /重新发送/);
  const [id] = card.ids; room.push(id, { backend: 'queued' }, SAID); room.push(id, { backend: 'failed' }, SAID); await card.draw(view);
  assert.deepEqual([card.unsent(view), room.html(view).match(/重新发送/g)?.length, room.run(view).drawn.some(({ key }) => key === `refused:s:room:${id}`)], [[], 1, true]);
});

test('a member sent the message again, or who got it, while the team is read for 重新发送 is sent nothing', async t => {
  for (const [meanwhile, sends] of [[{ status: 'failed', resentAs: 'm9' }, 0], [{ status: 'delivered' }, 0], [{ status: 'failed' }, 1]]) {
    const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t), team = Promise.withResolvers(); room.run(view);
    const word = said => room.push('m1', {}, { ...SAID, deliveries: [{ target: { seat: 'backend' }, runId: null, ...said }] });
    word({ status: 'failed' }); card.members = () => team.promise;
    room.press(view); word(meanwhile); team.resolve({ ok: true, value: TEAM }); await card.draw(view);
    assert.deepEqual([card.ids.length, card.unsent(view)], [sends, []]);
    closeTerminal();
  }
});

test('an answer that says the message was sent to the member again already leaves nothing to send: no draft and no button', async t => {
  const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t); room.run(view);
  card.role = async () => ({ ok: true, value: { deliveries: [{ target: { seat: 'backend' }, runId: null, status: 'failed', reason: 'x', resentAs: 'm9' }] } });
  await card.write(view, 'old'); await card.post(view);
  assert.deepEqual([card.unsent(view), /重新发送/.test(room.html(view))], [[], false]);
});

test('what main says before a new conversation is its last word, also when its answer to the send comes after: only who refused it stands on the draft', async t => {
  const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t), answer = Promise.withResolvers(); room.run(view);
  card.role = () => answer.promise;
  await card.write(view, 'old'); await card.picture(view, 'A'); await card.mark(view, 'frontend'); await card.post(view);
  room.push(card.ids[0], { backend: 'started', frontend: 'failed' }); room.run(view);
  const next = await card.renew(view, 'rs2');
  answer.resolve(roomAnswer({ backend: 'waiting', frontend: 'waiting' })); await card.draw(next); room.run(next);
  assert.deepEqual(card.unsent(next), FOR('前端'));
  card.role = async () => roomAnswer({ frontend: 'delivered' }); card.takeBack(next); await card.post(next);
  assert.deepEqual([card.talks.at(-1)[0], card.unsent(next)], [['frontend'], []], 'who has it never gets it again');
});

test('a new conversation main tells of late ends the wait for the old one’s messages alone, and drops nothing the room said in the new one', async t => {
  const card = switchCard(t), view = card.open('rs1'), begun = Promise.withResolvers(), waits = async () => roomAnswer({ backend: 'waiting' });
  window.agentrix.nativeSession.newConversation = () => begun.promise; card.role = waits;
  await card.write(view, 'old'); await card.picture(view, 'A'); await card.post(view); await card.post(view, '/new'); view.leave();
  const next = card.open('rs2'); await card.draw(next); await card.write(next, 'new'); await card.post(next);
  assert.deepEqual(card.unsent(next), [], 'both are still awaited');
  begun.resolve({ ok: true, value: { runtimeSessionId: 'rs2' } }); await card.draw(next);
  for (const id of card.ids) tellRoom(id, { status: 'unknown' });
  assert.deepEqual([card.unsent(next), next.forgotten], [[['new', `${MARKED}${DOUBT}`]], []], 'main still tells how the new one ended');
});

// The bubbles of the messages to members this window drew for the terminal, by their last line.
const bubblesOf = view => view.parts.roomSent('t1').map(({ text }) => text.split('\n').at(-1));
test('a new conversation takes the old one’s bubbles away by where each was sent, also before main tells of it: one already sent in the new one stays, and so does every unsent draft', async t => {
  const card = switchCard(t), first = card.open('rs1'), begun = Promise.withResolvers();
  await card.write(first, 'before the switch'); await card.post(first);
  const view = await card.cross(first, 'rs2'), page = window;
  card.role = async () => roomAnswer({ backend: 'failed' }); await card.write(view, 'refused'); await card.post(view);
  card.role = async () => delivered('backend');
  window.agentrix.nativeSession.newConversation = async () => ({ ok: false, error: 'busy' }); await card.post(view, '/new'); await card.draw(view);
  assert.deepEqual(bubblesOf(view), ['before the switch', 'refused'], 'neither a switch of the lead nor a refused /new ends the conversation');
  window.agentrix.nativeSession.newConversation = () => begun.promise; await card.post(view, '/new');
  // Sent again from the old conversation's own bubble while main still begins the new one.
  view.find(node => node.props?.onInserts).props.resend.send('m0', { text: 'again', images: [] }, [{ name: '后端', seat: 'backend', status: 'failed' }]); await turns();
  view.leave(); const next = card.open('rs3'); page.agentrix = window.agentrix; globalThis.window = page;
  await card.draw(next); await card.write(next, 'new'); await card.post(next);
  const unsent = card.unsent(next);
  assert.deepEqual(bubblesOf(next), ['new']);
  begun.resolve({ ok: true, value: { runtimeSessionId: 'rs3' } }); await card.draw(next);
  assert.deepEqual([bubblesOf(next), card.unsent(next), unsent[0]], [['new'], unsent, ['refused', MARKED]]);
});

test('a new conversation begun from an ended session takes the bubble away, and the room’s own copy of the message does not come in its place', async t => {
  const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t); room.run(view);
  card.role = async () => roomAnswer({ backend: 'waiting' }); await card.write(view, 'old'); await card.post(view);
  room.push(card.ids[0], { backend: 'waiting' }); assert.match(room.html(view), /等后端上线/);
  view.show([view.ev('session.state', { state: 'stopped', reason: 'user' })]); await card.draw(view);
  view.find(node => node.type === 'button' && node.props.children === '开始新的对话').props.onClick();
  assert.deepEqual([bubblesOf(view), room.html(view)], [[], '']);
});

test('a message still on its way fifty bubbles later is known by its id: what main says of it early brings no 重新发送 beside its draft', async t => {
  const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t), answer = Promise.withResolvers(); room.run(view);
  card.role = () => answer.promise; await card.write(view, 'old'); await card.picture(view, 'A'); await card.post(view);
  card.role = async () => delivered('backend');
  for (let count = 0; count < 50; count++) await view.parts.sendToRoom({ projectId: 'p1', terminalId: 't1', targets: [TEAM[1]], text: `later ${count}` });
  room.push(card.ids[0], { backend: 'failed' });
  const shown = () => [/未送达/.test(room.html(view)), /重新发送/.test(room.html(view)), card.unsent(view)];
  assert.deepEqual(shown(), [true, false, FOR('后端')]);
  answer.resolve(roomAnswer({ backend: 'waiting' })); await card.draw(view);
  assert.deepEqual(shown(), [true, false, FOR('后端')]);
});

test('an unsent draft of a message that may have arrived says that sending it again may repeat it; one that was refused does not', async t => {
  const card = switchCard(t), view = card.open('rs1');
  for (const [status, more] of [['unknown', ' · 送达状态未知，重发可能重复'], ['failed', '']]) {
    card.role = async () => roomAnswer({ backend: status }); await card.write(view, 'old'); await card.post(view);
    assert.deepEqual(card.unsent(view).at(-1), ['old', `${MARKED}${more}`]);
  }
});

// What ends after a wait, and what main says between two views (the conversation is the terminal's, not a view's).
test('main’s last word that comes while no view is drawn, the room cleared right after it, still decides who stands on the draft', async t => {
  const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t), begun = Promise.withResolvers(); room.run(view);
  card.role = () => new Promise(() => {});
  await card.write(view, 'old'); await card.mark(view, 'frontend'); await card.picture(view, 'A'); await card.post(view);
  window.agentrix.nativeSession.newConversation = () => begun.promise; await card.post(view, '/new'); view.leave();
  room.push(card.ids[0], { backend: 'started', frontend: 'failed' }); room.replace();
  begun.resolve({ ok: true, value: { runtimeSessionId: 'rs2' } }); await turns();
  const next = card.open('rs2'); await card.draw(next); room.run(next);
  assert.deepEqual(card.unsent(next), FOR('前端'));
  card.role = async seats => delivered(seats[0]); card.takeBack(next); await card.post(next);
  assert.deepEqual(card.talks.at(-1)[0], ['frontend'], 'who has it never gets it again');
});

test('重新发送 that still reads the team goes out only in the conversation it was clicked in, however the window learns of another; a switch of the lead is none', async t => {
  const WAYS = { 'main answers /new': [], 'main replaces the room before it answers': [], 'the new session is drawn before main answers': [], 'the lead switches': [['backend']],
    'a refused /new, then a switch of the lead': [['backend']] };
  for (const [way, asked] of Object.entries(WAYS)) {
    const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t), team = Promise.withResolvers(); room.run(view); await card.draw(view);
    const id = crypto.randomUUID(); room.push(id, { backend: 'failed' }); assert.match(room.html(view), /重新发送/);
    card.members = () => team.promise;
    const again = room.run(view).props.resend.send(id, { text: 'old', images: [PICTURE('A')] }, [{ seat: 'backend', name: '后端', status: 'failed' }]);
    let next = view;
    if (way === 'main answers /new') next = await card.renew(view, 'rs2');
    else if (way.startsWith('the lead')) next = await card.cross(view, 'rs2');
    else {
      const refused = way.startsWith('a refused');
      window.agentrix.nativeSession.newConversation = () => refused ? Promise.resolve(OFFLINE) : new Promise(() => {}); await card.post(view, '/new'); await card.draw(view);
      if (refused) next = await card.cross(view, 'rs2');
      else if (way.startsWith('main replaces')) room.replace();
      else { view.leave(); next = card.open('rs2'); await card.draw(next); }
    }
    team.resolve({ ok: true, value: TEAM }); await again; await card.draw(next);
    assert.deepEqual([card.talks.map(([seats]) => seats), bubblesOf(next)], [asked, asked.map(() => 'old')], way);
    closeTerminal();
  }
});

test('the room’s held entries read before another conversation began add nothing to it when they come after its first push', async t => {
  const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t), begun = Promise.withResolvers(), read = Promise.withResolvers();
  window.agentrix.room.entries = () => read.promise; room.run(view);
  window.agentrix.nativeSession.newConversation = () => begun.promise; await card.post(view, '/new');
  room.replace(); view.leave();
  const next = card.open('rs2'); await card.draw(next); room.run(next);
  begun.resolve({ ok: true, value: { runtimeSessionId: 'rs2' } }); await card.draw(next);
  read.resolve({ ok: true, value: [{ id: crypto.randomUUID(), speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: 'OLD_BODY' }], targets: [{ seat: 'backend' }],
    deliveries: roomAnswer({ backend: 'failed' }).value.deliveries }] });
  await card.draw(next);
  assert.doesNotMatch(room.html(next), /OLD_BODY|重新发送/);
  const id = crypto.randomUUID(); room.push(id, { backend: 'failed' }); assert.match(room.html(next), /重新发送/, 'what main pushes now is the new one’s');
});

// The window here is one for all the views, so what the room listens to is heard in each. No message goes to a member before: the room learns of the other
// conversation all the same.
const OLD_READ = () => ({ ok: true, value: [{ id: crypto.randomUUID(), speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: 'OLD_BODY' }], targets: [{ seat: 'backend' }],
  deliveries: roomAnswer({ backend: 'failed' }).value.deliveries }] });
test('a read of the room sent before another conversation began adds nothing to it, however the window learns of that; after a refused /new or a switch of the lead it still does', async t => {
  const LATE = { 'the new session is drawn, then main answers': false, 'main answers while no view is drawn': false, 'main answers the view that asked': false,
    'the terminal closes': false, '/new is refused': true, '/new is refused, then the lead switches': true };
  for (const [way, kept] of Object.entries(LATE)) {
    const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t), read = Promise.withResolvers(), begun = Promise.withResolvers(), page = window;
    const follow = next => { page.agentrix = window.agentrix; globalThis.window = page; return next; };
    const main = result => { begun.resolve(result); return turns(); }, BEGUN = { ok: true, value: { runtimeSessionId: 'rs2' } };
    window.agentrix.room.entries = () => read.promise; room.run(view); await card.draw(view);
    window.agentrix.nativeSession.newConversation = () => begun.promise; await card.post(view, '/new');
    let next = view;
    if (way.startsWith('/new is refused')) { await main(OFFLINE); if (way.endsWith('switches')) next = follow(await card.cross(view, 'rs2')); }
    else {
      if (way === 'main answers the view that asked') await main(BEGUN);
      view.leave();
      if (way === 'main answers while no view is drawn') await main(BEGUN);
      if (way === 'the terminal closes') showTerminals(...REOPENED);
      next = follow(card.open('rs2')); await card.draw(next); room.run(next); await main(BEGUN);
    }
    read.resolve(OLD_READ()); await card.draw(next);
    const html = room.html(next);
    assert.deepEqual([/OLD_BODY/.test(html), /重新发送/.test(html), card.talks], [kept, kept, []], way);
    closeTerminal();
  }
});

test('what came in the new conversation before main’s answer to /new stays: the room’s entries, and the words of a command refused after it', async t => {
  for (const way of ['main replaced the room', 'the new session was drawn']) {
    const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t), begun = Promise.withResolvers(), ran = Promise.withResolvers(), page = window; room.run(view);
    await card.write(view, 'old'); await card.post(view);
    window.agentrix.nativeSession.newConversation = () => begun.promise; await card.post(view, '/new');
    let next = view;
    if (way === 'main replaced the room') room.replace();
    else { view.leave(); next = card.open('rs2'); page.agentrix = window.agentrix; globalThis.window = page; await card.draw(next); card.shell = () => ran.promise; await card.post(next, '!make'); }
    room.push(crypto.randomUUID(), { backend: 'started' }, { blocks: [{ kind: 'text', text: 'NEW_BODY' }] });
    begun.resolve({ ok: true, value: { runtimeSessionId: 'rs2' } }); await card.draw(next);
    assert.match(room.html(next), /NEW_BODY/, way);
    if (next === view) continue;
    ran.resolve(OFFLINE); await card.draw(next);
    assert.deepEqual([next.box().props.value, card.unsent(next)], ['!make', []], 'the late answer is no further conversation');
  }
});

test('a bubble and its send record keep main’s last word on each member when an older one comes late, a push leaves a member out or the room is cleared', async t => {
  const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t), answer = Promise.withResolvers(), said = () => room.html(view).replace(/<[^>]*>/g, ''); room.run(view);
  card.role = () => answer.promise;
  await card.write(view, 'old'); await card.mark(view, 'frontend'); await card.picture(view, 'A'); await card.post(view);
  const [id] = card.ids, steady = name => { assert.match(said(), /后端 已启动.*前端 未送达/, name); assert.deepEqual(card.unsent(view), FOR('前端'), name); };
  room.push(id, { backend: 'started', frontend: 'failed' }); steady('pushed');
  room.push(id, { backend: 'waiting', frontend: 'waiting' }); steady('an older push');
  answer.resolve(roomAnswer({ backend: 'waiting', frontend: 'waiting' })); await card.draw(view); steady('the answer to the send');
  room.push(id, { backend: 'started' }); steady('a push of one member');
  room.push(id, { backend: 'started', frontend: 'unknown' }); steady('unknown after a refusal');
  // Cleared for another conversation: the bubble goes, and the draft stays with who refused it.
  room.replace(); assert.deepEqual([said(), card.unsent(view)], ['', FOR('前端')]);
});

test('a command main refuses once another conversation began waits among the unsent drafts, never in the new one’s box', async t => {
  for (const then of ['cross', 'renew']) {
    const card = switchCard(t), view = card.open('rs1'), ran = Promise.withResolvers();
    card.shell = () => ran.promise; await card.draw(view); await card.post(view, '!make');
    const next = await card[then](view, 'rs2'); ran.resolve(OFFLINE); await card.draw(next);
    assert.deepEqual([next.box().props.value, card.unsent(next)], then === 'cross' ? ['!make', []] : ['', [['!make', '发给 总指挥']]], then);
    assert.deepEqual(whyOf(next), then === 'cross' ? [] : ['总指挥 未送达：offline'], then);
  }
});

// What the message box says of the draft in it, above the words.
const hintsOf = view => elements(view.tree()).filter(node => node.props.className === 'reading-attachments').flatMap(elements).filter(node => node.type === 'span').map(({ props }) => props.children)
  .filter(words => typeof words === 'string');
const UNSURE = '送达状态未知，重发可能重复', LOST = '原来的 1 张图片没有保留，请重新附图', WHOM = '无法确认原来的收件人，请重新选择';
test('what a draft lacks and that it may have arrived is said among the unsent ones and in the box, and still is after a reload and another switch, until a picture is attached', async t => {
  const card = switchCard(t); let view = card.open('rs1');
  const again = async (id, changeId) => {
    await card.move(view, 'preparing', { changeId }); await card.move(view, 'switching', { changeId }); reload();
    view = card.open(id); card.hook.set({ runtimeId: id }); await card.move(view, 'switching', { changeId }); await card.bring(view, changeId); await card.move(view, 'stable', { changeId, outcome: 'switched' });
  };
  card.role = async () => roomAnswer({ backend: 'unknown' }); await card.write(view, 'old'); await card.post(view);
  card.hook.module.bringBack({ terminalId: 't1', messageId: 'm1', text: '', quote: null, missing: 1, refused: [{ person: 'backend', member: TEAM[1] }] }); await card.draw(view);
  assert.deepEqual([card.unsent(view), whyOf(view)], [[['old', `${MARKED}${DOUBT}`], ['', '发给 后端']], [null, `后端 未送达 · ${LOST}`]]);
  card.takeBack(view); assert.deepEqual(hintsOf(view), [UNSURE]); await again('rs2', 4);
  assert.deepEqual([hintsOf(view), whyOf(view)], [[UNSURE], [`后端 未送达 · ${LOST}`]]);
  card.takeBack(view); await again('rs3', 5);
  assert.deepEqual([hintsOf(view), card.unsent(view)], [[LOST], [['old', `${MARKED}${DOUBT}`]]]);
  await card.picture(view, 'B'); assert.ok(!hintsOf(view).includes(LOST));
});

test('重新发送 for a member nobody knows answers the click: the words wait without anybody to go to, and go out once the owner marks whom they are for', async t => {
  const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t); room.run(view);
  room.push('m1', {}, { ...SAID, deliveries: [{ target: { runId: 'gone' }, runId: null, status: 'failed', reason: 'x' }] });
  room.press(view); await card.draw(view); room.press(view); await card.draw(view);
  assert.deepEqual([card.unsent(view), whyOf(view), room.html(view).match(/重新发送/g)], [[['old', '带引用']], [WHOM], null]);
  card.takeBack(view); await card.post(view);
  assert.deepEqual([card.sends, card.talks, card.shown(view), hintsOf(view)], [[], [], ['old', [], 'the plan', []], []], 'nothing is guessed');
  const alerts = () => elements(view.tree()).filter(node => node.props?.role === 'alert').map(({ props }) => props.children);
  assert.deepEqual(alerts(), [WHOM], 'said once, as long as it holds');
  await card.mark(view, 'backend'); assert.deepEqual([hintsOf(view), alerts()], [[], []], 'no sentence of it is left'); await card.post(view);
  assert.deepEqual([card.sends, card.talks], [[], [TO_BACKEND('old')]]);
});

test('a member marked again on a draft taken back makes it a message of its own for everyone marked, and the room offers the first one to who refused it', async t => {
  const card = switchCard(t), view = card.open('rs1'), room = liveRoom(t); room.run(view); const named = sendsNamed();
  card.role = async () => roomAnswer({ backend: 'failed', frontend: 'delivered' });
  await card.write(view, 'old'); await card.mark(view, 'frontend'); await card.post(view); const [id] = card.ids;
  room.push(id, { backend: 'failed', frontend: 'delivered' }, SAID); assert.doesNotMatch(room.html(view), /重新发送/);
  card.takeBack(view); await card.mark(view, 'frontend'); assert.match(room.html(view), /重新发送/);
  room.push(id, { backend: 'failed', frontend: 'delivered' }, SAID); card.role = async () => roomAnswer({ backend: 'delivered', frontend: 'delivered' }); await card.post(view);
  assert.deepEqual(named.at(-1), [['backend', 'frontend'], `${QUOTED}old`, undefined]);
});

// Every way two can answer a send, in either order, with another session drawn at any point (the lead switched, or a new conversation began), and whatever
// the owner did meanwhile with the draft it left.
// Expected is the rule read off the end: whoever main told as having it is on no draft, whoever it did not is on one. A draft the owner changed, or there when
// another conversation began, is their own: no later word changes it. Who answers only after that has a draft too, apart from that one.
test('who stands on which draft of a send follows from what main said of each alone, in any order, across sessions and beside what the owner made of it', t => {
  const { module: drafts } = switchCard(t).hook, { toldBy } = words(), SAYS = { pending: 'waiting', taken: 'delivered', refused: 'rejected', unknown: 'unknown' };
  const seats = draft => draft.targets.map(target => target.seat), whole = { text: 'old', images: [PICTURE('A')], quote: { who: '前端', excerpt: 'the plan' } };
  const wayOf = seat => seat === 'lead' ? drafts.LEAD : seat, MEMBERS = ['backend', 'lead'], POINTS = ['never', 'before', 'between', 'after'];
  let checked = 0;
  const check = (first, said, cross, back, renewed) => {
    const id = `table-${checked}`, second = first === 'lead' ? 'backend' : 'lead', name = `${first} ${said[first]}, then ${second} ${said[second]}; another ${renewed ? 'conversation' : 'session'}: ${cross}; taken back: ${back}`;
    const lost = who => who === 'lead' && !renewed, gone = ['before', 'between'].includes(cross), box = () => drafts.draftsOf(id).box;
    // Whose draft was there when another conversation began.
    const left = who => renewed && (cross === 'after' || cross === 'between' && who === first);
    const crossAt = point => { if (cross !== point) return; if (renewed) drafts.leaveConversation(id, 'rs1'); drafts.keepCards(id, 'rs2', []); };
    // Who is on the draft when the owner takes it back, between the two answers.
    const on = MEMBERS.filter(who => who === first && said[who] !== 'pending' ? said[who] !== 'taken' : gone && lost(who));
    if (back !== 'no' && !on.length) return;
    drafts.keepCards(id, 'rs1', []);
    const send = drafts.sendOut(id, 'rs1', { ...drafts.blankDraft(), ...whole, targets: [TEAM[1], { ...TEAM[0], lead: true }] }, MEMBERS.map(wayOf));
    const answer = who => drafts.answerSend(send, wayOf(who), toldBy(SAYS[said[who]]));
    crossAt('before'); answer(first); crossAt('between');
    if (back !== 'no') drafts.takeUnsent(id, drafts.draftsOf(id).unsent[0].id);
    if (back === 'edited') drafts.writeBox(id, { text: 'new' });
    if (back === 'for another') drafts.writeBox(id, { targets: [...box().targets.filter(target => target.seat !== second), TEAM[2]] });
    if (back === 'sent again') { const again = drafts.sendOut(id, 'rs1', box(), on.map(wayOf)); drafts.emptyBox(id); on.forEach(who => drafts.answerSend(again, wayOf(who), 'taken')); }
    answer(second); crossAt('after');
    const end = who => said[who] === 'pending' && cross !== 'never' && lost(who) ? 'unknown' : said[who], mine = back === 'no' ? [] : on, others = mine.filter(who => who !== second);
    const held = { no: [], edited: mine, 'for another': [...others, 'frontend'], 'sent again': [], 'as it was': said[second] === 'taken' ? others : mine }[back];
    const listed = MEMBERS.filter(who => ['refused', 'unknown'].includes(end(who))
      && (!mine.includes(who) || who === second && said[who] === 'refused' && ['edited', 'for another'].includes(back)));
    const { text, images, quote } = box(), { unsent } = drafts.draftsOf(id), doubt = who => !left(who) && end(who) === 'unknown', own = ['edited', 'for another'].includes(back);
    assert.deepEqual([{ text, images, quote }, seats(box()), drafts.isUnsure(id, box())],
      [held.length ? { ...whole, text: back === 'edited' ? 'new' : 'old' } : { text: '', images: [], quote: null }, held, !own && held.some(doubt)], `in the box: ${name}`);
    const each = renewed && cross === 'between' ? [first, second].filter(who => listed.includes(who)).map(who => [who]) : listed.length ? [listed] : [];
    assert.deepEqual(unsent.map(draft => [draft.text, draft.images, draft.quote, seats(draft), drafts.isUnsure(id, draft)]),
      each.map(of => [whole.text, whole.images, whole.quote, of, of.some(doubt)]), `among the unsent ones: ${name}`);
    checked++;
  };
  for (const first of MEMBERS) for (const lead of Object.keys(SAYS)) for (const backend of Object.keys(SAYS)) for (const cross of POINTS) {
    for (const back of ['no', 'as it was', 'edited', 'for another', 'sent again']) for (const renewed of cross === 'never' ? [false] : [false, true]) check(first, { lead, backend }, cross, back, renewed);
  }
  assert.ok(checked > 400, `${checked} of them`);
});

test('the team list marks a member in one box alone: the one of its project the owner was last in', async t => {
  const card = switchCard(t), asked = [], drafts = card.hook.module;
  card.members = async (_project, terminal) => { asked.push(terminal); return { ok: true, value: TEAM }; };
  require('../src/shared/workspace-gone.ts').workspaceShown([{ id: 'p1', terminals: [{ id: 't1' }, { id: 't2' }] }, { id: 'p2', terminals: [{ id: 't3' }] }]);
  const views = [['t1', 'p1'], ['t2', 'p1'], ['t3', 'p2']].map(([terminalId, projectId]) => card.open(`rs-${terminalId}`, { terminalId, projectId, handoff: undefined }));
  for (const [index, view] of views.entries()) { view.type(`words ${index}`); view.tree(); }
  const marks = () => ['t1', 't2', 't3'].map(id => drafts.draftsOf(id).box.targets.map(target => target.seat));
  const ask = async (action, seat) => { window.dispatchEvent(new CustomEvent('agentrix:room-mention', { detail: { projectId: 'p1', action, seat } })); await turns(); views.forEach(view => view.tree()); };
  await ask('add', 'backend');
  assert.deepEqual(marks(), [['backend'], [], []], 'none used yet: the first of the project');
  views[0].box().props.onFocus(); views[1].box().props.onFocus(); views[2].box().props.onFocus();
  await ask('add', 'frontend');
  assert.deepEqual([marks(), asked], [[['backend'], ['frontend'], []], ['t1', 't2']], 'the team is read for that box only');
  views[0].box().props.onFocus(); await ask('toggle', 'backend'); await ask('add', 'lead');
  assert.deepEqual(marks(), [['lead'], ['frontend'], []]);
  await ask('clear'); assert.deepEqual(marks(), [[], ['frontend'], []], 'the marks of the others stay');
  views[0].leave(); await ask('add', 'backend');
  assert.deepEqual(marks(), [[], ['frontend', 'backend'], []], 'a box that is gone takes nothing');
});

// The real dictation controller on a microphone that hears `words` at once; `dictate` is one recording into t1, `correct` main's later correction.
async function voiceOf(t, words) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let correct, subscribed = false;
  const agentrix = { onVoiceState() {}, getVoiceState: async () => ({ ok: true, value: { ready: true } }), warmVoice() {}, onVoiceCorrected: listener => { correct = listener; },
    transcribe: async () => ({ ok: true, value: { text: words, rawText: words, pendingCorrectionId: 'c1' } }) };
  stubGlobals(t, { CSS: { escape: value => value }, document: { ...document, querySelector: () => null }, navigator: { platform: navigator.platform, userAgent: navigator.userAgent, mediaDevices: { addEventListener() {}, enumerateDevices: async () => [{ kind: 'audioinput' }] } } });
  const module = rendererLoader({ react: { useEffect() {}, useSyncExternalStore: (subscribe, get) => { if (!subscribed) { subscribed = true; subscribe(() => {}); } return get(); } },
    './voice-audio': { MicrophoneCapture: class { async open() {} async close() {} startRecording() {} async stopRecording() { return new ArrayBuffer(4); } } },
    './voice-context': { voiceContext: () => ({}) }, './i18n': { t: fill }, './platform': {}, './shortcuts': { shortcut: () => '' } })('src/features/voice/voice-input.ts');
  return { module, correct: text => correct({ id: 'c1', text, rawText: words, corrected: true }), async dictate(view) {
    Object.assign(window.agentrix, agentrix); module.useVoice(); await turns(); await module.toggleDictation('t1', null, assert.fail);
    view.find(node => node.type?.name === 'DictationStart').props.onStart();
    await module.toggleDictation('t1', null, assert.fail); view.tree();
  } };
}

test('a later correction is for the draft the words were dictated into, never for another of the same words: in the box, beside it, in the next session, or dropped once that was sent', async t => {
  const voice = await voiceOf(t, 'git status'), fixed = ['git stash', [], null, []], STAYS = words => [words, MARKED];
  for (const meanwhile of ['nothing', 'taken back', 'sent', 'another session']) for (const other of ['git status', 'old']) {
    const card = switchCard(t), view = card.open('rs1', { voice: voice.module }), name = `${meanwhile}, beside ${other}`;
    card.role = async () => OFFLINE; await card.write(view, other); await card.post(view);
    const node = voiceBox(view); await voice.dictate(view);
    node.value = view.box().props.value; assert.equal(node.value, 'git status');
    let now = view;
    if (meanwhile === 'taken back') { card.takeBack(view); node.value = other; }
    if (meanwhile === 'sent') { await card.post(view); node.value = ''; }
    if (meanwhile === 'another session') { view.leave(); now = card.open('rs2', { voice: voice.module }); await card.draw(now); }
    voice.correct('git stash'); now.tree();
    const expected = { nothing: [fixed, [STAYS(other)]], 'taken back': [WHOLE(other), [['git stash', '发给 总指挥']]], sent: [['', [], null, []], [STAYS(other)]], 'another session': [fixed, [STAYS(other)]] };
    assert.deepEqual([card.shown(now), card.unsent(now)], expected[meanwhile], name);
    // 恢复原稿 stands over the box, so it is offered only while the corrected words are in it.
    assert.equal(voice.module.useVoice().corrected?.id, meanwhile === 'nothing' ? 't1' : undefined, name);
    if (meanwhile === 'nothing') { node.value = 'git stash'; voice.module.restoreVoiceDraft('t1'); assert.equal(now.box().props.value, 'git status'); }
  }
});

// The terminals the workspace shows, in turn: the split is closed or the main terminal hidden, and one shown again has the id it had.
const showTerminals = (...shown) => shown.forEach(ids => require('../src/shared/workspace-gone.ts').workspaceShown([{ id: 'p1', terminals: ids.map(id => ({ id })) }]));
const REOPENED = [['t1', 't2'], ['t2'], ['t1']], EMPTY = [['', [], null, []], []];

test('what was still out for a terminal that closed brings no draft back when the same id shows again: a send, a message sent again, a command', async t => {
  for (const late of ['lead', 'role']) {
    const { card, view, usual, ...answer } = await sendToBoth(t);
    showTerminals(...REOPENED); const next = card.open('rs2'); await card.draw(next);
    if (late === 'lead') answer.lead(true); else answer.role(OFFLINE);
    await card.draw(next);
    assert.deepEqual([card.shown(next), card.unsent(next)], EMPTY, late);
  }
  const card = switchCard(t), view = card.open('rs1'), answer = Promise.withResolvers(), ran = Promise.withResolvers();
  refuseLead(view, 'm1'); await card.draw(view);
  card.lead = () => answer.promise; card.shell = () => ran.promise;
  view.prompts().onResend(view.prompts().prompts[0]); await card.post(view, '!make');
  require('../src/shared/first-message.ts').holdFirstMessage('t1', 'written before the close');
  showTerminals(...REOPENED); const next = card.open('rs2'); await card.draw(next);
  answer.resolve(OFFLINE); ran.resolve(OFFLINE); await card.draw(next);
  assert.deepEqual([card.shown(next), card.unsent(next), card.sends], [...EMPTY, []]);
});

test('a card alone is forgotten with its terminal too, in a window where nothing was ever written', async t => {
  const card = switchCard(t), view = card.open('rs1');
  refuseLead(view, 'm1'); await card.draw(view);
  assert.equal(view.prompts().prompts.length, 1);
  showTerminals(...REOPENED);
  const next = card.open('rs2'); await card.draw(next);
  assert.deepEqual([card.shown(next), card.unsent(next)], EMPTY);
});

test('a snapshot asked for before a terminal closed is not the one its id gets when it shows again', async () => {
  const { workspaceShown } = load('shared/workspace-gone.ts'), shown = ids => workspaceShown([{ id: 'p1', terminals: ids.map(id => ({ id })) }]), asked = [];
  await withBridge({ onEvent: () => () => {}, snapshot: () => new Promise(resolve => asked.push(resolve)) }, async store => {
    const reply = (at, runtimeSessionId) => { const ev = stream({ runtimeSessionId }); asked[at]({ ok: true, value: { runtimeSessionId, lastSequence: 1, events: [ev('session.state', { state: 'idle' })],
      handoff: { changeId: 1, draft: { version: 1, text: runtimeSessionId, images: [], undelivered: [] } } } }); };
    shown(['t1']); store.ensureNativeSession('t1'); shown([]); shown(['t1']); store.ensureNativeSession('t1');
    reply(0, 'closed'); await turns();
    assert.equal(entriesOf(store).get('t1'), undefined);
    reply(1, 'shown again'); await turns();
    assert.equal(entriesOf(store).get('t1').handoff.draft.text, 'shown again');
  });
});

test('a message ↑ brought is only shown over the draft: the next session and 取回 find the draft’s own words', async t => {
  const card = switchCard(t), view = card.open('rs1');
  view.show([...idle(view.ev), userMessage(view.ev, 'c1', 'sent before')]);
  card.role = async () => ({ ok: false, error: 'offline' }); await card.write(view, 'old'); await card.post(view);
  view.type('new'); view.tree(); keyIn(view, 'ArrowUp');
  assert.equal(view.box().props.value, 'sent before');
  card.takeBack(view);
  assert.deepEqual([card.shown(view), card.unsent(view)], [WHOLE('old'), [['new', '发给 总指挥']]]);
  keyIn(view, 'ArrowUp');
  assert.deepEqual(card.shown(await card.cross(view, 'rs2')), WHOLE('old'));
});

test('main’s copy holds the box and the last 100 unsent messages within its limits, so no number or length of them stops a switch; the window keeps them all', async t => {
  const card = switchCard(t), view = card.open('rs1'), { setAside, blankDraft } = card.hook.module, long = 'x'.repeat(262145);
  setAside('t1', Array.from({ length: 130 }, (_, index) => ({ ...blankDraft(), text: `m${index}` })));
  view.type('in the box'); await card.move(view, 'preparing');
  assert.deepEqual([card.held[3].text, card.held[3].undelivered.length, card.held[3].undelivered[0].text, card.held[3].undelivered.at(-1).text], ['in the box', 100, 'm30', 'm129']);
  assert.equal(card.unsent(view).length, 130);
  view.type(long); await card.draw(view);
  assert.deepEqual([card.held[3].text, view.box().props.value], ['', long], 'words longer than main takes stay here');
  setAside('t1', [{ ...blankDraft(), text: long }, ...Array.from({ length: 99 }, () => ({ ...blankDraft(), text: '"\n'.repeat(131072) }))]); await card.draw(view);
  const kept = card.held[3].undelivered;
  assert.ok(kept.length > 50 && kept.length < 99 && kept.every(message => message.text !== long), 'as many of the newest as the whole answer has room for');
  assert.equal(card.unsent(view).length, 230);
});

test('a draft keeps its text and says how many pictures it lacks when individual, count and combined limits would cause main to refuse them', async () => {
  const { validHandoff } = require('../electron/features/native-session/validate.cjs');
  const image = (size, kind = 'png') => `data:image/${kind};base64,` + 'A'.repeat(size);
  const mib = 1024 * 1024, large = image(9 * mib), oversized = image(10 * mib), small = image(4), invalid = 'data:image/png;base64,%%';
  const answers = [], state = switchState({ phase: 'preparing' });
  const hook = handoffHook({ answer: async (...args) => {
    const answer = args[3];
    answers.push(answer);
    return { ok: true, value: { changeId: state.changeId, version: answer.handoff.draft.version, accepted: validHandoff(answer) } };
  } }, { state: switchState({ phase: 'waiting-turn' }) });
  try {
    hook.render().offer({ text: 'current draft', images: [oversized, invalid, large, large, large, ...Array(7).fill(small)],
      undelivered: [{ clientMessageId: 'unsent', text: 'keep these words', images: [large, small] },
        { clientMessageId: 'only-image', text: '', images: [large] }] });
    hook.set({ state }); hook.render(); await settle();
    assert.equal(validHandoff(answers[0]), true);
    const { draft } = answers[0].handoff;
    assert.deepEqual([draft.text, draft.images, draft.undelivered], ['', [], []]);
    assert.deepEqual(draft.rooms.map(({ text, box, images, missingImages }) => [text, box, images.map(value => value.length), missingImages]),
      [['current draft', true, [large.length, large.length, large.length, ...Array(5).fill(small.length)], 4], ['keep these words', undefined, [], 2], ['', undefined, [], 1]]);
    assert.equal(hook.render().locked, true);
  } finally { hook.done(); }
});

test('R7 a changed runtime binding retries handoff even with the same switch-state object', async () => {
  const answers = [], state = switchState({ phase: 'preparing' });
  const hook = handoffHook({ answer: async (...args) => {
    answers.push(args); return { ok: true, value: { changeId: state.changeId, version: 0, accepted: args[1] === 'new' } };
  } }, { state, runtimeId: 'old' });
  try {
    hook.render(); await settle();
    hook.set({ runtimeId: 'new' }); hook.render(); await settle(); hook.render(); await settle();
    assert.deepEqual(answers.map(args => args[1]), ['old', 'new']);
  } finally { hook.done(); }
  const seen = [], newer = handoffHook({ answer: async (...args) => { seen.push(args[1]); return { ok: true, value: {} }; } },
    { state, runtimeId: 'old', identity: { runtimeSessionId: 'new' }, eventState: state });
  try { newer.render(); await settle(); assert.deepEqual(seen, ['new'], 'the event binding for this change wins over an older workspace broadcast'); }
  finally { newer.done(); }
});

test('R7 a late receipt for the previous change neither stands for the latest one nor asks for it again', async () => {
  const pending = [], hook = handoffHook({ answer: (...args) => new Promise(resolve => pending.push({ args, resolve })) },
    { state: switchState({ phase: 'preparing' }), runtimeId: 'old' });
  try {
    hook.render(); hook.set({ state: switchState({ changeId: 4, phase: 'preparing' }), runtimeId: 'new' }); hook.render();
    const settleWith = async (index, accepted) => { pending[index].resolve({ ok: true, value: { changeId: index + 3, version: 0, accepted } }); await settle(); hook.set({ state: { ...current } }); hook.render(); };
    const current = switchState({ changeId: 4, phase: 'preparing' });
    await settleWith(0, true); assert.equal(pending.length, 2, 'the latest is still on its way');
    await settleWith(1, true); await settle(); assert.deepEqual(pending.map(call => call.args[2]), ['handoff-3', 'handoff-4']);
  } finally { hook.done(); }
});

test('the draft goes to main once per version when a switch prepares, whatever main says to it, and sending is shut while the switch is under way', async () => {
  const answers = []; let receipt = { ok: true, value: { changeId: 3, version: 1, accepted: false } };
  const hook = handoffHook({ answer: async (...args) => { answers.push(args); return receipt; } }, { state: switchState({ phase: 'waiting-turn' }) });
  try {
    let handoff = hook.render(); handoff.offer({ text: 'one', images: [], undelivered: [] });
    hook.render(); await settle();
    assert.deepEqual([answers, handoff.locked], [[], true], 'no draft leaves while the old session is stopped, and nothing goes to that session');
    hook.set({ state: switchState({ phase: 'preparing' }) }); hook.render(); await settle();
    assert.deepEqual(answers, [['t1', 't1', 'handoff-3', { handoff: { changeId: 3, draft: { version: 1, text: 'one', images: [], undelivered: [] } } }]]);
    hook.render(); await settle(); assert.equal(answers.length, 1, 'the same version is not sent twice');
    const two = { text: 'one two', images: ['data:image/png;base64,AAAA'], undelivered: [{ clientMessageId: 'w1', text: 'not delivered' }] };
    handoff = hook.render(); handoff.offer(two);
    receipt = { ok: true, value: { changeId: 3, version: 2, accepted: true } };
    hook.render(); await settle(); hook.render();
    assert.equal(answers.length, 2); assert.deepEqual(answers[1][3].handoff.draft, { version: 2, ...two });
    const locked = patch => { hook.set({ state: patch && switchState(patch) }); return hook.render().locked; };
    for (const phase of ['waiting-turn', 'awaiting-choice', 'waiting-background', 'preparing', 'switching', 'rolling-back']) assert.equal(locked({ phase }), true, phase);
    for (const patch of [{ phase: 'stable' }, { phase: 'stable', outcome: 'failed' }, null]) assert.equal(locked(patch), false);
  } finally { hook.done(); }
});

test('a message refused after main took the draft joins a newer version, and an unchanged draft is not sent again', async () => {
  const seen = [], state = switchState({ phase: 'preparing' });
  const hook = handoffHook({ answer: async (...args) => {
    const { version, undelivered } = args[3].handoff.draft;
    seen.push([version, undelivered.map(message => message.clientMessageId)]);
    return { ok: true, value: { changeId: state.changeId, version, accepted: true } };
  } }, { state });
  try {
    hook.render(); await settle(); assert.equal(hook.render().locked, true);
    hook.render().offer({ text: '', images: [], undelivered: [{ clientMessageId: 'late', text: 'sent just before' }] });
    hook.render(); await settle(); hook.render(); await settle();
    assert.deepEqual(seen, [[0, []], [1, ['late']]]);
    assert.equal(hook.render().locked, true);
  } finally { hook.done(); }
});

test('typing beside a picture never serializes the picture: an unchanged draft is no new version, and main gets the same draft', async t => {
  const answers = [], picture = `data:image/png;base64,${'A'.repeat(4 * 1024 * 1024)}`;
  const refused = { ok: true, value: { changeId: 3, version: 0, accepted: false } };
  const hook = handoffHook({ answer: async (...args) => { answers.push(args); return refused; } }, { state: switchState({ phase: 'waiting-turn' }) });
  const stringify = JSON.stringify; let copied = 0;
  t.mock.method(JSON, 'stringify', (...args) => { const text = stringify(...args); if (typeof text === 'string' && text.includes(picture)) copied++; return text; });
  try {
    const handoff = hook.render();
    // The box hands a new draft object on every key, its picture the same string.
    for (const text of ['h', 'he', 'hel', 'hell', 'hello']) handoff.offer({ text, images: [picture], undelivered: [] });
    handoff.offer({ text: 'hello', images: [picture], undelivered: [] });
    assert.equal(copied, 0, 'no key copies the picture into a string');
    t.mock.restoreAll();
    hook.set({ state: switchState({ phase: 'preparing' }) }); hook.render(); await settle();
    assert.equal(answers.length, 1);
    assert.deepEqual(answers[0][3].handoff.draft, { version: 5, text: 'hello', images: [picture], undelivered: [] }, 'five changes, five versions; the repeat is none');
  } finally { hook.done(); }
});

test('what is typed while main takes a draft goes in the next answer, one at a time, and a refused or throwing answer is offered again with the next update of the switch', async () => {
  const pending = [], offer = text => ({ text, images: [], undelivered: [] }), accepted = version => ({ ok: true, value: { changeId: 3, version, accepted: true } });
  const hook = handoffHook({ answer: (...args) => new Promise(resolve => pending.push({ version: args[3].handoff.draft.version, resolve })) }, { state: switchState({ phase: 'waiting-turn' }) });
  const update = async reason => { hook.set({ state: switchState({ phase: 'preparing', reason }) }); hook.render(); await settle(); };
  try {
    const handoff = hook.render(), versions = () => pending.map(call => call.version); handoff.offer(offer('a')); await update(null);
    for (const text of ['ab', 'abc']) { handoff.offer(offer(text)); hook.render(); }
    assert.deepEqual(versions(), [1], 'a key does not send the pictures again while main still takes them');
    pending[0].resolve(accepted(1)); await settle(); hook.render();
    assert.deepEqual(versions(), [1, 3], 'then the newest goes');
    pending[1].resolve({ ok: false, error: 'busy' }); await settle(); hook.render(); assert.equal(pending.length, 2);
    await update('again'); assert.deepEqual(versions(), [1, 3, 3], 'a refused answer is offered again with the next update');
    pending[2].resolve(Promise.reject(new Error('ipc'))); await settle();
    await update('and again'); assert.equal(pending.length, 4, 'so is one that threw');
    pending[3].resolve(accepted(3)); await settle(); await update('done'); assert.equal(pending.length, 4);
  } finally { hook.done(); }
  const quiet = handoffHook({ answer: async () => { throw new Error('never asked'); } }, { state: null });
  try { const handoff = quiet.render(); handoff.offer(offer('x')); quiet.render(); await settle(); assert.equal(quiet.render().locked, false); } finally { quiet.done(); }
});

test('the draft that arrives is read from the entry and handed over by take', () => {
  const hook = handoffHook({}, { state: null, incoming: { version: 1, text: 'back', images: [], undelivered: [] } });
  try {
    const handoff = hook.render();
    assert.equal(handoff.incoming.text, 'back'); assert.equal(handoff.take().text, 'back'); assert.deepEqual(hook.taken, ['t1']);
  } finally { hook.done(); }
});

test('a failed switch is told in the path note until the owner closes it; a switch under way is not', () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream(), store = load('features/native-session/native-store.ts');
  const model = applyEvents(emptyModel(), [ev('session.state', { state: 'idle' })]).model;
  const entry = { model, dismissed: null, handoff: null }, dismissed = []; let shown = true;
  const harness = hookHarness('src/features/native-session/NativePathNote.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill }, './native-session.css': {}, './native-words': words(), './native-bridge.ts': { copyNativeText: async () => ({ ok: true }) },
    './native-store.ts': { useNativeEntries: () => new Map([['t1', entry]]), useNativeEntry: id => (id === 't1' ? entry : undefined), resolveSwitch: store.resolveSwitch, useSwitchNoteShown: () => shown, dismissSwitchNote: (id, state) => dismissed.push([id, state.changeId]) },
  });
  const note = props => harness.render('NativePathNote', { terminalId: 't1', ...props }).result;
  const text = props => { const result = note(props); return result && elements(result).find(node => node.type === 'span')?.props.children; };
  try {
    const failed = switchState({ phase: 'rolling-back', reason: '终端没有启动' });
    assert.equal(text({ switchState: failed }), '没有切换成功，仍使用 API · 终端没有启动');
    assert.equal(text({}), null, 'no switch, nothing to say');
    elements(note({ switchState: failed })).find(node => node.props?.title === '知道了').props.onClick();
    assert.deepEqual(dismissed, [['t1', 3]], 'closing it is for that change');
    shown = false; assert.equal(text({ switchState: failed }), null);
    shown = true; assert.equal(text({ switchState: switchState({ phase: 'preparing' }) }), null, 'a switch under way is not a failure');
  } finally { harness.dispose(); }
});

test('every card holds its draft handoff, whatever it shows: the owner’s terminal, the lead start and the native view alike, so a switch never waits for a view that is not there', () => {
  const handoffs = [], state = switchState({ phase: 'preparing' });
  gridMarkup([terminal('t1', { sessionId: 's1', cliActive: true, switchState: state, nativeRuntimeSessionId: 'rs1' }), terminal('t2'), terminal('t3', { switchState: state })], { focused: true, native: ['t3'], handoffs });
  assert.deepEqual(handoffs.sort(), [['t1', 'rs1', 'preparing'], ['t2', null, null], ['t3', null, 'preparing']], 'one per card, with its own switch state');
  const calls = file => sourceNodes(file, node => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'useHandoff');
  assert.equal(calls('src/features/terminal/ProjectTerminals.tsx').length, 1);
  assert.equal(calls('src/features/native-session/NativeSessionView.tsx').length, 0);
});

test('the grid hands each card’s switch state to the note over it and to the native view', () => {
  const state = switchState({ phase: 'preparing' });
  const term = gridMarkup([terminal('t1', { sessionId: 's1', cliActive: true, switchState: state })]);
  assert.match(term, /class="note-stub" data-terminal="t1" data-phase="preparing"/);
  const native = gridMarkup([terminal('t1', { switchState: state })], { native: ['t1'] });
  assert.match(native, /class="native-stub" data-terminal="t1" data-phase="preparing"/, 'the native view draws its own line in its header');
  assert.match(native, /class="note-stub" data-terminal="t1" data-phase="preparing"/, 'the failure note reaches a native card too');
  assert.match(gridMarkup([terminal('t1', { sessionId: 's1' })]), /data-phase=""/, 'no switch, no state');
});

test('a switch to another CLI that went as chosen shows no note (the room draws its switch line); a warning main gave is told, with no button to open the old conversation', () => {
  const store = load('features/native-session/native-store.ts'), calls = [];
  const bridge = { openPrevious(...args) { calls.push(args); return Promise.resolve({ ok: true, value: 'history-pane' }); } };
  const harness = hookHarness('src/features/native-session/NativePathNote.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill }, './native-session.css': {}, './native-words': words(),
    './native-bridge.ts': { nativeBridge: () => bridge },
    './native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined, resolveSwitch: store.resolveSwitch, useSwitchNoteShown: () => true },
  });
  const state = switchState({ phase: 'stable', outcome: 'switched', fromAgent: 'codex', toAgent: 'agy', previousSession: { agent: 'codex', providerSessionId: 'original' } });
  const nodes = (patch = {}) => elements(harness.render('NativePathNote', { terminalId: 't1', switchState: { ...state, ...patch } }).result);
  try {
    assert.equal(harness.render('NativePathNote', { terminalId: 't1', switchState: state }).result, null, 'a switch that went as chosen has nothing to say here');
    const shown = nodes({ reason: '旧进程退出时有警告' });
    assert.equal(shown.find(node => node.type === 'button' && node.props.children === '打开原对话'), undefined);
    const told = shown.find(node => node.type === 'span' && typeof node.props.children === 'string')?.props.children;
    assert.match(told, /^已切换到 .+。 旧进程退出时有警告$/, 'a warning main gave is still told');
    assert.doesNotMatch(told, /历史/);
    const failed = nodes({ outcome: 'failed', requestId: 'r1' }).find(node => node.type === 'span' && typeof node.props.children === 'string')?.props.children;
    assert.match(failed, /^未能切换到 .+，已保留 .+ 的原会话。/, 'a failed switch is still told');
    assert.deepEqual(calls, []);
  } finally { harness.dispose(); }
});

test('the switch parts write to no terminal, never expand a project and keep no secret: the guard covers the new files', () => {
  const dir = 'src/features/native-session/';
  for (const file of ['SwitchNotice.tsx', 'draft-handoff.ts']) {
    const forbidden = ['writeTerminal', 'pasteTerminal', 'onExpand', 'expandProject', 'agentrix', 'console', 'localStorage', 'sessionStorage'];
    assert.deepEqual(identifiers(dir + file, forbidden), [], file);
  }
  const sends = sourceNodes(dir + 'draft-handoff.ts', node => ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'send');
  assert.equal(sends.length, 0, 'a draft is handed to main and never sent by the handoff');
});

// ---- the structured end of a turn, the provider's notice, command phrases ------------------------------------------------------------
const mainWords = {
  completed: '本轮已完成。', tool_deferred: '这次工具调用被钩子推迟，没有执行。', max_turns: '已达到本轮最大执行次数。',
  api_error: 'API 请求失败，本轮未能完成。', owner: '本轮已中断。',
};
// One finished round of a session: your message, a reply (unless `reply` is false) and the turn.completed the provider sent.
const endedRound = (completed, { reply = true, extra = [], provider = {} } = {}) => viewHtml(ev => [ev('session.state', { state: 'idle', reason: null }),
  ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'go', clientMessageId: 'c1' } }, { itemId: 'u1' }), ...extra.map(make => make(ev)),
  ...(reply ? [ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'here is the answer' } }, { itemId: 'a1' })] : []), ev('turn.completed', completed)], provider);
// The round's status in the name line, and the sentence for a round that did not complete, under the quote.
const resultRow = html => (html.match(/<span class="result-status[^"]*"[\s\S]*?<\/(?:time|span)><\/span>/) ?? [''])[0] + (html.match(/<p class="result-sub">(?:<svg[^>]*><\/svg>)?[^<]*<\/p>/) ?? [''])[0];

test('a resumed Codex result shows only its completion time', async () => {
  const row = resultRow(await viewHtml(ev => [
    ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'old question' } }, { itemId: 'u', replay: true }),
    ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'old answer' } }, { itemId: 'a', replay: true }),
    ev('session.state', { state: 'idle', reason: null }),
  ], { provider: 'codex' }));
  assert.match(row, /<time dateTime="[^"]+">\d\d:\d\d<\/time><\/span>$/);
  assert.doesNotMatch(row, /用时|\d 完成/);
});

test('the model keeps how a turn ended as the provider gave it and the provider’s notice, and a field nobody gave stays null', () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const done = applyEvents(emptyModel(), [ev('turn.started', {}), ev('turn.completed', { status: 'completed', error: null, terminalReason: 'completed', message: '本轮已完成。', durationMs: 83000, costUsdMicros: 120000, costEstimated: true,
    tokens: { input: 1200, cachedInput: 50000, cacheWrite: 800, output: 300, reasoning: null } })]).model;
  assert.deepEqual(done.turn.end, { reason: 'completed', message: '本轮已完成。', durationMs: 83000, costUsdMicros: 120000, costEstimated: true, tokens: { input: 1200, cachedInput: 50000, cacheWrite: 800, output: 300, reasoning: null } });
  const bare = applyEvents(emptyModel(), [ev('turn.completed', { status: 'failed', error: 'x', durationMs: -5, costUsdMicros: 'a', tokens: { input: null, output: undefined } })]).model;
  assert.deepEqual(bare.turn.end, { reason: null, message: null, durationMs: null, costUsdMicros: null, costEstimated: null, tokens: null }, 'nothing is made up, and a count that is not a count is none');
  const next = stream(), again = applyEvents(emptyModel(), [next('turn.completed', { status: 'completed', error: null, durationMs: 5 }), next('turn.started', {})]).model;
  assert.equal(again.turn.end, null, 'a new turn forgets the last one’s end');
  const text = '额度不足，需要充值后继续。';
  const limited = applyEvents(emptyModel(), [ev('limits.updated', { scopeId: 's', providerStatus: 'rejected', notice: { code: 'credits_required', message: text, resetsAtMs: null } })]).model;
  assert.deepEqual(limited.limits, { providerStatus: 'rejected', notice: { code: 'credits_required', message: text, resetsAtMs: null } });
  const consoleNotice = applyEvents(emptyModel(), [stream()('limits.updated', { scopeId: 's', notice: { code: 'credits_required', message: text, resetsAtMs: null, action: 'check-console', url: 'https://platform.claude.com/settings/billing' } })]).model;
  assert.deepEqual(consoleNotice.limits.notice, { code: 'credits_required', message: text, resetsAtMs: null, action: 'check-console', url: 'https://platform.claude.com/settings/billing' }, 'the console action and its address are kept as given');
  assert.equal(applyEvents(limited, [ev('limits.updated', { scopeId: 's', notice: null })]).model.limits.notice, null, 'a later update with no notice clears it');
  assert.equal(applyEvents(emptyModel(), [ev('limits.updated', { scopeId: 's', notice: { code: 'rate_limited' } })]).model.limits.notice, null, 'a notice without words is none');
});

test('turn facts: the duration main measured, this turn’s spend as an estimate and its tokens, nothing for what was not given, and never a zero', () => {
  const { turnFacts, noticeWords, sentence, clockWords } = words(), counts = patch => ({ input: null, cachedInput: null, cacheWrite: null, output: null, reasoning: null, ...patch });
  const end = patch => ({ reason: 'completed', message: '本轮已完成。', durationMs: null, costUsdMicros: null, costEstimated: null, tokens: null, ...patch });
  assert.deepEqual(turnFacts(end({ durationMs: 83000, costUsdMicros: 120000, costEstimated: true, tokens: counts({ input: 1200, cachedInput: 50000, cacheWrite: 800, output: 300 }) }), 'claude', true),
    { durationMs: 83000, spend: '约 $0.12', tokens: '输入 52,000 · 输出 300' }, 'Claude’s input does not hold its cache: the cached and written parts are added; the completed message is not repeated');
  assert.deepEqual(turnFacts(end({ durationMs: 5000, tokens: counts({ input: 1000, cachedInput: 400, output: 50, reasoning: 20 }) }), 'codex', true),
    { durationMs: 5000, tokens: '输入 1,000 · 输出 50' }, 'Codex’s input holds its cache and reasoning is part of its output: neither is added again; Codex gives no spend');
  assert.equal(turnFacts(end({ costUsdMicros: 5, costEstimated: true }), 'claude', true).spend, '约 <$0.01');
  assert.equal(turnFacts(end({ costUsdMicros: 120000, costEstimated: false }), 'claude', true).spend, '$0.12', 'only an estimate is marked 约');
  assert.equal(turnFacts(end({ durationMs: 0, costUsdMicros: 0, tokens: counts({ input: 0, output: 0 }) }), 'claude', true), undefined, 'a duration, spend or count that is zero is not written');
  assert.equal(turnFacts(end(), 'codex', true), undefined); assert.equal(turnFacts(null, 'claude', false), undefined);
  assert.deepEqual(turnFacts(end({ reason: 'tool_deferred', message: mainWords.tool_deferred }), 'claude', false), { message: mainWords.tool_deferred }, 'a turn that did not complete carries main’s sentence');
  assert.deepEqual([sentence(null), sentence(''), sentence('API 请求失败，本轮未能完成。')], [null, null, 'API 请求失败，本轮未能完成。']);
  const at = Date.UTC(2026, 10, 4, 12, 0), later = at + 3 * 3600_000, notice = patch => ({ code: 'rate_limited', message: 'API 请求受到限流。', resetsAtMs: null, ...patch });
  assert.deepEqual(noticeWords(notice({ message: 'API 请求受到限流。' }), at), { text: 'API 请求受到限流。', resets: null }, 'no recovery time given: none is written or guessed');
  assert.deepEqual(noticeWords(notice({ resetsAtMs: later, message: 'API 额度不足，需要充值后继续。' }), at), { text: 'API 额度不足，需要充值后继续。', resets: `约 ${clockWords(later, at)} 恢复` }, 'the time comes from resetsAtMs in the owner’s clock, not as a machine date');
  assert.equal(noticeWords(notice({ resetsAtMs: at - 1 }), at), null, 'a notice whose recovery has passed is over'); assert.equal(noticeWords(null), null);
});

test('the result row draws what the provider said: completed as its end time alone, never duration, spend or tokens; deferred, out of turns, stopped and API errors are never drawn as done', async () => {
  const claudeDone = resultRow(await endedRound({ status: 'completed', error: null, terminalReason: 'completed', message: mainWords.completed, durationMs: 83000, costUsdMicros: 120000, costEstimated: true,
    tokens: { input: 1200, cachedInput: 50000, cacheWrite: 800, output: 300, reasoning: null } }));
  assert.match(claudeDone, /^<span class="result-status is-done" role="status" aria-label="已完成"[^>]*><time dateTime="[^"]+">\d\d:\d\d<\/time><\/span>$/);
  assert.doesNotMatch(claudeDone, /result-took|用时|约|\$|输入|输出/, 'the header is a time stamp, as every other message');
  assert.doesNotMatch(claudeDone, /本轮已完成/, 'the completed message is not said again'); assert.doesNotMatch(claudeDone, /\{|undefined|null/);
  const codexDone = resultRow(await endedRound({ status: 'completed', error: null, terminalReason: null, message: null, durationMs: 5000, costUsdMicros: null, costEstimated: null, tokens: { input: 1000, cachedInput: 400, cacheWrite: null, output: 50, reasoning: 20 } },
    { provider: { provider: 'codex', transport: 'codex-app-server' } }));
  assert.match(codexDone, /aria-label="已完成"/); assert.doesNotMatch(codexDone, /用时|输入|输出/);
  const bare = resultRow(await endedRound({ status: 'completed', error: null }));
  assert.match(bare, /aria-label="已完成"/); assert.doesNotMatch(bare, /约|\$|输入|输出/, 'a result with no facts writes none');
  const cases = [['tool_deferred', 'interrupted', '已中断'], ['max_turns', 'interrupted', '已中断'], ['owner', 'interrupted', '已中断'], ['api_error', 'failed', '失败']];
  for (const [reason, status, label] of cases) {
    const html = await endedRound({ status, error: mainWords[reason], terminalReason: reason === 'owner' ? null : reason, message: mainWords[reason], durationMs: 2000, costUsdMicros: null, costEstimated: true, tokens: null }), row = resultRow(html);
    assert.match(row, new RegExp(`class="result-status is-failed(?: is-stopped)?" role="status" aria-label="${label}"`), reason); assert.doesNotMatch(row, /aria-label="已完成"|[0-9:]+ 完成/, `${reason} is never drawn as done`);
    assert.match(row, new RegExp(`<p class="result-sub">${status !== 'failed' ? '' : '<svg data-icon="XCircle"></svg>'}${mainWords[reason]}</p>`), `${reason}: main’s sentence is the line under the row`); assert.doesNotMatch(row, /用时/);
  }
  // A stopped round whose last step failed is still stopped; a round that failed says failed.
  const stopped = resultRow(await endedRound({ status: 'interrupted', error: mainWords.owner, message: mainWords.owner }, { extra: [ev => ev('item.upsert', { kind: 'command', status: 'failed', content: { command: 'npm test', exitCode: 1 } }, { itemId: 'k1' })], reply: false }));
  assert.match(stopped, /aria-label="已中断"/, 'the turn’s status decides, not its last step');
  // No step or reply to stand on: the sentence is a line of its own (a quiet one for a stop, an alert for a failure), not a row.
  const noneStopped = await endedRound({ status: 'interrupted', error: mainWords.max_turns, message: mainWords.max_turns }, { reply: false }), noneFailed = await endedRound({ status: 'failed', error: mainWords.api_error, message: mainWords.api_error }, { reply: false });
  assert.match(noneStopped, /<p class="reading-status" role="status">已达到本轮最大执行次数。<\/p>/); assert.doesNotMatch(noneStopped, /form-error|result-status/);
  assert.match(noneFailed, /<p class="form-error" role="alert">API 请求失败，本轮未能完成。<\/p>/);
});

test('the provider’s notice that a limit was reached is told in the conversation with its recovery time only when it gave one, and its error event is not told twice', async () => {
  const when = Date.now() + 2 * 3600_000, line = '额度不足，需要充值后继续。';
  const html = notice => viewHtml(ev => [ev('session.state', { state: 'idle', reason: null }), ev('limits.updated', { scopeId: 's', billingRoute: 'api', providerStatus: 'rejected', notice }),
    ev('error', { code: 'credits_required', message: `${line}`, retryable: false, willRetry: false, stage: 'turn' })]);
  const timed = await html({ code: 'credits_required', message: `${line}`, resetsAtMs: when });
  assert.ok(timed.includes(`<p class="reading-status native-limit" role="status"><svg data-icon="Warning"></svg>${line} · 约 ${words().clockWords(when)} 恢复</p>`)); assert.doesNotMatch(timed, /2026-11-04T|form-error/, 'no machine date, and the same limit is not said twice');
  const untimed = await html({ code: 'credits_required', message: `${line}`, resetsAtMs: null });
  assert.ok(untimed.includes(`<p class="reading-status native-limit" role="status"><svg data-icon="Warning"></svg>${line}</p>`)); assert.doesNotMatch(untimed, /恢复|服务未提供/, 'no time is guessed or written when the provider gave none');
});

test('the console button is for the one fixed billing address only, and a notice’s sentence already in the conversation is not said again', () => {
  const { consoleCheck, noticeTold } = words(), url = 'https://platform.claude.com/settings/billing', line = '服务端拒绝了这次请求：余额不足。';
  const notice = patch => ({ code: 'credits_required', message: line, resetsAtMs: null, action: 'check-console', url, ...patch });
  assert.deepEqual([consoleCheck(notice()), consoleCheck(notice({ url: 'https://example.com/settings/billing' })), consoleCheck(notice({ url: 'https://platform.claude.com/settings/billing/' })),
    consoleCheck(notice({ url: undefined })), consoleCheck(notice({ action: undefined })), consoleCheck(notice({ action: 'open' })), consoleCheck(null), consoleCheck(undefined)], [true, false, false, false, false, false, false, false]);
  assert.deepEqual([noticeTold(notice(), [null, line]), noticeTold(notice(), [`${line}\n`]), noticeTold(notice(), [null, undefined, '别的话']), noticeTold(notice(), []), noticeTold(null, [line])], [true, true, false, false, false]);
});

test('a balance rejection’s notice has one 在控制台核对 button for the fixed address, and its sentence appears once however many places carry it', async () => {
  const url = 'https://platform.claude.com/settings/billing', line = '服务端拒绝了这次请求：余额不足。', when = Date.now() + 2 * 3600_000, count = (html, part) => html.split(part).length - 1;
  const notice = patch => ({ code: 'credits_required', message: line, resetsAtMs: null, action: 'check-console', url, ...patch });
  const limits = value => ev => [ev('session.state', { state: 'idle', reason: null }), ev('limits.updated', { scopeId: 's', billingRoute: 'api', providerStatus: 'rejected', notice: value }),
    ev('error', { code: 'credits_required', message: line, retryable: false, willRetry: false, stage: 'turn' })];
  const trusted = await viewHtml(limits(notice()));
  assert.equal(count(trusted, '>在控制台核对</button>'), 1); assert.equal(count(trusted, line), 1, 'the error event and the notice are one sentence');
  assert.match(trusted, /<button type="button" class="text-button api-billing">在控制台核对<\/button>/);
  for (const other of [notice({ url: 'https://platform.claude.com.evil.example/settings/billing' }), notice({ url: undefined }), notice({ action: undefined }), notice({ code: 'rate_limited', action: undefined, url: undefined })])
    assert.doesNotMatch(await viewHtml(limits(other)), /在控制台核对/, 'any other address or action has no button');
  // The agent's own reply carries the sentence (the record's text), and the failed result card carries it too: the notice then adds only the time and the button.
  const user = ev => ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'go' } }, { itemId: 'u1' });
  const replied = await viewHtml(ev => [ev('session.state', { state: 'idle', reason: null }), user(ev), ev('turn.started', {}),
    ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: line } }, { itemId: 'a1' }),
    ev('limits.updated', { scopeId: 's', billingRoute: 'api', providerStatus: 'rejected', notice: notice({ resetsAtMs: when }) })]);
  assert.equal(count(replied, line), 1, 'the reply and the notice are one sentence'); assert.equal(count(replied, '>在控制台核对</button>'), 1);
  assert.ok(replied.includes(`<p class="reading-status native-limit" role="status"><svg data-icon="Warning"></svg>约 ${words().clockWords(when)} 恢复</p>`), 'when it recovers is still told');
  const failed = await viewHtml(ev => [ev('session.state', { state: 'idle', reason: null }), user(ev), ev('turn.started', {}),
    ev('limits.updated', { scopeId: 's', billingRoute: 'api', providerStatus: 'rejected', notice: notice() }),
    ev('turn.completed', { status: 'failed', error: line, terminalReason: 'api_error', message: line })]);
  assert.equal(count(failed, line), 1, 'the result card and the notice are one sentence'); assert.equal(count(failed, '>在控制台核对</button>'), 1);
  assert.doesNotMatch(trusted + replied + failed, /check-console|credits_required|billing_error/, 'no machine code is shown');
});

test('a Codex reset the app used is an ordinary reply in words: no JSON, no outcome code, no card of its own', async () => {
  const { nativeEntries } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const text = '额度已用完，已自动使用 1 次重置，还剩 2 次。', resetCredit = { status: 'consumed', outcome: 'reset', remaining: 2, confirmed: true };
  const model = applyEvents(emptyModel(), [ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text, resetCredit } }, { itemId: 'r1' })]).model;
  assert.deepEqual(nativeEntries(model).map(entry => [entry.role, entry.text]), [['assistant', text]]);
  const html = await viewHtml(e => [e('session.state', { state: 'idle', reason: null }), e('item.upsert', { kind: 'agent-message', status: 'completed', content: { text, resetCredit: { ...resetCredit, remaining: null } } }, { itemId: 'r1' })], { provider: 'codex', transport: 'codex-app-server' });
  assert.ok(html.includes(text)); assert.doesNotMatch(html, /resetCredit|nothingToReset|noCredit|alreadyRedeemed|consumed|"remaining"|\{"|\bnull\b|undefined/, 'no JSON and no machine code');
});

test('a command’s phrase comes from main; the checks it names are listed under a round that wrote files and closed on no answer; a Claude Bash command is read from its input', async () => {
  const { nativeEntries } = load('features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
  const model = applyEvents(emptyModel(), [
    ev('item.upsert', { kind: 'command', status: 'completed', content: { command: 'npm test', phrase: '运行测试', exitCode: 0 } }, { itemId: 'k1' }),
    ev('item.upsert', { kind: 'command', status: 'failed', content: { name: 'Bash', input: '{"command":"npx tsc --noEmit"}', phrase: '检查类型', output: 'error TS1' } }, { itemId: 'k2' }),
    ev('item.upsert', { kind: 'command', status: 'completed', content: { command: 'ls' } }, { itemId: 'k3' }),
  ]).model, by = nativeEntries(model);
  assert.deepEqual(by.map(entry => [entry.tool.target, entry.tool.phrase]), [['npm test', '运行测试'], ['npx tsc --noEmit', '检查类型'], ['ls', undefined]], 'no phrase from main, none made up here');
  const extra = [
    e => e('item.upsert', { kind: 'command', status: 'completed', content: { command: 'npm test', phrase: '运行测试', exitCode: 0 } }, { itemId: 'k1' }),
    e => e('item.upsert', { kind: 'command', status: 'failed', content: { name: 'Bash', input: '{"command":"npx tsc"}', phrase: '检查类型' } }, { itemId: 'k2' }),
    e => e('item.upsert', { kind: 'file-change', status: 'completed', content: { path: 'src/a.ts', diff: '+x' } }, { itemId: 'f1' })];
  const html = await endedRound({ status: 'completed', error: null }, { reply: false, extra }), answered = await endedRound({ status: 'completed', error: null }, { extra });
  assert.match(html, /<p class="result-list-head">验证<\/p>/); assert.match(html, /运行测试<small>[\s\S]*?npm test/); assert.match(html, /检查类型<small>[\s\S]*?npx tsc/);
  assert.match(html, /<li class="is-failed">[\s\S]*?检查类型/, 'a check that failed is listed as failed');
  assert.match(answered, /here is the answer/); assert.doesNotMatch(answered, /class="result-list|验证</, 'no list stands under an answer');
});

test('the usage block tells the provider’s notice with its recovery time only if it gave one, and offers the console’s billing page for Claude’s API spend only', async () => {
  const line = 'API 额度不足，需要充值后继续。', when = Date.now() + 2 * 3600_000;
  const api = (claude, codex = {}) => { const value = usageOf({  }); Object.assign(value.agents.claude.limits, claude); Object.assign(value.agents.codex.limits, codex); return usageHtml({ usage: async () => ({ ok: true, value }) }); };
  const untimed = usageSection(await api({ providerStatus: 'rejected', ordinaryUsageAllowed: false, notice: { code: 'credits_required', message: line + '', resetsAtMs: null } }), 'Claude');
  assert.ok(untimed.includes('<p class="activity-note" role="status">' + line + '</p>')); assert.doesNotMatch(untimed, /恢复|服务未提供/, 'no time is written when the provider gave none');
  const timed = usageSection(await api({ providerStatus: 'rejected', notice: { code: 'rate_limited', message: 'API 请求受到限流。', resetsAtMs: when } }), 'Claude');
  assert.ok(timed.includes('API 请求受到限流。 · 约 ' + words().clockWords(when) + ' 恢复')); assert.doesNotMatch(timed, /2026-11-04T/);
  assert.doesNotMatch(usageSection(await api({ notice: null }), 'Claude'), /role="status"/, 'no notice, no line');
  // A subscription that is rejected says so from the status; with the provider’s notice the notice speaks and the status line stays quiet.
  const rejected = usageSection(await api({}, { providerStatus: 'rejected' }), 'Codex');
  assert.match(rejected, /已限流，约 [^<]+ 恢复/);
  const both = usageSection(await api({}, { providerStatus: 'rejected', notice: { code: 'rate_limited', message: 'API 请求受到限流。', resetsAtMs: null } }), 'Codex');
  assert.doesNotMatch(both, /已限流/); assert.match(both, /API 请求受到限流。/);
  // No standalone billing link under the spend (there is no spend row); the button is only beside a balance-rejection notice.
  const html = await api({}), claude = usageSection(html, 'Claude');
  assert.doesNotMatch(claude, /在控制台核对|api-billing|今日|估算/);
  assert.doesNotMatch(usageSection(html, 'Codex'), /在控制台核对/);
  const subscription = usageOf({  }); subscription.agents.claude.connection = { kind: 'subscription', source: null, observedAt: 1 };
  assert.doesNotMatch(await usageHtml({ usage: async () => ({ ok: true, value: subscription }) }), /在控制台核对/);
  assert.doesNotMatch(await usageHtml({ usage: async () => ({ ok: true, value: usageOf({  }) }) }, quietTerminal, ''), /在控制台核对/, 'without a project there is nothing to open a page through');
});

test('a balance rejection brings the console button next to its notice in the usage block, once, for the fixed address only', async () => {
  const url = 'https://platform.claude.com/settings/billing', line = '服务端拒绝了这次请求：余额不足。', count = (html, part) => html.split(part).length - 1;
  const api = claude => { const value = usageOf({}); Object.assign(value.agents.claude.limits, claude); return usageHtml({ usage: async () => ({ ok: true, value }) }); };
  const notice = patch => ({ code: 'credits_required', message: line, resetsAtMs: null, action: 'check-console', url, ...patch });
  const withBoth = usageSection(await api({ providerStatus: 'rejected', ordinaryUsageAllowed: false, notice: notice() }), 'Claude');
  assert.equal(count(withBoth, '>在控制台核对</button>'), 1, 'only the notice has the button');
  assert.ok(withBoth.indexOf(line) < withBoth.indexOf('在控制台核对'), 'it stands beside the notice that says why'); assert.equal(count(withBoth, line), 1);
  const noSpend = usageOf({ apiRecords: false }); noSpend.agents.claude.limits.notice = notice();
  const alone = usageSection(await usageHtml({ usage: async () => ({ ok: true, value: noSpend }) }), 'Claude');
  assert.equal(count(alone, '>在控制台核对</button>'), 1, 'a notice without API records still has the button');
  for (const other of [notice({ url: 'https://example.com/billing' }), notice({ url: undefined }), notice({ action: undefined })]) {
    const section = usageSection(await api({ providerStatus: 'rejected', notice: other }), 'Claude');
    assert.equal(count(section, '>在控制台核对</button>'), 0, 'no standalone button remains: an unknown address or action has none'); assert.match(section, new RegExp(line));
  }
  const none = usageOf({ apiRecords: false }); none.agents.claude.limits.notice = notice({ url: 'https://example.com/billing' });
  assert.doesNotMatch(usageSection(await usageHtml({ usage: async () => ({ ok: true, value: none }) }), 'Claude'), /在控制台核对/, 'an unknown address has no button at all');
  assert.doesNotMatch(withBoth + alone, /check-console|credits_required/, 'no machine code is shown');
});

test('the billing link opens the console page through the project and shows a refusal', async () => {
  const opened = [], previous = Object.getOwnPropertyDescriptor(globalThis, 'window'); let answer = { ok: true, value: { kind: 'external' } };
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: { openLink: async (...args) => { opened.push(args); return answer; } } } });
  const harness = hookHarness('src/features/native-session/native-billing-link.ts', { './i18n': { t: fill }, './native-words': words(), './native-bridge.ts': load('features/native-session/native-bridge.ts') });
  try {
    const button = () => elements(harness.render('BillingLink', { projectId: 'p1' }).result).find(node => node.type === 'button');
    button().props.onClick(); await settle();
    assert.deepEqual(opened, [['p1', 'https://platform.claude.com/settings/billing']]);
    assert.equal(elements(harness.render('BillingLink', { projectId: 'p1' }).result).some(node => node.props?.role === 'alert'), false);
    answer = { ok: false, error: '打不开这个链接' }; button().props.onClick(); await settle();
    assert.equal(elements(harness.render('BillingLink', { projectId: 'p1' }).result).find(node => node.props?.role === 'alert').props.children, '打不开这个链接');
  } finally { harness.dispose(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; }
});

test('a switch that worked with a warning, one restored and one stopped tell their reason in the path note; only a failed one says it did not switch', () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream(), store = load('features/native-session/native-store.ts');
  const entry = { model: applyEvents(emptyModel(), [ev('session.state', { state: 'idle' })]).model, dismissed: null, handoff: null };
  const harness = hookHarness('src/features/native-session/NativePathNote.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill }, './native-session.css': {}, './native-words': words(), './native-bridge.ts': { copyNativeText: async () => ({ ok: true }) }, './SwitchNotice': load('features/native-session/SwitchNotice.tsx'),
    './native-store.ts': { useNativeEntries: () => new Map([['t1', entry]]), useNativeEntry: id => (id === 't1' ? entry : undefined), resolveSwitch: store.resolveSwitch, useSwitchNoteShown: () => true, dismissSwitchNote() {} },
  });
  const text = patch => { const result = harness.render('NativePathNote', { terminalId: 't1', switchState: switchState({ phase: 'stable', ...patch }) }).result; return result && elements(result).find(node => node.type === 'span')?.props.children; };
  try {
    assert.equal(text({ outcome: 'failed', reason: '终端没有启动' }), '没有切换成功，仍使用 API · 终端没有启动');
    assert.equal(text({ outcome: 'switched', reason: '旧进程没有正常退出' }), '旧进程没有正常退出'); assert.equal(text({ outcome: 'restored', reason: '已恢复到原来的会话' }), '已恢复到原来的会话');
    assert.equal(text({ outcome: 'stopped', reason: '会话已停止，没有切换' }), '会话已停止，没有切换');
    assert.equal(text({ outcome: 'switched' }), null); assert.equal(text({ reason: '终端没有启动' }), null, 'a reason without an outcome is not a failure');
  } finally { harness.dispose(); }
});

// ---- the Claude commands of the box (round r13) ---------------------------------------------------------------------------------------
const CODEX = { provider: 'codex', transport: 'codex-app-server' };
const alertOf = view => view.find(node => node.props?.role === 'alert')?.props.children;
// What was set is told by the short note (NativeToast), one at a time.
const statuses = view => view.toasts();
const ok = value => async () => ({ ok: true, value });

test('a compaction and a dropped result are lines of the conversation, and the compaction under way is told on the working line', async () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), { nativeEntries } = load('features/native-session/native-entries.ts'), { tokenWords, sizeWords } = load('features/native-session/native-notices.ts'), ev = stream();
  assert.deepEqual([180000, 21000, 20000, 10000, 8600, 0].map(tokenWords), ['18 万', '2.1 万', '2 万', '1 万', '8600', '0'], 'ten thousand on in 万 with one decimal, ".0" dropped; below it the number');
  const i18n = load('shared/i18n.ts');
  i18n.applyLanguage('en');
  try { assert.deepEqual([180000, 21000, 20000, 12345, 10000, 8600, 0].map(tokenWords), ['180k', '21k', '20k', '12.3k', '10k', '8600', '0'], 'English counts in k'); } finally { i18n.applyLanguage('zh'); }
  assert.deepEqual([4404019, 73400320, 0].map(sizeWords), ['4.2', '70.0', '0.0']);
  const model = applyEvents(emptyModel(), [ev('session.state', { state: 'running', reason: null }), ev('turn.started', { origin: 'user', clientMessageId: null }), ev('context.compacting', { active: true })]).model;
  assert.equal(model.compacting, true);
  // Events of the sequence that follows the model's.
  const next = (type, payload, extra) => ev(type, payload, { sequence: 4, ...extra });
  const lines = events => nativeEntries(applyEvents(model, events).model).map(entry => [entry.id, entry.role, entry.text, entry.tool]);
  assert.deepEqual(lines([next('context.compacted', { trigger: 'auto', preTokens: 180000, postTokens: 20000 })]), [['notice:4', 'assistant', '上下文已压缩（自动）· 18 万 → 2 万 token · 较早的对话已整理成摘要，可以接着聊', undefined]], 'a plain line of text, no step');
  assert.deepEqual(lines([next('context.compacted', { trigger: 'manual', preTokens: 180000, postTokens: null })]), [['notice:4', 'assistant', '上下文已压缩（手动） · 较早的对话已整理成摘要，可以接着聊', undefined]], 'a count no event gave is not written, and no number alone');
  assert.deepEqual(lines([next('item.dropped', { reason: 'too_large', bytes: 73400320 })]), [['notice:4', 'assistant', '有一条结果太大（70.0 MB），未显示，任务继续', undefined]]);
  assert.equal(lines([next('item.dropped', { reason: 'too_large' })])[0][2], '有一条结果太大，未显示，任务继续');
  i18n.applyLanguage('en');
  try {
    assert.equal(lines([next('context.compacted', { trigger: 'auto', preTokens: 180000, postTokens: 20000 })])[0][2], 'Context compacted (automatic) · 180k → 20k tokens · Earlier messages were summarized; you can keep chatting', 'in English: a space before the dot, and tokens');
  } finally { i18n.applyLanguage('zh'); }
  for (const end of [next('context.compacting', { active: false }), next('context.compacted', { trigger: 'auto', preTokens: null, postTokens: null }), next('turn.completed', { status: 'completed' }), next('session.state', { state: 'stopped', reason: 'user' })])
    assert.equal(applyEvents(model, [end]).model.compacting, false, end.type);
  assert.equal(applyEvents(emptyModel(), [stream()('context.compacting', { active: true }, { replay: true })]).model.compacting, false, 'a replayed compaction is over');
  const first = stream(), history = applyEvents(emptyModel(), [first('context.compacted', { trigger: 'auto', preTokens: 1, postTokens: 1 }, { replay: true })]).model;
  assert.deepEqual(nativeEntries(history).map(entry => entry.id), ['notice:1'], 'the line stays in the history');
  assert.deepEqual(applyEvents(history, [first('context.compacted', { trigger: 'auto', preTokens: 1, postTokens: 1 }, { sequence: 1 })]).model, history, 'heard again it changes nothing');
  // The line is a block of its own beside the replies and the tools (the feed merges tool steps only), and the round's result is the one it would have without it.
  const { conversationBlocks } = await import('../electron/conversation-blocks.mjs'), tail = stream();
  const round = list => nativeEntries(applyEvents(emptyModel(), [...list, tail('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'second' } }, { itemId: 'a2' })]).model);
  assert.deepEqual(conversationBlocks(round([tail('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'first' } }, { itemId: 'a1' }), tail('context.compacted', { trigger: 'auto', preTokens: null, postTokens: null })])).map(block => block.map(entry => entry.id)), [['a1'], ['notice:2'], ['a2']]);
  const resultOf = list => sessionView(make => [...idle(make), userMessage(make, 'c1', 'hi'), ...list(make), make('turn.completed', { status: 'completed' })], {});
  const anchor = list => { const done = resultOf(list); try { return done.decorations().anchor; } finally { done.done(); } };
  const answer = make => make('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'done' } }, { itemId: 'a1' }), compacted = make => make('context.compacted', { trigger: 'auto', preTokens: 5, postTokens: 1 });
  assert.deepEqual([anchor(make => [answer(make)]), anchor(make => [answer(make), compacted(make)]), anchor(make => [compacted(make), answer(make)])], ['a1', 'a1', 'a1'], 'a line after the answer, or before it, does not become the round’s answer');
  assert.deepEqual([anchor(make => []), anchor(make => [compacted(make)])], [undefined, undefined], 'a round with only the line (a /compact) has no result of its own');
  const view = sessionView(make => [make('session.state', { state: 'running', reason: null }), make('context.compacting', { active: true })], {});
  try {
    assert.equal(elements(view.tree()).find(node => node.type === view.parts.WorkingLine).props.label, '正在压缩上下文');
    view.show([view.ev('session.state', { state: 'running', reason: null })]);
    assert.notEqual(elements(view.tree()).find(node => node.type === view.parts.WorkingLine).props.label, '正在压缩上下文');
  } finally { view.done(); }
});

test('/clear, /new and /reset begin a new conversation, the box shut meanwhile; a refusal keeps the old one and brings the words back', async () => {
  for (const command of ['/clear', '/new', '/reset']) {
    const calls = [], view = sessionView(idle, { newConversation: async (...args) => { calls.push(args); return { ok: true, value: { runtimeSessionId: 'rs2' } }; }, send: async () => { throw new Error('sent as a message'); } });
    try {
      view.type(command); view.press(); view.tree(); assert.equal(view.box().props.disabled, true, 'shut while the new conversation starts');
      await settle();
      assert.deepEqual([calls, view.refreshed, view.box().props.value, view.box().props.disabled], [[['t1', 'rs1']], ['t1'], '', true], `${command}: the card is asked for the new session, which replaces this view`);
      assert.deepEqual(view.prompts().prompts, [], 'nothing was sent as a message');
      assert.deepEqual(view.forgotten, [['p1', 't1', 0]], 'the old conversation’s room items go before the card shows the new session');
    } finally { view.done(); }
  }
  const sends = [], view = sessionView(idle, { newConversation: async () => ({ ok: false, error: 'busy' }), send: async (...args) => { sends.push(args); return { ok: true, value: {} }; } });
  try {
    view.type('/clear'); view.press(); await settle();
    assert.deepEqual([view.box().props.value, view.box().props.disabled, alertOf(view), view.refreshed], ['/clear', false, 'busy', []], 'the old conversation stays and the words come back');
    assert.deepEqual(view.forgotten, [], 'a refusal keeps the old conversation’s room items');
    view.type('/clear now'); view.press(); await settle(); assert.deepEqual(sends.map(send => send[3]), ['/clear now'], 'with words after it, it is a message');
  } finally { view.done(); }
  const old = sessionView(idle, { send: async () => ({ ok: true, value: {} }) });
  try { old.type('/new'); old.press(); await settle(); assert.deepEqual([old.box().props.value, alertOf(old)], ['/new', '当前版本还不支持这个命令'], 'a main without the call refuses'); } finally { old.done(); }
  const sent = [], codex = sessionView(idle, { newConversation: ok({ runtimeSessionId: 'x' }), send: async (...args) => { sent.push(args); return { ok: true, value: {} }; } }, CODEX);
  try { codex.type('/clear'); codex.press(); await settle(); assert.deepEqual(sent, []); assert.deepEqual(codex.refreshed, ['t1'], 'Codex also starts a new conversation through main'); } finally { codex.done(); }
});

test('a /permissions menu read that comes after the box changed opens nothing: typed words or a message ↑ brought go with Enter, unpicked', async () => {
  const sent = [], reads = [], answer = { ok: true, value: { permissions: 'ask' } };
  const bridge = { runOptions: () => new Promise(resolve => reads.push(resolve)), send: async (...args) => { sent.push(args); return { ok: true, value: {} }; } };
  const view = sessionView(ev => [...idle(ev), userMessage(ev, 'c1', 'earlier')], bridge, CODEX), menuOpen = () => view.box().props['aria-expanded'];
  try {
    view.type('/permissions'); view.press(); await settle(); keyIn(view, 'ArrowUp'); view.tree();
    reads.shift()(answer); await settle();
    assert.equal(menuOpen(), false, 'a message ↑ brought meanwhile: the menu stays shut');
    view.press(); await settle();
    view.type('/permissions'); view.press(); await settle(); view.type('hello'); view.tree();
    reads.shift()(answer); await settle();
    assert.equal(menuOpen(), false, 'typed meanwhile: shut too');
    view.press(); await settle();
    assert.deepEqual(sent.map(args => args[3]), ['earlier', 'hello'], 'Enter sends the words and picks no permission');
    view.type('/permissions'); view.press(); await settle(); reads.shift()(answer); await settle();
    assert.equal(menuOpen(), true, 'an answer for the box as it was opens the menu');
  } finally { view.done(); }
});

test('a picked permission main refuses after /permissions was asked again only says why: the box stays empty and the newer menu opens', async () => {
  const calls = [], answer = { ok: true, value: { permissions: 'ask' } };
  const bridge = { runOptions: (_terminal, _session, patch) => new Promise(resolve => calls.push({ patch, resolve })), send: async () => ({ ok: true, value: {} }) };
  const view = sessionView(idle, bridge, CODEX), menuOpen = () => view.box().props['aria-expanded'];
  try {
    view.type('/permissions'); view.press(); await settle(); calls.shift().resolve(answer); await settle(); view.tree();
    view.press(); await settle();
    const save = calls.shift();
    view.type('/permissions'); view.press(); await settle();
    save.resolve({ ok: false, error: 'busy' }); await settle(); calls.shift().resolve(answer); await settle();
    assert.notDeepEqual(save.patch, {}, 'the pick was being saved');
    assert.deepEqual([menuOpen(), view.box().props.value, alertOf(view)], [true, '', 'busy']);
  } finally { view.done(); }
});

test('native routing commands request the seats dialog without sending text or changing run options', async () => {
  for (const provider of ['claude', 'codex']) {
    const requests = [], runtime = [];
    const bridge = {
      runOptions: async (...args) => { runtime.push(args); return { ok: true, value: {} }; },
      send: async (...args) => { runtime.push(args); return { ok: true, value: {} }; },
      commands: ok(['/model', '/effort', '/fast'].map(name => ({ name, source: 'builtin', view: 'reading' }))),
    };
    const view = sessionView(idle, bridge, { provider });
    const info = { roles: [] };
    window.agentrix.routingSeats = async () => info;
    window.addEventListener('agentrix:open-seats', event => requests.push(event.detail));
    try {
      for (const command of ['/model opus', '/effort', '/fast on']) {
        await typeIn(view, command); keyIn(view, 'Enter'); await settle();
        assert.equal(view.box().props.value, '');
        assert.deepEqual(view.toasts(), ['模型由模型路由决定']);
        assert.equal(listbox(view), undefined);
      }
      assert.deepEqual(requests, Array(3).fill({ projectId: 'p1', terminalId: 't1', info }));
      window.agentrix.routingSeats = async () => null;
      await typeIn(view, '/model opus'); keyIn(view, 'Enter'); await settle();
      assert.deepEqual([view.box().props.value, alertOf(view), view.toasts()], ['/model opus', '无法读取模型路由状态', []], 'a failed read takes nothing from the box');
      assert.equal(requests.length, 3);
      assert.deepEqual(runtime, []);
    } finally { view.done(); }
  }
});

test('/fast where the CLI has no fast tier says so and stays in the box; it never goes out as a message', async () => {
  const sends = [], requests = [], view = sessionView(idle, { send: async (...args) => { sends.push(args); return { ok: true, value: {} }; } }, { provider: 'agy', transport: 'agy-acp' });
  window.agentrix.routingSeats = async () => ({ roles: [] });
  window.addEventListener('agentrix:open-seats', event => requests.push(event.detail));
  try {
    await typeIn(view, '/fast on'); keyIn(view, 'Enter'); await settle();
    assert.deepEqual([sends, requests, view.box().props.value, alertOf(view)], [[], [], '/fast on', '此 CLI 不支持快速模式。']);
    await typeIn(view, '/model'); keyIn(view, 'Enter'); await settle();
    assert.deepEqual([sends, requests.length, view.box().props.value], [[], 1, ''], '/model opens the settings on this CLI as on any');
  } finally { view.done(); }
});

test('the owner’s first message is read as the box reads its words: /model opens the settings and sends nothing, and a failed read brings the words into the box', async () => {
  const first = require('../src/shared/first-message.ts');
  for (const info of [{ roles: [] }, null]) {
    first.holdFirstMessage('t1', ' /model opus ');
    const sends = [], requests = [], send = async (...args) => { sends.push(args); return { ok: true, value: {} }; };
    const view = sessionView(ev => [ev('session.state', { state: 'stopping', reason: null })], { send });
    window.agentrix.routingSeats = async () => info;
    window.addEventListener('agentrix:open-seats', event => requests.push(event.detail));
    try {
      view.tree(); await settle();
      view.show(idle(view.ev)); view.tree(); await settle(); view.tree();
      assert.deepEqual([sends, requests.length, first.heldFirstMessage('t1')], [[], info ? 1 : 0, null], 'taken once, and never sent as a message');
      assert.deepEqual([view.box().props.value, alertOf(view) ?? null], info ? ['', null] : ['/model opus', '无法读取模型路由状态']);
    } finally { view.done(); }
  }
});

test('a line that starts with ! is a shell command: noted over the box, sent as the command without the !, kept in the history, and never a message', async () => {
  const shells = [], sends = []; let answer = { ok: true, value: { exitCode: 0 } };
  const view = sessionView(idle, { shell: async (...args) => { shells.push(args); return answer; }, send: async (...args) => { sends.push(args); return { ok: true, value: {} }; } });
  const noted = () => elements(view.tree()).some(node => node.type === 'code' && node.props.children === '!');
  try {
    assert.equal(noted(), false); view.type('ls'); assert.equal(noted(), false);
    view.type('!  ls -la '); assert.equal(noted(), true, 'the box says what the line will do');
    view.press(); await settle();
    assert.deepEqual([shells.length, shells[0].slice(0, 2), typeof shells[0][2], shells[0][3], sends, view.box().props.value], [1, ['t1', 'rs1'], 'string', 'ls -la', [], ''], 'the command is trimmed and has no "!"');
    assert.equal(noted(), false);
    view.type('!'); view.press(); view.type('!   '); view.press(); await settle();
    assert.deepEqual([shells.length, sends, view.box().props.value], [1, [], '!   '], 'a "!" alone does nothing');
    answer = { ok: false, error: 'the agent is working' }; view.type('!make'); view.press(); await settle();
    assert.deepEqual([view.box().props.value, alertOf(view), sends], ['!make', 'the agent is working', []], 'a refusal before the command ran brings the words back with main’s reason');
    // A command that ran (its card has an exit code or output) is never given back: Enter would run it again.
    const ran = sessionView(idle, { shell: async (...args) => { ran.show([...idle(ran.ev), ran.ev('item.upsert', { kind: 'command', status: 'completed', content: { command: 'make', exitCode: 0, output: 'built' } }, { itemId: `shell:${args[2]}` })]); return { ok: false, error: '命令已执行，但输出未发送给模型。' }; } });
    try {
      ran.type('!make'); ran.press(); await settle();
      assert.deepEqual([ran.box().props.value, alertOf(ran)], ['', '命令已执行，但输出未发送给模型。'], 'the words stay gone and the refusal is told');
    } finally { ran.done(); }
    view.show([...idle(view.ev), view.ev('item.upsert', { kind: 'command', status: 'completed', content: { command: 'ls -la', exitCode: 0, output: 'a' } }, { itemId: 'shell:c1' }), userMessage(view.ev, 'm1', 'hello')]);
    view.type(''); keyIn(view, 'ArrowUp'); await settle(); assert.equal(view.box().props.value, 'hello');
    keyIn(view, 'ArrowUp', { currentTarget: caretAt(0) }); assert.equal(view.box().props.value, '!ls -la', 'the line is in the history with its "!"');
  } finally { view.done(); }
  const sent = [], codex = sessionView(idle, { shell: ok({ exitCode: 0 }), send: async (...args) => { sent.push(args); return { ok: true, value: {} }; } }, CODEX);
  try {
    codex.type('!ls'); assert.equal(elements(codex.tree()).some(node => node.type === 'code' && node.props.children === '!'), true, 'Codex also explains shell input');
    codex.press(); await settle(); assert.deepEqual(sent, []);
  } finally { codex.done(); }
});

test('Codex unknown shell delivery is told without restoring an executable draft', async () => {
  const view = sessionView(idle, { shell: async (...args) => {
    view.show([...idle(view.ev), view.ev('item.upsert', { kind: 'command', status: 'unknown',
      content: { command: 'echo proof', exitCode: null, output: null, modelDelivery: 'unknown' } }, { itemId: `shell:${args[2]}` })]);
    return { ok: false, error: '执行状态未知' };
  } }, CODEX);
  try { view.type('!echo proof'); view.press(); await settle(); assert.deepEqual([view.box().props.value, alertOf(view)], ['', '执行状态未知']); }
  finally { view.done(); }
});



// ---- a turn that ended unknown, a "!" round, and a sentence told once (round r13) -----------------------------------------------------------
const statusLines = view => elements(view.tree()).filter(node => node.props?.role === 'status' && node.props.className === 'reading-status').map(node => node.props.children);
const answered = (make, status = 'completed', extra = {}) => [...idle(make), userMessage(make, 'c1', '/status'), make('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'It is fine.' } }, { itemId: 'a1' }), make('turn.completed', { status, error: null, ...extra })];

test('a turn that ended unknown is told quietly: no result card with a check, no alert, and the sentence main gave', () => {
  const done = sessionView(make => answered(make), {}), unknown = sessionView(make => answered(make, 'unknown', { message: '本轮已结束，完成状态未知。' }), {}), bare = sessionView(make => answered(make, 'unknown'), {});
  try {
    assert.equal(done.decorations().anchor, 'a1', 'a completed turn has its result card');
    assert.deepEqual([unknown.decorations().anchor, !!unknown.decorations().beforeResult, !!unknown.decorations().afterResult], [undefined, false, false], 'an unknown end has no card of success');
    assert.deepEqual([statusLines(unknown), alertOf(unknown)], [['本轮已结束，完成状态未知。'], undefined], 'a quiet line, not an alert');
    assert.deepEqual([statusLines(bare), alertOf(bare)], [['本轮已结束，完成状态未知。'], undefined], 'with no sentence of its own the view says the same');
  } finally { done.done(); unknown.done(); bare.done(); }
});

test('a round a ! line drove offers no retry of the message above it, and a command whose output the model never got says so', () => {
  const { shellRound } = load('features/native-session/native-entries.ts');
  const card = (make, extra = {}) => make('item.upsert', { kind: 'command', status: 'failed', content: { command: 'false', cwd: '/work', output: 'x', exitCode: 1, ...extra } }, { itemId: 'shell:s1' });
  const asked = make => [...idle(make), userMessage(make, 'c1', 'fix it'), make('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'Done.' } }, { itemId: 'a1' }), make('turn.completed', { status: 'completed', error: null })];
  const plain = sessionView(asked, {}), shelled = sessionView(make => [...asked(make), card(make, { modelDelivery: 'rejected' })], {});
  try {
    assert.ok(plain.decorations().afterResult, 'a round of a message has its actions');
    assert.deepEqual([!!shelled.decorations().afterResult, shellRound(shelled.feed().entries), shellRound(plain.feed().entries)], [false, true, false], 'no action under a round a "!" line drove: its retry would send the earlier message again');
    assert.match(shelled.feed().entries.find(entry => entry.id === 'shell:s1').tool.detail, /未正常结束（代码 1） · 输出未发送给模型/, 'the card says the model never saw the output');
    const ok = sessionView(make => [...asked(make), card(make)], {});
    try { assert.doesNotMatch(ok.feed().entries.find(entry => entry.id === 'shell:s1').tool.detail, /输出未发送给模型/); } finally { ok.done(); }
  } finally { plain.done(); shelled.done(); }
});

test('the sentence that ends a session is told above the box once: not again in the conversation, nor by the bar of the card', () => {
  const words = 'Codex app-server 连接失败，请重试。';
  const failedWith = make => [make('session.state', { state: 'failed', reason: words }), make('error', { code: 'codex_start_failed', message: words, retryable: true, willRetry: false, stage: 'startup' })];
  const view = sessionView(failedWith, {}), other = sessionView(make => [make('session.state', { state: 'failed', reason: words }), make('error', { code: 'x', message: '另一句话', retryable: false, willRetry: false, stage: 'turn' })], {});
  try {
    assert.equal(alertOf(view), undefined, 'the conversation does not say it again');
    assert.deepEqual(elements(view.tree()).filter(node => node.props?.className === 'native-ended').flatMap(node => elements(node).filter(child => child.type === 'span').map(child => child.props.children)), [words], 'it is told with the way to a new conversation');
    assert.equal(alertOf(other)?.[0], '另一句话', 'a different sentence is still told');
    const { nativeTells } = load('features/native-session/native-store.ts'), { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), ev = stream();
    const entry = { model: applyEvents(emptyModel(), failedWith(ev)).model, dismissed: null, handoff: null };
    assert.deepEqual([nativeTells(entry, words), nativeTells(entry, '另一句话'), nativeTells(undefined, words), nativeTells({ ...entry, dismissed: 'rs1' }, words)], [true, false, false, false], 'a bar elsewhere leaves out what the view tells, and says anything else');
  } finally { view.done(); other.done(); }
});

test('a step its provider could not settle (a tool left open by a lost frame, a "!" command of uncertain result) is a question: no check, 结果未能确认, and no pass in the checks', () => {
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), { nativeEntries } = load('features/native-session/native-entries.ts'), { latestResult } = load('features/reading/result-round.ts'), ev = stream();
  const command = (id, status, extra = {}) => ev('item.upsert', { kind: 'command', status, content: { command: 'npm test', phrase: '运行测试', output: null, exitCode: null, ...extra } }, { itemId: id });
  const entries = nativeEntries(applyEvents(emptyModel(), [...idle(ev), userMessage(ev, 'c1', 'test it'),
    command('lost-frame', 'unknown'), command('shell:s1', 'unknown', { modelDelivery: 'unknown' }), command('known', 'completed', { exitCode: 0, output: 'ok' }), command('broken', 'failed', { exitCode: 1, output: 'no' }),
    ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'Done.' } }, { itemId: 'a1' })]).model);
  const steps = entries.filter(entry => entry.tool);
  assert.deepEqual(steps.map(entry => [entry.id, entry.tool.done, entry.tool.failed, entry.tool.unconfirmed]), [['lost-frame', true, false, true], ['shell:s1', true, false, true], ['known', true, false, undefined], ['broken', true, true, undefined]],
    'unknown is neither done-and-fine nor failed; the flag is on those two only');
  assert.ok(steps.slice(0, 2).every(entry => /结果未能确认/.test(entry.tool.detail)), 'each says so on its own line'); assert.doesNotMatch(steps[2].tool.detail, /结果未能确认/);
  const result = latestResult(entries, { idle: true, interrupted: false });
  assert.deepEqual(result.checks.map(check => [check.id, check.failed, check.unconfirmed]), [['lost-frame', false, true], ['shell:s1', false, true], ['known', false, undefined], ['broken', true, undefined]]);
  assert.deepEqual(result.checks.filter(check => !check.failed && !check.unconfirmed).map(check => check.id), ['known'], 'only the command whose end was confirmed passes');
  const { ResultChecks } = load('features/reading/ResultCard.tsx'), rows = renderToStaticMarkup(React.createElement(ResultChecks, { result }));
  assert.deepEqual([rows.match(/is-unconfirmed/g)?.length, rows.match(/is-passed/g)?.length, rows.match(/is-failed/g)?.length, rows.match(/>结果未能确认</g)?.length, rows.match(/>通过</g)?.length], [2, 1, 1, 2, 1]);
  assert.deepEqual([rows.match(/data-icon="Question"/g)?.length, rows.match(/data-icon="CheckCircle"/g)?.length], [2, 1], 'a question for each, the check for the one that passed');
  const { ConversationFeed } = load('features/reading/ConversationFeed.tsx');
  const group = list => renderToStaticMarkup(React.createElement(ConversationFeed, { entries: list, agent: 'claude', projectId: 'p', live: false, onError() {} }));
  const only = (...ids) => group(entries.filter(entry => entry.role === 'user' || ids.includes(entry.id))), unsettled = only('lost-frame', 'shell:s1');
  assert.deepEqual([unsettled.match(/data-icon="Question"/g)?.length, /data-icon="CheckCircle"/.test(unsettled)], [1, false], 'a group of nothing but unsettled steps shows the question in its head, not the check');
  assert.match(only('known'), /data-icon="CheckCircle"/);
  assert.doesNotMatch(only('broken', 'lost-frame'), /data-icon="Question"/, 'a failure in the group is the group’s mark');
});

const costLocal = { command: 'cost', costUsdMicros: 1840000, durationMs: 60000, apiDurationMs: 30000, models: [], month: { spentMicros: null } };
const answerOf = (agent, command) => agent === 'codex' ? statusLocal({ command }) : { context: contextLocal, cost: costLocal, status: { command: 'status', context: null, errors: [], account: { kind: 'api' }, session: {} },
  usage: { command: 'usage', month: { spentMicros: 0 }, today: { spentMicros: 0 }, tokens: {}, limits: [], notice: null } }[command];

const windowFlow = async (agent, commands) => {
  const sends = [], answers = [];
  const bridge = { send: async (...args) => { sends.push(args); return answers.shift() ?? { ok: true, value: { status: 'consumed', local: answerOf(agent, args[3].slice(1)) } }; } };
  const view = sessionView(idle, bridge, { provider: agent });
  try {
    const node = voiceBox(view, `/${commands[0]}`);
    view.press(); const loading = view.panel();
    assert.equal(view.box().props.value, '', 'the words are not kept: the query is no message'); assert.deepEqual([loading.state.state, loading.state.agent, loading.state.command], ['loading', agent, commands[0]]);
    await settle(); view.tree();
    assert.deepEqual([sends.length, sends[0][0], sends[0][3], sends[0][4]], [1, 't1', `/${commands[0]}`, undefined]);
    assert.deepEqual([view.panel().state.state, view.panel().state.panel.agent, view.panel().state.panel.command], ['ready', agent, `/${commands[0]}`]);
    assert.equal(view.prompts().prompts.length, 0, 'no sent bubble, so no thinking line and no retry for it');
    for (const command of commands.slice(1)) { view.type(`/${command}`); view.press(); await settle(); view.tree(); assert.deepEqual([sends.at(-1)[3], view.panel().state.command, view.panel().state.state], [`/${command}`, command, 'ready']); }
    answers.push({ ok: false, error: '会话正在切换，请稍后重试。' });
    view.type('/status'); view.press(); await settle(); view.tree();
    assert.deepEqual([view.panel().state.state, view.panel().state.error, view.box().props.value], ['failed', '会话正在切换，请稍后重试。', ''], 'the window tells the refusal; the words are not put back');
    answers.push({ ok: true, value: { status: 'consumed' } });
    view.type('/status'); view.press(); await settle(); view.tree();
    assert.deepEqual([view.panel().state.state, view.panel().state.error], ['failed', '这个会话没有返回状态'], 'an answer without facts is not a window of unknowns');

    // Refresh asks the same again and leaves what was typed meanwhile; closing gives the box its focus back.
    const before = sends.length; view.type('typed meanwhile'); view.panel().onRefresh(); view.tree();
    assert.deepEqual([view.panel().state.state, view.box().props.value], ['loading', 'typed meanwhile'], 'the window reads again, the box is left alone'); await settle(); view.tree();
    assert.deepEqual([sends.length - before, sends.at(-1)[3], view.panel().state.state], [1, '/status', 'ready']);
    document.activeElement = null; view.panel().onClose(true); view.tree();
    assert.deepEqual([view.panel(), document.activeElement === node], [undefined, true], 'closing removes it and the cursor is back in the box');
    view.type('/status'); view.press(); view.tree(); document.activeElement = null; view.panel().onClose(false); view.tree();
    assert.deepEqual([view.panel(), document.activeElement], [undefined, null], 'closed from the page (nothing focused, or its project hidden) it takes no focus');
    assert.equal(view.prompts().prompts.length, 0);
  } finally { document.activeElement = null; view.done(); }
};
test('codex: /status, /usage empty the box, open the window at once and fill it with the answer; no bubble, a refusal in the window, Esc gives the box its focus back', () => windowFlow('codex', ['status', 'usage']));
test('claude: /context, /cost, /status, /usage empty the box, open the window at once and fill it with the answer; no bubble, a refusal in the window, Esc gives the box its focus back', () => windowFlow('claude', ['context', 'cost', 'status', 'usage']));

test('closing the window drops an answer still on its way, and a newer query wins over an older one', async () => {
  const pending = [];
  const view = sessionView(idle, { send: (...args) => new Promise(resolve => pending.push({ args, resolve })) }, { provider: 'codex' });
  const answer = (row, command) => row.resolve({ ok: true, value: { status: 'consumed', local: statusLocal({ command }) } });
  try {
    voiceBox(view, '/status'); view.press(); view.tree();
    view.panel().onClose(); view.tree(); assert.equal(view.panel(), undefined);
    answer(pending[0], 'status'); await settle(); view.tree();
    assert.equal(view.panel(), undefined, 'a late answer does not open it again');
    view.type('/status'); view.press(); view.tree(); view.type('/usage'); view.press(); view.tree();
    answer(pending[2], 'usage'); await settle(); view.tree();
    answer(pending[1], 'status'); await settle(); view.tree();
    assert.deepEqual([view.panel().state.command, view.panel().state.state], ['usage', 'ready'], 'the older answer does not replace the newer window');
  } finally { document.activeElement = null; view.done(); }
});

test('words that are not exactly a window command stay messages: Codex with an argument, and Claude’s /context, /cost with one', async () => {
  for (const [provider, words] of [['codex', '/status now'], ['codex', '/context'], ['claude', '/context now'], ['claude', '/cost please']]) {
    const sends = [], view = sessionView(idle, { send: async (...args) => { sends.push(args); return { ok: true, value: { status: 'delivered' } }; } }, { provider });
    try {
      voiceBox(view, words); view.press(); await settle(); view.tree();
      assert.equal(sends.length, 1, `${provider} ${words}`); assert.equal(sends[0][3], words);
      assert.equal(view.panel(), undefined, `${provider} ${words}`);
      assert.equal(view.prompts().prompts.length, 1, 'it is a message of the conversation');
    } finally { document.activeElement = null; view.done(); }
  }
});

test('what a setting was changed to is a note of two seconds in the place of the panel, never a line of the conversation; a panel in its place shows no note', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bridge = { runOptions: async (...args) => ({ ok: true, value: { model: args[2].model ?? 'sonnet', effort: args[2].effort ?? 'high', fast: false } }), send: async () => ({ ok: true, value: { status: 'consumed', local: contextLocal } }) };
  const view = sessionView(idle, bridge);
  window.agentrix.routingSeats = async () => ({ roles: [] });
  try {
    await typeIn(view, '/model opus'); keyIn(view, 'Enter'); await settle(); view.tree();
    assert.deepEqual([view.toasts(), statusLines(view)], [['模型由模型路由决定'], []], 'told by the note, in no <p> of the tail');
    t.mock.timers.tick(1999); view.tree(); assert.deepEqual(view.toasts(), ['模型由模型路由决定'], 'still there just before two seconds');
    t.mock.timers.tick(1); view.tree(); assert.deepEqual(view.toasts(), [], 'gone at two seconds');
    await typeIn(view, '/effort max'); keyIn(view, 'Enter'); await settle(); view.tree(); t.mock.timers.tick(1000);
    await typeIn(view, '/effort low'); keyIn(view, 'Enter'); await settle(); view.tree();
    assert.deepEqual(view.toasts(), ['模型由模型路由决定'], 'a newer note replaces the older');
    t.mock.timers.tick(1000); view.tree(); assert.deepEqual(view.toasts(), ['模型由模型路由决定'], 'and has its own two seconds');
    view.type('x'); assert.deepEqual(view.toasts(), [], 'the owner typing again clears it');
    await typeIn(view, '/effort max'); keyIn(view, 'Enter'); await settle(); view.tree(); assert.equal(view.toasts().length, 1);
    view.type('/context'); view.press(); await settle(); view.tree();
    assert.deepEqual([view.toasts(), view.panel().state.state], [[], 'ready'], 'a panel and a note are never both there');
  } finally { view.done(); }
});

test('a live notice that fast is unsupported is a note of two seconds, once per sequence; a replayed one or the same sequence again pops nothing', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const codex = { provider: 'codex', transport: 'codex-app-server' };
  const routing = (ev, extra = {}) => ev('routing.updated', { declared: { fast: true }, effective: { model: 'gpt-6.2-sol', fast: false }, observed: {}, reason: 'fast_unsupported' }, extra);
  const view = sessionView(ev => [...idle(ev), routing(ev, { replay: true })], {}, codex), ev = view.ev;
  try {
    view.tree(); view.tree(); assert.deepEqual(view.toasts(), [], 'a replayed fallback is old news');
    const live = [...idle(ev), routing(ev)];
    view.show(live); view.tree(); view.tree();
    assert.deepEqual(view.toasts(), ['快速模式不可用'], 'the live notice is told');
    t.mock.timers.tick(1999); view.tree(); assert.deepEqual(view.toasts(), ['快速模式不可用'], 'still there just before two seconds');
    t.mock.timers.tick(1); view.tree(); assert.deepEqual(view.toasts(), [], 'gone at two seconds');
    const later = [...live, ev('session.state', { state: 'idle', reason: null })];
    view.show(later); view.tree(); view.tree();
    assert.deepEqual(view.toasts(), [], 'the same sequence is not told again');
    const same = routing(ev), agrees = ev('routing.updated', { declared: { fast: true }, effective: { model: 'gpt-6.2-sol', fast: true }, observed: {}, reason: null }), newer = routing(ev);
    view.show([...later, same]); view.tree(); view.tree();
    assert.deepEqual(view.toasts(), [], 'nor the same difference reported again');
    view.show([...later, same, agrees, newer]); view.tree(); view.tree();
    assert.deepEqual(view.toasts(), ['快速模式不可用'], 'one that comes after a report that agreed is told');
  } finally { view.done(); }
});

test('a resumed agy conversation whose saved model is gone tells main’s sentence once, as a note the owner closes; an old replayed one or one without a sentence tells nothing', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const agy = { provider: 'agy', transport: 'agy-acp' }, words = '原来的模型 gemini-old 已不可用，当前继续使用 gemini-new。';
  const routing = (ev, extra = {}, notice = words) => ev('routing.updated', { declared: { model: 'gemini-old' }, effective: { model: 'gemini-old' },
    observed: { model: 'gemini-new' }, reason: 'model_fallback', ...(notice !== null && { notice }) }, extra);
  const { applyEvents, emptyModel } = load('features/native-session/native-model.ts'), mv = stream(agy);
  const told = applyEvents(emptyModel(), [routing(mv)]).model;
  assert.deepEqual([told.routingNotice.reason, told.routingNotice.text, told.model], ['model_fallback', words, 'gemini-new'], 'main’s sentence is kept as given');
  const replay = { replay: true }, plain = (ev, extra) => ev('routing.updated', { effective: { model: 'gemini-new' }, observed: { model: 'gemini-new' }, reason: null }, extra);
  assert.equal(applyEvents(emptyModel(), [routing(mv, replay), mv('turn.started', {}, replay)]).model.routingNotice, null, 'a replayed fallback a turn followed is old news');
  assert.equal(applyEvents(emptyModel(), [routing(mv, replay), plain(mv, replay)]).model.routingNotice, null, 'and so is one a later routing state replaced');
  for (const notice of [null, '', '  ']) assert.equal(applyEvents(emptyModel(), [routing(mv, {}, notice)]).model.routingNotice, null, 'no sentence, nothing invented');

  const old = ev => [...idle(ev), routing(ev, replay), ev('turn.started', {}, replay), ev('turn.completed', { status: 'completed', error: null }, replay), plain(ev, replay)];
  const view = sessionView(old, {}, agy), ev = view.ev;
  const toast = () => view.find(node => node.type?.name === 'NativeToast')?.props;
  try {
    view.tree(); view.tree(); assert.deepEqual(view.toasts(), [], 'a fallback told long ago, before later rounds, pops nothing when the history is read again');
    const live = [...idle(ev), routing(ev)];
    view.show(live); view.tree(); view.tree();
    assert.deepEqual(view.toasts(), [words], 'the live notice is main’s sentence');
    assert.equal(typeof toast().onDismiss, 'function', 'the owner can close it');
    t.mock.timers.tick(10000); view.tree(); assert.deepEqual(view.toasts(), [words], 'a sentence naming models stays to be read');
    assert.equal(view.box().props.disabled, false, 'the box stays open: information, not an error');
    toast().onDismiss(); view.tree(); assert.deepEqual(view.toasts(), [], 'closed by the owner');
    view.show([...live, ev('session.state', { state: 'idle', reason: null })]); view.tree(); view.tree();
    assert.deepEqual(view.toasts(), [], 'the same notice is not told again');
  } finally { view.done(); }
});

test('another model than chosen is a note until the owner closes it or a report agrees; the same again is not told twice', () => {
  const codex = { provider: 'codex', transport: 'codex-app-server' }, words = '设置的是 gpt-6.2-sol，实际运行的是 gpt-5。';
  const report = (ev, model, reason) => ev('routing.updated', { declared: { model: 'gpt-6.2-sol' }, effective: { model }, observed: {}, reason });
  const view = sessionView(idle, {}, codex), off = () => view.fold([report(view.ev, 'gpt-5', 'model_mismatch')]);
  const shown = () => { view.tree(); return view.toasts(); };
  try {
    off(); assert.deepEqual(shown(), [words]);
    view.find(node => node.type?.name === 'NativeToast').props.onDismiss();
    assert.deepEqual(shown(), []);
    off(); assert.deepEqual(shown(), [], 'every turn reports it again');
    view.fold([report(view.ev, 'gpt-6.2-sol', null)]); shown(); off();
    assert.deepEqual(shown(), [words], 'news again after it had agreed');
    view.fold([report(view.ev, 'gpt-6.2-sol', null)]); assert.deepEqual(shown(), [], 'agreed: gone by itself');
  } finally { view.done(); }
});

test('a released session is woken once for a visit to the box, and by a drop, a dictation or its card opening; not by a drawing', () => {
  const warmed = [], count = () => warmed.splice(0).length, native = { warm: id => warmed.push(id) }, waits = {};
  const view = sessionView(idle, {}, { waits });
  window.agentrix.native = native;
  const key = { key: 'a', nativeEvent: { isComposing: false }, currentTarget: {}, preventDefault() {} }, root = () => elements(view.tree())[0];
  const drop = () => root().props.onDrop({ preventDefault() {}, dataTransfer: { types: ['Files'], files: [] } });
  try {
    view.tree(); view.fold([view.ev('session.state', { state: 'idle', reason: null })]); view.tree();
    assert.equal(count(), 0);
    view.box().props.onFocus(); view.box().props.onKeyDown(key); view.box().props.onPaste({ clipboardData: { items: [], getData: () => 'words' } }); drop();
    assert.equal(count(), 1, 'one visit');
    view.box().props.onBlur(); drop(); assert.equal(count(), 1, 'a drop from outside the box');
    view.box().props.onKeyDown(key); view.box().props.onKeyDown(key); assert.equal(count(), 1, 'a first key');
    view.box().props.onBlur();
    elements(view.tree()).find(node => node.type?.name === 'DictationStart').props.onStart(); assert.equal(count(), 1, 'a dictation');
    waits.autoFocus = true; view.tree(); view.tree(); assert.equal(count(), 1, 'the card opened');
  } finally { view.done(); }
});

test('while a question waits for the owner the working line does not say it is thinking', () => {
  const view = sessionView(ev => [...idle(ev), ev('turn.started', {}), ev('request.opened', { requestId: 'q1', kind: 'question', blocking: false })], {});
  const label = () => view.find(node => node.type === view.parts.WorkingLine).props.label;
  try {
    assert.equal(label(), '等你确认');
    view.fold([view.ev('request.resolved', { requestId: 'q1' })]); assert.equal(label(), '正在思考');
  } finally { view.done(); }
});

// A resume is read in through a snapshot, and main marks every event of a snapshot as replayed, the fallback it told a moment ago included.
test('a conversation taken back through a snapshot tells main’s fallback sentence while it is the latest routing state and no turn came after; once only', async t => {
  const agy = { provider: 'agy', transport: 'agy-acp' }, words = '原来的模型 gemini-ghost 已不可用，当前继续使用 gemini-new。', replay = { replay: true };
  const fallback = ev => ev('routing.updated', { declared: { model: 'gemini-ghost' }, effective: { model: 'gemini-ghost' }, observed: { model: null }, reason: 'model_fallback', notice: words }, replay);
  const resumed = ev => [ev('session.state', { state: 'starting', reason: null }, replay),
    ev('item.upsert', { kind: 'user-message', status: 'completed', content: { text: '上次的话', clientMessageId: 'c1' } }, { itemId: 'u1', ...replay }),
    ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '上次的回答' } }, { itemId: 'a1', ...replay }),
    fallback(ev), ev('session.state', { state: 'idle', reason: null }, replay)];
  const sev = stream(agy), events = resumed(sev);
  const bridge = { onEvent: () => () => {}, snapshot: async () => ({ ok: true, value: { runtimeSessionId: 'rs1', lastSequence: events.length, events } }) };
  await withBridge(bridge, async store => {
    store.ensureNativeSession('t1'); await settle();
    const { sequence, reason, text } = entriesOf(store).get('t1').model.routingNotice;
    assert.deepEqual({ sequence, reason, text }, { sequence: 4, reason: 'model_fallback', text: words }, 'the snapshot of a resume keeps main’s sentence');
  });
  const { fromSnapshot } = load('features/native-session/native-model.ts'), later = stream(agy), after = [...resumed(later), later('turn.started', {}, replay)];
  assert.equal(fromSnapshot({ lastSequence: after.length, events: after }).routingNotice, null, 'a snapshot with a turn after the fallback has nothing to tell');

  const view = sessionView(resumed, {}, agy), ev = view.ev;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    view.tree(); view.tree(); assert.deepEqual(view.toasts(), [words], 'just taken back: main’s sentence over the box');
    t.mock.timers.tick(10000); view.tree(); assert.deepEqual(view.toasts(), [words], 'it stays to be read');
    view.find(node => node.type?.name === 'NativeToast').props.onDismiss(); view.tree();
    view.show(resumed(stream(agy))); view.tree(); view.tree();
    assert.deepEqual(view.toasts(), [], 'a new snapshot of the same events tells it no second time');
    view.show([...resumed(stream(agy)), ev('turn.started', {}, replay)]); view.tree(); view.tree();
    assert.deepEqual(view.toasts(), [], 'nor does one where a turn followed');
  } finally { view.done(); }
});

// The owner's first message, written in a pane before its agent ran (the terminal module's LeadStart), waits for the session that takes the pane over.
test('the owner’s first message sent before this session ran goes once the session takes messages, once; a refused one waits among the unsent ones', async () => {
  const first = require('../src/shared/first-message.ts');
  for (const ok of [true, false]) {
    first.holdFirstMessage('t1', '做个登录页');
    // A session in a state that takes no messages is not sent the words yet.
    const sends = [], send = async (...args) => { sends.push(args); return ok ? { ok: true, value: {} } : { ok: false, error: 'refused' }; };
    const view = sessionView(ev => [ev('session.state', { state: 'stopping', reason: null })], { send });
    try {
      view.tree(); await settle();
      assert.deepEqual(sends, [], 'not while the session cannot take it');
      view.show(idle(view.ev)); view.tree(); await settle(); view.tree();
      assert.deepEqual(sends.map(args => [args[0], args[1], args[3]]), [['t1', 'rs1', '做个登录页']]);
      assert.equal(first.heldFirstMessage('t1'), null, 'taken once');
      assert.deepEqual([view.box().props.value, unsentOf(view)], ['', ok ? [] : [['做个登录页', '发给 总指挥']]]);
      view.show([...idle(view.ev), ...idle(view.ev)]); view.tree(); await settle();
      assert.equal(sends.length, 1, 'never sent twice');
    } finally { view.done(); }
  }
});

test('a first message that comes under a session already open goes at once, once', async () => {
  const first = require('../src/shared/first-message.ts'), sends = [];
  const view = sessionView(idle, { send: async (...args) => { sends.push(args[3]); return { ok: true, value: {} }; } });
  try {
    view.tree(); await settle(); first.holdFirstMessage('t1', '做个登录页');
    view.tree(); await settle(); view.tree(); await settle();
    assert.deepEqual([sends, first.heldFirstMessage('t1')], [['做个登录页'], null]);
  } finally { view.done(); }
});

// ---- the real layout, drawn by headless Chromium -----------------------------------------------------------------------------------------
const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));
const browserTest = { skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 60000 * timeoutScale };
async function drawnPage(t, body, sheets) {
  const browser = await require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true, timeout: 30000 * timeoutScale });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.setContent(`<!doctype html><html data-motion="off"><head><meta charset="utf-8"></head><body>${body}</body></html>`);
  for (const sheet of ['shared/styles/themes.css', 'shared/styles/typography.css', 'shared/styles/styles.css', ...sheets]) await page.addStyleTag({ path: path.join(__dirname, '../src', sheet) });
  return page;
}

test('drawn: each card’s role notice keeps above its own message box however tall it grows, and a failed switch is read whole in a narrow card', browserTest, async t => {
  const split = (id, draft, width) => `<section id="${id}" style="position:absolute;display:flex;top:0;left:${id === 'a' ? 0 : 700}px;width:${width}px;height:600px"><div class="terminal-split-body">
    <div class="native-path-note" role="status"><div class="native-path-summary"><svg width="14" height="14"></svg><span>${'Could not switch to the new orchestrator. '.repeat(4)}</span><button class="button secondary small">Retry the switch</button><button class="icon-button">x</button></div></div>
    <div class="reading-view"><div class="reading-scroll-area"><div class="reading-scroll"></div></div><div class="reading-composer"><textarea>${draft}</textarea></div></div>
    <div class="native-toast native-toast-dismissible" role="status">${'Roles now run with the same account. '.repeat(4)}</div></div></section>`;
  const page = await drawnPage(t, split('a', 'one line', 475) + split('b', 'one\ntwo\nthree\nfour', 640), ['features/workspace/workspace.css', 'features/reading/reading.css', 'features/native-session/native-session.css', 'features/native-session/native-panel.css']);
  const cards = await page.evaluate(() => ['a', 'b'].map(id => {
    const at = selector => document.querySelector(`#${id} ${selector}`), box = selector => at(selector).getBoundingClientRect(), words = at('.native-path-summary > span'), note = box('.native-path-note');
    return { above: Math.round(box('.reading-scroll-area').bottom - box('.native-toast').bottom), clear: box('.native-toast').bottom <= box('.reading-composer').top, box: Math.round(box('.reading-composer').height),
      cut: words.scrollWidth > words.clientWidth, inside: note.left >= box('.terminal-split-body').left && note.right <= box('.terminal-split-body').right, lines: note.height > 40 };
  }));
  for (const { box, ...card } of cards) assert.deepEqual(card, { above: 12, clear: true, cut: false, inside: true, lines: true }, `message box ${box}px`);
  assert.ok(cards[1].box > cards[0].box, 'the second card’s box is the taller one');
});

test('drawn: in a low card the status panel keeps its head and close button in view, its words scroll inside it and the message box stays clear', browserTest, async t => {
  const rows = '<section class="native-panel-group"><dl class="native-panel-rows"><dt>模型</dt><dd>gpt</dd></dl></section>'.repeat(10);
  const card = (id, top, height) => `<section id="${id}" style="position:absolute;left:0;top:${top}px;width:600px;height:${height}px"><div class="reading-view">
    <div class="reading-scroll-area"><div class="reading-scroll"></div><div class="native-panel-scrim"><dialog open class="native-panel">
      <header class="native-panel-head"><strong class="native-panel-title">Codex 状态</strong><span class="native-panel-spacer"></span><button class="icon-button" aria-label="关闭">x</button></header>
      <div class="native-panel-body">${rows}</div><footer class="native-panel-foot"><span>12:00 读取</span></footer></dialog></div></div>
    <div class="reading-composer"><textarea></textarea></div></div></section>`;
  const sheets = ['features/reading/reading.css', 'features/native-session/native-session.css', 'features/native-session/native-panel.css'];
  const page = await drawnPage(t, card('low', 0, 230) + card('tall', 240, 640), sheets);
  const drawn = id => page.evaluate(async card => {
    const at = selector => document.querySelector(`#${card} ${selector}`), box = selector => at(selector).getBoundingClientRect();
    const panel = box('.native-panel'), area = box('.reading-scroll-area'), close = box('[aria-label="关闭"]');
    // The low card's panel scrolls whole; a tall card's its body.
    const scroller = at('.native-panel').scrollHeight > at('.native-panel').clientHeight ? at('.native-panel') : at('.native-panel-body');
    const seen = () => box('.native-panel-head').top >= panel.top && close.bottom <= panel.bottom;
    const start = seen(), body = Math.min(panel.bottom, box('.native-panel-body').bottom) - Math.max(box('.native-panel-head').bottom, box('.native-panel-body').top);
    scroller.scrollTop = 80; await new Promise(requestAnimationFrame);
    return { top: Math.round(panel.top - area.top), words: body >= 60, head: start && seen(), scrolls: scroller.scrollTop > 0, clear: panel.bottom <= box('.reading-composer').top };
  }, id);
  const low = await drawn('low'), tall = await drawn('tall');
  assert.deepEqual({ ...low, top: low.top <= 24 }, { top: true, words: true, head: true, scrolls: true, clear: true }, `the low card's panel: ${JSON.stringify(low)}`);
  assert.deepEqual({ ...tall, top: tall.top >= 120 }, { top: true, words: true, head: true, scrolls: true, clear: true }, `a tall card keeps the gap above: ${JSON.stringify(tall)}`);
});

// ---- answers that come late or fail ---------------------------------------------------------------------------------------------------
test('a refresh asked for while a snapshot is on its way reads once more after it, and one of a closed terminal does not', async () => {
  const { workspaceShown } = load('shared/workspace-gone.ts'), asked = [];
  const shown = ids => workspaceShown([{ id: 'p1', terminals: ids.map(id => ({ id })) }]);
  await withBridge({ onEvent: () => () => {}, snapshot: () => new Promise(resolve => asked.push(resolve)) }, async store => {
    const reply = (at, runtimeSessionId) => asked[at]({ ok: true, value: { runtimeSessionId, lastSequence: 1, events: [stream({ runtimeSessionId })('session.state', { state: 'idle' })] } });
    shown(['t1']); store.ensureNativeSession('t1'); store.refreshNativeSession('t1'); store.refreshNativeSession('t1');
    assert.equal(asked.length, 1, 'one snapshot at a time');
    reply(0, 'old'); await turns();
    assert.equal(asked.length, 2, 'the asks meanwhile are one more read');
    reply(1, 'new'); await turns();
    assert.deepEqual([entriesOf(store).get('t1').model.identity.runtimeSessionId, asked.length], ['new', 2]);
    store.refreshNativeSession('t1'); store.refreshNativeSession('t1'); shown([]); reply(2, 'closed'); await turns();
    assert.deepEqual([asked.length, entriesOf(store).get('t1')], [3, undefined]);
  });
});

test('a snapshot that fails is asked for again three times at growing pauses and no more; the next refresh begins anew and a success ends it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0, answer = () => Promise.reject(new Error('ipc'));
  await withBridge({ onEvent: () => () => {}, snapshot: () => { calls++; return answer(); } }, async store => {
    const seen = async ms => { t.mock.timers.tick(ms); await turns(); return calls; };
    store.ensureNativeSession('t1');
    assert.deepEqual([await seen(0), await seen(250), await seen(499), await seen(1), await seen(1000), await seen(60_000)], [1, 2, 2, 3, 4, 4]);
    answer = async () => ({ ok: false, error: 'busy' }); store.refreshNativeSession('t1'); assert.equal(await seen(0), 5);
    answer = async () => ({ ok: true, value: { runtimeSessionId: 'rs1', lastSequence: 1, events: [stream()('session.state', { state: 'idle' })] } });
    assert.deepEqual([await seen(250), await seen(60_000), store.nativeShown(entriesOf(store).get('t1'))], [6, 6, true]);
  });
});

test('words dictated while ↑ shows a sent message go to the draft under it, which keeps its own words', async t => {
  const card = switchCard(t), view = card.open('rs1');
  view.show([...idle(view.ev), userMessage(view.ev, 'c1', 'sent before')]);
  const node = voiceBox(view, 'mine'); view.tree();
  view.find(element => element.type?.name === 'DictationStart').props.onStart();
  keyIn(view, 'ArrowUp'); node.value = view.box().props.value; assert.equal(node.value, 'sent before');
  assert.deepEqual(view.voice().insert(' words'), { at: 4, value: 'mine words', draft: card.hook.module.holdBox('t1') });
  assert.equal(view.box().props.value, 'sent before', 'the message shown stays as it is');
  keyIn(view, 'ArrowDown', { currentTarget: caretAt(11) });
  assert.equal(view.box().props.value, 'mine words', '↓ past the newest brings the draft back with them');
  document.activeElement = null;
});

test('pictures dropped at once are counted together, and one that joins never clears the error of another', async () => {
  const view = sessionView(idle, {}), reader = globalThis.FileReader;
  globalThis.FileReader = class { readAsDataURL(file) { Promise.resolve().then(() => { this.result = `data:${file.type};base64,${file.body}`; this.onload(); }); } };
  const drop = (...files) => elements(view.tree()).find(node => node.props?.['data-native-session']).props.onDrop({ preventDefault() {},
    dataTransfer: { types: ['Files'], files: files.map(([body, type = 'image/png']) => ({ type, body, size: 4 })) } });
  const state = () => [elements(view.tree()).find(node => node.type === view.parts.UserImages)?.props.images.length, elements(view.tree()).find(node => node.props?.role === 'alert')?.props.children];
  try {
    drop(['A', 'image/gif']); drop(['B']); await settle(); await settle();
    assert.deepEqual(state(), [1, '只能附加 PNG、JPEG 或 WebP 图片。']);
    drop(['C'], ['D']); drop(['E'], ['F']); await settle(); await settle();
    assert.deepEqual(state(), [4, '最多附加 4 张图片，请先移除一张。'], 'the picture left out is told');
  } finally { globalThis.FileReader = reader; view.done(); }
});

test('the reason an answer was refused goes with its question: the next one shows its own warning, and a late refusal never opens or marks it', async () => {
  const replies = [], view = noticeView({ answer: () => new Promise(resolve => replies.push(resolve)) });
  const held = (patch = {}) => ({ changeId: 7, requestId: 'mq1', phase: 'awaiting-choice', background: { count: 1, known: true }, reason: null, ...patch });
  const alert = state => view.modeQuestion(state).find(node => node.props?.role === 'alert')?.props.children;
  const press = state => view.modeQuestion(state).findLast(node => node.type === 'button').props.onClick();
  const next = held({ requestId: 'mq2', reason: 'stop_unconfirmed' });
  try {
    press(held()); replies[0]({ ok: false, error: 'refused' }); await settle();
    assert.equal(alert(held()), 'refused');
    assert.deepEqual([alert(next), alert(held({ phase: 'waiting-background' })), alert(held({ changeId: 8 }))], ['后台任务没有确认停止，还在运行。', undefined, undefined]);
    press(held()); press(next); replies[1]({ ok: false, error: 'late' }); await settle();
    assert.deepEqual([alert(next), view.modeQuestion(next).find(node => node.type === 'section').props['aria-busy']], ['后台任务没有确认停止，还在运行。', true]);
  } finally { view.done(); }
});

test('the path note shows an error only for the change, request and phase it came in', async () => {
  const store = load('features/native-session/native-store.ts');
  const harness = hookHarness('src/features/native-session/NativePathNote.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill }, './native-session.css': {}, './native-words': words(),
    './native-bridge.ts': { nativeBridge: () => ({ answer: async () => ({ ok: false, error: 'refused' }) }) },
    './native-store.ts': { useNativeEntry: () => undefined, resolveSwitch: store.resolveSwitch, useSwitchNoteShown: () => true },
  });
  const failed = patch => switchState({ phase: 'stable', outcome: 'failed', requestId: 'r1', reason: 'x', ...patch });
  const nodes = patch => elements(harness.render('NativePathNote', { terminalId: 't1', sessionId: 'rs1', switchState: failed(patch) }).result);
  const alert = patch => nodes(patch).find(node => node.props?.role === 'alert')?.props.children;
  try {
    nodes().find(node => node.type === 'button' && node.props.children === '重试切换').props.onClick(); await settle();
    assert.deepEqual([alert(), alert({ changeId: 4 }), alert({ requestId: 'r2' }), alert({ phase: 'rolling-back' })], ['refused', undefined, undefined, undefined]);
  } finally { harness.dispose(); }
});

// The real controller; `capture` stands in for the microphone, `look` holds the first look for one.
async function dictation(t, capture = {}, look = null) {
  const errors = [], heard = [], events = new Map(); let subscribed = false, opens = 0;
  stubGlobals(t, { CSS: { escape: value => value }, document: { hidden: false, querySelector: () => null, addEventListener: (name, run) => events.set(name, run) },
    navigator: { mediaDevices: { addEventListener() {}, enumerateDevices: async () => { await look; return [{ kind: 'audioinput' }]; } } },
    window: { agentrix: { onVoiceState() {}, getVoiceState: async () => ({ ok: true, value: { ready: true } }), warmVoice() {},
      transcribe: async wav => { heard.push(wav); return { ok: true, value: 'words' }; }, pasteTerminal: async () => ({ ok: true }) } } });
  class MicrophoneCapture { async open() { opens++; await capture.open?.(); } async close() { capture.close?.(); } startRecording() {} stopRecording() { return capture.stop(); } }
  const useSyncExternalStore = (subscribe, get) => { if (!subscribed) { subscribed = true; subscribe(() => {}); } return get(); };
  const module = rendererLoader({ react: { useEffect() {}, useSyncExternalStore }, './voice-audio': { MicrophoneCapture },
    './voice-context': { voiceContext: () => ({}) }, './i18n': { t: fill }, './platform': {}, './shortcuts': { shortcut: () => '' } })('src/features/voice/voice-input.ts');
  module.useVoice(); await turns();
  return { module, errors, heard, opens: () => opens, toggle: (id = 't1', session = 's1') => module.toggleDictation(id, session, message => errors.push(message)),
    escape() { events.get('keydown')({ key: 'Escape', preventDefault() {}, stopPropagation() {} }); } };
}

test('clicks while the first dictation looks for a microphone are the same request; a box gone meanwhile starts nothing and tells nothing', async t => {
  let found = Promise.withResolvers();
  const f = await dictation(t, {}, found.promise), first = f.toggle();
  await f.toggle(); await f.toggle('t2'); found.resolve(); await first;
  assert.deepEqual([f.module.useVoice().recording, f.module.useVoice().opening, f.opens(), f.errors], ['t1', false, 1, []]);
  found = Promise.withResolvers();
  const g = await dictation(t, {}, found.promise), leave = g.module.dictateInto('box', assert.fail), gone = g.toggle('box', null);
  leave(); found.resolve(); await gone;
  assert.deepEqual([g.opens(), g.errors], [0, []]);
});

test('a dictation cancelled while its end is still being taken, or while the microphone opens, is dropped without a word', async t => {
  for (const cancel of ['escape', 'leave']) {
    const tail = Promise.withResolvers(), f = await dictation(t, { stop: () => tail.promise, close: () => { if (f.module.useVoice().busy) tail.reject(new Error('closed')); } });
    const leave = f.module.dictateInto('t1', assert.fail);
    await f.toggle(); const ending = f.toggle();
    if (cancel === 'escape') f.escape(); else leave();
    await ending;
    assert.deepEqual([f.heard, f.errors, f.module.useVoice().busy, f.module.useVoice().recording], [[], [], null, null], cancel);
    await f.toggle('t2'); assert.equal(f.module.useVoice().recording, 't2', 'the next one starts');
  }
  const open = Promise.withResolvers(), f = await dictation(t, { open: () => open.promise }), opening = f.toggle();
  await turns(); f.escape(); await turns(); open.reject(new TypeError('null context')); await opening;
  assert.deepEqual([f.errors, f.module.useVoice().recording], [[], null]);
});

test('closing the microphone ends the wait for its last samples at once, and a flush that never comes leaves nothing behind', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { MicrophoneCapture } = require('../src/features/voice/voice-audio.ts'), released = Promise.withResolvers();
  const connected = () => Object.assign(new MicrophoneCapture(), {
    context: { sampleRate: 16000, close: () => released.promise }, node: { disconnect() {}, port: { postMessage() {}, close() {} } }, hasVoice: true });
  const capture = connected(), stopped = capture.stopRecording(), closing = capture.close();
  assert.equal(await stopped, null, 'no wait of two seconds, no read of a context that is gone');
  const next = capture.context = { sampleRate: 48000 }; released.resolve(); await closing;
  assert.equal(capture.context, next, 'a close that ends late leaves the newer microphone alone');
  const silent = connected(), failed = assert.rejects(silent.stopRecording(), /麦克风没有响应/);
  t.mock.timers.tick(2000); await failed;
  assert.equal(silent.flushed, null);
});

// ---- the words typed, across a restart of the app ---------------------------------------------------------------------------------------
function pageStorage(limit = Infinity) {
  const held = new Map();
  return { held, setLimit: value => { limit = value; }, getItem: key => held.get(key) ?? null, removeItem: key => { held.delete(key); },
    setItem(key, value) { if (value.length > limit) throw new DOMException('full', 'QuotaExceededError'); held.set(key, value); } };
}
// The real draft store as a newly started app has it: a sessionStorage of its own, and the localStorage of before.
function startApp(t, localStorage, sessionStorage = pageStorage(), id = 't1') {
  const window = Object.assign(new EventTarget(), { localStorage, sessionStorage });
  stubGlobals(t, { window });
  const hooks = { ...React, useCallback: run => run, useEffect: run => { run(); }, useRef: current => ({ current }), useState: value => [value, () => {}] };
  const loadPage = rendererLoader({ react: hooks, './native-store.ts': { resolveSwitch: () => null, useNativeEntry: () => undefined, takeHandoff: () => null } },
    /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  const drafts = loadPage('src/features/native-session/draft-handoff.ts'), { workspaceShown } = loadPage('src/shared/workspace-gone.ts');
  drafts.useHandoff(id, null, null);
  return { drafts, leave: () => window.dispatchEvent(new Event('pagehide')), box: () => drafts.draftsOf(id).box,
    shown: (...ids) => workspaceShown([{ id: 'p1', terminals: ids.map(each => ({ id: each })) }]) };
}
const typedPicture = 'data:image/png;base64,AAAA', typedQuote = { who: '前端', excerpt: 'the plan' };

test('after a restart of the app the box has its words and quote back, and nothing else: no picture, no unsent message, no member', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const disk = pageStorage(), { drafts } = startApp(t, disk);
  drafts.setAside('t1', [{ ...drafts.blankDraft(), text: 'unsent' }]);
  drafts.writeBox('t1', { quote: typedQuote, images: [typedPicture] });
  drafts.writeBox('t1', { text: 'half a sentence' });
  assert.doesNotMatch([...disk.held.values()].join(), /half/, 'no key writes');
  t.mock.timers.tick(400);
  for (let start = 0; start < 2; start++) {
    const next = startApp(t, disk), { text, quote, images, targets, missing, nobody } = next.box();
    assert.deepEqual([text, quote, images, targets, missing, nobody], ['half a sentence', typedQuote, [], [], 1, undefined]);
    assert.equal(next.drafts.draftsOf('t1').unsent.length, 0);
  }
  assert.doesNotMatch([...disk.held.values()].join(), /unsent|data:image/);
  startApp(t, disk).drafts.writeBox('t1', { targets: [{ seat: 'backend', name: '后端' }] });
  const { targets, nobody } = startApp(t, disk).box();
  assert.deepEqual([targets, nobody], [[], true], 'words for a member never go to the lead by themselves');
});

test('words sent, deleted or of a terminal that is gone are not there after a restart, nor a message that came back from a send', t => {
  const typed = () => {
    const disk = pageStorage(), app = startApp(t, disk);
    app.shown('t1', 't2'); app.drafts.writeBox('t1', { text: 'words' }); app.leave();
    assert.equal(startApp(t, disk).box().text, 'words');
    return { disk, ...app };
  };
  const send = ({ drafts }) => { const { box } = drafts.draftsOf('t1'); drafts.emptyBox('t1'); return drafts.sendOut('t1', 'rs1', box); };
  const ways = {
    sent: send, deleted: ({ drafts }) => drafts.writeBox('t1', { text: '' }), closed: ({ shown }) => shown('t2'),
    'gone before the start': ({ disk }) => startApp(t, disk, undefined, 't2').shown('t2'),
    'taken back': app => { app.drafts.answerSend(send(app), '', 'unknown'); app.drafts.takeUnsent('t1', app.drafts.draftsOf('t1').unsent[0].id); assert.equal(app.box().text, 'words'); },
  };
  for (const [name, end] of Object.entries(ways)) { const app = typed(); end(app); assert.equal(app.disk.held.size, 0, name); assert.equal(startApp(t, app.disk).box().text, '', name); }
});

test('after a restart an older copy never takes the place of newer words', t => {
  const disk = pageStorage(), page = pageStorage(), first = startApp(t, disk, page), copy = (version, text) => ({ version, text, images: [], undelivered: [] });
  first.drafts.writeBox('t1', { text: 'older' }); first.leave();
  const older = pageStorage(); disk.held.forEach((value, key) => older.held.set(key, value));
  first.drafts.writeBox('t1', { text: 'newer' }); first.leave();
  assert.equal(startApp(t, older, page).box().text, 'newer', 'the page’s own copy goes first');
  for (const [version, text] of [[1, 'newer'], [99, 'main’s']]) {
    const app = startApp(t, disk); app.drafts.restoreDrafts('t1', copy(version, 'main’s'));
    assert.equal(app.box().text, text);
  }
  const app = startApp(t, disk); app.drafts.writeBox('t1', { text: 'typed since' }); app.drafts.restoreDrafts('t1', copy(99, 'main’s'));
  assert.equal(app.box().text, 'typed since');
  app.drafts.writeBox('t1', { text: 'x'.repeat(100_001) }); app.leave();
  assert.equal(startApp(t, disk).box().text, '', 'words too long to keep leave no older ones');
});

test('lasting storage that is full, missing or unreadable changes nothing, and it keeps 20 terminals', t => {
  const full = pageStorage(), first = startApp(t, full);
  first.drafts.writeBox('t1', { text: 'words' }); first.leave(); full.setLimit(0);
  first.drafts.writeBox('t1', { text: 'more words' }); first.leave();
  assert.deepEqual([first.box().text, full.held.size], ['more words', 0]);
  const broken = pageStorage(); broken.held.set('agentrix:typed', '{');
  for (const disk of [undefined, broken]) {
    const page = pageStorage(), app = startApp(t, disk, page);
    app.drafts.writeBox('t1', { text: 'words' }); app.leave();
    assert.deepEqual([app.box().text, startApp(t, disk, page).box().text], ['words', 'words']);
  }
  const disk = pageStorage(), { drafts, leave } = startApp(t, disk, undefined);
  for (let index = 0; index <= 20; index++) drafts.writeBox(`n${index}`, { text: `words ${index}` });
  leave();
  assert.deepEqual(['n0', 'n1', 'n20'].map(id => startApp(t, disk, undefined, id).box().text), ['', 'words 1', 'words 20']);
});
