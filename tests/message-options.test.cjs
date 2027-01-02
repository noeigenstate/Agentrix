// The answers of a message's open questions (src/features/reading): buttons in place of the list they come from, and the line that leads to a question further up.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { ownerQuestions } = require('../electron/app/owner-question-list.cjs');
const { asksThis, cutAtSlots, placeOptions } = require('../src/features/reading/option-place.ts');
const messageQuestions = require('../src/features/reading/message-questions.ts');

// A message's questions as main lists them.
const asked = (text, more) => ownerQuestions(text).map((question, index) => ({ id: `native:s:item#${index}`, projectId: 'p', terminalId: 't', at: 1, messageId: 'native:s:item', written: false, ...question, ...more }));
const cut = (text, questions = asked(text)) => cutAtSlots(placeOptions(text, questions).text).map(part => part.slot ?? part.text.trim());

test('the buttons stand right under their question, with or without a blank line before its list, and the words after it stay', () => {
  assert.deepEqual(cut('先说结果。\n\n@主人 PDF 要不要做？\n\n- **先不做**，看 [说明](docs/a.md)\n- 一起做\n\n其余照旧。'), ['先说结果。\n\n@主人 PDF 要不要做？', 0, '其余照旧。']);
  assert.deepEqual(cut('做完了。\r\n@Owner Which one?\r\n1. Keep `a`\r\n   and b\r\n2. Drop it'), ['做完了。\n@Owner Which one?', 0]);
  assert.deepEqual(cut('@主人\n\n留哪个？\n\n- 旧的\n- 新的'), ['@主人\n\n留哪个？', 0]);
});

test('each question of a message keeps its own; once one is settled its list is text again', () => {
  const text = '@主人 留吗？\n\n- 是\n- 否\n\n@主人 删吗？\n\n- 是\n- 否', [first, second] = asked(text);
  assert.deepEqual(cut(text), ['@主人 留吗？', 0, '@主人 删吗？', 1]);
  assert.deepEqual(placeOptions(text, [first, second]).placed, [first, second]);
  assert.deepEqual(cut(text, [second]), ['@主人 留吗？\n\n- 是\n- 否\n\n@主人 删吗？', 0]);
  assert.equal(placeOptions(text, []).text, text);
});

test('the same question asked twice is told by its place; items past the options stay as text', () => {
  const twice = '@主人 选？\n\n- A\n\n@主人 选？\n\n- A';
  assert.deepEqual(cut(twice, [asked(twice)[1]]), ['@主人 选？\n\n- A\n\n@主人 选？', 0]);
  assert.deepEqual(cut(`@主人 选？\n\n${[1, 2, 3, 4, 5, 6, 7].map(n => `${n}. 第${n}`).join('\n')}`), ['@主人 选？', 0, '7. 第7']);
});

test('a list that main did not take apart, read otherwise or cut stays whole', () => {
  const text = '@主人 选？\n\n- A\n- B', [question] = asked(text), long = `@主人 选？\n\n- ${'长'.repeat(400)}\n- B`;
  for (const other of [{ options: [] }, { options: ['A', 'C'] }, { options: ['A', 'B', 'C'] }, { text: '另一个？' }]) assert.deepEqual(placeOptions(text, [{ ...question, ...other }]), { text, placed: [] });
  assert.equal(placeOptions(long, asked(long)).text, long);
  assert.deepEqual([asksThis(text, question), asksThis('@主人 别的？', question)], [true, false]);
});

function options(list, props) {
  const Buttons = () => null, drawn = [], view = hookHarness('src/features/reading/MessageOptions.tsx', { '@phosphor-icons/react': {}, './i18n': {}, './QuestionOptions': { QuestionOptions: Buttons },
    './message-questions.ts': { useAsked: () => list }, './option-place.ts': require('../src/features/reading/option-place.ts') });
  const { result } = view.render('MessageOptions', { projectId: 'p', entryId: 'item', onError() {}, children: (...said) => { drawn.push(said); return null; }, ...props });
  view.dispose();
  const [words, slots = []] = drawn.at(-1), asks = nodes => elements(nodes).filter(({ props }) => props.question).map(({ props }) => [props.question.id, props.name]);
  return { words, slots: asks(slots), under: asks(result) };
}
test('what is not placed stands under the message, and a member’s reply takes only the questions it asks', () => {
  const text = '@主人 选？\n\n- A\n- B', [question] = asked(text), lost = { ...question, id: 'x#1', text: '找不到？', options: ['C'] };
  const { words, ...drawn } = options([question, lost], { text });
  assert.equal(words.includes('- A'), false);
  assert.deepEqual(drawn, { slots: [[question.id, undefined]], under: [['x#1', '找不到？']] });
  const untouched = { words: text, slots: [], under: [] };
  assert.deepEqual(options([question], { text, growing: true }), untouched);
  assert.deepEqual(options([{ ...lost, messageId: 'role:message:m' }], { text, runId: 'run' }), untouched);
});

