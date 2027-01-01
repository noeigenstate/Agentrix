// The rules of what waits for the owner's answer (src/features/owner-questions): order, which card is open, the focus and the field for an answer. Main is stood
// in for by the interface it promised. The column itself: column-questions.test.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const list = require('../src/features/owner-questions/question-list.ts');

const question = (id, at, rest = {}) => ({ id, projectId: 'p1', terminalId: 't1', at, text: `Question ${id}`, options: [], messageId: `native:s:${id}`, written: false, task: null, ...rest });
const request = (id, at, rest = {}) => ({ id, kind: 'command', blocking: true, title: '', preview: 'npm test', questions: [], at, ...rest });
const entry = requests => ({ dismissed: null, handoff: null, model: { identity: { runtimeSessionId: 's9', provider: 'codex' }, requests } });
const row = (key, { leaving = false, projectId = 'p1', at = 1 } = {}) => ({ item: { key, at, projectId }, leaving });
const icons = new Proxy({}, { get: () => () => null });
const words = { t: text => text, currentLanguage: () => 'zh' };
const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };

const homes = new Map([['t1', 'p1'], ['t2', 'p2']]), ids = items => items.map(item => item.question?.id ?? item.asked.request.id);
test('the column’s own project comes first, then all others, each by the newest; one the owner has written about comes after them all', () => {
  const asked = list.openRequests(new Map([['t2', entry([request('r', 25)])]])), questions = [question('a', 20), question('written', 40, { written: true }), question('b', 30),
    question('c', 90, { projectId: 'p3', terminalId: 'closed' })];
  assert.deepEqual(ids(list.questionItems(questions, asked, homes, 'p1')), ['b', 'a', 'c', 'r', 'written']);
  assert.deepEqual(ids(list.questionItems(questions, asked, homes, 'p2')), ['r', 'c', 'b', 'a', 'written']);
});

test('a question, a request to allow something and a question about a task are told apart', () => {
  const ask = rest => list.waitOf({ asked: { request: request('r', 1, rest) } });
  assert.deepEqual([list.waitOf({ question: question('a', 1) }), list.waitOf({ question: question('a', 1, { task: 3 }) })], ['answer', 'decide']);
  assert.deepEqual(['command', 'file-change', 'permissions', 'plan', 'tool'].map(kind => ask({ kind })), Array(5).fill('approve'));
  assert.deepEqual([ask({ kind: 'question', questions: [{ question: 'Q' }] }), ask({ kind: 'elicitation', link: 'https://example.com' })], ['answer', 'answer']);
});

test('a session’s other news gives the same requests, so nothing that reads them is drawn again; a closed view asks nothing', () => {
  const open = [request('r', 1)], first = list.openRequests(new Map([['t', entry(open)]]));
  assert.equal(list.openRequests(new Map([['t', entry(open)], ['u', entry([])]])), first);
  assert.equal(list.openRequests(new Map([['t', { ...entry(open), dismissed: 's9' }]])).length, 0);
});

test('an item that leaves stays in its place for its fade, one of two asked at the same time too, and the next one follows it', () => {
  const rows = list.nextRows([row('a'), row('b'), row('c')], [row('a').item, row('c').item], 'p1');
  assert.deepEqual(rows.map(({ item, leaving }) => [item.key, leaving]), [['a', false], ['b', true], ['c', false]]);
  assert.equal(list.rowAfter(rows, 1).item.key, 'c');
  assert.equal(list.rowAfter([row('a'), row('b'), row('gone', { leaving: true })], 2).item.key, 'b');
  assert.equal(list.rowAfter([row('gone', { leaving: true })], 0), undefined);
});

test('one card is open: the project’s first, kept as a newer one comes; one picked instead, and after it the first again; folded, none before the next one', () => {
  const other = row('x', { projectId: 'p2' }), next = (opened, ...rows) => list.nextOpened(opened, rows, 'p1'), key = (opened, folded = false) => list.openKey(opened, folded);
  const first = next(list.NONE_OPENED, row('a'), other);
  assert.deepEqual([key(first), key(first, true), key(next(list.NONE_OPENED, other))], ['a', null, null], 'another project’s opens by a click alone, and none under Files and Git');
  assert.equal(key(next(first, row('new'), row('a'), other)), 'a');
  const picked = list.toggled(first, 'x', false);
  assert.deepEqual([key(picked), key(picked, true), key(next(picked, row('a')))], ['x', 'x', 'a']);
  const shut = list.toggled(first, 'a', false);
  assert.deepEqual([key(shut), key(next(shut, row('new'), row('a'))), key(next(shut, row('b')))], [null, null, 'b']);
});

// Each card asks a question of its own: what is on its way is kept by the question's id.
let asked = 0;
const ALL = /^\.{1,2}\/(?!.*\.(?:json|css|mjs)$)/;
test('only a card the owner answered here takes them into the next field; one that is withdrawn while they write does not', async t => {
  stubGlobals(t, { CSS: { escape: text => text } });
  const load = rendererLoader({ '@phosphor-icons/react': icons, './i18n': words, './native-store.ts': {}, './active-terminal': {}, './owner-mention.ts': {}, './NativeRequestCard': {},
    './feed-parts': {} }, ALL);
  const { goOn } = load('src/features/owner-questions/ColumnQuestions.tsx'), { answerOnce, followAnswering } = load('src/features/owner-questions/answering.ts');
  const focusAfter = (id, open) => {
    let focused = null;
    const node = (name, field) => ({ focus() { focused = name; }, getBoundingClientRect: () => ({ top: 0, bottom: 10, height: 10 }), querySelector: () => field ?? null });
    const cards = { next: node('next card', node('next field')), line: node('line') }, left = { item: { key: 'left', question: question(id, 1) }, leaving: true };
    goOn({ scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 10, height: 10 }), querySelector: selector => cards[Object.keys(cards).find(key => selector.includes(`"${key}"`))] },
      [left, row('line'), row('next')], 0, open);
    return focused;
  };
  followAnswering('sent', () => {}); await answerOnce('sent', async () => ({ ok: true }));
  assert.deepEqual([focusAfter('withdrawn', 'next'), focusAfter('sent', 'next'), focusAfter('sent', null)], ['next card', 'next field', 'line']);
});

