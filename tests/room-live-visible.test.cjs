const { test, before, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

// What a member says shows for what it is: its answer to the owner on a small card too, and a run that failed as a failure with its last words.
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const team = { names: new Map([['lead', { name: '总指挥', custom: false }], ['qa', { name: '测试', custom: false }]]), conductor: true, lead: 'lead' };
// Each effect runs once as its component draws, and the bridge answers at once, so the markup is what the window settles on.
const hooks = { ...React, useEffect(run) { const ran = React.useRef(false); if (!ran.current) { ran.current = true; run(); } } };
const load = rendererLoader({ react: hooks, '@phosphor-icons/react': icons, './useSeatNames.ts': { useTeam: () => team, useSeatNames: () => team.names },
  './Markdown': { Markdown: ({ text, to }) => React.createElement('div', { className: 'md' }, to ? `【@${to}】${text}` : text) } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const live = load('src/features/room/room-live.ts'), view = load('src/features/room/RoomLive.tsx');
before(() => load('src/shared/i18n.ts').applyLanguage('zh'));
afterEach(() => { delete globalThis.window; });

const speaker = agent => ({ kind: 'agent', role: 'role', seatId: 'qa', seatName: 'qa', agent, model: null, modelVerified: false, runId: 'r' });
const entry = (id, at, who, block, extra) => ({ id: `s:room:${id}`, roomId: 't', segmentId: 's', turnId: null, at, speaker: who, provenance: 'runtime_event', blocks: [block], ...extra });
const now = value => ({ then: done => { done(value); return now(value); } });
function draw({ agent = 'claude', state = 'failed', summary = '我先跑测试。', needsDecision = 0, calls = null, saved = null, dispatched = true, end = true } = {}) {
  const workspace = { projects: [{ terminals: [{ agentUsage: { calls: calls ? [{ items: [{ id: 'dispatch:r', ...calls }] }] : [] } }] }] };
  globalThis.window = { agentrix: { getState: () => now({ ok: true, value: workspace }), onState: () => () => {}, runView: () => now(saved) } };
  const [item] = live.liveItems([...dispatched ? [entry('dispatch:r', 1, speaker(agent), { kind: 'dispatch', runId: 'r', seat: 'qa', title: '跑测试', state, readOnly: true, startedAt: 1, endedAt: 9 })] : [],
    ...end ? [entry('handback:r', 9, speaker(agent), { kind: 'handback', runId: 'r', summary, changedFiles: 0, checks: { passed: 0, failed: 0 }, needsDecision })] : []]);
  return renderToStaticMarkup(React.createElement(view.RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} }));
}
const savedRun = (reason, report, extra) => ({ runId: 'r', state: reason ? 'failed' : 'done', failure: reason && { reason, detail: null }, report, ...extra });
const reasonOf = html => html.match(/room-failed.*?<span>(.*?)<\/span>/)?.[1] ?? null;
const lastWords = /<p class="room-last-label">最后说的话<\/p><div[^>]*room-last-words[^>]*><div class="md">我先跑测试。<\/div>/;

test('a role’s answer to the owner’s message shows on a small card; its report to the lead does not', () => {
  const say = extra => { const [item] = live.liveItems([entry('reply:m:r', 3, speaker('claude'), { kind: 'text', text: '好了。' }, extra)]);
    return renderToStaticMarkup(React.createElement(view.RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} })); };
  const answer = say({ replyTo: { entryId: 'm', excerpt: '好了吗？' } });
  assert.match(answer, /^<div class="room-live is-say is-answer"/);
  assert.match(answer, /好了吗？.*好了。/s, 'the expanded form: the question quoted, then the answer');
  assert.match(say(), /^<div class="room-live is-say"/, 'words that answer no message of the owner’s stay hidden there');
  assert.match(draw({ state: 'done' }), /^<div class="room-live is-run"/);
  assertRule(readCss('src/features/room/room-live.css'), '.project-panel:not(.is-focused) .room-live:not(.is-current, .is-answer)', { display: 'none' });
});

