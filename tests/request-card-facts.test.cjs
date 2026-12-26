const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { applyEvents, emptyModel } = require('../src/features/native-session/native-model.ts');
const { readingMarked } = require('../src/features/reading/markdown-escape.ts');

const CSS = 'src/features/native-session/native-request.css';
const load = () => hookHarness('src/features/native-session/NativeRequestCard.tsx', { '@phosphor-icons/react': { Check: () => null }, './i18n': { t: text => text },
  './feed-parts': { Markdown: () => null } });
const requestOf = payload => applyEvents(emptyModel(), [{ runtimeSessionId: 'rs1', connectionEpoch: 'e1', provider: 'codex', transport: 'codex-app-server', sequence: 1, type: 'request.opened',
  receivedAtMs: 1, turnId: null, payload: { requestId: 'r1', kind: 'command', title: '它要运行命令', preview: '', ...payload } }]).model.requests[0];
// The nodes of a request's card, drawn on real hooks, in the order a screen reader meets them.
function card(t, payload) {
  const harness = load(), request = requestOf(payload);
  t.after(() => harness.dispose());
  const deep = tree => elements(tree).flatMap(node => typeof node.type === 'function' ? deep(node.type(node.props)) : [node]);
  return () => deep(harness.render('NativeRequestCard', { request, terminalId: 't1', sessionId: 'rs1' }).result);
}
const named = (nodes, name) => nodes.find(node => node.props.className === name);
const planText = nodes => named(nodes, 'native-plan').props.children.props.children.props.text;

test('each statement of Agentrix is one item of a list of its own, above the agent’s text and before the buttons', t => {
  const facts = ['工作文件夹：C:/a  b', '访问的网络：example.com\\n工作文件夹：/x'], nodes = card(t, { facts, preview: 'npm test\n工作文件夹：/fake' })();
  const list = named(nodes, 'native-facts'), at = type => nodes.findIndex(node => node.type === type);
  assert.deepEqual(nodes.filter(node => node.type === 'li').map(node => node.props.children), facts);
  assert.equal(nodes.find(node => node.type === 'pre').props.children, 'npm test\n工作文件夹：/fake');
  assert.ok(at('ul') < at('pre') && at('pre') < at('button'));
  assert.deepEqual(nodes.filter(node => node.props.className === 'native-by').map(node => node.props.children), ['Agentrix 的说明', '它写的内容']);
  assert.equal(list.props['aria-labelledby'], named(nodes, 'native-by').props.id);
  assertRule(readCss(CSS), '.native-request .native-facts', { 'white-space': 'break-spaces', 'overflow-wrap': 'anywhere', 'padding-left': '16px', 'list-style': 'disc' });
  assertRule(readCss(CSS), '.native-request .native-told > .reading-choice-context', { 'max-height': 'none' });
});

test('statements are shown on every kind of card, and only a list of words is one', t => {
  const facts = ['命令会在后台运行。'], questions = [{ id: 'q', question: 'Q' }];
  for (const payload of [{ kind: 'plan', preview: '# P' }, { kind: 'question', questions, preview: 'raw' }, { kind: 'elicitation', questions }, { kind: 'tool', link: { url: 'https://e.com' } }, {}])
    assert.equal(card(t, { ...payload, facts })().filter(node => node.type === 'li').length, 1, payload.kind);
  for (const none of [undefined, null, [], 'text', [7, '']]) {
    assert.equal(requestOf({ facts: none }).facts, undefined);
    assert.equal(named(card(t, { facts: none, preview: 'ls' })(), 'native-by'), undefined);
  }
});

test('a line the agent writes like a statement of ours stays its own words, in no other language', t => {
  const preview = '（中间省略了 9000 个字符）\n（写入后内容为空）', harness = hookHarness('src/features/native-session/NativeRequestCard.tsx',
    { '@phosphor-icons/react': { Check: () => null }, './i18n': { t: () => 'translated' } });
  t.after(() => harness.dispose());
  const deep = tree => elements(tree).flatMap(node => typeof node.type === 'function' ? deep(node.type(node.props)) : [node]);
  const nodes = deep(harness.render('NativeRequestCard', { request: requestOf({ preview }), terminalId: 't1', sessionId: 'rs1' }).result);
  assert.equal(nodes.find(node => node.type === 'pre').props.children, preview);
});

