// The one line of a project whose work stopped with Kapelo, and its button: what it says, what a press does, and where it stands on a small card.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { settingsView } = require('./helpers/settings-view.cjs');

const none = () => null, words = { t: text => text, currentLanguage: () => 'zh', subscribeLanguage: () => () => {} }, icons = new Proxy({}, { get: () => none });
const settle = async () => { for (let turn = 0; turn < 9; turn++) await null; };
const held = (id, reason = 'quit', at = 5) => ({ id, name: 'P', kind: 'local', unread: 0, terminals: [], heldWork: { at, reason } });

// The line as it is drawn now, in one place or another: what it says, its button and what is said beside it.
function line(t, goOn = none) {
  const asked = [];
  stubGlobals(t, { window: { agentrix: { goOn: id => { asked.push(id); return goOn(id); } } } });
  const view = hookHarness('src/features/manager-work/HeldWork.tsx', { './i18n': words });
  t.after(() => view.dispose());
  const draw = project => {
    const shown = view.render('HeldWork', { project }).result, all = elements(shown && shown.type(shown.props)), button = all.find(({ type }) => type === 'button');
    return { button, said: all.find(({ props }) => props.id && props.id === button?.props['aria-describedby'])?.props.children,
      error: all.find(({ props }) => props.role === 'alert')?.props.children };
  };
  return { asked, draw };
}

test('the line says why the work stands still, its button is described by it, and with nothing held there is none', t => {
  const { draw } = line(t);
  assert.deepEqual(['quit', 'late'].map(reason => draw(held('said', reason)).said), ['上次退出时停在这里', '这次没能自动接着做']);
  assert.equal(draw(held('said')).button.props.children, '接着做');
  for (const heldWork of [null, undefined]) assert.equal(draw({ ...held('said'), heldWork }).button, undefined);
});

test('a press asks main once however often it is pressed, in any place of the line, and takes the line away only with main’s word', async t => {
  let answer;
  const { asked, draw } = line(t, () => new Promise(resolve => { answer = resolve; })), project = held('once');
  draw(project).button.props.onClick(); draw(project).button.props.onClick();
  assert.deepEqual([asked, draw(project).button.props['aria-disabled']], [['once'], true]);
  assert.equal(draw(held('other')).button.props['aria-disabled'], false, 'another project is free');
  answer({ ok: true }); await settle();
  assert.deepEqual([draw(project).button.props['aria-disabled'], draw(project).error], [false, undefined]);
  assert.equal(draw({ ...project, heldWork: null }).button, undefined);
});

test('a refusal and a failed call are said beside the button, the next press clears them, and a later stop does not show them', async t => {
  const answers = [async () => ({ ok: false, error: '没有启动' }), async () => { throw new Error('gone'); }, () => new Promise(() => {})];
  const { draw } = line(t, () => answers.shift()()), project = held('fails'), press = async () => { draw(project).button.props.onClick(); await settle(); return draw(project).error; };
  assert.equal(await press(), '没有启动');
  assert.equal(draw(held('fails', 'late', 9)).error, undefined);
  assert.equal(draw(project).button.props['aria-disabled'], false);
  assert.equal(await press(), 'gone');
  assert.equal(await press(), undefined);
});

test('a small card has the line over its conversation, under the manager’s, and a press expands nothing; an open project has it in the left column', async t => {
  const asked = [], expanded = [], buttons = [], runtime = require('react/jsx-runtime'), noted = make => (type, props, key) => { if (type === 'button') buttons.push(props); return make(type, props, key); };
  stubGlobals(t, { ResizeObserver: class { observe() {} disconnect() {} }, window: { agentrix: { goOn: async id => { asked.push(id); return { ok: true }; } } } });
  const { ProjectTerminals } = rendererLoader({ 'react/jsx-runtime': { ...runtime, jsx: noted(runtime.jsx), jsxs: noted(runtime.jsxs) }, '@phosphor-icons/react': icons, './i18n': words,
    './LeadStart': { LeadStart: none }, './TerminalPane': {}, './NativeSessionView': {}, './NativePathNote': { NativePathNote: none }, './NativeToast': {},
    './useProjectReorder': { TERMINAL_SPLITS: {}, useReorder: () => ({}) }, './draft-handoff.ts': { useHandoff: () => ({}), handsDrafts: () => none },
    './native-store.ts': { useNativeValue: select => select(new Map()), nativeShown: none, ensureNativeSession() {} } }, /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/)('src/features/terminal/ProjectTerminals.tsx');
  const pane = id => ({ id, title: id, sessionId: null, status: 'stopped', cliActive: false, agent: 'claude' });
  const draw = (focused, more) => renderToStaticMarkup(React.createElement(ProjectTerminals, { project: { ...held('card'), terminals: [pane('a'), pane('b')], ...more }, focused, fontSize: 14, activeId: null,
    setActiveId() {}, onExpand: () => expanded.push(1), onAction: none, onError() {}, onOpenLink() {} }));
  assert.match(draw(false), /terminal-grid [^"]*has-held[^>]*><div class="held-work is-card".*上次退出时停在这里/);
  buttons.find(({ children }) => children === '接着做').onClick({}); await settle();
  assert.deepEqual([asked, expanded], [['card'], []]);
  assert.match(draw(false, { positions: { researcher: 'a', manager: 'b' } }), /class="work-line".*<\/p><div class="held-work is-card"/);
  assert.doesNotMatch(draw(true) + draw(false, { heldWork: null }), /held/);
});

test('the start view of a card that runs nothing yet, which lies over the whole grid, begins under the line', () => {
  assertRule(readCss('src/features/reading/reading.css'), '.reading-view', { position: 'absolute' });
  assertRule(readCss('src/features/manager-work/manager-work.css'), '.terminal-grid.has-held > .lead-start', { 'grid-area': '2 / 1 / -1 / -1' });
});

test('the setting says what a reopened project does with work a quit cut off', t => {
  const texts = settingsView(t).render({ settings: { restoreSessions: true }, initialSection: 'terminal', updates: null }).map(({ props }) => props.children);
  assert.ok(texts.includes('重新打开上次的项目，助手接着最近的对话；退出时没做完的任务等你点“接着做”'));
});
