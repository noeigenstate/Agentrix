// A project whose lead is two positions, as the owner sees it: the Researcher's conversation, the manager's and the way back,
// the unsent words that move, the letters as lines, the names, and what is seen.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]), none = () => null,
  settle = async () => { for (let round = 0; round < 40; round++) await Promise.resolve(); };
const words = { t: fill, currentLanguage: () => 'zh', subscribeLanguage: () => () => {} };
const icons = new Proxy({}, { get: () => none }), REAL = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/;
const pane = (id, more = {}) => ({ id, title: id, sessionId: null, status: 'stopped', cliActive: false, agent: 'claude', ...more });
const positions = { researcher: 'r', manager: 'm' };
const project = (more = {}) => ({ id: 'p', name: 'P', kind: 'local', unread: 0, positions, terminals: [pane('m'), pane('r')], ...more });

test('each position has its own state, the most pressing first, and unread is the Researcher’s alone', () => {
  const { answerSeen, managerState, positionStates } = require('../src/shared/position-state.ts');
  const states = (researcher, manager, more) => Object.values(positionStates(project({ terminals: [pane('m', manager), pane('r', researcher)], ...more })));
  const works = { cliActive: true, mainTurn: { state: 'working' } }, member = item => ({ agentUsage: { calls: [{ items: [{ seat: 'dev', state: 'running', ...item }] }] } });
  assert.deepEqual(states({}, works, { unread: 1 }), ['unread', 'working']);
  assert.deepEqual(states({ awaitingDecision: { id: 'd' } }, member({ stuck: { since: 1 } }), { unread: 1 }), ['decide', 'stuck']);
  assert.deepEqual(states({ cliActive: true, mainTurn: { state: 'complete' } }, member({ waitingFor: { reason: 'memory' } })), ['done', 'memory']);
  assert.deepEqual(states({ error: 'x' }, { mainTurn: { state: 'interrupted' } }), ['error', 'stopped']);
  const stopped = project({ terminals: [pane('m', { ...member({}), mainTurn: { state: 'interrupted' } }), pane('r')] });
  assert.deepEqual([positionStates(stopped).manager, managerState(stopped), managerState(project({ positions: null }))], ['working', 'stopped', null], 'a member goes on');
  for (const more of [{ positions: null }, { kind: 'ssh' }]) assert.equal(positionStates(project(more)), null);
  assert.deepEqual([answerSeen(project({ unread: 1 }), 'researcher'), answerSeen(project({ unread: 1 }), 'manager'), answerSeen(project(), 'researcher')], [true, false, false]);
});

