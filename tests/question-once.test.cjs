// A question stands once: the left column shows it with its answers and the conversation leads there, or the conversation has the buttons itself. Its recommended
// answer is the blue one in both places, and one line joins the lead's answer to the members it started.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ownerQuestions } = require('../electron/app/owner-question-list.cjs');
const { assertRule, readCss } = require('./helpers/css-rules.cjs');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { cutAtSlots, placeOptions } = require('../src/features/reading/option-place.ts');
const shownQuestion = require('../src/features/owner-questions/shown-question.ts');
const list = require('../src/features/owner-questions/question-list.ts');

const asked = text => ownerQuestions(text).map((question, index) => ({ id: `native:s:item#${index}`, projectId: 'p1', terminalId: 't1', at: 9 - index, messageId: 'native:s:item', written: false, task: null, ...question }));
const TWO = '先说结果。\n@主人 **留**吗？\n\n- 是\n- 否\n\n中间。\n\n@主人 删吗？\n\n- 是\n- 否\n\n尾。';
const words = { t: text => text };

// Sizes as the browser tells them: measure() gives every box that is watched its height.
function page(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const watched = new Set();
  const box = { scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 100, height: 100 }), contains: () => false, focused: [],
    querySelector: selector => ({ focus: () => box.focused.push(selector), getBoundingClientRect: () => ({ top: 150, bottom: 190, height: 40 }), querySelector: part => ({ part }) }) };
  stubGlobals(t, { CSS: { escape: text => text }, document: { activeElement: null, body: {}, documentElement: { dataset: { motion: 'off' } }, querySelectorAll: () => [] }, window: { agentrix: {} },
    ResizeObserver: class { constructor(run) { this.run = run; } observe() { watched.add(this); } disconnect() { watched.delete(this); } } });
  return { box, measure(height) { for (const { run } of watched) run([{ contentRect: { height } }]); t.mock.timers.tick(1); } };
}
function column(t, questions) {
  const { box, measure } = page(t), view = hookHarness('src/features/owner-questions/ColumnQuestions.tsx', { './i18n': words, './native-store.ts': { useNativeValue: select => select(new Map()) },
    './active-terminal': {}, './owner-mention.ts': {}, './NativeRequestCard': { settleClicks: () => () => {} }, './QuestionCard': { QuestionCard: 'card' } }, { memo: part => part });
  const props = { projectId: 'p1', questions, projects: [], language: 'zh', folded: false, away: false };
  const draw = rest => {
    const node = view.render('ColumnQuestions', Object.assign(props, rest)).result;
    if (node) node.props.ref.current = box;
    return elements(node).filter(({ type }) => type === 'card').map(card => card.props);
  };
  // The page has the box from its first drawing on.
  draw({ away: true });
  t.after(() => view.dispose());
  return { box, measure, draw: rest => { const cards = draw({ away: false, ...rest }); measure(40); return cards; } };
}
// What the conversation draws for each open question: its line or its buttons.
function conversation(questions, text = TWO, projectId = 'p1') {
  const view = hookHarness('src/features/reading/MessageOptions.tsx', { './i18n': words, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
    './message-questions.ts': { useAsked: () => questions }, './QuestionOptions': { QuestionOptions: () => null } });
  let said;
  const { result } = view.render('MessageOptions', { projectId, entryId: 'item', text, onError() {}, children: (...drawn) => { said = drawn; return null; } });
  const drawn = [...said[1] ?? [], ...elements(result).filter(({ props }) => props.question)].filter(({ props }) => props.question);
  const at = id => drawn.find(({ props }) => props.question.id === id);
  return { words: said[0], forms: questions.map(({ id }) => at(id)?.type.name), line: id => elements(at(id).type(at(id).props)).find(({ type }) => type === 'button') };
}

test('the question the column shows with its answers is a line in the conversation, each other one keeps its buttons; turning round changes both at once', t => {
  const questions = asked(TWO), [first, second] = questions, { draw } = column(t, questions);
  assert.deepEqual(conversation(questions).forms, ['Offered', 'Offered']);
  const [, other] = draw();
  assert.deepEqual(conversation(questions).forms, ['Led', 'Offered']);
  other.onToggle(list.questionKey(second.id)); draw();
  assert.deepEqual(conversation(questions).forms, ['Offered', 'Led']);
  other.onToggle(list.questionKey(second.id)); draw();
  assert.deepEqual(conversation(questions).forms, ['Offered', 'Offered'], 'both folded in the column');
  other.onToggle(list.questionKey(first.id)); draw();
  assert.deepEqual(conversation(questions, TWO, 'p2').forms, ['Offered', 'Offered'], 'the column of another project');
  draw({ folded: true }); draw({ away: true });
  assert.deepEqual(conversation(questions).forms, ['Offered', 'Offered'], 'the column is away');
});

