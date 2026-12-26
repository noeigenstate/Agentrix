const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const en = require('../electron/locales/en.json');

function mainModel(language, entry) {
  const t = (key, values = {}) => (language === 'en' ? en[key] ?? key : key).replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
  const load = rendererLoader({
    './i18n': { currentLanguage: () => language, t },
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
    './AgentCalls': { CALL_STATES: { running: { icon: null } }, ModelHead: () => null, TaskList: ({ children }) => children, taskRow: () => null,
      effortWord: effort => ({ low: '低', high: '高', xhigh: '超高', max: '最高' })[effort] ?? effort },
    './Metric': { resetTime: () => '' },
    './action-text': { actionText: () => '' },
    './native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => entry, resolveSwitch: own => own },
    './model-name': require('../src/shared/model-name.ts'),
    './useNow': require('../src/shared/useNow.ts'),
  });
  return load('src/features/agents/MainModel.tsx');
}

const catalog = [{ model: 'gpt-6.2-sol', family: 'codex', label: 'GPT-6.2-Sol' }];
const leads = { claude: { model: 'opus', effort: 'high' }, codex: { model: 'gpt-6.2-sol', effort: 'high' } };
const terminal = { id: 'moved-lead', sessionId: 'pty', agent: 'claude', cliActive: true, prompts: [], agentUsage: { model: 'claude-fable-5-2' } };

function render(seats, language = 'zh', switchState) {
  const { MainModel, useMainTurn } = mainModel(language);
  return renderToStaticMarkup(React.createElement(() => React.createElement(MainModel, { turn: useMainTurn({ ...terminal, switchState }), seats })));
}

test('a lead seat moved to another CLI is named as it is, not as a switch to this CLI’s default, on SSH as locally', () => {
  const localSeats = { conductor: true, leadAgent: 'codex', leads, catalog, routing: { remote: false } };
  const pending = { fromAgent: 'claude', toAgent: 'codex', phase: 'waiting-turn' };
  const local = render(localSeats, 'zh', pending);
  assert.match(local, /正在停止并切换到 Codex · GPT-6\.2-Sol/, 'the turn is stopped now, not waited out');
  assert.doesNotMatch(local, /空闲后切换|正在切换到/);
  // An SSH lead moves the same way, with a handoff.
  const sshSeats = { conductor: true, leadAgent: 'codex', leads, catalog, routing: { remote: true } };
  assert.match(render(sshSeats, 'zh', pending), /正在停止并切换到 Codex · GPT-6\.2-Sol/);
  assert.doesNotMatch(render(sshSeats), /切换到|新开会话时生效/);
  assert.match(render(localSeats, 'en', pending), /Stopping and switching to Codex · GPT-6\.2-Sol/);
  assert.doesNotMatch(render(localSeats), /切换到/, 'a manually chosen CLI has no scheduled switch');
  assert.match(render({ conductor: true, leadAgent: 'claude', leads, catalog }), /正在切换到 Opus/, 'the same CLI still shows its own switch');
  assert.doesNotMatch(render({ conductor: false, leadAgent: 'codex', leads, catalog }), /切换到/, 'native mode names no seat');
});

// The switch line straight from the hook: the running values are the session's own report, the target its switch or its saved seat.
function lead(seat, patch = {}, agent = 'claude', entry = undefined) {
  const { useLeadSwitch } = mainModel('zh', entry);
  const running = { id: 't', sessionId: 'pty', agent, cliActive: true, prompts: [], agentUsage: { model: 'claude-opus-5-5' },
    agentSettings: { model: 'opus', effort: 'high', fast: false, ultracode: null }, ...patch };
  return useLeadSwitch(running, { conductor: true, leadAgent: agent, leads: { [agent]: seat }, catalog });
}

