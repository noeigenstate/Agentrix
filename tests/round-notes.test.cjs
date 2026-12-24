const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { endedReplies } = require('../src/features/reading/reply-lead.ts');
const { foldWhenFree, isNote, openOnJump } = require('../src/features/reading/round-notes.ts');

const at = minute => new Date(2026, 0, 1, 14, minute).getTime();
const user = (id, minute = 0) => ({ id, role: 'user', at: at(minute), text: id });
const says = (id, minute = 0, patch = {}) => ({ id, role: 'assistant', at: at(minute), text: '看一下。', ...patch });
const step = (id, minute = 0, tool = {}) => ({ id, role: 'tool', at: at(minute), tool: { kind: 'command', tool: 'command', target: 'ls', detail: '', done: true, failed: false, ...tool } });

test('words on the way fold; a picture, a file’s card, a call to the owner and a notice do not', () => {
  assert.equal(isNote(says('a')), true);
  for (const patch of [{ images: ['x'] }, { generated: { path: 'x' } }, { mentionsOwner: true }, { notice: true }, { text: '做好了 `out/page.html`' }, { text: '' }, { role: 'user' }]) {
    assert.equal(isNote(says('a', 0, patch)), false, JSON.stringify(patch));
  }
});

// The turns of the main conversation as drawn: the name line's time and button, and each item's stamp and note.
function feed(t) {
  const none = () => null, Item = () => null, Step = () => null;
  let decorations = null;
  const view = conversationView({
    './i18n': { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]) },
    './useVisibleTail': require('../src/features/reading/useVisibleTail.ts'), './result-round': require('../src/features/reading/result-round.ts'),
    './reply-links.ts': { generatedCopies: () => new Map() }, './useReadingPaths': { useReadingPaths: () => ({ ref: { current: null } }) }, './ReplyQuote': { quotedAsks: () => [], ReplyQuote: none },
    './Timeline': { TimelineStep: Step, AgentTurnItem: Item, AgentMark: none, stepTime: time => new Date(time).getMinutes() },
    './FileCards': { FileCards: none, previewable: () => true }, './user-speaker.ts': { leadName: () => null, memberNames: () => [], userSpeaker: () => ({}) },
  }, { useContext: () => decorations, useMemo: run => run() });
  t.after(() => view.dispose());
  return (entries, { live = false, main = true, paused = false, shown = false, ...given } = {}) => {
    decorations = main ? { start: 0, status: live ? '…' : null, running: live, beforeResult: null, afterResult: null, ...given } : null;
    const tree = view.render('ConversationFeed', { entries, agent: 'claude', projectId: t.name, live, paused, onError() {} }).result;
    return elements(tree).filter(node => node.props?.turn).map(node => {
      const drawn = node.type.type(node.props), button = drawn.props.aside;
      const items = elements(drawn).filter(({ type }) => type === Item).map(({ props }) => [new Date(props.at).getMinutes(), props.showTime, props.note]);
      const progress = elements(drawn).filter(({ props }) => props?.entry && props.agent).map(({ props }) => props.progress);
      return { ...(shown ? { progress } : {}), time: new Date(drawn.props.at).getMinutes(), button: button ? [button.props.children[0], button.props['aria-expanded']] : null, items };
    });
  };
}
const round = [user('u1'), says('p1', 1), step('t1', 1), says('p2', 2), step('t2', 3), says('a1', 5)];

test('an ended round folds its words behind their count, under the time of its answer, which has no stamp of its own; one at work shows them as they are', t => {
  const [ended] = feed(t)(round), [running] = feed(t)(round, { live: true });
  assert.deepEqual(ended, { time: 5, button: ['过程 2 条', false], items: [[1, false, 'folded'], [2, true, 'folded'], [5, false, undefined]] });
  assert.deepEqual(running, { time: 1, button: null, items: [[1, false, undefined], [2, true, undefined], [5, true, undefined]] });
  assert.equal(feed(t)([user('u'), says('a', 1)])[0].button, null, 'an answer alone has nothing to open');
});