test('a question is never without buttons: the conversation waits until those of the column have a size, and has its own back as they lose it', t => {
  const questions = asked('@主人 留吗？\n\n- 是'), { draw, measure } = column(t, questions);
  draw();
  measure(0);
  assert.deepEqual(conversation(questions).forms, ['Offered']);
  measure(40);
  assert.deepEqual(conversation(questions).forms, ['Led']);
  draw({ questions: questions.map(question => ({ ...question, options: [] })) });
  assert.equal(shownQuestion.questionInColumn('p1'), null, 'one without answers to press is no reason for a line');
});

test('the line stands in place of the question and its list, in the words of the question, and the words around it stay', () => {
  const questions = asked(TWO), [first] = questions, { text, placed, line } = placeOptions(TWO, questions, first);
  assert.deepEqual(cutAtSlots(text).map(part => part.slot ?? part.text.trim()), ['先说结果。', 0, '中间。\n\n@主人 删吗？', 1, '尾。']);
  assert.deepEqual([placed, line], [questions, { token: '@主人', text: '**留**吗？' }]);
  const apart = '@Owner\n\nWhich one?\n\nA word.\n\n- A';
  assert.deepEqual(placeOptions(apart, [{ ...first, text: 'Which one?', options: ['B'] }], { ...first, text: 'Which one?' }).placed, [], 'another question is not led');
  const only = { ...first, text: 'Which one?', options: ['B'] }, cut = placeOptions(apart, [only], only);
  assert.deepEqual([cutAtSlots(cut.text).map(part => part.slot ?? part.text.trim()), cut.line], [[0, 'A word.\n\n- A'], { token: '@Owner', text: 'Which one?' }]);
});

test('a press on the line opens the question in the column, under Files too, scrolls to it and puts the focus on it', t => {
  const questions = asked(TWO), [first, second] = questions, { draw, box } = column(t, questions), open = cards => cards.find(card => card.open)?.item.question.id;
  draw();
  const line = conversation(questions).line(first.id);
  assert.deepEqual([line.props.type, elements(line).some(({ props }) => props.children === '留吗？')], ['button', true]);
  line.props.onClick(); draw();
  assert.deepEqual([box.focused, box.scrollTop > 0], [[`[data-question="${list.questionKey(first.id)}"]`], true]);
  assert.equal(open(draw({ folded: true })), undefined);
  list.askQuestion('p1', second.id);
  assert.equal(open(draw()), second.id);
  assert.equal(box.focused.at(-1), `[data-question="${list.questionKey(second.id)}"]`);
  const before = box.focused.length;
  list.askQuestion('p1', 'gone'); draw(); list.askQuestion('p1'); draw();
  assert.equal(box.focused.length, before, 'one that is gone leads nowhere; the project’s own mark moves no focus');
});

test('the words being read are noted before the line and the buttons change places', t => {
  const { measure } = page(t), order = [], leave = shownQuestion.followQuestionInColumn(() => order.push('drawn'));
  globalThis.document.querySelectorAll = selector => { order.push(selector); return []; };
  const gone = shownQuestion.showInColumn('p1', 'question:a', {});
  measure(40); measure(40); gone(); leave();
  assert.deepEqual(order, ['.reading-options', 'drawn', '.reading-options', 'drawn']);
});

test('the recommended answer alone is blue, in the column as in the conversation; the others keep a plain border', t => {
  stubGlobals(t, { window: {} });
  const view = hookHarness('src/features/owner-questions/QuestionOptions.tsx', { './i18n': words });
  const buttons = elements(view.render('QuestionOptions', { question: { id: 'look', options: ['A', 'B'] } }).result).filter(({ type }) => type === 'button');
  assert.deepEqual(buttons.map(({ props }) => props.className.includes('is-recommended')), [true, false]);
  const css = readCss('src/features/owner-questions/question-options.css');
  assertRule(css, '.question-option', { border: '1px solid var(--border)' });
  assert.match(css.rule('.question-option.is-recommended')?.background ?? '', /--accent-fill/);
  assert.equal(readCss('src/features/owner-questions/owner-questions.css').declarations.some(({ selector }) => selector.includes('is-recommended')), false, 'one look for both');
});