// What the card's badge, the title bar's line and the manager's line say of one project: the manager's pane, what else it has, and a third terminal.
const working = { cliActive: true, mainTurn: { state: 'working' } }, over = { cliActive: true, mainTurn: { state: 'complete', updatedAt: 5 } };
const runs = item => ({ agentUsage: { calls: [{ items: [{ seat: 'dev', state: 'running', ...item }] }] } });
function told(t, manager, { third, ...more } = {}) {
  const { pressingPosition } = require('../src/features/workspace/position-badge.ts'), { projectLine } = require('../src/features/titlebar/project-line.ts');
  const { projectState } = require('../src/shared/project-state.ts');
  const item = project({ id: 'told', terminals: [pane('m', manager), pane('r', over), ...third ? [pane('x', third)] : []], cliActive: true, codexActivity: 'working', ...more });
  const badge = pressingPosition(item), { html } = grid(t, { focused: false, project: item }), { state, word } = projectLine(item, '');
  return { card: badge?.state ?? projectState(item).kind, kind: [badge?.badge.kind ?? projectState(item).kind, state], word, line: html.match(/<b>工程经理<\/b><span>([^<]*)/)[1],
    title: html.match(/work-line-title"(?: title="([^"]*)")?/)[1] };
}

test('the card, the title bar and the manager’s line say the same of a stopped manager, also while its members end and once its tasks are paused', t => {
  const interrupted = { cliActive: true, mainTurn: { state: 'interrupted', updatedAt: 5 } };
  const part = { runId: 'a', seat: 'dev', title: 'a', state: 'stopped', startedAt: 1, endedAt: 9 }, work = { tasks: [{ no: 1, title: '导出', state: 'paused', parts: [part] }] };
  for (const [manager, more] of [[interrupted], [{ ...interrupted, ...runs({}) }], [over, { work, codexActivity: 'complete' }]]) {
    const { card, kind, word, line } = told(t, manager, more);
    assert.deepEqual([card, ...kind, word, line], ['stopped', 'idle', 'idle', '已停止', '已停止']);
  }
});

test('the card, the title bar and the manager’s line say the same of a manager held for memory, also while main counts the project at work', t => {
  const { card, kind, word, line } = told(t, { ...over, ...runs({ waitingFor: { reason: 'memory' } }) }, { third: { ...working, ownerShell: true } });
  assert.deepEqual([card, ...kind, word, line], ['memory', 'resources', 'resources', '等待系统资源', '等待系统资源']);
});

test('who is stuck, waits or works in a third terminal is told by the card and the title bar; at rest it leaves the word to the two positions', t => {
  const at = third => { const { card, kind, word, line } = told(t, over, { third, codexActivity: 'complete' }); return [card, kind[0] === kind[1], word, line]; };
  assert.deepEqual(at({ ...over, ...runs({ stuck: { since: 1, reason: 'silent', runId: 'a' } }) }), ['stuck', true, '卡住了', '本轮已完成']);
  assert.deepEqual(at({ ...over, ...runs({ awaiting: true }) }), ['awaiting', true, '待批准', '本轮已完成']);
  assert.deepEqual(at({ ...over, ...runs({}) }), ['working', true, '正在处理', '本轮已完成']);
  assert.deepEqual(at(over), ['done', true, '本轮已完成', '本轮已完成']);
  const own = told(t, { ...over, ...runs({ stuck: { since: 1 } }) }, { third: { ...over, ...runs({}) } });
  assert.deepEqual([own.card, own.word, own.line], ['stuck', '卡住了', '卡住了'], 'the more pressing one is told');
});

test('the manager’s line names the task at work, not an older one that was paused or left', t => {
  const part = state => ({ runId: state, seat: 'dev', title: state, state, startedAt: 1, endedAt: null }), busy = { ...over, ...runs({}) };
  for (const state of ['paused', 'working']) {
    const work = { tasks: [{ no: 1, title: '旧任务', state, parts: [part('stopped')] }, { no: 2, title: '新任务', state: 'working', parts: [part('working')] }] };
    const { card, kind, word, line, title } = told(t, busy, { work });
    assert.deepEqual([card, ...kind, word, line, title], ['working', 'working', 'working', '正在处理', '正在处理', '新任务']);
  }
});

test('the Researcher is shown as its pane comes, a third terminal hides neither, and a pick of the owner stays', () => {
  const { openResearcher, pick, pickedOf, positionShown } = require('../src/features/terminal/position-shown.ts'), own = project({ id: 'shown' });
  pick('shown', 'm'); openResearcher(own);
  assert.deepEqual([positionShown(own), pickedOf('shown')], ['researcher', 'r'], 'split: the old conversation was the one in use');
  pick('shown', 'm'); openResearcher(own); pick('shown', 'shell');
  assert.deepEqual([positionShown(own), pickedOf('shown')], ['manager', 'shell']);
  assert.equal(positionShown({ ...own, positions: null }), null);
  const again = { ...own, positions: { researcher: 'r2', manager: 'm' } };
  openResearcher(again);
  assert.equal(positionShown(again), 'researcher', 'split again');
});

function grid(t, props, sessions = new Map(), reads = []) {
  stubGlobals(t, { ResizeObserver: class { observe() {} disconnect() {} } });
  const expanded = [], buttons = [], runtime = require('react/jsx-runtime'), noted = make => (type, props, key) => { if (type === 'button') buttons.push(props); return make(type, props, key); },
    view = name => ({ [name]: props => React.createElement('i', { 'data-view': name, 'data-id': props.terminalId, 'data-paused': `${props.paused}`,
    'data-position': `${props.position}` }) });
  const { ProjectTerminals } = rendererLoader({ 'react/jsx-runtime': { ...runtime, jsx: noted(runtime.jsx), jsxs: noted(runtime.jsxs) }, '@phosphor-icons/react': icons,
    './i18n': words, './position-shown.ts': require('../src/features/terminal/position-shown.ts'), './LeadStart': view('LeadStart'), './TerminalPane': { TerminalPane: none },
    './NativeSessionView': view('NativeSessionView'), './NativePathNote': { NativePathNote: none }, './NativeToast': {}, './useProjectReorder': { TERMINAL_SPLITS: {}, useReorder: () => ({}) },
    './draft-handoff.ts': { useHandoff: () => ({}), handsDrafts: () => none }, './native-store.ts': { useNativeValue: select => { reads.push(select); return select(sessions); },
      nativeShown: none, ensureNativeSession() {} } }, REAL)('src/features/terminal/ProjectTerminals.tsx');
  const html = renderToStaticMarkup(React.createElement(ProjectTerminals, { project: project(), focused: false, fontSize: 14, activeId: null, setActiveId() {},
    onExpand: () => expanded.push(1), onAction: none, onError() {}, onOpenLink() {}, ...props }));
  return { html, expanded, buttons };
}
test('both conversations stand in the card: a small one shows the Researcher’s under one line on the manager, an open one leads back from the manager’s', t => {
  const { pick, pickedOf } = require('../src/features/terminal/position-shown.ts');
  const slots = html => [...html.matchAll(/data-terminal-slot="(\w)"( style="display:none")?/g)].map(found => [found[1], !found[2]]);
  const part = state => ({ state }), work = { tasks: [{ no: 4, title: '导出', state: 'working', parts: [part('done'), part('failed'), part('working')] }] };
  const draw = (id, focused, more) => { pick(id, 'r'); pick(id, 'm'); return grid(t, { focused, project: project({ id, ...more }) }); };
  const small = draw('small', false, { work }), open = draw('open', true, { unread: 1 }), first = grid(t, { focused: true, project: project({ id: 'first' }) });
  assert.deepEqual([small.html, open.html, first.html].map(slots), [[['m', false], ['r', true]], [['m', true], ['r', false]], [['m', false], ['r', true]]]);
  assert.match(small.html, /<p class="work-line">.*工程经理.*待命.*导出.*1 \/ 3 部分已交回/); assert.deepEqual([small.buttons, small.expanded], [[], []]);
  assert.match(grid(t, { focused: false, project: project({ id: 'none' }) }).html, /work-line-title" title="还没有任务"/);
  assert.match(open.html, /has-positions.*回到研究员.*is-unread">有新回复<.*<h2>工程经理<small>待命 · 只能看/); open.buttons[0].onClick(); assert.equal(pickedOf('open'), 'r');
  assert.doesNotMatch(first.html, /has-positions|work-back|work-line/);
  assert.deepEqual([...first.html.matchAll(/data-id="(\w)"[^>]*data-position="(\w+)"/g)].map(found => found.slice(1)), [['m', 'manager'], ['r', 'researcher']]);
  const plain = grid(t, { focused: true, project: project({ id: 'one', positions: null }) }).html;
  assert.doesNotMatch(plain, /work-|has-positions/); assert.match(plain, /has-splits/); assert.match(plain, /aria-label="P m"/);
  assert.match(grid(t, { focused: true, project: project({ id: 'third', terminals: [pane('shell'), pane('m'), pane('r')] }) }).html, /has-splits[\s\S]*slot="m"[\s\S]*slot="r"[\s\S]*slot="shell"/);
});

test('the manager’s line, its heading and the way back say what is waited for as the badge does, read anew only as that word changes', t => {
  const { pick } = require('../src/features/terminal/position-shown.ts'), { pressingPosition } = require('../src/features/workspace/position-badge.ts');
  const { askingPanes, WAIT_WORDS } = require('../src/shared/wait-words.ts'), held = { cliActive: true, needsInput: '' };
  const entry = (...kinds) => ({ model: { requests: kinds.map(kind => ({ kind })) } }), message = { cliActive: true, awaitingDecision: { id: 'native:s:m1', at: 1, excerpt: '' } };
  const draw = (focused, manager, researcher, sessions, { reads, ...more } = {}) => {
    const item = project({ id: 'words', terminals: [pane('m', manager), pane('r', researcher)], ...more });
    pick('words', 'r'); pick('words', 'm');
    const { html } = grid(t, { focused, project: item }, sessions, reads), badge = pressingPosition(item, askingPanes(item.terminals, sessions)).badge.asks;
    return [...['<b>工程经理<\/b><span>([^<]*)', 'soft-tag is-decide">([^<]*)', '<small>([^<]*) · 只能看'].flatMap(part => html.match(new RegExp(part))?.[1] ?? []), WAIT_WORDS[badge]];
  };
  const asks = new Map([['m', entry('question')]]), allows = new Map([['m', entry('command')]]), work = { tasks: [{ no: 1, title: 'a', state: 'question', parts: [], asks: 'native:s:m1#0' }] };
  assert.deepEqual([draw(false, held, {}, asks), draw(false, held, {}, allows)], [['待回答', '待回答'], ['待批准', '待批准']]);
  assert.deepEqual([draw(false, message, {}, new Map()), draw(false, message, {}, new Map(), { work })], [['待回答', '待回答'], ['待决定', '待决定']]);
  assert.deepEqual(draw(true, held, held, new Map([['r', entry('question')], ['m', entry('command')]])), ['待回答', '待批准', '待回答'], 'each position its own word');
  const reads = []; draw(false, held, {}, allows, { reads });
  const values = (...kinds) => reads.map(read => read(new Map([['m', entry(...kinds)], ['other', entry('question')]])));
  assert.deepEqual(values('command'), values('question', 'plan'), 'news that leaves the word');
  assert.deepEqual(values('question').filter((value, at) => value !== values('command')[at]), ['待回答'], 'one value, the word, tells of a change');
});

test('what was not sent goes to the Researcher as the lead is split, also what comes back later, and to the one conversation as the two are joined', t => {
  stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: {} }) });
  const drafts = rendererLoader({}, REAL)('src/features/native-session/draft-handoff.ts'), quote = { who: '总指挥', excerpt: 'plan' }, text = id => [drafts.draftsOf(id).box.text,
    ...drafts.draftsOf(id).unsent.map(item => item.text)];
  drafts.writeBox('m', { text: 'half', images: ['data:image/png;base64,AA'], quote, targets: [{ seat: 'dev', name: '开发' }] });
  drafts.setAside('m', [{ ...drafts.blankDraft(), text: 'refused', why: { dev: 'no' } }, { ...drafts.blankDraft(), text: 'maybe', doubt: { '': 'cut' } }]);
  const stop = drafts.handsDrafts('m', 'r'), { box, unsent } = drafts.draftsOf('r');
  assert.deepEqual([box.text, box.images.length, box.quote, box.targets], ['half', 1, quote, []]);
  assert.deepEqual([unsent.map(item => item.why), drafts.mayHaveArrived(unsent[1])], [[undefined, undefined], true]);
  assert.deepEqual(text('m'), ['']);
  drafts.setAside('m', [{ ...drafts.blankDraft(), text: 'late' }]);
  assert.deepEqual([text('m'), text('r')], [[''], ['half', 'refused', 'maybe', 'late']]);
  stop(); drafts.writeBox('m', { text: 'typed after' }); drafts.handDrafts('r', 'm');
  assert.deepEqual([text('r'), text('m')], [[''], ['typed after', 'half', 'refused', 'maybe', 'late']], 'a box that holds words keeps them');
});

