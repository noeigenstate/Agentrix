const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const drafts = require('../src/features/native-session/draft-handoff.ts');

// Earlier conversations on the page: the list, its two entries and the way back, over a faked bridge. No session, provider or window is started.
const noop = () => {}, settle = async () => { for (let round = 0; round < 12; round++) await null; };
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);
const i18n = { t: fill, currentLanguage: () => 'zh' }, icons = new Proxy({}, { get: () => noop });
const plain = rendererLoader({ './i18n': i18n }, /^\.{1,2}\/(?!.*\.(?:json|css|mjs)$)/);
const composer = plain('src/features/native-session/native-composer.ts'), { earlierRefusal } = plain('src/features/native-session/useComposerActions.ts');
const later = () => { let answer; const promise = new Promise(resolve => { answer = resolve; }); return { promise, answer }; };
const page = (ids, nextCursor = null) => ({ ok: true, value: { sessions: ids.map(id => ({ id, title: `对话 ${id}`, at: Date.now() - 3 * 3600_000 })), nextCursor } });

function windowOf(t, bridge) {
  const target = Object.assign(new EventTarget(), { agentrix: { nativeSession: bridge } });
  stubGlobals(t, { window: target });
  return target;
}

// The box's actions of one session on the real drafts; `log` holds what the box, the card and the room were told.
function actionsOf(t, bridge, { sessionId = 's1', terminalId = 't1' } = {}) {
  const log = { cleared: 0, errors: [], refreshed: [], left: 0 };
  windowOf(t, bridge).addEventListener('agentrix:new-conversation', () => { log.left++; });
  const view = hookHarness('src/features/native-session/useComposerActions.ts', { './i18n': i18n, './native-composer.ts': composer, './panel-read.ts': {},
    './native-store.ts': { nativeItem: noop, refreshNativeSession: async id => { log.refreshed.push(id); return true; } } });
  stubGlobals(t, {}, () => view.dispose());
  const now = (session = sessionId) => view.render('useComposerActions', { projectId: 'p', terminalId, sessionId: session, agent: 'claude', clear: () => { log.cleared++; }, restore: noop,
    talked: () => true, onError: message => { log.errors.push(message); } }).result;
  now();
  return { now, log };
}

test('/resume is the list’s for every CLI, and the "/" list offers it once and says where /clear leaves the old conversation', () => {
  for (const agent of ['claude', 'codex', 'agy']) {
    assert.deepEqual(composer.composerAction('/resume', agent), { kind: 'earlier' });
    assert.equal(composer.composerAction('/resume 3', agent), null);
  }
  const line = (name, source = 'builtin') => ({ name, description: name, source }), rows = ['/new', '/clear', '/reset', '/compact', '/resume'].map(name => line(name));
  const list = composer.shownCommands(rows, true);
  assert.deepEqual(list.map(({ name, description }) => [name, description]),
    [['/clear', '开始新的对话，当前对话保留在“以前的对话”里'], ['/compact', '压缩上下文'], ['/resume', '打开以前的对话']]);
  assert.deepEqual(composer.shownCommands(rows, false).map(({ name }) => name), ['/clear', '/compact']);
  assert.deepEqual(composer.shownCommands([], true), []);
});

test('the "/" list offers no other command of a CLI, all that the repository or the owner added, and a hidden one written in full does what it did', () => {
  const line = (name, source = 'builtin') => ({ name, description: name, source });
  const own = [line('/deploy', 'project'), line('/notes', 'skill'), line('/mine', 'user')];
  const claude = [line('/goal'), line('/usage'), line('/context'), own[0], line('/loop'), line('/clear'), own[1], line('/compact'), own[2]];
  assert.deepEqual(composer.shownCommands(claude, true).map(({ name }) => name), ['/clear', '/compact', '/resume', '/deploy', '/notes', '/mine']);
  assert.deepEqual(composer.shownCommands(claude, true).slice(3), own);
  const codex = ['/new', '/init', '/review', '/status', '/permissions'].map(name => line(name));
  assert.deepEqual(composer.shownCommands(codex, true).map(({ name }) => name), ['/clear', '/resume', '/permissions']);
  assert.deepEqual(composer.composerAction('/usage', 'claude'), { kind: 'panel', command: 'usage' });
  assert.deepEqual(['/new', '/reset'].map(words => composer.composerAction(words)), [{ kind: 'new' }, { kind: 'new' }]);
  assert.equal(composer.composerAction('/goal ship it'), null, 'a message, which the CLI takes as its command');
});

test('/resume empties the box and opens the list, the menu opens it only in its own terminal, and a main without it refuses', async t => {
  const { now, log } = actionsOf(t, { openHistory: noop });
  await now().run({ kind: 'earlier' }, '/resume');
  assert.deepEqual([now().earlier, log.cleared], [true, 1]);
  now().closeEarlier();
  const { EARLIER_ASKED, askEarlier } = require('../src/features/native-session/native-bridge.ts');
  window.dispatchEvent(new CustomEvent(EARLIER_ASKED, { detail: { terminalId: 'other' } })); assert.equal(now().earlier, false);
  askEarlier('t1'); assert.equal(now().earlier, true);
  const old = actionsOf(t, {});
  await old.now().run({ kind: 'earlier' }, '/resume');
  assert.deepEqual([old.now().earlier, old.log.cleared, old.log.errors.at(-1)], [false, 0, '当前版本还不支持这个命令']);
});

