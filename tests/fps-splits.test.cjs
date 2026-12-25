// How often a working card's split draws the view under it again: only for the values that view reads, and always for those.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { keepUnchanged } = require('../src/shared/keep-unchanged.ts');

const noop = () => {}, NativeSessionView = () => null, TerminalPane = () => null, LeadStart = () => null, NativePathNote = () => null, NativeToast = () => null;
const change = (phase, patch) => ({ phase, changeId: 1, ...patch });
const usage = (used, awaiting) => ({ context: { used, window: 200_000 }, calls: [{ id: 'c', items: [{ id: 'r', state: 'running', tokens: used, ...awaiting && { awaiting } }] }] });
const native = { id: 't', title: 'T', sessionId: null, status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'working', nativeMode: 'claude-sdk', nativeRuntimeSessionId: 'rs1',
  agentSettings: { model: 'a' }, switchState: change('stable'), awaitingDecision: null, agentUsage: usage(1), prompts: [], error: null };

// Hooks kept per rendered instance, as React keeps them; `news` tells main's next state through the window's own keepUnchanged.
function card(t, first, shown = {}) {
  const instances = new Map(); let current;
  const slot = make => { const index = current.cursor++; return current.slots[index] ??= make(); };
  const same = (a, b) => !!a && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const hooks = { ...React, useState: initial => [slot(() => ({ value: typeof initial === 'function' ? initial() : initial })).value, noop], useRef: initial => slot(() => ({ current: initial })),
    useEffect: () => { current.cursor++; }, useMemo: (make, deps) => { const memo = slot(() => ({})); if (!same(memo.deps, deps)) Object.assign(memo, { value: make(), deps }); return memo.value; } };
  const render = (key, Component, props) => { if (!instances.has(key)) instances.set(key, { slots: [] }); current = instances.get(key); current.cursor = 0; return Component(props); };
  const asked = [], calls = [], store = { native: !first.sessionId && !!first.nativeMode, incoming: null };
  stubGlobals(t, { window: { agentrix: { startTerminal: id => calls.push(id) } } });
  const { ProjectTerminals } = rendererLoader({ react: hooks, '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './i18n': { t: text => text },
    './LeadStart': { LeadStart }, './TerminalPane': { TerminalPane }, './NativePathNote': { NativePathNote }, './NativeToast': { NativeToast }, './NativeSessionView': { NativeSessionView },
    './useProjectReorder': { TERMINAL_SPLITS: {}, useReorder: () => ({}) },
    './draft-handoff.ts': { useHandoff: (...args) => { asked.push(args); return { locked: args[2]?.phase !== 'stable', offer: noop, incoming: store.incoming }; } },
    './native-store.ts': { useNativeValue: select => select(new Map([['t', store]])), nativeShown: entry => entry.native,
      ensureNativeSession: noop } }, /terminal-visibility/)('src/features/terminal/ProjectTerminals.tsx');
  let project = { id: 'p', name: 'P', kind: 'local', terminals: [first] };
  let props = { focused: true, fontSize: 13, activeId: 't', setActiveId: noop, onExpand: noop, onAction: noop, onError: noop, onOpenLink: noop, ...shown };
  const draw = () => {
    const split = elements(render('grid', ProjectTerminals, { project, ...props })).find(node => node.type.name === 'WithHandoff');
    return render('split', split.type, split.props).props.children;
  };
  const part = type => elements(draw()).find(node => node.type === type)?.props;
  const news = (patch, projectPatch = {}, others = project.terminals.slice(1)) => {
    project = keepUnchanged(project, structuredClone({ ...project, ...projectPatch, terminals: [{ ...project.terminals[0], ...patch }, ...others] }));
  };
  return { draw, part, news, asked, calls, store, show: patch => { props = { ...props, ...patch }; } };
}

for (const [name, first] of [['conversation', native], ['terminal', { ...native, sessionId: 's' }], ['lead start', { ...native, nativeMode: null }]]) {
  test(`forty states of a working card with nothing its ${name} shows draw it once`, t => {
    const view = card(t, first), drawn = new Set([view.draw()]);
    for (let step = 1; step <= 10; step++) for (const patch of [{ agentUsage: usage(1 + step) }, { action: { text: `step ${step}` } },
      { lastActivityAt: step }, { mainTurn: { state: 'working', startedAt: step }, prompts: [{ id: `q${step}`, text: 'go' }] }]) { view.news(patch); drawn.add(view.draw()); }
    t.diagnostic(`${name}: 40 states, ${drawn.size - 1} redraws`);
    assert.equal(drawn.size - 1, 0);
  });
}

