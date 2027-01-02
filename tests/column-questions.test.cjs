// The questions at the top of the left column (src/features/owner-questions/ColumnQuestions.tsx): what is drawn, what opens, and what typed words outlast.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { assertRule, readCss } = require('./helpers/css-rules.cjs');
const { appView } = require('./helpers/app-view.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const question = (id, at, rest = {}) => ({ id, projectId: 'p1', terminalId: 't1', at, text: `Question ${id}`, options: [], messageId: `native:s:${id}`, written: false, task: null, ...rest });
const entry = requests => ({ dismissed: null, model: { identity: { runtimeSessionId: 's9', provider: 'codex' }, requests } });
const request = (id, at, rest = {}) => ({ id, kind: 'command', blocking: true, title: '', preview: 'npm test', questions: [], at, ...rest });
const icons = new Proxy({}, { get: () => () => null }), words = { t: text => text };
const projects = [{ id: 'p1', name: 'Shop', terminals: [{ id: 't1' }] }, { id: 'p2', name: 'Blog', terminals: [{ id: 't2' }] }];
const ALL = /^\.{1,2}\/(?!.*\.(?:json|css|mjs)$)/;
const stands = (open, rest) => ({ '@phosphor-icons/react': icons, './i18n': words, './native-store.ts': { useNativeValue: select => select(open), nativeShown: () => true },
  './active-terminal': { setActiveTerminal() {} }, './owner-mention.ts': { revealDecision() {} }, './NativeRequestCard': { isSecret: () => false, settleClicks: () => () => {}, NativeRequestCard: () => null },
  './feed-parts': { Markdown: ({ text }) => React.createElement('p', null, text) }, ...rest });

test('a card for each: the project’s first whole, the others one line with what they wait for and their project; with nothing waiting nothing is drawn', t => {
  stubGlobals(t, { window: { agentrix: {} } });
  const cards = [], open = new Map([['t2', entry([request('r', 5)])]]);
  const load = rendererLoader(stands(open, { './NativeRequestCard': { isSecret: () => false, NativeRequestCard: props => { cards.push(props); return null; } } }), ALL);
  const { ColumnQuestions } = load('src/features/owner-questions/ColumnQuestions.tsx');
  const draw = (questions, rest) => renderToStaticMarkup(React.createElement(ColumnQuestions,
    { projectId: 'p1', questions, projects, language: 'zh', folded: false, onOpenProject: async () => true, ...rest }));
  const lines = html => [...html.matchAll(/aria-expanded="(\w+)".*?<b>(.*?)<\/b><span>(.*?)<\/span>/g)].map(found => found.slice(1));
  const asks = [question('a', 9, { text: 'Which day? Paid or ordered.', options: ['Paid', 'Ordered'] }), question('b', 1, { task: 4 })], html = draw(asks);
  assert.deepEqual(lines(html), [['true', '待回答', 'Shop'], ['false', '待决定', 'Shop'], ['false', '待批准', 'Blog']]);
  assert.match(html, /owner-question-lead"><p>Which day\?<\/p><\/div><p>Paid or ordered\.<\/p>/);
  assert.ok(html.includes('推荐') && html.includes('在对话中查看') && html.includes('不用回答') && !html.replace(/ aria-label="[^"]*"/g, '').includes('Question b'));
  assert.ok(lines(draw(asks, { folded: true })).every(([expanded]) => expanded === 'false'));
  load('src/features/owner-questions/kept-words.ts').keepWords('question:a', 'half a word');
  assert.doesNotMatch(draw(asks, { folded: true }), /half a word/);
  assert.match(draw(asks), /<textarea[^>]*>half a word</, 'typed words are there as the card opens again, in any column');
  draw([], { projectId: 'p2' });
  assert.deepEqual(cards.map(({ terminalId, sessionId, projectId }) => [terminalId, sessionId, projectId]), [['t2', 's9', 'p2']]);
  open.clear();
  assert.equal(draw([]), '');
});

// The column on real hooks, its cards as elements, over a stand-in page.
function column(t) {
  const open = new Map(), opened = [], settled = [], scrolled = [], focused = [], typed = {}, box = { scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 100, height: 100 }), contains: () => false,
    querySelector: selector => ({ focus: () => focused.push([selector, 'card']), querySelector: part => ({ part, selector, value: typed[selector] ?? '', focus: () => focused.push([selector, 'field']) }),
      getBoundingClientRect: () => { scrolled.push(selector); return { top: 150, bottom: 190, height: 40 }; } }) };
  stubGlobals(t, { CSS: { escape: text => text }, document: { activeElement: null, body: {}, documentElement: { dataset: { motion: 'off' } } }, window: { agentrix: {} } });
  const view = hookHarness('src/features/owner-questions/ColumnQuestions.tsx', stands(open, { './QuestionCard': { QuestionCard: 'card' },
    './NativeRequestCard': { settleClicks: held => { settled.push(held); return () => settled.splice(settled.indexOf(held), 1); } } }), { memo: part => part });
  t.after(() => view.dispose());
  const onOpenProject = async id => { opened.push(id); return true; }, props = { projectId: 'p1', questions: [], projects, language: 'zh', folded: false, onOpenProject };
  let hold, node;
  const draw = rest => {
    node = view.render('ColumnQuestions', Object.assign(props, rest)).result;
    if (node) { node.props.ref.current = box; hold = key => node.props.onFocus({ target: { closest: () => ({ dataset: { question: key } }) } }); }
    return elements(node).filter(({ type }) => type === 'card').map(card => card.props);
  };
  const shown = cards => cards.find(card => card.open)?.item.question.id;
  return { draw, shown, list: () => node?.props.className, box, opened, settled, scrolled, open, typed, hold: key => hold(key), focusedLast: () => focused.at(-1) };
}

test('a click opens another project’s card where it stands, without leaving the open project; only 在对话中查看 opens that one', async t => {
  const { draw, shown, opened, box } = column(t), questions = [question('a', 1), question('x', 9, { projectId: 'p2', terminalId: 't2' })];
  const cards = draw({ questions });
  assert.equal(shown(cards), 'a');
  cards[1].onToggle(cards[1].item.key);
  assert.deepEqual([shown(draw()), box.scrollTop, opened], ['x', 90, []], 'opened, in sight, and the project stays');
  await draw()[1].onShow(draw()[1].item);
  assert.deepEqual(opened, ['p2']);
  const left = draw({ questions: [questions[0]] });
  assert.deepEqual([shown(left), left[1].leaving], ['a', true]);
});

test('the rule for a press is held in the open card too, which scrolls in itself, and in no folded one', t => {
  const { draw, settled } = column(t), bodies = () => settled.filter(held => held?.part === '.owner-question-body').map(({ selector }) => selector);
  const [, line] = draw({ questions: [question('a', 9), question('b', 1)] });
  line.onToggle(line.item.key); draw();
  assert.deepEqual(bodies(), ['[data-question="question:b"]']);
  line.onToggle(line.item.key); draw();
  assert.deepEqual(bodies(), []);
  line.onToggle(line.item.key); draw();
  draw({ away: true });
  assert.deepEqual(bodies(), []);
});

test('behind another project’s column no card is drawn; back, the card they opened is open, what was settled meanwhile is gone at once, and the same list stands', t => {
  const { draw, shown, list } = column(t), a = question('a', 9), b = question('b', 1), x = question('x', 5, { projectId: 'p2', terminalId: 't2' });
  const ids = cards => cards.map(({ item, leaving }) => [item.question.id, leaving]);
  const line = draw({ questions: [a, b, x] }).find(({ item }) => item.question.id === 'b');
  line.onToggle(line.item.key);
  assert.equal(shown(draw()), 'b');
  assert.deepEqual([draw({ away: true }), list()], [[], 'column-questions'], 'the list itself stays, for its place to come back to');
  const back = draw({ away: false, questions: [a, b] });
  assert.deepEqual([ids(back), shown(back)], [[['a', false], ['b', false]], 'b'], 'x fades nowhere');
  draw({ away: true });
  assert.deepEqual(ids(draw({ away: false, questions: [a] })), [['a', false]]);
  assert.equal(shown(draw()), 'a');
});

test('the window tells each project’s column whether it is the one on screen', async t => {
  let focusedId = 'p1';
  const app = appView(t, { project: projects[0], bridge: { onState: fn => { fn({ projects, settings: {} }); return () => {}; } },
    './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId, focus() {} }) } });
  const told = () => app.render().filter(({ props }) => props.children?.type === React.Activity).map(({ props }) => [props.children.props.mode, props.value]);
  for (let round = 0; round < 20; round++) await Promise.resolve();
  app.render(); focusedId = 'p2'; app.render();
  assert.deepEqual(told(), [['visible', false], ['hidden', true]]);
});

test('askQuestion opens the project’s first card under Files too and brings it into view, once; for another project it waits for that column', t => {
  const { draw, shown, scrolled } = column(t), { askQuestion, askedProject } = require('../src/features/owner-questions/question-list.ts');
  const questions = [question('a', 2), question('b', 1)];
  assert.equal(shown(draw({ questions, folded: true })), undefined);
  askQuestion('p2'); draw();
  assert.deepEqual([askedProject(), shown(draw())], ['p2', undefined]);
  askQuestion('p1');
  assert.equal(shown(draw()), 'a');
  assert.deepEqual([askedProject(), scrolled.at(-1)], [null, '[data-question="question:a"]']);
});

test('a question written about in its conversation keeps its card: folded, after all others, never opened by itself, its typed words in it', t => {
  const { draw, shown } = column(t), { askQuestion } = require('../src/features/owner-questions/question-list.ts');
  const a = question('a', 9), b = question('b', 1), x = question('x', 5, { projectId: 'p2', terminalId: 't2' }), written = { ...a, written: true };
  const stay = cards => cards.filter(card => !card.leaving), ids = cards => stay(cards).map(({ item }) => item.question.id);
  const click = id => { const { item, onToggle } = stay(draw()).find(card => card.item.question.id === id); onToggle(item.key); };
  assert.equal(shown(draw({ questions: [a, b, x] })), 'a');
  click('b'); click('a');
  const cards = draw({ questions: [written, b, x] });
  assert.deepEqual([ids(cards), shown(cards)], [['b', 'x', 'a'], 'b'], 'one they opened themselves folds too');
  assert.deepEqual(shown(draw({ questions: [written] })), undefined);
  askQuestion('p1');
  assert.equal(shown(draw()), undefined, 'nor is it the card a badge leads to');
  click('a');
  const [card] = stay(draw()), load = rendererLoader(stands(new Map()), ALL);
  assert.equal(card.open, true);
  load('src/features/owner-questions/kept-words.ts').keepWords('question:a', 'half a word');
  assert.match(renderToStaticMarkup(React.createElement(load('src/features/owner-questions/QuestionCard.tsx').QuestionCard, card)), /<textarea[^>]*>half a word</);
});

// What is sent leaves as main's next state comes; the next Enter goes to whatever has the focus then.
test('after an answer or an approval the focus goes into the next field only if it is empty, else to its card, so a further Enter sends nothing', async t => {
  const { answerOnce, followAnswering } = require('../src/features/owner-questions/answering.ts'), { keepWork } = require('../src/features/owner-questions/kept-words.ts');
  const at = id => `[data-question="question:${id}"]`, send = async id => { followAnswering(id, () => {}); await answerOnce(id, async () => ({ ok: true })); };
  const other = column(t), own = question('A1', 1), far = question('A2', 9, { projectId: 'p2', terminalId: 't2' });
  const [, line] = other.draw({ questions: [own, far] });
  line.onToggle(line.item.key); other.draw(); other.hold('question:A2');
  other.typed[at('A1')] = 'half-written for Shop';
  await send('A2'); other.draw({ questions: [own] });
  assert.deepEqual(other.focusedLast(), [at('A1'), 'card'], 'A: back from another project’s card');
  const approved = column(t);
  approved.open.set('t1', entry([request('B1', 9)])); approved.draw({ questions: [question('B2', 1)] }); approved.hold('request:s9:B1');
  approved.typed[at('B2')] = 'half';
  keepWork('request:s9:B1', false, () => ({ busy: true, error: null, drafts: {}, opened: false }));
  approved.open.clear(); approved.draw({ questions: [question('B2', 1)] });
  assert.deepEqual(approved.focusedLast(), [at('B2'), 'card'], 'B: on from an approval');
  for (const [first, next, half, place] of [['C1', 'C2', 'half', 'card'], ['C3', 'C4', '', 'field']]) {
    const same = column(t), last = question(next, 1);
    same.draw({ questions: [question(first, 9), last] }); same.hold(`question:${first}`);
    same.typed[at(next)] = half;
    await send(first); same.draw({ questions: [last] });
    assert.deepEqual(same.focusedLast(), [at(next), place], 'C: on to the next card of the project');
  }
});

test('the reason of a refused answer waits with its question while the card is folded, until the next answer or the question goes', async t => {
  const answering = require('../src/features/owner-questions/answering.ts'), replies = [];
  stubGlobals(t, { window: { agentrix: { ownerQuestions: { answer: () => new Promise(resolve => replies.push(resolve)) } } } });
  const asks = question('refused', 1, { options: ['Paid'] }), parts = ['Reply', 'IconButton', 'QuestionOptions'];
  const deep = tree => elements(tree).flatMap(node => parts.includes(node.type?.name) ? deep(node.type(node.props)) : [node]);
  const opened = () => {
    const view = hookHarness('src/features/owner-questions/QuestionCard.tsx', stands(new Map(), { './kept-words.ts': { useWords: () => '30', keepWords() {} } }), { memo: part => part });
    return { draw: () => deep(view.render('Answer', { question: asks, projectId: 'p1', showIt: null }).result), fold: () => view.dispose() };
  };
  const reasons = card => card.draw().filter(({ props }) => props.role === 'alert').map(({ props }) => props.children);
  for (const pressed of [({ props }) => props['aria-label'] === '发送', ({ props }) => props['data-option'] === 0]) {
    const card = opened();
    card.draw().find(pressed).props.onClick();
    assert.deepEqual(reasons(card), []);
    card.fold(); replies.pop()({ ok: false, error: 'The session has ended.' });
    for (let round = 0; round < 20; round++) await Promise.resolve();
    const again = opened();
    assert.deepEqual(reasons(again), ['The session has ended.']);
    again.fold();
  }
  answering.forgetRefusals(() => false);
  assert.deepEqual(reasons(opened()), []);
});

test('a folded card still stands for its question, so an answer that was taken is not sent again from it', t => {
  stubGlobals(t, { window: { agentrix: {} } });
  const followed = [], view = hookHarness('src/features/owner-questions/QuestionCard.tsx', stands(new Map(), { './QuestionOptions': { useAnswering: id => { followed.push(id); return false; } } }),
    { memo: part => part });
  t.after(() => view.dispose());
  view.render('QuestionCard', { item: { key: 'question:f', at: 1, projectId: 'p1', question: question('f', 1) },
    project: 'Shop', open: false, leaving: false, language: 'zh', onToggle() {}, onShow() {} });
  assert.deepEqual(followed, ['f']);
});

test('what is typed for a request outlasts its card, in every column; its answer goes once; a secret goes with the last column, and all of it with the request', async t => {
  const kept = require('../src/features/owner-questions/kept-words.ts'), sent = [], secret = request('r', 1, { kind: 'question', questions: [{ id: 'k', question: 'Key?', isSecret: true }] });
  stubGlobals(t, { window: { agentrix: { nativeSession: { answer: (...args) => { sent.push(args[3]); return new Promise(() => {}); } } } } });
  const deep = tree => elements(tree).flatMap(node => typeof node.type === 'function' ? deep(node.type(node.props)) : [node]);
  const place = () => {
    const view = hookHarness('src/features/native-session/NativeRequestCard.tsx', { '@phosphor-icons/react': icons, './i18n': words });
    t.after(() => view.dispose());
    return () => deep(view.render('NativeRequestCard', { request: secret, terminalId: 't1', sessionId: 's9', projectId: 'p1',
      work: kept.workOf('r'), onWork: change => kept.keepWork('r', true, change) }).result);
  };
  const field = draw => draw().find(({ type }) => type === 'input').props, submit = draw => draw().find(({ props }) => props.children === '提交回答').props;
  const here = place(), leave = kept.columnShown();
  field(here).onChange({ target: { value: 'hunter2' } });
  const there = place(), leaveNext = (leave(), kept.columnShown());
  await Promise.resolve();
  assert.deepEqual([field(there).value, field(there).type], ['hunter2', 'password'], 'the next project’s column has it');
  submit(there).onClick();
  assert.deepEqual([sent, submit(place()).disabled], [[{ answers: { k: 'hunter2' } }], true]);
  leaveNext(); await Promise.resolve();
  assert.deepEqual([kept.workOf('r').drafts, kept.workOf('r').busy], [{}, true]);
  kept.keepOnly(new Set());
  assert.equal(kept.workOf('r'), undefined);
});

test('the cards take half the column at the most, the open one gives way to the lines of the others and scrolls in itself; it alone has the amber edge', () => {
  const css = readCss('src/features/owner-questions/owner-questions.css');
  assertRule(css, '.column-questions', { 'max-height': '50%', 'overflow-y': 'scroll', 'overscroll-behavior': 'contain', flex: 'none' });
  assertRule(css, '.owner-question', { flex: 'none' });
  assertRule(css, '.owner-question-body', { 'min-height': '0', 'overflow-y': 'scroll', background: 'var(--bg-card)' });
  assertRule(css, '.owner-question.is-open', { display: 'flex', flex: '0 1 auto', 'min-height': '120px', 'box-shadow': 'inset 3px 0 0 var(--warning)' });
  assert.equal(css.rule('.owner-question')['box-shadow'], undefined);
});