test('one conversation is opened once however often it is clicked: the drafts stay, and the card asks for the new session once', async t => {
  const calls = [], wait = later(), { now, log } = actionsOf(t, { openHistory: (...args) => { calls.push(args); return wait.promise; } }, { terminalId: 'open' });
  const image = 'data:image/png;base64,AA==', quote = { who: '总指挥', excerpt: 'q' };
  drafts.writeBox('open', { text: '还没发', images: [image], quote });
  drafts.setAside('open', [{ ...drafts.blankDraft(), text: '退回的' }]);
  const { openEarlier } = now();
  void openEarlier('a'); void openEarlier('a'); void now().openEarlier('b');
  assert.deepEqual([calls, now().reopening, now().earlier, log.left], [[['open', 's1', 'a']], true, false, 0]);
  window.dispatchEvent(new CustomEvent('agentrix:earlier-conversations', { detail: { terminalId: 'open' } }));
  assert.equal(now().earlier, false, 'no list while one opens');
  wait.answer({ ok: true, value: { runtimeSessionId: 's2' } }); await settle();
  assert.deepEqual([log.left, log.refreshed], [1, ['open']]);
  const { box, unsent } = drafts.draftsOf('open');
  assert.deepEqual([box.text, box.images, box.quote, unsent.map(draft => draft.text)], ['还没发', [image], quote, ['退回的']]);
});

test('a refusal keeps the conversation, says why in words and can be tried again', async t => {
  const answers = ['history_busy', 'history_gone', 'history_failed'].map(error => ({ ok: false, error }));
  answers.push({ ok: false, code: 'history_busy', error: 'busy' }, { ok: false, code: 'history_failed', error: '服务器没有回应。' });
  const { now, log } = actionsOf(t, { openHistory: async () => answers.shift() }), said = [];
  while (answers.length) { await now().openEarlier('a'); said.push(log.errors.at(-1)); assert.equal(now().reopening, false); }
  assert.deepEqual(said, ['请等当前工作结束后再切换对话。', '这段对话已经找不到了，当前对话已保留。',
    '无法打开这段对话，当前对话已保留。', '请等当前工作结束后再切换对话。', '服务器没有回应。']);
  assert.deepEqual([log.left, log.refreshed], [0, []]);
});

test('after /new the new conversation says for two seconds where the old one stays; the old view does not', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { now } = actionsOf(t, { openHistory: noop, newConversation: async () => ({ ok: true, value: { runtimeSessionId: 's2' } }) }, { terminalId: 'new' });
  await now().run({ kind: 'new' }, '/new');
  assert.equal(now().told, null);
  assert.equal(now('s2').told, '上一段对话保留在“以前的对话”里');
  t.mock.timers.tick(2000);
  assert.equal(now('s2').told, null);
});

// The list alone on a stand-in page: `nodes` are its focusable rows and buttons, by what a key asks for.
function listOf(t, history) {
  const listeners = new Map(), opened = [], closed = [], body = {};
  const bridge = { history }, target = windowOf(t, bridge);
  target.addEventListener = (name, listener) => listeners.set(name, listener); target.removeEventListener = noop;
  const document = { body, documentElement: {}, activeElement: body };
  stubGlobals(t, { document, ResizeObserver: class { observe() {} disconnect() {} } });
  const node = { focus() { document.activeElement = this; } }, rows = [];
  const view = hookHarness('src/features/native-session/EarlierConversations.tsx', { './i18n': i18n, '@phosphor-icons/react': icons, './time': plain('src/shared/time.ts'),
    './useComposerActions.ts': { earlierRefusal }, './panel-keys.ts': { showPanel: () => noop, escapeFrom: () => 'view' } });
  const render = () => {
    const tree = elements(view.render('EarlierConversations', { agent: 'codex', terminalId: 't', sessionId: 's', onOpen: id => opened.push(id), onClose: back => closed.push(back) }).result);
    const buttons = tree.filter(item => item.props.className === 'earlier-row');
    while (rows.length < buttons.length) rows.push({ ...node });
    return { tree, buttons, more: tree.find(item => /earlier-more/.test(item.props.className)), has: role => tree.filter(item => item.props.role === role).map(item => item.props.children) };
  };
  // The dialog's ref is there before its effects run, as on a page.
  const dialog = { ...node, contains: item => item === dialog || rows.includes(item), getClientRects: () => [1], querySelectorAll: () => rows };
  render().tree.find(item => item.type === 'dialog').props.ref.current = dialog;
  const key = (name, init = {}) => {
    let stopped = false;
    listeners.get('keydown')({ key: name, target: dialog, preventDefault: () => { stopped = true; }, stopPropagation: noop, ...init });
    return stopped;
  };
  return { render, opened, closed, key, rows, document, dispose: () => view.dispose() };
}

