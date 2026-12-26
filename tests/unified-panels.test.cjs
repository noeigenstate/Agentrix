const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

// /status, /usage and /cost on a Claude subscription, beside Codex's: the same words in the same order, and no API price for what no API key paid.
const load = rendererLoader({}, /^\.(?!.*\.(?:json|css|mjs)$)/);
const { claudePanel } = load('src/features/native-session/panel-claude.ts');
const { codexPanel } = load('src/features/native-session/panel-codex.ts');
const { panelText } = load('src/features/native-session/native-panel.ts');
const { applyLanguage } = load('src/shared/i18n.ts');
const page = Object.getOwnPropertyDescriptor(globalThis, 'document');
before(() => { Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: {} } }); applyLanguage('zh'); });
after(() => { if (page) Object.defineProperty(globalThis, 'document', page); else delete globalThis.document; });

const NOW = 2000000000000, account = { kind: 'subscription' }, tokens = { input: 600, output: 400, cacheRead: 3000, cacheWrite: 1000 };
const cost = { command: 'cost', account, costUsdMicros: 0, durationMs: 60000, apiDurationMs: 30000, month: { spentMicros: 0 },
    models: [{ model: 'claude-opus-5-6', costUsdMicros: 0, input: 600, output: 400 }] };
const usage = { command: 'usage', account, month: { spentMicros: 0 }, today: { spentMicros: 0 }, tokens, notice: null,
    limits: [{ id: 'five_hour', usedPercent: 25, resetsAtMs: null }, { id: 'seven_day', usedPercent: 100, resetsAtMs: NOW }] };
const quotasOf = panel => panel.groups[0].quotas.map(({ name, used, when, full }) => [name, used, when, full]);

test('/status names a Claude subscription as the way of signing in', () => {
  const rows = kind => claudePanel({ command: 'status', account: { kind }, session: {} }, NOW).groups.find(group => group.title === '账号').rows;
  assert.deepEqual(['subscription', 'api', 'none', 'unknown'].map(kind => rows(kind)[0].value), ['Claude 订阅', 'API 密钥', '未连接', '未知']);
});

test('/cost and /usage on a subscription tell no price and no API; the times, models and tokens stay', () => {
  const panel = claudePanel(cost, NOW);
  assert.deepEqual(panel.hero, { value: '订阅', caption: '用量计入 Claude 订阅，不按 API 计费', percent: null });
  assert.deepEqual(panel.groups.map(group => group.title), ['用时（本次打开以来）', '按模型']);
  assert.deepEqual(panel.groups[1].rows, [{ label: 'claude-opus-5-6', value: '输入 600 · 输出 400' }]);
  assert.doesNotMatch(panelText(panel) + panelText(claudePanel(usage, NOW)), /\$|本月 API 花费|API 计费 ·/);
  assert.equal(claudePanel({ ...cost, account: { kind: 'unknown' } }, NOW).hero.caption, '本月已用 $0.00', 'who pays is not known: no claim');
  assert.match(claudePanel({ ...cost, account: { kind: 'api' } }, NOW).hero.caption, /^API 计费/);
});

test('/usage on a subscription is Codex’s sheet: the quota first, the used-up window at its top, then the session', () => {
  const claude = claudePanel(usage, NOW);
  const codex = codexPanel({ command: 'usage', session: {}, account, tokens: {}, errors: [],
    limits: [{ id: '5h', usedPercent: 25, resetsAtMs: null }, { id: 'week', usedPercent: 100, resetsAtMs: NOW }] }, NOW);
  assert.deepEqual([claude.hero, claude.groups[0].title, quotasOf(claude), claude.alert], [codex.hero, codex.groups[0].title, quotasOf(codex), codex.alert]);
  assert.deepEqual([claude.groups[1].title, claude.groups[1].rows.map(row => [row.label, row.value])],
    ['本会话 token', [['合计', '5,000'], ['输入', '600'], ['输出', '400'], ['缓存读取', '3,000'], ['缓存写入', '1,000']]]);
});

test('with an API key too, Claude’s and Codex’s sheets share their titles; modes and server states are words, one not known stays as it came', () => {
  const titles = panel => panel.groups.map(group => group.title), codex = codexPanel({ command: 'usage', session: {}, account: { kind: 'api' }, tokens: {}, limits: [], errors: [] }, NOW);
  assert.deepEqual([titles(claudePanel({ ...usage, account: { kind: 'api' } }, NOW)), titles(codex)], [['额度', '花费', '本会话 token'], ['额度', '本会话 token']]);
  const status = (permission, state) => claudePanel({ command: 'status', account, session: { permission, mcp: [{ name: 'files', status: state }] } }, NOW).groups;
  const said = (...args) => [status(...args)[0].rows.at(-1).value, status(...args)[2].rows[0].value];
  assert.deepEqual([said('default', 'connected'), said('bypassPermissions', 'needs-auth'), said('newMode', 'newState'), said('plan', null)],
    [['先询问', '已连接'], ['跳过权限询问', '需要登录'], ['newMode', 'newState'], ['规划', '未知']]);
});

test('/usage on a subscription that heard of no window says 未知 for both, and a limit is not called the API’s', () => {
  const bare = claudePanel({ ...usage, limits: [], tokens: {} }, NOW);
  assert.deepEqual([quotasOf(bare), bare.groups.length], [[['5 小时', '未知', '', false], ['每周', '未知', '', false]], 1]);
  assert.equal(claudePanel({ ...usage, limits: [], notice: { code: 'rate_limited', resetsAtMs: null } }, NOW).alert.strong, '请求受到限流');
  assert.equal(claudePanel({ ...usage, notice: { code: 'rate_limited', resetsAtMs: null } }, NOW).alert.strong, '每周额度已用完', 'the window that is used up is the reason');
  assert.deepEqual(quotasOf(claudePanel({ ...usage, limits: [{ id: 'seven_day_opus', usedPercent: 5, resetsAtMs: null }] }, NOW)).at(-1).slice(0, 3), ['每周 · Opus', '5%', '重置时间未知']);
});