test('a round without an answer, one that did not finish and a split fold nothing; an earlier round folds and stays cut as the latest did', t => {
  const items = turn => turn.items.map(([, , note]) => note), draw = feed(t);
  assert.deepEqual(feed(t)(round.slice(0, 5)).map(turn => turn.button), [null]);
  assert.deepEqual(feed(t)(round, { main: false }).map(turn => turn.button), [null]);
  assert.equal(feed(t)([...round, user('u2', 6), says('p3', 7)], { live: true })[0].button[0], '过程 2 条');
  assert.deepEqual(draw(round, { unfinished: true }).map(turn => [turn.button, items(turn)]), [[null, [undefined, undefined, undefined]]]);
  assert.equal(draw([...round, user('u2', 6), says('a2', 7)])[0].button, null, 'still in sight when a later round is the latest');
});

test('a "!" line the owner runs after an answer, failed or not, changes nothing in it: its words stay folded and its tags its own', t => {
  const draw = feed(t), shell = failed => step('shell:1', 8, { phrase: '运行测试', failed }), folded = ([turn]) => [turn.button[0], turn.time, turn.items.slice(0, 3).map(([, , note]) => note)];
  const ended = folded(draw(round));
  assert.deepEqual(folded(draw([...round, step('shell:1', 8, { done: false })], { live: true })), ended);
  assert.deepEqual(folded(draw([...round, shell(false)])), ended);
  assert.deepEqual(folded(draw([...round, shell(true)], { unfinished: true })), ended, 'a line that failed is no failure of the round');
  assert.equal(endedReplies([...round, shell(true)], true).get('a1').failed, 0);
});

test('a round seen stopped folds nothing when its conversation is opened again, nor with the next message already on its way', t => {
  const named = (name, entries) => entries.map(entry => ({ ...entry, id: `${name}-${entry.id}` })), next = [user('u2', 6), says('a2', 7)];
  const reopened = entries => feed(t)([...entries, ...next])[0].button, first = named('idle', round), second = named('sent', round), hidden = named('hidden', round);
  feed(t)(first, { unfinished: true });
  assert.equal(reopened(first), null);
  feed(t)(second, { unfinished: true, live: true });
  assert.equal(reopened(second), null);
  feed(t)(hidden, { unfinished: true, paused: true });
  assert.equal(reopened(hidden)[0], '过程 2 条', 'a feed out of sight holds older records than the state it is told of');
});

test('a reply that comes with no message of the owner’s leaves the answer above it in sight, whole; the words before that stay folded', t => {
  const draw = feed(t), later = [...round, step('t3', 8), says('a2', 9)], notes = ([turn]) => turn.items.map(([, , note]) => note);
  draw(round); draw([...round, step('t3', 8)], { live: true });
  const ended = draw(later, { shown: true });
  assert.deepEqual([ended[0].button, notes(ended)], [['过程 2 条', false], ['folded', 'folded', undefined, undefined]]);
  assert.deepEqual(notes(feed(t)(later)), notes(ended), 'opened again too');
  assert.deepEqual(ended[0].progress, [true, true, false, false]);
});

test('files the steps wrote and an owner’s call stay in sight between folded words', t => {
  const entries = [user('u1'), says('p1', 1), step('t1', 2, { kind: 'edit', written: ['a.html'] }), says('p2', 3, { mentionsOwner: true }), says('p3', 4), says('a1', 5)];
  const [turn] = feed(t)(entries);
  assert.equal(turn.button[0], '过程 2 条'); assert.deepEqual(turn.items.map(([, , note]) => note), ['folded', undefined, 'folded', undefined]);
});