// One value at a time: what the drawn view holds after main tells of the change.
for (const { name, first = native, patch, project, type = NativeSessionView, read, before, after } of [
  { name: 'the run-mode switch, also while the draft stays locked', first: { ...native, switchState: change('preparing') }, patch: { switchState: change('switching') },
    read: view => view.switchState.phase, before: 'preparing', after: 'switching' },
  { name: 'the run-mode switch in the note over the view', patch: { switchState: change('stable', { failure: 'x' }) }, type: NativePathNote,
    read: note => note.switchState.failure, before: undefined, after: 'x' },
  { name: 'the session the note is for', patch: { nativeRuntimeSessionId: 'rs2' }, type: NativePathNote, read: note => note.sessionId, before: 'rs1', after: 'rs2' },
  { name: 'the message that waits for the owner', patch: { awaitingDecision: { id: 'd' } }, read: view => view.decision?.id, before: undefined, after: 'd' },
  { name: 'a role that waits for the owner', patch: { agentUsage: usage(1, true) }, read: view => view.roleAwaiting, before: false, after: true },
  { name: 'the terminal’s session', first: { ...native, sessionId: 's1' }, patch: { sessionId: 's2' }, type: TerminalPane, read: pane => pane.sessionId, before: 's1', after: 's2' },
  { name: 'a CLI on its way in the terminal', first: { ...native, sessionId: 's1' }, patch: { agentStarting: true }, type: TerminalPane, read: pane => pane.focused, before: true, after: false },
  { name: 'SSH in the terminal', first: { ...native, sessionId: 's1' }, project: { kind: 'ssh' }, type: TerminalPane, read: pane => pane.remote, before: false, after: true },
  { name: 'SSH in the lead start', first: { ...native, nativeMode: null }, project: { kind: 'ssh' }, type: LeadStart, read: start => start.kind, before: 'local', after: 'ssh' },
  { name: 'the reason a start failed', first: { ...native, nativeMode: null }, patch: { error: 'boom' }, type: LeadStart, read: start => start.error, before: null, after: 'boom' },
]) test(`never stale: ${name}`, t => {
  const view = card(t, first);
  assert.equal(read(view.part(type)), before);
  view.news(patch, project);
  assert.equal(read(view.part(type)), after);
});

test('never stale: seat, model and run mode reach the split outside the view, which draws none of them', t => {
  const view = card(t, native), first = view.draw();
  view.news({ agent: 'codex', agentSettings: { model: 'b' }, nativeMode: 'codex-native' });
  assert.equal(view.draw(), first, 'the conversation reads these from its own session');
  view.news({ nativeRuntimeSessionId: 'rs2' });
  assert.notEqual(view.draw(), first, 'the new session of a new mode draws it again');
});

test('never stale: native or terminal view, and the owner’s own terminal with its button', t => {
  const view = card(t, native), shown = () => elements(view.draw()).map(node => node.type).find(type => [NativeSessionView, TerminalPane, LeadStart, 'button'].includes(type));
  assert.equal(shown(), NativeSessionView);
  view.store.native = false; assert.equal(shown(), LeadStart);
  view.news({ ownerShell: true }); assert.equal(shown(), 'button');
  elements(view.draw()).find(node => node.type === 'button').props.onClick();
  assert.deepEqual(view.calls, ['t']);
  view.news({ sessionId: 's' }); assert.equal(shown(), TerminalPane);
});

test('never stale: the role notice as another one comes, and the callbacks and settings the view was handed', t => {
  const view = card(t, native), notice = message => ({ terminalId: 't', message, dismiss: noop });
  assert.equal(view.part(NativeToast), undefined);
  for (const message of ['A', 'B']) { view.show({ roleNotice: notice(message) }); assert.equal(view.part(NativeToast).text, message); }
  const onError = () => {}, opened = [];
  view.show({ onError, onOpenLink: (...args) => opened.push(args) });
  assert.equal(view.part(NativeSessionView).onError, onError);
  view.part(NativeSessionView).onOpenLink('x');
  assert.deepEqual(opened, [['p', 'x']]);
});

for (const [name, patch, type, read, before, after] of [
  ['the expanded card', { focused: false }, NativeSessionView, view => view.autoFocus, true, false],
  ['the split in use', { activeId: 'u' }, NativeSessionView, view => view.autoFocus, true, false],
  ['a resting card', { paused: true }, NativeSessionView, view => view.paused, false, true],
  ['the font size', { fontSize: 14 }, TerminalPane, pane => pane.fontSize, 13, 14],
  ['a hidden card', { visible: false }, LeadStart, start => start.armed, true, false],
]) test(`never stale: ${name}`, t => {
  const view = card(t, { ...native, sessionId: type === TerminalPane ? 's' : null, nativeMode: type === LeadStart ? null : 'claude-sdk' });
  if ('activeId' in patch) view.news({}, {}, [{ ...native, id: 'u', title: 'U', sessionId: 's' }]);
  assert.equal(read(view.part(type)), before);
  view.show(patch);
  assert.equal(read(view.part(type)), after);
});

test('never stale: the draft’s way across a run-mode switch: the handoff hears each phase and session, and the view its lock and main’s copy', t => {
  const view = card(t, native), handoff = () => view.part(NativeSessionView).handoff;
  assert.equal(handoff().locked, false);
  view.news({ switchState: change('switching') });
  assert.equal(handoff().locked, true);
  view.news({ nativeRuntimeSessionId: 'rs2' }); view.store.incoming = { text: 'words' };
  assert.equal(handoff().incoming.text, 'words');
  assert.deepEqual(view.asked.at(-1), ['t', 'rs2', change('switching')]);
  view.news({ switchState: change('stable') }); view.store.incoming = null;
  assert.deepEqual([handoff().locked, handoff().incoming], [false, null]);
});