test('a failed run says why, and what the role said last is its last words, not a report', () => {
  for (const agent of ['claude', 'codex']) {
    const html = draw({ agent, calls: { failure: { reason: 'error', exitCode: 1, detail: 'credits_required' } }, saved: savedRun('error', '我先跑测试。') });
    assert.match(html, new RegExp(`is-agent is-${agent} is-failed`));
    assert.equal(reasonOf(html), '失败 · 出错退出（代码 1） · 额度已用完');
    assert.match(html, lastWords);
    assert.doesNotMatch(html, /@总指挥|room-report-lead/, 'to nobody, with no opening');
  }
  assertRule(readCss('src/features/room/room-live.css'), '.room-live .reading-step.is-failed .reading-node', { 'box-shadow': 'inset 0 0 0 2px var(--flow-fail)' });
  const later = draw({ saved: savedRun('error', '我先跑测试。') });
  assert.deepEqual([reasonOf(later), lastWords.test(later)], ['失败 · 出错退出', true], 'from the saved record once the call left the workspace');
  assert.match(draw({ dispatched: false, saved: savedRun('error', '我先跑测试。') }), /is-failed/, 'a run the owner started has no dispatch');
  assert.equal(reasonOf(draw({ end: false, saved: savedRun('capacity', null) })), '失败 · 模型满载', 'nothing handed back at all');
});

test('main’s own sentence is said once and never as the role’s words', () => {
  const restart = draw({ summary: '应用重启时中断', calls: { failure: { reason: 'restart-interrupted', exitCode: 1, detail: '应用重启时中断' } }, saved: savedRun('restart-interrupted', null) });
  assert.equal(reasonOf(restart), '失败 · 应用重启时中断');
  assert.equal(restart.split('应用重启时中断').length, 2);
  assert.doesNotMatch(restart, /最后说的话/);
  const start = draw({ summary: '找不到这个角色需要的 CLI，请先安装。', calls: { failure: { reason: 'unconfirmed', exitCode: 1, detail: 'spawn claude ENOENT' } }, saved: savedRun('unconfirmed', '') });
  assert.equal(reasonOf(start), '失败 · 找不到这个角色需要的 CLI，请先安装。', 'the sentence that says what to do');
  const silent = draw({ calls: { failure: { reason: 'no-result', exitCode: 0, detail: '我先跑测试。' } }, saved: savedRun('no-result', '我先跑测试。') });
  assert.equal(silent.split('我先跑测试。').length, 2, 'its last words once');
  const remote = draw({ calls: { failure: { reason: 'error', exitCode: 1 } }, saved: { runId: 'r', missing: 'remote' } });
  assert.match(remote, /我先跑测试。/);
  assert.doesNotMatch(remote, /最后说的话|@总指挥/, 'over SSH nobody can tell whose words they are');
});

test('a handback stays a report: with a step left open it did not fail; one that broke its scope failed and says so above it', () => {
  const open = draw({ saved: savedRun(null, '我先跑测试。', { openStep: true }) });
  assert.doesNotMatch(open, /is-failed|room-failed/);
  assert.match(open, /【@总指挥】我先跑测试。/);
  const scope = draw({ calls: { failure: { reason: 'scope', exitCode: 0 } }, saved: savedRun('scope', '我先跑测试。') });
  assert.equal(reasonOf(scope), '失败 · 改了允许范围外的文件');
  assert.match(scope, /【@总指挥】我先跑测试。/);
  assert.doesNotMatch(draw({ dispatched: false, saved: savedRun(null, '我先跑测试。') }), /is-failed/);
});

test('the member list says a restart once, in either language', () => {
  const { failureText } = load('src/features/agents/AgentCalls.tsx'), i18n = load('src/shared/i18n.ts');
  const restart = { reason: 'restart-interrupted', exitCode: 1, detail: '应用重启时中断' };
  assert.equal(failureText(restart), '应用重启时中断');
  i18n.applyLanguage('en');
  try { assert.equal(failureText(restart), 'Interrupted when Agentrix restarted'); } finally { i18n.applyLanguage('zh'); }
});
