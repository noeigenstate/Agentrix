// A request of a session stands once, as a question does (question-once.test.cjs): the left column shows it with its buttons and the conversation leads there by
// one line, or the conversation has the buttons itself. What one line cannot hold of it is read in the conversation either way.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assertRule, readCss } = require('./helpers/css-rules.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const kept = require('../src/features/owner-questions/kept-words.ts');
const list = require('../src/features/owner-questions/question-list.ts');

const words = { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]) }, icons = new Proxy({}, { get: () => () => null });
const ask = (id, at, more) => ({ terminalId: 't1', sessionId: 's', agent: 'claude', request: { id, kind: 'command', blocking: true, title: '', preview: 'npm run migrate', questions: [], at, ...more } });
const question = { id: 'q', projectId: 'p1', terminalId: 't1', at: 1, text: '留吗？', options: ['是', '否'], messageId: 'm', written: false, task: null };
// What follows on the answer are promises alone.
const settle = async () => { for (let step = 0; step < 5; step++) await null; };

// The page with the column of p1 and a conversation that draws each request's card. measure() gives the watched buttons their height.
function page(t, requests, { questions = [], answer = async () => ({ ok: true }) } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const watched = new Set(), sent = [], focused = [];
  const box = { scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 100, height: 100 }), contains: () => false,
    querySelector: selector => ({ focus: () => focused.push(selector), getBoundingClientRect: () => ({ top: 150, bottom: 190, height: 40 }), querySelector: part => ({ part }) }) };
  stubGlobals(t, { CSS: { escape: text => text }, document: { activeElement: null, body: {}, documentElement: { dataset: { motion: 'off' } }, querySelectorAll: () => [] },
    window: { agentrix: { nativeSession: { answer: (...args) => { sent.push(args.slice(2)); return answer(...args); } } } },
    ResizeObserver: class { constructor(run) { this.run = run; } observe() { watched.add(this); } disconnect() { watched.delete(this); } } });
  const measure = height => { for (const { run } of watched) run([{ contentRect: { height } }]); t.mock.timers.tick(1); };
  const props = { projectId: 'p1', questions, projects: [{ id: 'p1', terminals: [{ id: 't1' }] }], language: 'zh', folded: false, away: true }, state = { requests };
  const view = hookHarness('src/features/owner-questions/ColumnQuestions.tsx', { './i18n': words, './native-store.ts': { useNativeValue: () => state.requests }, './active-terminal': {}, './owner-mention.ts': {},
    './NativeRequestCard': { settleClicks: () => () => {} }, './QuestionCard': { QuestionCard: 'card' } }, { memo: part => part });
  const draw = () => { const node = view.render('ColumnQuestions', props).result; if (node) node.props.ref.current = box; return elements(node).filter(({ type }) => type === 'card').map(card => card.props); };
  draw();
  const column = (rest = {}) => { if (rest.requests) state.requests = rest.requests; Object.assign(props, { away: false }, rest); const cards = draw(); measure(40); return cards; };
  const deep = tree => elements(tree).flatMap(node => typeof node.type === 'function' ? deep(node.type(node.props)) : [node]);
  // A request's card in the conversation; as the column draws it with more.
  const card = ({ request, terminalId, sessionId }, more) => {
    const harness = hookHarness('src/features/native-session/NativeRequestCard.tsx', { '@phosphor-icons/react': icons, './i18n': words, './feed-parts': { Markdown: () => null } });
    t.after(() => harness.dispose());
    const all = () => deep(harness.render('NativeRequestCard', { request, terminalId, sessionId, ...more?.() }).result);
    const named = name => all().find(node => node.props.className?.split(' ').includes(name));
    return { all, named, line: () => named('reading-ask-line'), button: label => all().find(node => node.type === 'button' && node.props.children === label), buttons: () => all().filter(node => node.props.className?.includes('press-settled')).length,
      said: () => elements(named('reading-ask-line')).map(node => node.props.children).filter(text => typeof text === 'string'), dispose: harness.dispose };
  };
  let open = true;
  const leave = () => { if (open) view.dispose(); open = false; };
  t.after(() => { leave(); kept.keepOnly(new Set()); });
  return { leave, column, measure, card, sent, focused };
}

test('an approval the column shows is one line in the conversation, with what it wants; its buttons are back whenever the column does not show them', t => {
  const a = ask('a', 1), { column, measure, card } = page(t, [a]), here = card(a);
  assert.deepEqual([here.line(), here.buttons()], [undefined, 2], 'no column yet');
  column();
  assert.deepEqual([here.said(), here.buttons(), here.named('native-told')], [['它要运行命令', 'npm run migrate'], 0, undefined]);
  measure(0); assert.equal(here.buttons(), 2, 'the column’s have no size');
  measure(40); assert.equal(here.buttons(), 0);
  column()[0].onToggle(list.requestKey(a)); column(); assert.equal(here.buttons(), 2, 'folded there');
  column()[0].onToggle(list.requestKey(a)); column(); assert.equal(here.buttons(), 0);
  column({ folded: true, away: true }); assert.equal(here.buttons(), 2, 'the column is away');
});