test('Markdown draws a slot between its words, also where the question is in another part', t => {
  stubGlobals(t, { window: {} });
  const none = () => null, view = hookHarness('src/features/reading/Markdown.tsx', { dompurify: { __esModule: true, default: () => ({}) }, './useLongMarkdown': {}, './markdown-escape': {},
    './i18n': { t: words => words }, './reading-paths': {}, './PathText': { PathText: none }, './option-place.ts': require('../src/features/reading/option-place.ts') });
  const { text } = placeOptions('@主人 选？\n\n- A\n\n尾', asked('@主人 选？\n\n- A\n\n尾')), draw = part => elements(view.render('Markdown', { text: part, ownerAsk: true, slots: ['BUTTONS'] }).result);
  for (const [part, count] of [[text, 3], [text.slice(text.indexOf('\uE000')), 2]]) {
    const box = draw(part).find(({ props }) => props.className === 'reading-owner-parts');
    assert.deepEqual([box.props.children[1].length, box.props.children[1].some(({ props }) => props.children === 'BUTTONS')], [count, true]);
  }
  view.dispose();
});

test('the line to a question goes only while the question is the last thing said', () => {
  const { asksLast, isMessage } = messageQuestions, says = (id, at, more) => ({ kind: 'message', entry: { id, at, role: 'assistant', ...more } }), decision = { id: 'native:s:item', at: 5, excerpt: '' };
  const steps = { kind: 'tools', id: 'tool', entries: [] }, at = (grouped, inserts = [], id) => asksLast(id ? { ...decision, id } : decision, grouped, inserts);
  assert.equal(at([says('old', 1), says('item', 5), steps, says('wake', 6, { role: 'user', internal: true })]), true);
  assert.equal(at([says('item', 5), says('next', 6)]), false);
  assert.equal(at([says('item', 5)], [{ key: 'run:r', at: 7, runId: 'r' }]), false);
  assert.equal(at([says('item', 5)], [{ key: 'run:r', at: 7, runId: 'r', keep: true }]), true, 'a run at work says nothing');
  assert.equal(at([says('item', 5)], [{ key: 'run:r', at: 7, runId: 'r' }], 'role:handback:r'), true);
  assert.equal(at([]), false);
  assert.deepEqual([isMessage('role:handback:x', 'run:x'), isMessage('role:message:y', 'talk:y'), isMessage('native:s:item', 'other')], [true, true, false]);
});

test('as the buttons go the words at the top of the view are put back; a view at its end is left alone', t => {
  const { keepWords } = require('../src/features/reading/keep-words.ts'), frames = [];
  const part = (textContent, top) => ({ textContent, getBoundingClientRect: () => ({ top, height: 20 }) });
  const moved = (scrollTop, after) => {
    let parts = [part('above', -50), part('here', 10), part('below', 60)], to = null;
    const view = { scrollTop, clientHeight: 100, scrollHeight: 1000, querySelectorAll: () => parts, getBoundingClientRect: () => ({ top: 0 }), scrollTo: ({ top }) => { to = top; } };
    stubGlobals(t, { document: { querySelectorAll: () => [{ closest: () => view }] }, requestAnimationFrame: run => frames.push(run) });
    keepWords(); parts = after; frames.splice(0).forEach(run => run());
    return to;
  };
  assert.equal(moved(500, [part('here', -300), part('here', -22), part('below', 28)]), 468);
  assert.equal(moved(500, [part('here', 10)]), null); assert.equal(moved(890, [part('here', -22)]), null);
});
