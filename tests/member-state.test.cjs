const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { MARK_WORDS, memberMark, offlineWords, stuckWords, timeRuns } = require('../src/shared/member-state.ts');
const en = require('../electron/locales/en.json');

// The views compile with React's own hooks, but every external store they read is noted: one that ticks every second reads the call clock
// (subagent-splits' subscribeClock). The parts these tests do not look at are stand-ins.
const subscribed = [], compiled = new Map();
const hooks = { ...React, useSyncExternalStore: (subscribe, snapshot, server = snapshot) => { subscribed.push(subscribe); return React.useSyncExternalStore(subscribe, snapshot, server); } };
const stubs = { './useRunView.ts': { useRunView: () => ({ view: null }) }, '../room/RoomTalk': { useRunTalk: () => [], RoomTalkMessage: () => null },
  '../reading/feed-parts': { Markdown: () => null }, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) };
const resolveFrom = (from, name) => [name, `${name}.ts`, `${name}.tsx`].map(candidate => path.resolve(path.dirname(from), candidate)).find(file => fs.existsSync(file) && fs.statSync(file).isFile());
function load(filename) {
  if (compiled.has(filename)) return compiled.get(filename).exports;
  const mod = new Module(filename, module), original = mod.require.bind(mod);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename)); compiled.set(filename, mod);
  mod.require = name => name === 'react' ? hooks : stubs[name] ?? (name.endsWith('.css') ? {}
    : name.startsWith('.') && !/\.(?:json|mjs|cjs)$/.test(name) ? load(resolveFrom(filename, name)) : original(name));
  const compilerOptions = { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true };
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions }).outputText, filename);
  return mod.exports;
}
const source = relative => load(path.join(__dirname, '../src', relative));
const ticks = draw => { subscribed.length = 0; draw(); return subscribed.includes(source('features/agents/subagent-splits.ts').subscribeClock); };

const NOW = Date.now(), stuckRun = { since: NOW - 330_000, reason: 'silent', runId: 'r1' };
const item = (id, patch = {}) => ({ id: `dispatch:${id}`, state: 'running', role: '执行', title: `Task ${id}`, startedAt: NOW - 400_000, endedAt: null, viewable: true,
  hidden: false, seat: 'developer', seatSource: 'declared', expected: null, ...patch });
const terminal = items => ({ id: 't1', title: '终端 1', agent: 'claude', cliActive: true, prompts: [],
  agentUsage: { calls: [{ agent: 'Claude Code', provider: 'Anthropic', model: 'claude-sonnet-5-5', effort: 'high', fast: false, preparing: 0, running: 0, reviewing: 0, tasks: [], items }] } });

// The translate function the views pass: fills {names} in the Chinese key, and records every key it was asked for.
const asked = new Set();
const t = (key, values = {}) => { asked.add(key); return key.replace(/\{(\w+)\}/g, (_, name) => String(values[name])); };

test('one mark per member, the most pressing first: waiting for you, stuck or failed, working, offline, online', () => {
  const offline = { state: 'offline', reason: 'not_logged_in' };
  const cases = [
    [{ awaiting: true, stuck: true, working: true, presence: offline }, 'awaiting'],
    [{ stuck: true, working: true, presence: offline }, 'stuck'],
    [{ working: true, presence: offline }, 'working'],
    [{ presence: offline }, 'offline'],
    [{ presence: { state: 'online' } }, 'online'],
    [{}, 'online'],
    [{ presence: null }, 'online'],
  ];
  for (const [facts, mark] of cases) assert.equal(memberMark(facts), mark, JSON.stringify(facts));
  assert.deepEqual(Object.keys(MARK_WORDS).sort(), ['awaiting', 'offline', 'online', 'stuck', 'working']);
});

test('a stuck run reads in one plain sentence for each of its three reasons', () => {
  const now = 2_000_000_000_000;
  assert.equal(stuckWords({ since: now - 12 * 60_000 - 5_000, reason: 'silent', runId: 'r' }, now, t), '已 12 分钟没有动静');
  assert.equal(stuckWords({ since: now - 10_000, reason: 'silent', runId: 'r' }, now, t), '已 1 分钟没有动静', 'never 0 minutes');
  assert.equal(stuckWords({ since: now, reason: 'not_ending', runId: 'r' }, now, t), '任务已经停下，但没能正常结束');
  assert.equal(stuckWords({ since: now, reason: 'start_failed', runId: 'r' }, now, t), '没能启动');
});

test('offline reads 离线 · why for every reason main sends, with the allowance’s return time; an unknown reason is plain 离线', () => {
  const reasons = ['no_model', 'not_installed', 'cli_too_old', 'not_logged_in', 'model_unavailable', 'quota_exhausted', 'launch_cooldown', 'no_lead', 'ssh'];
  const words = reasons.map(reason => offlineWords({ state: 'offline', reason }, t));
  for (const word of words) assert.match(word, /^离线 · \S/, word);
  assert.equal(new Set(words).size, reasons.length, 'each reason has its own sentence');
  const back = new Date(2026, 11, 3, 18, 5).getTime();
  assert.equal(offlineWords({ state: 'offline', reason: 'quota_exhausted', resetsAt: back }, t), '离线 · 额度用完了，18:05 恢复');
  assert.equal(offlineWords({ state: 'offline', reason: 'from-a-newer-main' }, t), '离线');
  assert.equal(offlineWords({ state: 'offline' }, t), '离线');
});

test('a call’s time runs only while it is in progress and neither stuck nor waiting for the owner', () => {
  const runs = [{}, { state: 'starting' }, { stuck: stuckRun }, { awaiting: 'owner' }, { endedAt: NOW }, { state: 'done' }, { state: 'reviewing' }].map(patch => timeRuns(item('a', patch)));
  assert.deepEqual(runs, [true, true, false, false, false, false, false]);
});

test('the member window and the Agent tab’s model list keep no clock for a stuck run or one waiting for the owner, and tick for a running one', () => {
  const { MemberWindow } = source('features/agents/MemberWindow.tsx'), { CallsCard } = source('features/agents/AgentCalls.tsx');
  // No team is read here (effects do not run), so the calls belong to a temporary member.
  const inWindow = items => ticks(() => renderToStaticMarkup(React.createElement(MemberWindow, { project: { id: 'p', name: 'P', terminals: [terminal(items)] },
    lead: terminal(items), request: { projectId: 'p', seat: 'temporary:developer' }, onClose() {}, onMention() {} })));
  const list = items => ticks(() => renderToStaticMarkup(React.createElement(CallsCard, { calls: terminal(items).agentUsage.calls, terminalId: 't1' })));
  const held = [item('w', { awaiting: 'owner', startedAt: NOW - 100_000 }), item('s', { stuck: stuckRun })];
  assert.deepEqual([inWindow(held), list(held)], [false, false], '等你确认 and a stuck run stand still');
  assert.deepEqual([inWindow([...held, item('r')]), list([...held, item('r')])], [true, true], 'a running call beside them keeps its time moving');
});

test('every phrase the marks use has English', () => {
  for (const word of Object.values(MARK_WORDS)) t(word);
  const missing = [...asked].filter(key => typeof en[key] !== 'string');
  assert.deepEqual(missing, []);
});
