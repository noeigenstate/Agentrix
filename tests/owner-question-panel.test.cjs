// The list of everything that waits for the owner's answer (src/features/owner-questions). Main is stood in for by the interface it promised.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { appView } = require('./helpers/app-view.cjs');
const { assertRule, readCss } = require('./helpers/css-rules.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const list = require('../src/features/owner-questions/question-list.ts');
const { answering: isAnswering } = require('../src/features/owner-questions/answering.ts');

const question = (id, at, rest = {}) => ({ id, projectId: 'p1', terminalId: 't1', at, text: `Question ${id}`, options: [], messageId: `native:s:${id}`, written: false, ...rest });
const request = (id, at) => ({ id, kind: 'command', blocking: true, title: '', preview: 'npm test', questions: [], at });
const entry = requests => ({ dismissed: null, handoff: null, model: { identity: { runtimeSessionId: 's9', provider: 'codex' }, requests } });
const row = (key, { written = false, leaving = false } = {}) => ({ item: { key, at: 1, written, projectId: 'p1' }, leaving });
const icons = new Proxy({}, { get: () => () => null });
const words = { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]), currentLanguage: () => 'zh' };
const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };

const homes = new Map([['t1', 'p1'], ['t2', 'p2']]), ids = items => items.map(item => item.question?.id ?? item.open.request.id);
test('the questions of a project stand together, the projects by their newest, and those the owner has written about since come last', () => {
  const asked = list.openRequests(new Map([['t2', entry([request('r', 25)])]]));
  const items = list.questionItems([question('new-written', 40, { written: true }), question('b', 30), question('a', 20)], asked, homes);
  assert.deepEqual(ids(items), ['b', 'a', 'r', 'new-written']);
  assert.deepEqual(ids(list.questionItems([question('b', 24), question('a', 20)], asked, homes)), ['r', 'b', 'a']);
  assert.equal(list.questionItems([question('x', 1, { terminalId: 'closed' })], [], homes)[0].projectId, 'p1', 'its terminal is closed: the question names its project');
});

test('in the open list a project keeps its place while its questions are answered and others arrive; closed, the newest leads again', () => {
  const at = (key, when, projectId) => ({ key, at: when, written: false, projectId }), keys = rows => rows.map(({ item, leaving }) => leaving ? `(${item.key})` : item.key);
  const a1 = at('a1', 10, 'a'), a2 = at('a2', 3, 'a'), a3 = at('a3', 3, 'a'), b1 = at('b1', 5, 'b'), rows = list.nextRows([], [a1, a2, a3, b1]);
  const left = list.nextRows(rows, [b1, a2, a3], true);
  assert.deepEqual(keys(left), ['(a1)', 'a2', 'a3', 'b1']);
  assert.equal(list.rowAfter(left, 0).item, a2, 'on to the same project');
  const more = [at('c1', 30, 'c'), at('b2', 20, 'b'), b1, a2, a3];
  assert.deepEqual(keys(list.nextRows(left.slice(1), more, true)), ['c1', 'a2', 'a3', 'b2', 'b1']);
  assert.deepEqual(keys(list.nextRows(left.slice(1), more)), ['c1', 'b2', 'b1', 'a2', 'a3']);
  assert.deepEqual(keys(list.nextRows(rows, [a1, a3, b1], true)), ['a1', '(a2)', 'a3', 'b1'], 'one of two asked at the same time');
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

// Each card asks a question of its own: what is on its way is kept by the question's id.
let asked = 0;
function answering(t, ownerQuestions) {
  stubGlobals(t, { window: { agentrix: { ownerQuestions } } });
  const view = hookHarness('src/features/owner-questions/QuestionCard.tsx', { '@phosphor-icons/react': icons, './i18n': words, './useSeatNames.ts': {}, './agent-label.ts': {}, './role-steps.ts': {},
    './speaker.ts': {}, './time.ts': {}, './useNow.ts': {}, './user-speaker.ts': {}, './NativeRequestCard': {}, './feed-parts': { Markdown: () => null },
    './QuestionOptions': { QuestionOptions: () => null, useAnswering: isAnswering } });
  t.after(() => view.dispose());
  const id = `q${++asked}`, box = { value: '' }, draw = () => elements(view.render('Answer', { question: question(id, 1), who: 'Lead', projectId: 'p1', showIt: null }).result);
  const field = () => { const node = draw().find(({ type }) => type === 'textarea'); node.props.ref.current = box; return node.props; };
  const press = (rest = {}) => field().onKeyDown({ key: 'Enter', shiftKey: false, repeat: false, nativeEvent: { isComposing: false }, preventDefault() {}, ...rest });
  const button = label => draw().find(({ type, props }) => type === 'button' && props.children === label)?.props;
  return { id, box, draw, field, press, button, type: value => { box.value = value; field().onInput({ currentTarget: box }); } };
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
    card.press(); await settle();
    assert.equal(card.draw().find(({ props }) => props.role === 'alert').props.children, reason);
    assert.equal(card.box.value, '30');
    assert.equal(card.button('发送').disabled, false);
  }
});

