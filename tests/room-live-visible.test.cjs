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

// The run drawn: one of its own for each drawing, since the window keeps how a run ended.
let run = 'r', runs = 0;
const speaker = agent => ({ kind: 'agent', role: 'role', seatId: 'qa', seatName: 'qa', agent, model: null, modelVerified: false, runId: run });
const entry = (id, at, who, block, extra) => ({ id: `s:room:${id}`, roomId: 't', segmentId: 's', turnId: null, at, speaker: who, provenance: 'runtime_event', blocks: [block], ...extra });
// The owner's message to a member with main's receipt, for the run it started or reached.
const ownerSaid = (id, status, extra) => entry(id, 0, { kind: 'owner' }, { kind: 'text', text: '看下按钮' },
  { targets: [{ seat: 'qa' }], deliveries: [{ target: { seat: 'qa' }, runId: run, status }], ...extra });
const now = value => ({ then: done => { done(value); return now(value); } });
// The run's record while main has not answered.
const UNREAD = {};
function draw({ agent = 'claude', state = 'failed', summary = '我先跑测试。', needsDecision = 0, calls = null, saved = null, dispatched = true, end = true, asked = null, again = false } = {}) {
  if (!again) run = `r${++runs}`;
  const workspace = { projects: [{ terminals: [{ agentUsage: { calls: calls ? [{ items: [{ id: `dispatch:${run}`, ...calls }] }] : [] } }] }] };
  globalThis.window = { agentrix: { getState: () => now({ ok: true, value: workspace }), onState: () => () => {}, runView: () => saved === UNREAD ? new Promise(() => {}) : now(saved) } };
  const item = live.liveItems([...asked ? [ownerSaid('m', asked)] : [], ...dispatched ? [entry(`dispatch:${run}`, 1, speaker(agent), { kind: 'dispatch', runId: run, seat: 'qa', title: '跑测试', state, readOnly: true, startedAt: 1, endedAt: 9 })] : [],
    ...end ? [entry(`handback:${run}`, 9, speaker(agent), { kind: 'handback', runId: run, summary, changedFiles: 0, checks: { passed: 0, failed: 0 }, needsDecision })] : []]).find(({ kind }) => kind === 'run');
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

test('the owner’s messages to members show on a small card with their state, and a failed run one started; the roles’ other work does not', () => {
  const css = readCss('src/features/room/room-live.css'), at = selector => css.blocks.findIndex(block => block.selector === selector);
  const small = '.project-panel:not(.is-focused) .room-live', hidden = `${small}:not(.is-current, .is-answer)`;
  assertRule(css, `${small}.is-mine`, { display: 'flex' });
  assert.ok(at(`${small}.is-mine`) > at(hidden), 'as specific as the rule that hides, so it stands after it');
  const [message] = live.liveItems([ownerSaid('m', 'waiting')]);
  const html = renderToStaticMarkup(React.createElement(view.RoomLiveItem, { item: message, projectId: 'p', terminalId: 't', onError() {} }));
  assert.match(html, /^<div class="room-live is-say is-mine"/);
  assert.match(html, /看下按钮.*role="status"/s, 'with its delivery state');
  const failed = { dispatched: false, saved: savedRun('error', '我先跑测试。') };
  for (const status of ['started', 'resumed']) assert.match(draw({ ...failed, asked: status }), /^<div class="room-live is-run is-mine"/, status);
  assert.match(draw({ ...failed, asked: 'started', saved: savedRun(null, '我先跑测试。') }), /^<div class="room-live is-run"/, 'one that did not fail');
  assert.match(draw({ ...failed, dispatched: true, asked: 'delivered' }), /^<div class="room-live is-run"/, 'a run of the lead’s the message only reached');
  assert.match(draw(failed), /^<div class="room-live is-run"/, 'a run no message of the owner’s started');
});

test('who refused a message drawn elsewhere shows on a small card with 重新发送, and a message this window still draws has no second copy', () => {
  let push;
  globalThis.window = Object.assign(new EventTarget(), { agentrix: { room: { onEntries: listener => { push = listener; return () => {}; } } } });
  const resend = { recorded: new Map(), send() {} };
  const Inserts = () => view.useRoomInserts('p', 'here', () => {}, resend).map(({ key, node }) => React.createElement(React.Fragment, { key }, node));
  const shown = () => renderToStaticMarkup(React.createElement(Inserts));
  shown();
  push({ projectId: 'p', terminalId: 'here', entries: [ownerSaid('both', 'failed', { withLead: true }), ownerSaid('alone', 'failed')] });
  const html = shown();
  assert.equal(html.match(/<div class="room-live is-say is-mine"/g)?.length, 2, 'the line of the first, the second itself');
  assert.equal(html.match(/重新发送/g)?.length, 2);
  assert.equal(html.match(/看下按钮/g).length, 2, 'each message once');
  assert.equal(live.withoutSent(live.liveItems([ownerSaid('alone', 'failed')]), [{ messageId: 'alone' }]).length, 0, 'the own bubble stands for the room’s copy');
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

test('a run whose end is not read yet says nothing of it; read once, every later view says it from its first drawing', () => {
  const run = { dispatched: false, asked: 'started' }, first = draw({ ...run, saved: UNREAD });
  assert.match(first, /room-who/, 'whose run it is');
  assert.doesNotMatch(first, /我先跑测试。|@总指挥|is-failed|room-failed|is-mine/, 'neither a report nor a failure');
  const failure = { reason: 'error', exitCode: 1, detail: 'credits_required' };
  draw({ ...run, saved: savedRun('error', '我先跑测试。'), calls: { failure } });
  const anew = draw({ ...run, saved: UNREAD, again: true });
  assert.equal(reasonOf(anew), '失败 · 出错退出（代码 1） · 额度已用完');
  assert.match(anew, lastWords);
  assert.match(anew, /^<div class="room-live is-run is-mine"/);
  draw({ ...run, saved: savedRun(null, '我先跑测试。') });
  assert.match(draw({ ...run, saved: UNREAD, again: true }), /【@总指挥】我先跑测试。/);
  assert.match(draw({ ...run, saved: null }), /【@总指挥】我先跑测试。/, 'main knows no such run: what it said is all there is');
  assert.match(draw({ saved: UNREAD }), /is-failed/, 'main’s record of the run says that it failed');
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
  try { assert.equal(failureText(restart), 'Interrupted when Kapelo restarted'); } finally { i18n.applyLanguage('zh'); }
});