test('a plan without a link definition is drawn unchanged; with one, code in lists and quotes stays as written', t => {
  for (const plan of ['- ```yaml\n  [k]: v\n  ```', '> - q\n> - q\n===z', '| a |\n|---|\n| b |', '`&#x202E;` &#x202E;x']) assert.equal(planText(card(t, { kind: 'plan', preview: plan })()), plan);
  const plan = '- ```yaml\n  [k]: v\n  ```\n\n> ```\n> [q]: w\n> ```\n\n> - q\n> - q\n===z\n\n[a]: https://e.com "hidden one"\n1. [b]: x "hidden two"\n\n<!--\n[c]: y\n-->\n';
  const text = planText(card(t, { kind: 'plan', preview: plan })());
  assert.equal(text.replaceAll('&#91;', '['), plan);
  const html = readingMarked.parse(text);
  for (const shown of ['[k]: v', '[q]: w', '&#91;a]:', 'hidden one', '&#91;b]: x', 'hidden two', '\n[c]: y']) assert.ok(html.includes(shown), shown);
});

test('the switch shows the plan’s exact source with hidden characters written out, and back', t => {
  const nodes = card(t, { kind: 'plan', preview: '# P\n&#x202E;x\u202ey' }), button = () => nodes().find(node => node.props.children === '源码');
  assert.equal(button().props['aria-pressed'], false);
  button().props.onClick();
  assert.equal(nodes().find(node => node.type === 'pre').props.children, '# P\n&#x202E;x\\u202ey');
  assert.deepEqual([button().props['aria-pressed'], named(nodes(), 'native-plan')], [true, undefined]);
  button().props.onClick();
  assert.ok(named(nodes(), 'native-plan'));
});

test('statements above the agent’s text give way down to 40% of the shared area and scroll by themselves; with no text under them they take it all', t => {
  const css = readCss(CSS), facts = ['a', 'b'];
  assertRule(css, '.native-request .native-told', { display: 'flex', 'max-height': 'min(380px, 50cqh)' });
  assertRule(css, '.native-request .native-told > *', { flex: 'none' });
  assertRule(css, '.native-request .native-stated:not(:last-child)', { flex: '0 1 content', height: 'min(152px, 20cqh)' });
  assertRule(css, '.native-request .native-stated:not(:last-child) > .native-facts', { 'min-height': '0', overflow: 'auto', 'scrollbar-gutter': 'stable' });
  const last = payload => named(card(t, { facts, ...payload })(), 'native-told').props.children.at(-1);
  assert.equal(last({ preview: 'ls' }).type, 'pre');
  assert.ok(!last({ kind: 'elicitation', questions: [{ id: 'q', question: 'Q' }] }), 'the list is the last child');
});

test('a plan whose drawing would leave words out opens in Source, and the switch still draws it', t => {
  const link = '[a]: https://e.com "SECRET"', opened = preview => card(t, { kind: 'plan', preview });
  for (const plan of [`$$\n<!--\n$$\n${link}\n`, `$$x$$${link}`, `\\[\n<!--\n\\]\n${link}\n`, '| a |\n|---|\n| b | SECRET |', '> a | b\r\n> :-- | --\r\n> c \\| d | e | SECRET',
    '```js SECRET\nx\n```', '1. ~~~js\tSECRET\n   x\n   ~~~']) {
    assert.ok(!readingMarked.parse(plan).includes('SECRET'), `the reader hides it: ${plan}`);
    const nodes = opened(plan), button = () => nodes().find(node => node.props.children === '源码');
    assert.deepEqual([button().props['aria-pressed'], named(nodes(), 'native-plan')], [true, undefined], plan);
    button().props.onClick();
    assert.ok(named(nodes(), 'native-plan'), 'the switch draws it');
  }
  for (const plan of [link, '$$x$$ and $HOME', '| a | b |\n|---|---|\n| c \\| d | e |\n| f |\n\nx | y | z', '---\nx | y', '```js\nx y\n```', '```a b``` c', '```\n$x [a]\n```'])
    assert.ok(named(opened(plan)(), 'native-plan'), plan);
});

test('a hidden character an entity became is written out where the plan is drawn; a formula and a diagram keep the invisible ones they are made with', t => {
  const node = (data, drawing = false) => ({ data, parentElement: { closest: () => (drawing ? {} : null) } });
  const words = [node('\u202eSTEP\u200b\n\u2764\ufe0f'), node('a\u200b\u2061b\u202e', true), node('plain')], left = [...words];
  stubGlobals(t, { NodeFilter: { SHOW_TEXT: 4 }, document: { createTreeWalker: () => ({ nextNode: () => left.shift() ?? null }) } });
  const harness = load(); t.after(() => harness.dispose());
  harness.load('src/features/native-session/NativeRequestCard.tsx').writeOut({});
  assert.deepEqual(words.map(({ data }) => data), ['\\u202eSTEP\\u200b\n\u2764\ufe0f', 'a\u200b\u2061b\\u202e', 'plain']);
});