for (const [order, refusedFirst] of [['main’s refusal comes before the panes go', true], ['the panes go before main’s refusal', false]]) {
  test(`a message still queued for the Researcher is with the one lead once after a join: ${order}`, t => {
    const kept = new Map(), nativeSession = { typedDrafts: () => new Promise(() => {}), keepTyped: (id, typed) => { kept.set(id, typed); } };
    stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: { nativeSession } }) });
    const receipts = {}, load = rendererLoader({ react: { ...React, useCallback: run => run, useEffect() {}, useRef: current => ({ current }), useState: value => [value, none] },
      './native-store.ts': { resolveSwitch: () => null, useNativeEntry: () => ({ model: { receipts } }), takeHandoff: () => null } }, REAL);
    const drafts = load('src/features/native-session/draft-handoff.ts'), { workspaceShown } = load('src/shared/workspace-gone.ts'), { tellAll } = load('src/features/native-session/draft-keep.ts');
    const send = text => drafts.sendOut('r', 's', { ...drafts.blankDraft(), text }), shown = (...ids) => workspaceShown([{ id: 'p', terminals: ids.map(id => ({ id })) }]);
    shown('m', 'r'); tellAll();
    const read = send('read'), queued = send('queued'), given = send('given, not read'), late = () => { drafts.answerSend(queued, '', 'refused', 'session_closed'); drafts.answerSend(given, '', 'unknown'); };
    Object.assign(receipts, { [read.messageId]: 'consumed', [queued.messageId]: 'queued', [given.messageId]: 'delivered' }); drafts.useHandoff('r', 's', null);
    drafts.hearLead('r', id => id === queued.messageId ? null : 'taken');
    if (refusedFirst) drafts.hearLead('r', id => ({ [queued.messageId]: 'refused', [given.messageId]: 'unknown' })[id] ?? null);
    drafts.handDrafts('r', 'm'); late(); shown('m'); late();
    drafts.writeBox('m', { text: 'typed after' });
    const texts = list => list.map(({ text }) => text).sort();
    assert.deepEqual(texts([drafts.draftsOf('m').box, ...drafts.draftsOf('m').unsent]), ['given, not read', 'queued', 'typed after']);
    assert.deepEqual(texts(kept.get('m').returned ?? []).length + 1, 3, 'the copy for the next start has each once');
  });
}

