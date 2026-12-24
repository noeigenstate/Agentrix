const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {};
const settle = async () => { for (let turn = 0; turn < 24; turn++) await null; };

for (const { name, before, after, expands } of [
  { name: 'a small card expands for the terminal added from it', before: {}, after: {}, expands: 1 },
  { name: 'an expanded project the owner left meanwhile stays left', before: { focused: true }, after: { focused: false }, expands: 0 },
  { name: 'a small card stays small when the owner opened another project meanwhile', before: {}, after: { paused: true }, expands: 0 },
]) test(`a new terminal that is slow to start: ${name}`, async t => {
  const added = Promise.withResolvers(), picked = [], LeadStart = noop; let expanded = 0;
  stubGlobals(t, { window: { agentrix: { addTerminal: () => added.promise } }, ResizeObserver: class { observe() {} disconnect() {} } }, () => h.dispose());
  const h = hookHarness('src/features/terminal/ProjectTerminals.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './LeadStart': { LeadStart }, './TerminalPane': {},
    './NativePathNote': {}, './NativeToast': {}, './NativeSessionView': {}, './useProjectReorder': { useReorder: () => ({}) }, './i18n': { t: text => text },
    './draft-handoff.ts': { useHandoff: () => ({}) }, './native-store.ts': { useNativeValue: () => '', nativeShown: () => false, ensureNativeSession: noop } });
  const project = { id: 'p', kind: 'ssh', name: 'P', terminals: [{ id: 'a', sessionId: null, status: 'stopped', title: 'A' }] };
  const draw = props => h.render('ProjectTerminals', { project, focused: false, activeId: null, setActiveId: id => picked.push(id), onExpand: () => { expanded++; },
    onAction: async promise => (await promise).value, onError: noop, onOpenLink: noop, ...props }).result;
  const tree = elements(draw(before)), split = tree.find(node => node.type.name === 'WithHandoff');
  const start = split ? elements(split.props.children({})).find(node => node.type === LeadStart) : tree.find(node => node.type === LeadStart);
  start.props.onNewTerminal(); draw(after);
  added.resolve({ ok: true, value: 'new' }); await settle();
  assert.deepEqual([picked, expanded], [['new'], expands]);
});