test('the list reads a page at a time: loading, the rows with title and time, more without repeats, and one click opens', async t => {
  const calls = [], list = listOf(t, async (...args) => { calls.push(args); return args[2].cursor ? page(['b', 'c']) : page(['a', 'b'], 'next'); });
  assert.equal(list.render().tree.some(item => item.props.className === 'native-panel-skeleton'), true);
  await settle();
  let { buttons, more } = list.render();
  assert.deepEqual(elements(buttons[0].props.children).map(item => item.props.children), ['对话 a', '3 小时前']);
  more.props.onClick(); list.render(); list.render().more.props.onClick(); await settle();
  ({ buttons, more } = list.render());
  assert.deepEqual([buttons.length, more], [3, undefined]);
  assert.deepEqual(calls, [['t', 'codex', { runtimeSessionId: 's' }], ['t', 'codex', { runtimeSessionId: 's', cursor: 'next' }]]);
  buttons[2].props.onClick(); assert.deepEqual(list.opened, ['c']);
  list.dispose();
});

test('an empty list says so; a failed read says why and is tried again; an answer after the list closed is dropped; no title and no time are told plainly', async t => {
  const empty = listOf(t, async () => page([])); await settle();
  assert.ok(empty.render().has('status').includes('还没有以前的对话')); empty.dispose();
  const answers = [{ ok: false, error: 'history_failed' }, { ok: true, value: { sessions: [{ id: 'x', title: null, at: null }], nextCursor: null } }];
  const failed = listOf(t, async () => answers.shift()); await settle();
  const { more, tree } = failed.render();
  assert.deepEqual([more.props.children, tree.some(item => item.props.children === '没能读取以前的对话。')], ['重试', true]);
  more.props.onClick(); await settle();
  assert.deepEqual(elements(failed.render().buttons[0].props.children).map(item => item.props.children), ['未命名对话']); failed.dispose();
  const wait = later(), closed = listOf(t, () => wait.promise); await settle();
  closed.dispose(); wait.answer(page(['late'])); await settle();
  assert.equal(closed.render().buttons.length, 0);
});

test('↑↓ Home End walk the rows, an Enter still held opens nothing, and Esc closes the list back to the box', async t => {
  const list = listOf(t, async () => page(['a', 'b', 'c'])); await settle(); list.render();
  const at = () => list.rows.indexOf(list.document.activeElement), walked = ['ArrowDown', 'ArrowDown', 'End', 'ArrowDown', 'ArrowUp', 'Home'].map(name => { list.key(name); return at(); });
  assert.deepEqual(walked, [0, 1, 2, 0, 2, 0]);
  assert.deepEqual([list.key('Enter', { repeat: true }), list.key('Enter')], [true, false]);
  list.key('Escape'); assert.deepEqual(list.closed, [true]); list.dispose();
});

test('the card’s ··· menu has the entry only for a lead that shows a session main can go back from, and it expands nothing', t => {
  const asked = [], bridge = { openHistory: noop }, target = windowOf(t, bridge);
  stubGlobals(t, { document: { addEventListener: noop, removeEventListener: noop } });
  target.addEventListener('agentrix:earlier-conversations', event => asked.push(event.detail.terminalId));
  const rowOf = all => {
    const view = hookHarness('src/features/workspace/ProjectPanel.tsx', { '@phosphor-icons/react': icons, './i18n': i18n,
      './native-store.ts': { useNativeValue: select => select(all), nativeShown: entry => entry.shown, nativeTells: () => false },
      './ProjectTerminals': { ProjectTerminals: noop }, './active-terminal': { useActiveTerminal: () => 'shell' }, './ActivityPane': {}, './SubagentChip': { SubagentChip: noop },
      './voice-input': { useVoice: () => ({}) },
      './time': {}, './shortcuts': { shortcut: noop }, './ProjectImageDialog': {}, './IconButton': { IconButton: noop }, './card-tab.ts': { skipUnseenInCard: () => noop } });
    stubGlobals(t, {}, () => view.dispose());
    const project = { id: 'b', name: 'B', path: '/b', kind: 'local', status: 'shell', lastCompletedAt: null,
      terminals: [{ id: 'shell', sessionId: 'x', ownerShell: true, status: 'shell' }, { id: 'lead', sessionId: null, status: 'shell' }] };
    const render = () => elements(view.render('ProjectPanel', {
      project, index: 0, hidden: false, focused: false, activityOpen: true, onFocus: () => assert.fail('it expands nothing'), onAction: noop }).result);
    render().find(item => item.props.label === 'B 的更多操作').props.onClick();
    return render().find(item => item.props.role === 'menuitem' && [item.props.children].flat().includes('以前的对话'));
  };
  const shown = new Map([['lead', { shown: true }]]);
  rowOf(shown).props.onClick(); assert.deepEqual(asked, ['lead']);
  assert.equal(rowOf(new Map()), undefined);
  delete bridge.openHistory; assert.equal(rowOf(shown), undefined);
});