test('a letter is a quiet line that unfolds to its words, no part of a round’s result, and one without sides is not drawn', t => {
  stubGlobals(t, { document: { documentElement: { dataset: {}, lang: '' }, getElementById: none } });
  const marks = new Proxy({}, { get: (_, name) => () => React.createElement('i', { 'data-icon': name }) });
  const load = rendererLoader({ '@phosphor-icons/react': marks, './i18n': words, './Markdown': { Markdown: none }, './useSeatNames.ts': { useSeatNames: () => new Map(),
    useTeam: () => ({ names: new Map(), conductor: true, lead: null }) } }, REAL);
  const { applyEvents, emptyModel } = load('src/features/native-session/native-model.ts'), { nativeEntries } = load('src/features/native-session/native-entries.ts'),
    { isNotice } = load('src/features/native-session/native-notices.ts');
  const at = { provider: 'claude', transport: 'claude-sdk', projectId: 'p', terminalId: 'r', runtimeSessionId: 's', connectionEpoch: 'e', occurredAtMs: 1 };
  const letter = (no, more) => ({ no, from: 'researcher', to: 'manager', kind: 'task', title: 'Search box', text: 'The owner wants\nit wide', task: null, status: null, at: 1000, ...more });
  const items = [{ content: { letter: letter(3) } }, { letter: letter(4, { from: 'manager', to: 'researcher', kind: 'report', status: 'done', task: 3, title: '',
    text: 'Wide now\nmore' }) }, { letter: letter(5, { from: 'x' }) },
    { letter: letter(6, { from: 'manager', to: 'researcher', kind: 'report', status: 'question', task: 3, text: 'Keep the old one?' }) }];
  const entries = nativeEntries(applyEvents(emptyModel(), items.map((payload, index) => ({ ...at, sequence: index + 1, type: 'item.upsert', itemId: `l${index}`,
    payload: { kind: 'letter', status: 'completed', ...payload } }))).model);
  assert.deepEqual([entries.length, entries.every(isNotice)], [3, true]);
  const { ConversationFeed, ConversationDecorations } = load('src/features/reading/ConversationFeed.tsx');
  const html = renderToStaticMarkup(React.createElement(ConversationDecorations.Provider, { value: {} }, React.createElement(ConversationFeed, { entries, agent: 'claude',
    projectId: 'p', live: false, onError() {} })));
  assert.deepEqual([...html.matchAll(/position-line-what">([^<]*)</g)].map(found => found[1]), ['任务 3 · Search box', '任务 3 · 已完成 · Wide now',
    '任务 3 · 提问 · Keep the old one?'], 'a task by its title, an answer by its words');
  assert.deepEqual([...html.matchAll(/position-line-mark"[^>]*><i data-icon="(\w+)"/g)].map(found => found[1]), ['ClipboardText', 'FileText', 'Question']);
  assert.match(html, /aria-expanded="false"[^>]*><span class="position-line-who">研究员 → 工程经理</); assert.equal(html.match(/is-newest/g).length, 1);
  assert.match(html, /position-line-text" hidden="">The owner wants\nit wide</);
});

test('each conversation is named by its position, and a project with one lead as before', async t => {
  let info = { positions: { researcher: 'research-lead', manager: 'orchestrator' }, conductor: true, lead: 'orchestrator', roles: [{ id: 'orchestrator', name: '总指挥' }, { id: 'dev', name: '开发' }] };
  stubGlobals(t, { window: { agentrix: { routingSeats: async () => info, onRouting: () => () => {} } } });
  const panes = require('../src/shared/position-panes.ts'), named = async (id, terminalId) => {
    const harness = hookHarness('src/shared/useSeatNames.ts');
    t.after(harness.dispose); harness.render('useTeam', id, terminalId); await settle();
    const team = harness.render('useTeam', id, terminalId).result;
    return [team.names.get(team.lead)?.name, team.names.get('orchestrator').name, team.names.get('dev').name];
  };
  panes.notePanes(project());
  assert.deepEqual([await named('p', 'r'), await named('p', 'm')], [['研究员', '工程经理', '开发'], ['工程经理', '工程经理', '开发']]);
  info = { ...info, positions: null }; panes.notePanes(project({ positions: null }));
  assert.deepEqual(await named('one', 'r'), ['总指挥', '总指挥', '开发']);
});

function session(t, position, state, result = null) {
  const asked = [];
  stubGlobals(t, { document: { activeElement: null, documentElement: { dataset: {}, lang: '' }, addEventListener() {} },
    window: Object.assign(new EventTarget(), { agentrix: {} }) }, () => harness.dispose());
  const parts = { turnOpen: () => false, latestResult: () => result, blocks: entries => entries, commandList: none, composerAria: () => ({}), leadMarked: (_, text) => text, missedWords: none,
    withQuote: (_, text) => text,
    splitQuote: rest => ({ quote: null, rest }), isCommandDraft: () => false, opensRound: () => false, useVisibleTail: () => ({ earlier: 0, hasEarlier: false }),
      useCommandPalette: () => ({ dismiss() {}, keys: none }), useComposerHistory: () => ({ forget() {}, keys: none }),
    useMentions: options => { asked.push(options.disabled); return { proving: none, keys: none, readTeam: async () => null }; }, useStickToBottom: () => ({ stuck: true, unseen: 0,
      ready: true, toBottom() {}, holdPosition() {} }) };
  const real = rendererLoader({ '@phosphor-icons/react': icons, './i18n': words, './feed-parts': parts }, REAL), own = name => real(`src/features/native-session/${name}.ts`);
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', { '@phosphor-icons/react': icons, './i18n': words, './feed-parts': parts,
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (_, hints) => hints[0] }, './action-text': { actionText: none },
    './ConversationFeed': { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, latestModel: none, useLeadSpeaker: () => ({ name: '研究员', members: [] }) },
      './mention-tokens': real('src/features/reading/mention-tokens.ts'),
    './voice-input': { dictateInto: () => none, useVoice: none, voiceBoxChanged() {} }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {}, './TaskLine': {},
      './NewConversationAsk': {}, './NativePanel': {},
    './NativeToast': {}, './NativeCutOff': {}, './native-billing-link.ts': {}, './useNativeCommands.ts': { useNativeCommands: () => [] }, './panel-read.ts': { readPanel: none },
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, forget() {}, close() {} }) }, './SwitchNotice': { asksChoice: () => false, asksMode: () => false },
    ...Object.fromEntries(['native-entries', 'native-notices', 'native-composer', 'native-pictures'].map(name => [`./${name}.ts`, own(name)])), './native-words': own('native-words') });
  const { applyEvents, emptyModel } = own('native-model'), at = { provider: 'claude', transport: 'claude-sdk', projectId: 'p', terminalId: position, runtimeSessionId: 's', connectionEpoch: 'e' };
  const entry = { model: applyEvents(emptyModel(), [{ ...at, sequence: 1, type: 'session.state', payload: { state, reason: null } }]).model };
  const nodes = elements(harness.render('NativeSession', { terminalId: position, projectId: 'p', entry, handoff: { locked: false, incoming: null, offer() {}, take: none },
    autoFocus: false, position, onError() {}, onOpenLink() {} }).result);
  return { nodes, asked, box: nodes.find(({ type }) => type === 'textarea'), bar: nodes.find(({ props }) => props.className === 'position-relay') };
}
// The Stop of the bar, drawn on the hooks of its own file, in a pane of this project's manager.
function barStop(t, answer) {
  const stops = [], state = { project: null };
  stubGlobals(t, { window: { agentrix: { stopManager: async (...ids) => { stops.push(ids); return answer(); } } } }, () => harness.dispose());
  const harness = hookHarness('src/shared/position-bar.ts', {}, { useContext: () => state.project });
  const { relayBar } = harness.load('src/shared/position-bar.ts');
  const draw = (project, going = false) => {
    state.project = project;
    const [, bar] = relayBar(fill, going, text => `words: ${text}`).props.children, { type, props } = bar.type(bar.props);
    assert.equal(type.name, 'DrawnStop');
    const nodes = elements(harness.render('DrawnStop', props).result), button = nodes.find(node => node.type === 'button');
    return { button, says: button && [button.props['aria-label'], button.props['aria-busy'], !!button.props.disabled], refused: nodes.find(node => node.props.role === 'alert')?.props.children };
  };
  return { stops, draw };
}
const worksOn = (state, more) => project({ id: 'stops', work: { tasks: [{ no: 1, title: '', state: 'working', parts: [{ runId: 'a', state, startedAt: 1, endedAt: null }] }] }, ...more });
test('the bar’s Stop goes to the whole work, reads 正在停止 until nothing of it runs, and then goes', async t => {
  const { stops, draw } = barStop(t, () => ({ ok: true }));
  assert.deepEqual([draw(worksOn('done')).button, draw(worksOn('done'), true).says], [undefined, ['停止工程经理', false, false]]);
  for (const state of ['waiting', 'working']) assert.deepEqual(draw(worksOn(state)).says, ['停止工程经理', false, false]);
  draw(worksOn('working')).button.props.onClick(); await settle();
  assert.deepEqual([stops, draw(worksOn('working')).says], [[['stops']], ['正在停止', true, false]]);
  assert.equal(draw(worksOn('stopped')).button, undefined);
  assert.deepEqual(draw(worksOn('working')).says, ['停止工程经理', false, false], 'the next work is not being stopped');
});
test('a refused stop is told in words and can be pressed again, also when main could not be asked', async t => {
  for (const answer of [() => ({ ok: false, error: 'busy' }), () => { throw new Error('busy'); }]) {
    const { stops, draw } = barStop(t, answer);
    draw(worksOn('working')).button.props.onClick(); await settle();
    const { says, refused, button } = draw(worksOn('working'));
    assert.deepEqual([says, refused], [['停止工程经理', false, false], 'words: busy']);
    button.props.onClick(); await settle();
    assert.equal(stops.length, 2);
    assert.deepEqual([draw(worksOn('stopped')), draw(worksOn('working'))].map(shown => [!!shown.button, shown.refused]), [[false, 'words: busy'], [true, undefined]],
      'a stop that was not saved is told also when nothing runs, until the next work begins');
  }
});
test('the owner writes to the Researcher, with no @, while the manager’s conversation says so and has its stop', async t => {
  const researcher = session(t, 'researcher', 'idle');
  assert.deepEqual([researcher.box.props.placeholder, researcher.asked.every(Boolean), researcher.bar], ['给研究员发消息 · Enter 发送，Shift+Enter 换行', true, undefined]);
  const manager = session(t, 'manager', 'waiting'), goes = ({ bar }) => bar.props.children[1].props.going;
  assert.equal(manager.box, undefined);
  assert.deepEqual([goes(manager), goes(session(t, 'manager', 'idle'))], [true, false]);
});