test('several requests and a question have their buttons in one place each, whichever card is open', t => {
  const a = ask('a', 3), b = ask('b', 2, { questions: [{ id: 'k', question: '用**哪个**？', options: ['A'] }], kind: 'question' }), c = ask('c', 1, { link: 'https://example.com/x' });
  const { column, card } = page(t, [a, b, c], { questions: [question] }), cards = [a, b, c].map(one => card(one));
  const lines = () => cards.map(one => !!one.line()), open = key => { const rows = column(); if (!rows.find(row => row.open && row.item.key === key)) rows[0].onToggle(key); column(); };
  for (const [index, one] of [a, b, c].entries()) {
    open(list.requestKey(one));
    assert.deepEqual(lines(), [0, 1, 2].map(at => at === index));
    assert.deepEqual(cards.map(({ buttons }) => buttons() > 0), [0, 1, 2].map(at => at !== index));
  }
  assert.deepEqual(cards[2].said(), ['它请你打开一个网页', 'https://example.com/x']);
  open(list.requestKey(b)); assert.deepEqual(cards[1].said(), ['它有问题要问你', '用哪个？']);
  open(list.questionKey('q')); assert.deepEqual(lines(), [false, false, false]);
  open(list.requestKey(a)); column({ requests: [b, c] });
  assert.deepEqual(cards.slice(1).map(one => !!one.line()), [true, false], 'answered or withdrawn, the next one opens there');
});

test('what one line cannot hold stays in the conversation to read: several lines, a long command, what Agentrix states, a plan, who asks', t => {
  const shown = more => { const one = ask(`r${JSON.stringify(more).length}`, 1, more), { column, card } = page(t, [one]), here = card(one); column(); assert.equal(here.buttons(), 0); t.mock.timers.reset(); return here; };
  const pre = here => here.all().find(node => node.type === 'pre')?.props.children;
  const change = shown({ kind: 'file-change', preview: 'src/a.ts\n+ one\nsrc/b.ts' });
  assert.deepEqual([change.said(), pre(change)], [['它要修改文件', 'src/a.ts'], 'src/a.ts\n+ one\nsrc/b.ts']);
  assert.equal(pre(shown({ preview: 'x'.repeat(200) })), 'x'.repeat(200));
  const reason = shown({ facts: ['它会更新数据表。'] });
  assert.deepEqual([reason.all().find(node => node.type === 'li').props.children, pre(reason)], ['它会更新数据表。', undefined], 'the short command is on the line already');
  assert.ok(shown({ kind: 'plan', preview: '# P' }).named('native-plan'));
  assert.equal(shown({ asker: 'reviewer' }).named('native-asker').props.children, '由助手 reviewer 提出');
});

test('a press on the line opens the request’s card in the column and puts the focus on the card, never on a button', t => {
  const a = ask('a', 2), { column, card, focused, sent } = page(t, [a, ask('b', 1)]), here = card(a);
  column(); here.line().props.onClick(); column();
  assert.deepEqual([focused, sent], [[`[data-question="${list.requestKey(a)}"]`], []]);
});

test('an answer sent in one place shuts the other, a refusal opens both again, and what was typed is in both', async t => {
  let refuse;
  const one = ask('a', 1, { kind: 'question', questions: [{ id: 'k', question: 'Key?', isSecret: true }] }), key = list.requestKey(one);
  const { column, leave, card, sent } = page(t, [one], { answer: () => new Promise(done => { refuse = () => done({ ok: false, error: 'not taken' }); }) });
  const here = card(one), there = card(one, () => ({ projectId: 'p1', work: kept.workOf(key), onWork: change => kept.keepWork(key, true, change) })), field = at => at.all().find(({ type }) => type === 'input').props;
  field(here).onChange({ target: { value: 'hunter2' } });
  column();
  assert.deepEqual([here.buttons(), field(there).value, there.buttons()], [0, 'hunter2', 2]);
  column({ away: true });
  here.button('提交回答').props.onClick(); there.button('提交回答').props.onClick();
  assert.deepEqual([sent, there.button('提交回答').props.disabled], [[['a', { answers: { k: 'hunter2' } }]], true]);
  refuse(); await settle();
  for (const at of [here, there]) assert.deepEqual([at.button('提交回答').props.disabled, at.named('form-error').props.children], [false, 'not taken']);
  // The column has gone, the card in the conversation has not: the secret goes with the card.
  leave(); await settle();
  assert.equal(field(here).value, 'hunter2');
  here.dispose();
  assert.deepEqual(kept.workOf(key).drafts, {});
});

test('the line is amber in its first words and cut at its end, and has none of the card’s own ground', () => {
  const css = readCss('src/features/native-session/native-session.css');
  assertRule(css, '.native-request.is-led > .reading-ask-line > b', { color: 'var(--warning)' });
  assertRule(css, '.native-request.is-led > .reading-ask-line > :is(b, b + span)', { overflow: 'hidden', 'white-space': 'nowrap', 'text-overflow': 'ellipsis' });
});
