// A lead's turn that started members may end on that call, with no closing words. The records then name no end: Agentrix's wake joins the round, and what
// the turn started must still stand above the answer that came after the wake.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const team = { names: new Map([['lead', { name: '总指挥', custom: false }]]), conductor: true, lead: 'lead' };
const load = rendererLoader({ '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => React.createElement('div', null, text) },
  './useSeatNames.ts': { useSeatNames: () => team.names, useTeam: () => team } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const { ConversationDecorations, ConversationFeed } = load('src/features/reading/ConversationFeed.tsx');
const { latestResult, opensRound } = load('src/features/reading/result-round.ts');
before(() => load('src/shared/i18n.ts').applyLanguage('zh'));

const at = minute => new Date(2026, 10, 30, 22, minute).getTime();
const asks = { id: 'u1', at: at(0), role: 'user', text: 'ASK', sender: { kind: 'owner' } };
const says = (id, minute, text = id, extra = {}) => ({ id, at: at(minute), role: 'assistant', text, ...extra });
const wake = (id, minute, ...runs) => ({ id, at: at(minute), role: 'user', internal: true, text: runs.map(run => `[Agentrix] Role run ${run} has ended (completed).`).join('\n') || 'CI passed' });
const step = (id, minute, tool = {}) => ({ id, at: at(minute), role: 'tool', tool: { kind: 'command', tool: 'command', target: id, detail: '', done: true, failed: false, ...tool } });
const starts = (id, minute, ...runs) => step(id, minute, { kind: 'mcp', tool: 'mcp__agentrix__discuss', role: { call: 'discuss' }, output: JSON.stringify({ started: runs.map(run => ({ id: run })) }) });
const member = (runId, sent, minute) => ({ key: `run:${runId}`, at: at(minute), runId, dispatchedAt: at(sent), room: true, node: React.createElement('p', null, `[${runId}]`) });
const draw = (entries, inserts, patch = {}) => renderToStaticMarkup(React.createElement(ConversationDecorations.Provider,
  { value: { start: 0, status: null, running: false, beforeResult: null, afterResult: null, ...patch } },
  React.createElement(ConversationFeed, { entries, agent: 'claude', projectId: 'p', live: !!patch.running, onError() {}, inserts })));
const order = (...drawn) => draw(...drawn).match(/ASK|SENDING|ANSWER|WORKING|RESULT|\[run-\w+\]/g);
const working = { running: true, status: React.createElement('p', null, 'WORKING') };
const silent = [asks, starts('t1', 1, 'run-a', 'run-b'), wake('w1', 6, 'run-a', 'run-b'), says('a1', 8, 'ANSWER')];
const both = [member('run-a', 1, 4), member('run-b', 1, 5)];

test('what a silent turn started stands above the answer that came after the wake, also while that answer is written', () => {
  assert.deepEqual(order(silent, both), ['ASK', '[run-a]', '[run-b]', 'ANSWER']);
  assert.deepEqual(order(silent, both, working), ['ASK', '[run-a]', '[run-b]', 'ANSWER', 'WORKING']);
  assert.deepEqual(order(silent.slice(0, 3), both, working), ['ASK', '[run-a]', '[run-b]', 'WORKING'], 'nor does it leave as the wake comes');
  assert.deepEqual(order(silent, [member('run-a', 1, 9)]), ['ASK', '[run-a]', 'ANSWER'], 'by the run the wake names, whatever the clocks say');
});

test('words said before the call stay above what it started, with steps on both sides of the wake', () => {
  const entries = [asks, says('a0', 1, 'SENDING'), starts('t1', 1, 'run-a'), wake('w1', 6, 'run-a'), step('look', 7), says('a1', 8, 'ANSWER')];
  assert.deepEqual(order(entries, [member('run-a', 1, 5)]), ['ASK', 'SENDING', '[run-a]', 'ANSWER']);
});

test('reopened, the order is the same: with a replay’s clocks, and where the shown part begins at the answer', () => {
  const replayed = silent.map(entry => entry.id === 'a1' ? { ...entry, at: at(6) } : entry);
  assert.deepEqual(order(replayed, [member('run-a', 1, 7)]), ['ASK', '[run-a]', 'ANSWER']);
  assert.deepEqual(order(silent, both.map(insert => ({ ...insert, keep: true })), { start: 2 }), ['[run-a]', '[run-b]', 'ANSWER']);
});

test('a wake that joins a running turn opens no round: its result, quote and checks are the whole round’s, and with nothing to place it is drawn as before', () => {
  const check = (id, minute) => step(id, minute, { phrase: '运行测试' });
  const entries = [asks, says('a0', 1, 'SENDING'), starts('t1', 1, 'run-a'), check('one', 2), wake('w1', 3), check('two', 4), says('a1', 8, 'ANSWER')];
  assert.deepEqual(entries.filter((_, index) => opensRound(entries, index)).map(({ id }) => id), ['u1']);
  const result = latestResult(entries, { idle: true, interrupted: false }), patch = { anchor: result.anchor, asks: result.asks, afterResult: React.createElement('p', null, 'RESULT') };
  assert.deepEqual([result.asks.map(({ id }) => id), result.checks.length, result.anchor], [['u1'], 2, 'a1']);
  assert.equal(draw(entries, [], patch), draw(entries.filter(({ id }) => id !== 'w1'), [], patch));
  assert.deepEqual(order(entries, [member('run-a', 1, 2)], patch), ['ASK', 'SENDING', '[run-a]', 'ASK', 'ANSWER', 'RESULT'], 'the answer still quotes the owner and holds the result');
  assert.deepEqual(order([...entries, starts('t2', 8, 'run-c')], [member('run-c', 8, 9)], working), ['ASK', 'SENDING', 'ANSWER', 'WORKING'], 'a run sent since the wake waits as before');
});

test('a round whose result stands before the wake keeps it', () => {
  const entries = [asks, says('a0', 1, 'ANSWER'), starts('t1', 1, 'run-a'), wake('w1', 6, 'run-a'), step('look', 7)], result = latestResult(entries, { idle: true, interrupted: false });
  assert.deepEqual(order(entries, [member('run-a', 1, 5)], { anchor: result.anchor, afterResult: React.createElement('p', null, 'RESULT') }), ['ASK', 'ANSWER', 'RESULT', '[run-a]']);
});