test('the manager’s round offers nothing that needs a message box, and its working line names no key', t => {
  stubGlobals(t, { document: { documentElement: { dataset: {}, lang: '' } } });
  const { resultActions } = require('../src/features/reading/result-round.ts'), ids = (kind, writes) => resultActions({ kind, written: ['a'], asks: [], request: 'x' }, { canSend: true, writes }).map(({ id }) => id);
  assert.deepEqual([ids('text', false), ids('failed', false), ids('code', false), ids('text', true)], [['copy'], [], ['open'], ['ask', 'copy']]);
  const { WorkingLine } = rendererLoader({ '@phosphor-icons/react': icons, './i18n': words, './file-popup': {}, './useNow.ts': { useNow: () => Date.now() } }, REAL)('src/features/reading/ResultCard.tsx');
  const line = keys => renderToStaticMarkup(React.createElement(WorkingLine, { agent: 'claude', sessionId: 's', label: 'go', waiting: false, startedAt: Date.now() - 400_000,
    lastActivityAt: Date.now() - 300_000, keys }));
  assert.doesNotMatch(line(false), /Esc/); assert.match(line(false), /已 5 分钟没有动静/); assert.match(line(true), /Esc 中断/);
});
test('main opens the panes of a split, so the page starts none until one has its conversation or its error', async t => {
  const { notePanes, opensInMain } = require('../src/shared/position-panes.ts'), at = more => project({ id: 'opens', ...more }), both = () => [opensInMain('m'), opensInMain('r')];
  notePanes(at()); assert.deepEqual(both(), [false, false], 'split before the page was drawn: the page starts them as any pane');
  notePanes(at({ positions: null })); notePanes(at()); assert.deepEqual(both(), [true, true]);
  notePanes(at({ terminals: [pane('m', { nativeRuntimeSessionId: 's' }), pane('r')] })); assert.deepEqual(both(), [false, true]);
  notePanes(at({ terminals: [pane('m'), pane('r', { error: 'no' })] })); assert.deepEqual(both(), [false, false]);
  const seats = { lead: 'research-lead', leadAgent: 'claude', effective: {} }, waits = start(t, 'researcher', seats, {}, { opening: true });
  await waits.settled();
  assert.equal(waits.calls.some(([name]) => name === 'start'), false);
});
test('a Researcher whose first message fails offers the way back under the reason, and the manager does not', t => {
  const failed = { kind: 'failed', failure: 'x', unanswered: true, request: 'a', asks: [], written: [], checks: [] }, joins = position => session(t, position, 'idle', failed).nodes
    .some(({ props }) => props.children === '合回一个总指挥');
  assert.deepEqual([joins('researcher'), joins('manager')], [true, false]);
  assert.equal(session(t, 'researcher', 'idle').nodes.some(({ props }) => props.children === '合回一个总指挥'), false);
});