test('a question that needs no answer is settled by its id', async t => {
  const settled = [], card = answering(t, { settle: async id => { settled.push(id); return { ok: true, value: null }; } });
  card.button('不用回答').onClick(); await settle();
  assert.deepEqual(settled, [card.id]);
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
  assert.deepEqual([...html.matchAll(/<h3[^>]*owner-questions-project[^>]*><span>(\d+)<\/span>([^<]+)/g)].map(found => found.slice(1)), [['01', 'Shop'], ['02', 'Blog'], ['01', 'Shop']]);
  const named = [...html.matchAll(/<article[^>]*aria-labelledby="([^"]+)"/g)].map(([, name]) => name.split(' ')[0]);
  assert.deepEqual(named, [...html.matchAll(/<h3 id="([^"]+)" class="owner-questions-project"/g)].map(([, id]) => id), 'each card is read with its project');
  assert.deepEqual(cards.map(({ terminalId, sessionId, projectId }) => [terminalId, sessionId, projectId]), [['t2', 's9', 'p2']]);
  load('src/features/owner-questions/question-list.ts').showQuestions(true);
  open.clear();
  const empty = draw([]);
  assert.match(empty, /role="status">现在没有问题等你/);
  assert.doesNotMatch(empty, /hidden=/);
});

test('the title bar’s button counts what is not written and the open requests; without any it stays, without a number', t => {
  const open = new Map([['t2', entry([request('r', 5)])]]);
  const app = appView(t, { dom: { querySelectorAll: () => [] }, './native-store.ts': { useNativeValue: select => select(open), nativeShown: () => true } });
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

// The list as a column beside the page: where it stands, what gives way to it, and what a conversation has in view meanwhile.
const panel = readCss('src/features/owner-questions/owner-questions.css'), COLUMN = '@media (min-width: 1001px)', OVER = '@media (max-width: 1000px)';

test('the list is a column of the page, and lies over it only in a narrow window', () => {
  const own = panel.rule('.owner-questions');
  assert.deepEqual([own.position, own.flex, own['box-shadow']], [undefined, 'none', undefined]);
  assert.equal(panel.rule('.owner-questions', OVER).position, 'absolute');
  // An open project's frame ends before the column, which itself runs to the window's edges.
  assert.ok(readCss('src/shared/styles/workbench.css').rule('.app-shell.has-questions > .workspace-layout::before', COLUMN).right.includes('--questions-width'));
  assertRule(panel, '.owner-questions', { width: 'var(--questions-width)' });
});

test('beside the list the activity pane gives way unless the window is wide, and comes back with the room', t => {
  let narrow = true;
  stubGlobals(t, { matchMedia: () => ({ matches: narrow }) });
  const list = { shown: false }, project = { id: 'p', name: 'Fixture', terminals: [] };
  const app = appView(t, { project, bridge: { onState(tell) { tell({ projects: [project], settings: { activityPane: true } }); return () => {}; } },
    './native-store.ts': { useNativeValue: () => 0, nativeShown: () => true }, './ProjectPanel': { ProjectCard: function ProjectCard() {} },
    './question-list.ts': { followShown: () => () => {}, questionsShown: () => list.shown, openRequests: () => [], showQuestions() {} } });
  const state = () => {
    const nodes = app.render(), shell = nodes.find(({ props }) => props.className?.startsWith?.('app-shell'));
    return [shell.props.className.includes('has-questions'), nodes.find(({ type }) => type.name === 'ProjectCard').props.activityOpen];
  };
  assert.deepEqual(state(), [false, true]);
  list.shown = true;
  assert.deepEqual(state(), [true, false]);
  narrow = false;
  assert.deepEqual(state(), [true, true]);
});

test('a conversation keeps the words at its top as its width changes; one at its end, or of the same width, is not touched', t => {
  let run = null;
  const part = (top, height) => ({ top, height, isConnected: true, getBoundingClientRect() { return { top: this.top, height: this.height, bottom: this.top + this.height }; } });
  const view = (scrollTop, parts) => ({ scrollTop, scrollHeight: 2000, clientHeight: 500, clientWidth: 700, parts, querySelectorAll: () => parts, getBoundingClientRect: () => ({ top: 100 }),
    scrollTo({ top }) { this.scrollTop = top; } });
  const reading = view(600, [part(-400, 450), part(74, 100), part(200, 60)]), atEnd = view(1500, [part(74, 100)]), same = view(600, [part(74, 100)]);
  stubGlobals(t, { document: { querySelectorAll: () => [reading, atEnd, same] }, requestAnimationFrame: draw => { run = draw; return 1; } });
  const { keepPlaces } = require('../src/features/owner-questions/keep-places.ts');
  keepPlaces();
  // Narrower: the part at the top (half of it above the line, 24px under the edge) is twice as tall and 300px further down.
  Object.assign(reading, { clientWidth: 400 }); Object.assign(reading.parts[1], { top: 374, height: 200 });
  Object.assign(atEnd, { clientWidth: 400 }); atEnd.parts[0].top = 374; same.parts[0].top = 374;
  run();
  assert.deepEqual([reading.scrollTop, atEnd.scrollTop, same.scrollTop], [600 + 474 - 124, 1500, 600]);
});