// A column of the conversation as the page has it: the lead's turns and the room's items, each told by its name. Gives the parts the line goes on from; later: the
// column and its runs drawn once more, each part the same node.
function rail(t, children, entries, runs, later) {
  const made = [...new Set([...children, ...later?.children ?? []])].map(name => {
    const marks = new Set(), room = name.startsWith('run:') || name.startsWith('note:');
    return { name, marks, dataset: room ? { roomEntry: name } : {}, matches: selector => selector === '.room-live' ? room : selector === '.reading-step.is-user' && name.startsWith('u'),
      querySelector: () => name.startsWith('run:') ? {} : null, setAttribute: mark => marks.add(mark), removeAttribute: mark => marks.delete(mark), hasAttribute: mark => marks.has(mark) };
  });
  let nodes;
  const place = names => { nodes = names.map(name => made.find(node => node.name === name)); nodes.forEach((node, index) => { node.nextElementSibling = nodes[index + 1] ?? null; }); };
  stubGlobals(t, { MutationObserver: class { observe() {} disconnect() {} } });
  const steps = () => nodes.filter(({ name }) => /^[ua]/.test(name)), none = () => null;
  const view = conversationView({ './useVisibleTail': require('../src/features/reading/useVisibleTail.ts'), './reply-links.ts': { generatedCopies: () => new Map() },
    './result-round': { latestResult: none, writtenBy: () => [], unconfirmed: () => false, failureReason: () => '', roundStartAt: none },
    './useReadingPaths': { useReadingPaths: () => ({ ref: { current: { querySelectorAll: steps } } }) }, './ReplyQuote': { quotedAsks: () => [] }, './ResultCard': {}, './FileCards': { previewable: () => false } },
  { useContext: () => null });
  const draw = (names, list) => { place(names); view.render('ConversationFeed', { agent: 'claude', projectId: 'p1', live: false, entries, onError() {},
    inserts: list.map(([key, at, dispatchedAt]) => ({ key, at, node: null, room: true, ...(dispatchedAt && { runId: key.slice(4), dispatchedAt }) })) }); };
  draw(children, runs);
  if (later) draw(later.children, later.runs);
  const on = nodes.filter(({ marks }) => marks.has('data-rail')).map(({ name }) => name);
  view.dispose();
  return on;
}
const said = (id, role, at) => ({ id, role, at, text: id });

test('the line goes from the lead’s answer through the members it started and ends at the last one', t => {
  const entries = [said('u1', 'user', 1), said('a1', 'assistant', 2)];
  assert.deepEqual(rail(t, ['u1', 'a1', 'run:x', 'run:y'], entries, [['run:x', 3, 3], ['run:y', 4, 3]]), ['a1', 'run:x']);
  assert.deepEqual(rail(t, ['u1', 'a1', 'run:x', 'note:n', 'run:y', 'note:m'], entries, [['run:x', 3, 3], ['note:n', 4], ['run:y', 5, 3], ['note:m', 6]]), ['a1', 'run:x', 'note:n']);
  assert.deepEqual(rail(t, ['u1', 'a1', 'run:x', 'run:y'], entries, [['run:x', 3, 3], ['run:y', 4, 3]], { children: ['u1', 'a1', 'run:y', 'run:x'], runs: [['run:y', 4, 3], ['run:x', 9, 3]] }),
    ['a1', 'run:y'], 'one that reports goes to the end, and the line ends there');
  assert.deepEqual(rail(t, ['u1', 'a1', 'note:n'], entries, [['note:n', 4]]), [], 'nobody was started');
});

test('a member that an earlier answer started is not joined to the one it stands under', t => {
  const entries = [said('u1', 'user', 1), said('a1', 'assistant', 2), said('u2', 'user', 5), said('a2', 'assistant', 6)];
  assert.deepEqual(rail(t, ['u1', 'a1', 'u2', 'a2', 'run:x'], entries, [['run:x', 9, 3]]), []);
  assert.deepEqual(rail(t, ['u1', 'a1', 'run:x', 'u2', 'a2', 'run:y'], entries, [['run:x', 4, 3], ['run:y', 9, 7]]), ['a1', 'a2']);
});

test('the line has no gap between two avatars, on a narrow card there is none, and a small card hides it with the members', () => {
  const css = readCss('src/features/room/room-live.css');
  assertRule(css, '.room-live[data-rail] > .reading-step::before', { display: 'block' });
  assertRule(css, '.room-live[data-rail]:not(:has(> .reading-step))::before', { top: '0', bottom: 'calc(-1 * var(--step-space))' });
  const narrow = css.blocks.filter(({ context, properties }) => context.some(at => /project-slot \(max-width: 480px\)/.test(at)) && properties.display === 'none');
  assert.ok(narrow.some(({ selector }) => selector.includes('[data-rail]')));
  assert.ok(css.blocks.some(({ selector, properties }) => selector.includes('.project-panel:not(.is-focused)') && selector.includes('[data-rail]') && properties.display === 'none'));
});
