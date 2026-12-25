// Back from an opened project, the other cards of the overview show what they held at once: the browser plays the entrance of what stands in a card again each
// time the card is taken off the page and put back, so the mark of a card not started came some 300 ms after its card.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const noop = () => {};

// A project's card over fakes. `marks`: the marks that stand in it; show(hidden) draws it, hidden while another project is open or a search leaves it out.
function card(t, marks) {
  stubGlobals(t, { window: { agentrix: {} }, document: { addEventListener: noop, removeEventListener: noop } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './native-store.ts': { useNativeValue: select => select(new Map()) }, './ProjectTerminals': { ProjectTerminals: noop },
    './active-terminal': { useActiveTerminal: noop }, './ActivityPane': {}, './SubagentChip': {}, './voice-input': { useVoice: () => ({}) }, './card-tab.ts': { skipUnseenInCard: () => noop },
    './i18n': { t: text => text }, './time': {}, './shortcuts': { shortcut: noop }, './ProjectImageDialog': {}, './IconButton': { IconButton: noop },
  });
  t.after(() => view.dispose());
  const project = { id: 'p', name: 'P', path: '/p', kind: 'local', status: 'shell', terminals: [{ id: 't', status: 'shell' }], lastCompletedAt: null };
  const panel = { querySelectorAll: selector => { assert.equal(selector, '.lead-start-mark'); return marks; } };
  return hidden => {
    const { result } = view.render('ProjectPanel', { project, index: 0, hidden, focused: false, activityOpen: false, onFocus: noop });
    elements(result).find(node => node.type === 'article').props.ref.current = panel;
  };
}

test('the mark enters once: a card that comes back shows it at once, and one that is new in the card enters again', t => {
  const mark = () => ({ dataset: {} }), marks = [mark()], show = card(t, marks), shown = () => marks.map(({ dataset }) => 'shown' in dataset);
  show(false); assert.deepEqual(shown(), [false], 'its first time on the page');
  show(true); assert.deepEqual(shown(), [true], 'noted as the card is put away, before any way back');
  marks.push(mark()); show(true); assert.deepEqual(shown(), [true, false], 'a card out of sight does nothing more');
  show(false); assert.deepEqual(shown(), [true, true], 'and what came to it meanwhile, as it comes back');
  marks.push(mark()); show(false); assert.deepEqual(shown(), [true, true, false]);
});

test('a mark shown before has no entrance left to wait for', () => {
  const start = readCss('src/features/terminal/lead-start.css'), workspace = readCss('src/features/workspace/workspace.css');
  assert.match(start.rule('.lead-start-mark').animation, /^lead-start-mark-in .* backwards$/);
  assertRule(workspace, '.lead-start-mark[data-shown]', { animation: 'none' });
});
