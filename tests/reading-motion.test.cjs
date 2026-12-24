const { test } = require('node:test');
const assert = require('node:assert/strict');
const { advance, emptyArrival, insertEnter, itemEnter, turnEnter } = require('../src/features/reading/live-arrival.ts');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { elements } = require('./helpers/renderer-fixtures.cjs');
const { readCss } = require('./helpers/css-rules.cjs');

const user = (id, text = id) => ({ id, kind: 'user', text });
const agent = (id, blocks = [id]) => ({ id, kind: 'agent', blocks });
const step = (state, turns, inserts = [], patch = {}) => advance(state, { live: true, restoring: false, turns, inserts, ...patch });

test('nothing enters while restoring or not live; the first settled commit is a silent baseline, then only the tail enters', () => {
  let state = step(emptyArrival(), [user('u1'), agent('a1')], [], { restoring: true });
  assert.equal(state.armed, false);
  state = step(state, [user('u1'), agent('a1'), user('u2')], [], { live: false });
  assert.equal(state.entered.size, 0, 'a replay is only learned');
  state = step(state, [user('u1'), agent('a1'), user('u2'), agent('a2')]);
  assert.equal(state.armed, true);
  assert.equal(state.entered.size, 0, 'the first settled commit is the baseline');
  state = step(state, [user('u1'), agent('a1'), user('u2'), agent('a2', ['a2', 'b2']), user('u3'), agent('a3')]);
  assert.deepEqual([turnEnter(state, 'u3'), turnEnter(state, 'a3'), itemEnter(state, 'b2'), itemEnter(state, 'a3')], ['user', 'reply', 'item', undefined]);
  assert.equal(step(emptyArrival(), []).armed, true, 'an empty new conversation is armed at once');
});

test('earlier pages and blocks before what was shown are learned, never entered', () => {
  let state = step(emptyArrival(), [user('u5'), agent('a5', ['m5', 'm6'])]);
  state = step(state, [user('u3'), agent('a3'), user('u4'), user('u5'), agent('a5', ['m4', 'm5', 'm6'])]);
  assert.equal(state.entered.size, 0);
  assert.ok(state.knownIds.has('u3') && state.knownIds.has('m4'));
});

test('a sent bubble enters once: its echo in the conversation does not, and an entered value stays', () => {
  let state = step(emptyArrival(), [user('u1'), agent('a1')]);
  state = step(state, [user('u1'), agent('a1')], [{ key: 'pending:p1', text: '  hello\n world ' }]);
  assert.equal(insertEnter(state, 'pending:p1'), 'user');
  state = step(state, [user('u1'), agent('a1'), user('u2', 'hello world')]);
  assert.equal(turnEnter(state, 'u2'), undefined, 'the echo does not bounce again');
  assert.equal(state.pendingTexts.size, 0);
  const same = step(state, [user('u1'), agent('a1'), user('u2', 'hello world')]);
  assert.equal(same, state, 'nothing new keeps the state’s identity');
  const later = step(state, [user('u1'), agent('a1'), user('u2', 'hello world'), agent('a2')]);
  assert.equal(insertEnter(later, 'pending:p1'), 'user');
  assert.equal(insertEnter(step(later, [], [{ key: 'run:1' }, { key: 'run:2' }]), 'run:1'), undefined, 'the room’s first batch is its backlog');
});

const entry = (id, role, at) => ({ id, role, at, text: `${role} ${id}` });
const conversation = rounds => Array.from({ length: rounds }, (_, index) => [entry(`u${index}`, 'user', index * 10), entry(`a${index}`, 'assistant', index * 10 + 1)]).flat();
const none = () => null;
const TimelineStep = function TimelineStep() { return null; };

test('in 100 rounds a new one enters alone, the turns keep one itemEnter, and an insert is drawn with no box of its own', t => {
  const decorations = { start: 0, status: null, running: false, beforeResult: null, afterResult: null };
  const view = conversationView({
    './useVisibleTail': require('../src/features/reading/useVisibleTail.ts'),
    './result-round': { latestResult: none, writtenBy: () => [], unconfirmed: () => false, failureReason: () => '', roundStartAt: none },
    './reply-links.ts': { generatedCopies: () => new Map(), replyLinkPath: async () => null, openReplyLink() {} },
    './useReadingPaths': { useReadingPaths: () => ({ ref: { current: null } }) }, './ReplyQuote': { quotedAsks: () => [], ReplyQuote: none },
    './Timeline': { TimelineStep, AgentTurnItem: none, AgentMark: none, stepTime: () => '' },
    './ResultCard': { RunningStatus: none, StepState: none, groupSummary: () => '', ImageProgress: none }, './FileCards': { FileCards: none, previewable: () => false },
  }, { useContext: () => decorations });
  t.after(() => view.dispose());
  const draw = props => view.render('ConversationFeed', { agent: 'claude', projectId: 'p', live: true, onError() {}, ...props }).result;
  const turns = tree => new Map(elements(tree).filter(node => node.props?.turn || node.props?.entry).map(node => [node.key.replace(/^.*\$/, ''), node]));
  const entries = conversation(100), before = turns(draw({ entries }));
  const after = turns(draw({ entries: [...entries, entry('u100', 'user', 2000)], inserts: [{ key: 'pending:x', at: 3000, pending: true, text: 'x', node: 'bubble' }] }));
  assert.equal(after.get('u100').props.enter, 'user');
  assert.equal([...after.values()].filter(node => node.props.enter).length, 1, 'no earlier turn enters');
  assert.equal(after.get('a50').props.itemEnter, before.get('a50').props.itemEnter, 'a memoised turn keeps its itemEnter');
  const tree = draw({ entries: [...entries, entry('u100', 'user', 2000)], inserts: [{ key: 'pending:x', at: 3000, pending: true, text: 'x', node: 'bubble' }] });
  const insert = elements(tree).find(node => node.props?.children === 'bubble');
  assert.equal(insert.props.value, 'user', 'the provider around the insert says it entered: no box of its own');
  assert.equal(insert.key.replace(/=2/g, ':').replace(/^.*\$/, ''), 'insert:pending:x');
});

test('the motion moves only transform, scale and opacity, for as long as the shared tokens say, and stops with the app’s motion setting', () => {
  const moved = /^(?:opacity|transform|transform-origin)$/;
  for (const file of ['src/features/reading/reading-motion.css', 'src/features/native-session/native-session.css']) {
    const sheet = readCss(file);
    for (const { context, property } of sheet.declarations) if (context.some(rule => rule.startsWith('@keyframes'))) assert.match(property, moved, `${file}: ${property}`);
    for (const { property, value } of sheet.declarations) {
      if (property === 'transition') assert.match(value.split(' ')[0], /^(?:opacity|transform|scale)$/);
      if (/^(?:animation|transition)$/.test(property)) assert.doesNotMatch(value, /var\(--motion-[a-z]+,|cubic-bezier/, 'a number written here would part from the token');
    }
  }
  const sheet = readCss('src/features/reading/reading-motion.css');
  assert.ok(sheet.blocks.some(({ selectors, properties }) => selectors.some(selector => selector.startsWith(':root[data-motion="off"]')) && properties.animation === 'none'));
  assert.ok(sheet.blocks.some(({ context, properties }) => context.join().includes('prefers-reduced-motion') && properties.animation === 'none'));
  assert.equal(readCss('src/features/reading/reading-flow.css').atRules.some(rule => rule.startsWith('@keyframes')), false);
});
