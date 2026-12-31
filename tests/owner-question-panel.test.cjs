// The list of everything that waits for the owner's answer (src/features/owner-questions). Main is stood in for by the interface it promised.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { appView } = require('./helpers/app-view.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const list = require('../src/features/owner-questions/question-list.ts');

const question = (id, at, rest = {}) => ({ id, projectId: 'p1', terminalId: 't1', at, text: `Question ${id}`, messageId: `native:s:${id}`, written: false, ...rest });
const request = (id, at) => ({ id, kind: 'command', blocking: true, title: '', preview: 'npm test', questions: [], at });
const entry = requests => ({ dismissed: null, handoff: null, model: { identity: { runtimeSessionId: 's9', provider: 'codex' }, requests } });
const row = (key, { written = false, leaving = false } = {}) => ({ item: { key, at: 1, written }, leaving });
const icons = new Proxy({}, { get: () => () => null });
const words = { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]), currentLanguage: () => 'zh' };
const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };

test('questions and requests stand newest first, and those the owner has written about since come last', () => {
  const asked = list.openRequests(new Map([['t2', entry([request('r', 25)])]]));
  const items = list.questionItems([question('new-written', 40, { written: true }), question('b', 30), question('a', 20)], asked);
  assert.deepEqual(items.map(item => item.question?.id ?? item.open.request.id), ['b', 'r', 'a', 'new-written']);
});

test('a session’s other news gives the same requests, so nothing that reads them is drawn again; a closed view asks nothing', () => {
  const open = [request('r', 1)], first = list.openRequests(new Map([['t', entry(open)]]));
  assert.equal(list.openRequests(new Map([['t', entry(open)], ['u', entry([])]])), first);
  assert.equal(list.openRequests(new Map([['t', { ...entry(open), dismissed: 's9' }]])).length, 0);
});

test('an item that leaves stays in its place for its fade, and the next open one follows it', () => {
  const rows = list.nextRows([row('a'), row('b'), row('c')], [row('a').item, row('c').item]);
  assert.deepEqual(rows.map(({ item, leaving }) => [item.key, leaving]), [['a', false], ['b', true], ['c', false]]);
  assert.equal(list.rowAfter(rows, 1).item.key, 'c');
  assert.equal(list.rowAfter([row('a'), row('b'), row('gone', { leaving: true }), row('w', { written: true })], 2).item.key, 'b');
  assert.equal(list.rowAfter([row('gone', { leaving: true }), row('w', { written: true })], 0), undefined);
});

test('only a card the owner answered here takes them into the next field; one that is withdrawn while they write does not', t => {
  stubGlobals(t, { CSS: { escape: text => text } });
  const load = rendererLoader({ '@phosphor-icons/react': icons, './i18n': words, './i18n.ts': words, './useSeatNames.ts': {}, './native-store.ts': {}, './active-terminal': {}, './owner-mention.ts': {},
    './NativeRequestCard': {}, './user-speaker.ts': {}, './feed-parts': {} }, /^\.{1,2}\/(?!.*\.(?:json|css|mjs)$)/);
  const { goOn } = load('src/features/owner-questions/QuestionsPanel.tsx');
  const focusAfter = busy => {
    let focused = null;
    const node = (name, inside = {}) => ({ focus() { focused = name; }, scrollIntoView() {}, querySelector: selector => inside[selector] ?? null });
    const cards = { left: node('left', busy ? { '[aria-busy="true"]': node('busy') } : {}), next: node('next card', { '.owner-question-answer > textarea': node('next field') }) };
    goOn({ querySelector: selector => cards[Object.keys(cards).find(key => selector.includes(`"${key}"`))] ?? null }, [row('left', { leaving: true }), row('next')], 0);
    return focused;
  };
  assert.deepEqual([focusAfter(false), focusAfter(true)], ['next card', 'next field']);
});

function answering(t, ownerQuestions) {
  stubGlobals(t, { window: { agentrix: { ownerQuestions } } });
  const view = hookHarness('src/features/owner-questions/QuestionCard.tsx', { '@phosphor-icons/react': icons, './i18n': words, './useSeatNames.ts': {}, './agent-label.ts': {}, './role-steps.ts': {},
    './speaker.ts': {}, './time.ts': {}, './useNow.ts': {}, './user-speaker.ts': {}, './NativeRequestCard': {}, './feed-parts': { Markdown: () => null } });
  t.after(() => view.dispose());
  const box = { value: '' }, draw = () => elements(view.render('Answer', { question: question('q', 1), who: 'Lead', projectId: 'p1', showIt: null }).result);
  const field = () => { const node = draw().find(({ type }) => type === 'textarea'); node.props.ref.current = box; return node.props; };
  const press = (rest = {}) => field().onKeyDown({ key: 'Enter', shiftKey: false, repeat: false, nativeEvent: { isComposing: false }, preventDefault() {}, ...rest });
  const button = label => draw().find(({ type, props }) => type === 'button' && props.children === label)?.props;
  return { box, draw, field, press, button, type: value => { box.value = value; field().onInput({ currentTarget: box }); } };
}