function answering(t, ownerQuestions, rest) {
  stubGlobals(t, { window: { agentrix: { ownerQuestions } } });
  const typed = new Map(), kept = { useWords: key => typed.get(key) ?? '', keepWords: (key, text) => typed.set(key, text) };
  const view = hookHarness('src/features/owner-questions/QuestionCard.tsx', { '@phosphor-icons/react': icons, './i18n': words, './NativeRequestCard': {}, './feed-parts': { Markdown: () => null },
    './kept-words.ts': kept, './QuestionOptions': { QuestionOptions: () => null, useAnswering: require('../src/features/owner-questions/answering.ts').answering } });
  t.after(() => view.dispose());
  const asks = question(`q${++asked}`, 1, rest);
  // The field is a part of its own, without state of its own: it is drawn in place.
  const deep = tree => elements(tree).flatMap(node => node.type?.name === 'Reply' || node.type?.name === 'IconButton' ? deep(node.type(node.props)) : [node]);
  const draw = () => deep(view.render('Answer', { question: asks, projectId: 'p1', showIt: null }).result);
  const field = () => draw().find(({ type }) => type === 'textarea').props;
  const press = (rest = {}) => field().onKeyDown({ key: 'Enter', shiftKey: false, repeat: false, nativeEvent: { isComposing: false }, preventDefault() {}, ...rest });
  const button = label => draw().find(({ type, props }) => type === 'button' && (props.children === label || props['aria-label'] === label))?.props;
  return { id: asks.id, draw, field, press, button, type: value => field().onChange({ target: { value } }) };
}

test('Enter sends the words once; Shift+Enter, an input method, a held key and an empty field send nothing', async t => {
  const sent = [];
  const card = answering(t, { answer: (...args) => { sent.push(args); return new Promise(() => {}); } });
  card.press();
  card.type(' 30 seconds ');
  card.press({ shiftKey: true }); card.press({ nativeEvent: { isComposing: true } }); card.press({ repeat: true });
  assert.deepEqual(sent, []);
  card.press(); card.press();
  assert.deepEqual(sent, [[card.id, '30 seconds']]);
  assert.equal(card.field().readOnly, true);
  assert.equal(card.button('不用回答').disabled, true);
});

test('a refused answer keeps its words, says why and can go again; so does a call that fails', async t => {
  const results = [async () => ({ ok: false, error: 'The session has ended.' }), async () => { throw new Error('No answer from main'); }];
  const card = answering(t, { answer: () => results.shift()() });
  card.type('30');
  for (const reason of ['The session has ended.', 'No answer from main']) {
    card.button('发送').onClick(); await settle();
    assert.equal(card.draw().find(({ props }) => props.role === 'alert').props.children, reason);
    assert.equal(card.field().value, '30');
    assert.equal(card.button('发送').disabled, false);
  }
});

test('a question that needs no answer is settled by its id; the field says whether there are options to choose from instead', async t => {
  const settled = [], call = { settle: async id => { settled.push(id); return { ok: true, value: null }; } }, card = answering(t, call);
  card.button('不用回答').onClick(); await settle();
  assert.deepEqual(settled, [card.id]);
  assert.deepEqual([card.field().placeholder, answering(t, call, { options: ['A'] }).field().placeholder], ['你的回答', '其他回答…']);
});

test('a folded card is named with the first words of its question, an open one by its line alone; no title says the project again', t => {
  const view = hookHarness('src/features/owner-questions/QuestionCard.tsx', { '@phosphor-icons/react': icons, './i18n': words, './NativeRequestCard': {}, './feed-parts': {}, './kept-words.ts': {},
    './QuestionOptions': { useAnswering: () => false } }, { memo: part => part });
  t.after(() => view.dispose());
  const line = (given, open = false) => elements(view.render('QuestionCard', { item: { key: 'k', at: 1, projectId: 'p1', ...given }, project: 'Shop', open, leaving: false }).result)
    .find(({ props }) => props.className === 'owner-question-line').props;
  const name = (...given) => line(...given)['aria-label'], ask = text => ({ question: question('a', 1, { text }) }), asks = rest => ({ asked: { request: request('r', 1, rest) } });
  assert.equal(name(ask('## Which **time**?\n- paid')), '待回答，Shop，Which time? paid');
  assert.equal(name(ask('付'.repeat(70))), `待回答，Shop，${'付'.repeat(60)}…`);
  assert.equal(name(asks({ preview: 'rm  *.tmp\n*.log' })), '待批准，Shop，rm *.tmp *.log', 'a command as it is written');
  assert.equal(name(asks({ kind: 'question', questions: [{ question: 'See [the `one`](a.md)' }], preview: '' })), '待回答，Shop，See the one');
  assert.equal(name(asks({ preview: '' })), '待批准，Shop');
  assert.deepEqual([name(ask('Q'), true), line(ask('Q')).title], [undefined, undefined]);
  const seen = elements(line(ask('Q')).children).find(({ type }) => type === 'span').props; assert.equal(seen.children, 'Shop');
  const tip = scrollWidth => { const currentTarget = { scrollWidth, clientWidth: 100, textContent: 'Shop', title: '' }; seen.onPointerEnter({ currentTarget }); return currentTarget.title; };
  assert.deepEqual([tip(100), tip(101)], ['', 'Shop']);
});