function start(t, position, seats, more = {}, props = {}) {
  const calls = [], errors = [], bridge = { start: async (...args) => { calls.push(['start', ...args]); return { ok: true, value: {} }; },
    resume: async (...args) => { calls.push(['resume', ...args]); return { ok: true, value: { runtimeSessionId: 's' } }; } };
  const terminal = pane(`${position}-pane`, more);
  stubGlobals(t, { document: { activeElement: null }, window: Object.assign(new EventTarget(), { agentrix: { nativeSession: bridge, onRouting: () => () => {}, routingSeats: async (_,
    id) => { calls.push(['seats', id]); return seats; },
    leadPositions: { join: async () => ({ ok: false, reason: 'busy' }) }, getState: async () => ({ ok: true, value: { projects: [{ id: 'p', terminals: [terminal] }] } }) } }) },
      () => harness.dispose());
  const harness = hookHarness('src/features/terminal/LeadStart.tsx', { '@phosphor-icons/react': icons, './i18n': words, './cli-names': { cliNames: () => 'Claude Code' },
    './native-bridge.ts': { nativeBridge: () => bridge }, './native-store.ts': { refreshNativeSession: async () => true },
    './RoomHistory': { RoomHistory: none }, './feed-parts': { TimelineStep: none, UserMessage: none }, './UserAvatar': {}, './voice-input': { dictateInto: () => none }, './VoiceButton': {},
    './useFittingHint': { fullHintProps: () => ({}), useFittingHint: (_, hints) => hints[0] } });
  const draw = () => elements(harness.render('LeadStart', { terminalId: terminal.id, projectId: 'p', agents: { claude: { installed: true } }, armed: true, position, ...props, onNewTerminal() {},
    onError: error => errors.push(error),
    onAction: async promise => (await promise).value }).result);
  return { calls, errors, draw, settled: async () => { draw(); for (let step = 0; step < 4; step++) { await settle(); draw(); } return draw(); } };
}
test('a position starts a conversation of its own, continues only its saved one, and a Researcher that cannot start offers the way back', async t => {
  const seats = { lead: 'research-lead', leadAgent: 'claude', effective: {} }, fresh = start(t, 'researcher', seats), nodes = await fresh.settled();
  assert.deepEqual(fresh.calls, [['seats', 'researcher-pane'], ['start', 'researcher-pane', { agent: 'claude' }]]);
  assert.equal(nodes.find(({ type }) => type === 'textarea').props.placeholder, '给研究员发消息 · Enter 发送，Shift+Enter 换行');
  const manager = start(t, 'manager', seats, { savedConversation: true }), shown = await manager.settled();
  assert.deepEqual(manager.calls, [['seats', null], ['resume', 'manager-pane', { agent: 'claude' }]]);
  assert.deepEqual([shown.some(({ type }) => type === 'textarea'), shown.some(({ props }) => props.className === 'position-relay')], [false, true]);
  const stuck = start(t, 'researcher', null), told = await stuck.settled(), join = told.find(({ key }) => key?.includes('join'));
  assert.ok(told.some(({ props }) => props.children === '读不到模型路由里的研究员，暂时无法启动。'));
  join.props.onClick(); await settle();
  assert.deepEqual(stuck.errors, ['busy']);
});
test('the position not shown hears of no words until its conversation shows, and then once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const slot = Object.assign(new EventTarget(), { style: { display: '' } }), split = { style: { display: 'none' } }, watched = [], base = { provider: 'claude', transport: 'claude-sdk',
    projectId: 'p', terminalId: 'm', runtimeSessionId: 's', connectionEpoch: 'e' };
  let emit, styled, told = 0, sequence = 1;
  const event = (type, payload, itemId = null) => ({ ...base, sequence: sequence++, type, payload, itemId, turnId: 't', receivedAtMs: 1, occurredAtMs: 1 }),
    running = event('session.state', { state: 'running', reason: null });
  stubGlobals(t, { document: Object.assign(new EventTarget(), { hidden: false, visibilityState: 'visible', documentElement: { hasAttribute: () => false } }),
    requestAnimationFrame: run => { run(0); return 1; }, cancelAnimationFrame() {},
    MutationObserver: class { constructor(run) { styled = run; } observe(node) { watched.push(node); } disconnect() {} },
    window: { agentrix: { nativeSession: { onEvent: listener => { emit = listener; return () => {}; }, snapshot: async () => ({ ok: true, value: { runtimeSessionId: 's',
      lastSequence: 1, events: [running] } }) } } } }, () => store.disposeNativeStore());
  const store = rendererLoader({ react: { useSyncExternalStore: (subscribe, read) => { subscribe(() => { told++; }); return read(); } } },
    /native-(model|bridge)\.ts$/)('src/features/native-session/native-store.ts');
  store.ensureNativeSession('m'); await settle(); store.useNativeEntry('m', true);
  store.placeSession('m', { closest: name => ({ '.project-slot': slot, '.terminal-slot': split })[name] ?? null });
  assert.deepEqual(watched, [slot, split]);
  emit(event('turn.started', {})); emit(event('item.delta', { channel: 'text', text: 'a' }, 'a')); t.mock.timers.tick(2000); await settle(); told = 0;
  for (let piece = 0; piece < 50; piece++) { emit(event('item.delta', { channel: 'text', text: 'x' }, 'a')); t.mock.timers.tick(20); await settle(); }
  assert.equal(told, 0);
  split.style.display = ''; styled([{ target: split, attributeName: 'style', oldValue: 'display: none;' }]);
  assert.equal(told, 1);
});