test('Enter sends the words once; Shift+Enter, an input method, a held key and an empty field send nothing', async t => {
  const sent = [];
  const card = answering(t, { answer: (...args) => { sent.push(args); return new Promise(() => {}); } });
  card.press();
  card.type(' 30 seconds ');
  card.press({ shiftKey: true }); card.press({ nativeEvent: { isComposing: true } }); card.press({ repeat: true });
  assert.deepEqual(sent, []);
  card.press(); card.press();
  assert.deepEqual(sent, [['q', '30 seconds']]);
  assert.equal(card.field().readOnly, true);
  assert.equal(card.button('不用回答').disabled, true);
});

test('a refused answer keeps its words, says why and can go again; so does a call that fails', async t => {
  const results = [async () => ({ ok: false, error: 'The session has ended.' }), async () => { throw new Error('No answer from main'); }];
  const card = answering(t, { answer: () => results.shift()() });
  card.type('30');
  for (const reason of ['The session has ended.', 'No answer from main']) {
    card.press(); await settle();
    assert.equal(card.draw().find(({ props }) => props.role === 'alert').props.children, reason);
    assert.equal(card.box.value, '30');
    assert.equal(card.button('发送').disabled, false);
  }
});

test('a question that needs no answer is settled by its id', async t => {
  const settled = [], card = answering(t, { settle: async id => { settled.push(id); return { ok: true, value: null }; } });
  card.button('不用回答').onClick(); await settle();
  assert.deepEqual(settled, ['q']);
});

test('the panel draws a card for each, whole and named, the written ones under their heading, a request in its own session; closed it is hidden', t => {
  stubGlobals(t, { window: { agentrix: {} } });
  const cards = [], open = new Map([['t2', entry([request('r', 5)])]]), node = React.createElement;
  const load = rendererLoader({ '@phosphor-icons/react': icons, './i18n': words, './i18n.ts': words, './useSeatNames.ts': { useTeam: () => ({ names: new Map(), conductor: true, lead: null }) },
    './native-store.ts': { useNativeValue: select => select(open), nativeShown: () => true }, './active-terminal': {}, './owner-mention.ts': {},
    './NativeRequestCard': { NativeRequestCard: props => { cards.push(props); return null; } }, './user-speaker.ts': { leadName: () => '总指挥' },
    './feed-parts': { AgentMark: () => null, Markdown: ({ text }) => node('p', null, text) } }, /^\.{1,2}\/(?!.*\.(?:json|css|mjs)$)/);
  const { QuestionsPanel } = load('src/features/owner-questions/QuestionsPanel.tsx'), long = 'word '.repeat(800).trim();
  const projects = [{ id: 'p1', name: 'Shop', terminals: [{ id: 't1', agent: 'claude' }] }, { id: 'p2', name: 'Blog', terminals: [{ id: 't2', agent: 'codex' }] }];
  const draw = questions => renderToStaticMarkup(node(QuestionsPanel, { questions, projects, language: 'zh', onOpenProject: async () => true }));
  const speaker = { kind: 'agent', role: 'role', seatId: null, seatName: 'Designer', agent: 'claude', model: null };
  const html = draw([question('new', 9, { text: long, speaker }), question('old', 1, { terminalId: 'closed', written: true })]);
  assert.match(html, /^<section id="owner-questions"[^>]* hidden=""/);
  assert.ok(html.includes(long));
  assert.ok(html.includes('Designer') && html.includes('Shop') && html.includes('Blog'));
  assert.ok(html.indexOf('你已在对话里回复过') > html.indexOf('Blog') && html.indexOf('你已在对话里回复过') < html.indexOf('Question old'));
  assert.deepEqual(cards.map(({ terminalId, sessionId, projectId }) => [terminalId, sessionId, projectId]), [['t2', 's9', 'p2']]);
  load('src/features/owner-questions/question-list.ts').showQuestions(true);
  open.clear();
  const empty = draw([]);
  assert.match(empty, /role="status">现在没有问题等你/);
  assert.doesNotMatch(empty, /hidden=/);
});

test('the title bar’s button counts what is not written and the open requests; without any it stays, without a number', t => {
  const open = new Map([['t2', entry([request('r', 5)])]]);
  const app = appView(t, { './native-store.ts': { useNativeValue: select => select(open), nativeShown: () => true } });
  const { type } = app.render().find(node => node.type.name === 'QuestionsButton');
  const draw = questions => { const node = type({ questions }); return { props: node.props, count: elements(node).find(({ props }) => props.className === 'questions-count')?.props.children }; };
  assert.equal(draw([question('a', 1), question('b', 2, { written: true })]).count, 2);
  open.clear();
  const quiet = draw([question('b', 2, { written: true })]);
  assert.equal(quiet.count, undefined);
  assert.equal(quiet.props['aria-expanded'], false);
  quiet.props.onClick();
  assert.equal(draw([]).props['aria-expanded'], true);
  quiet.props.onClick();
});