test('a folded item stays on the page, hidden; the name line ends on its button', () => {
  const { AgentTurnItem, TimelineStep } = rendererLoader({ './AgentBrandIcon.ts': {} })('src/features/reading/Timeline.tsx');
  const item = note => renderToStaticMarkup(React.createElement(AgentTurnItem, { at: at(1), kind: 'message', showTime: false, note }, 'words'));
  assert.match(item('folded'), /^<div class="reading-turn-message" data-round-note="folded" hidden="">.*words/);
  assert.doesNotMatch(item('shown'), /hidden/); assert.doesNotMatch(item(), /data-round-note|hidden/);
  assert.match(renderToStaticMarkup(React.createElement(TimelineStep, { at: at(1), kind: 'agent', who: 'A', aside: React.createElement('i') })), /<\/time><i><\/i><\/div>/);
  assertRule(readCss('src/features/reading/reading-flow.css'), '.reading-notes', { height: 'var(--h-control)',
    font: 'var(--fw-regular) calc(var(--fs-meta) * var(--reading-text))/var(--lh-meta) var(--font-ui)' });
});

// A turn with one note in a scroll 100 to 500 high in the window; what listens, and what the reader has selected.
function page(t, top) {
  const heard = () => { const on = new Map(); return { on, addEventListener: (name, run) => on.set(name, run), removeEventListener: name => on.delete(name) }; };
  const note = { getBoundingClientRect: () => ({ top: state.top, bottom: state.top + 50 }) }, document = heard();
  const scroller = { ...heard(), style: {}, scrollHeight: 2000, clientHeight: 400, scrollTop: 300, getBoundingClientRect: () => ({ top: 100, bottom: 500 }) };
  const state = { top, selected: false, folds: 0, document, scroller, turn: { closest: () => scroller, querySelectorAll: () => [note] } };
  stubGlobals(t, { document, requestAnimationFrame() {}, getSelection: () => ({ isCollapsed: !state.selected, containsNode: () => state.selected }) });
  state.fold = end => foldWhenFree(state.turn, () => end, () => { state.folds++; });
  return state;
}

test('as a round ends its words fold at once at the end or out of view, with the words in view held; words being read or selected wait until they are left', t => {
  const end = page(t, 200); end.fold(true);
  assert.deepEqual([end.folds, end.scroller.style.overflowAnchor], [1, 'auto']);
  const above = page(t, 0); above.fold(false); assert.equal(above.folds, 1);
  const read = page(t, 200); read.fold(false); assert.equal(read.folds, 0);
  read.scroller.on.get('scrollend')(); assert.equal(read.folds, 0, 'still in view');
  read.top = -60; read.scroller.on.get('scrollend')();
  assert.deepEqual([read.folds, read.scroller.on.size, read.document.on.size], [1, 0, 0], 'left, and nothing listens on');
  const chosen = page(t, 200); chosen.selected = true; const stop = chosen.fold(true); assert.equal(chosen.folds, 0);
  chosen.selected = false; chosen.document.on.get('selectionchange')(); assert.equal(chosen.folds, 1);
  const gone = page(t, 200); gone.fold(false)(); assert.deepEqual([gone.scroller.on.size, gone.document.on.size, typeof stop], [0, 0, 'function']);
});

test('a jump that lights folded words opens them first and then goes to them; another light opens nothing', t => {
  const calls = [];
  let seen;
  stubGlobals(t, { document: { documentElement: { dataset: { motion: 'off' } } }, MutationObserver: class { constructor(run) { seen = run; } observe() {} disconnect() { calls.push('done'); } } });
  openOnJump({}, () => calls.push('open'));
  const target = (lit, note) => ({ target: { classList: { contains: () => lit }, closest: () => note, dispatchEvent: ({ type, bubbles }) => calls.push([type, bubbles]),
    scrollIntoView: options => calls.push(options) } });
  seen([target(true, null), target(false, {})]); assert.deepEqual(calls, []);
  seen([target(true, {})]); assert.deepEqual(calls, ['done', 'open', ['agentrix-jump', true], { block: 'center', behavior: 'instant' }]);
});