test('the lead’s line names an effort or fast change alone, or together with a new model, and says nothing when it runs what was saved', () => {
  assert.equal(lead({ model: 'opus', effort: 'high' }), null);
  assert.equal(lead({ model: 'opus', effort: 'xhigh' }), '正在切换到 Opus · 超高', 'effort alone');
  assert.equal(lead({ model: 'opus', effort: 'high', fast: true }), '正在切换到 Opus · 快速', 'fast alone');
  assert.equal(lead({ model: 'opus', effort: 'high', fast: false }, { agentSettings: { model: 'opus', effort: 'high', fast: 'ultrafast' } }),
    '正在切换到 Opus · 普通', 'turning fast off is named too');
  assert.equal(lead({ model: 'sonnet', effort: 'xhigh', fast: true }), '正在切换到 Sonnet · 超高 · 快速', 'all three at once');
});

test('a switch in flight says it is stopping, switching or waiting for the owner, with the target main names; a failed one keeps the running value apart', () => {
  const seat = { model: 'opus', effort: 'xhigh' }, change = phase => ({ switchState: { changeId: 4, phase, toModel: 'opus', toEffort: 'xhigh' } });
  assert.equal(lead(seat, change('waiting-turn')), '正在停止并切换到 Opus · 超高');
  assert.equal(lead(seat, change('switching')), '正在切换到 Opus · 超高');
  assert.equal(lead(seat, change('awaiting-choice')), '等你确认后切换到 Opus · 超高');
  assert.equal(lead(seat, change('rolling-back')), null);
  const failed = { switchState: { changeId: 4, phase: 'stable', outcome: 'failed', toModel: 'opus', toEffort: 'xhigh' } };
  assert.equal(lead(seat, failed), '没能切换到 Opus · 超高，仍在用 Opus 5.5 · 高', 'never “switching” after it failed');
  assert.equal(lead({ model: 'opus', effort: 'high' }, failed), null, 'a seat set back to what runs has nothing to tell');
  const told = lead({ model: 'opus', effort: 'high' }, { agentSettings: null, switchState: { changeId: 5, phase: 'preparing', toModel: 'opus', toEffort: 'max' } });
  assert.equal(told, '正在切换到 Opus · 最高', 'a setting main names is shown while what runs is unknown');
});

test('an Antigravity lead is read like any other: its reported settings, not its raw reply model, decide whether it switches', () => {
  const agy = (seat, patch) => lead(seat, { agentUsage: { model: 'gemini-3-pro-high' },
    agentSettings: { model: 'gemini-3-pro', effort: 'high', fast: null, ultracode: null }, nativeMode: 'agy-acp', ...patch }, 'agy');
  assert.equal(agy({ model: 'agy:gemini-3-pro', effort: 'high' }), null);
  assert.equal(agy({ model: 'agy:gemini-3-pro', effort: 'low' }), '正在切换到 Gemini 3 Pro · 低');
  assert.equal(agy({ model: 'agy:gemini-3-flash', effort: 'high' }), '正在切换到 Gemini 3 Flash');
  assert.equal(agy({ model: 'agy:gemini-3-pro', effort: 'high' }, { switchState: { changeId: 1, phase: 'waiting-turn', toModel: 'agy:gemini-3-flash' } }),
    '正在停止并切换到 Gemini 3 Flash');
});

test('a switch that is over is never said to be under way: what runs instead is told in the session’s own words, or nothing', () => {
  const seat = { model: 'opus', effort: 'high', fast: true }, over = outcome => ({ switchState: { changeId: 6, phase: 'stable', outcome, toModel: 'opus', toEffort: 'high', toFast: true } });
  const told = model => lead(seat, over('switched'), 'claude', { model: { routingNotice: null, speedNotice: null, ...model } });
  assert.equal(told({ speedNotice: { text: '设置的是 快速模式，实际运行的是 普通模式。' } }), '设置的是 快速模式，实际运行的是 普通模式。');
  assert.equal(told({ routingNotice: { text: '设置的是 a，实际运行的是 b。' } }), '设置的是 a，实际运行的是 b。');
  assert.equal(told({}), null);
  for (const outcome of ['switched', 'restored', 'stopped']) assert.equal(lead(seat, over(outcome)), null, `${outcome}, without a session of its own`);
  assert.equal(lead({ model: 'opus', effort: 'high' }, over('switched'), 'claude', { model: { speedNotice: { text: 'old' } } }), null, 'what runs is what was saved');
});
