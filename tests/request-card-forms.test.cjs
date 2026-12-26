const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { applyEvents, emptyModel } = require('../src/features/native-session/native-model.ts');

const READER = () => null;
const settle = async () => { for (let round = 0; round < 10; round++) await Promise.resolve(); };
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const textOf = node => [node.props.children].flat(Infinity).filter(child => typeof child === 'string').join('');

// The card of a request as main publishes it: folded by the model, drawn on real hooks, with main and the link opener faked.
function card(t, payload, { opens = [{ ok: true, value: { kind: 'external' } }] } = {}) {
  const sent = [], opened = [];
  stubGlobals(t, { window: { agentrix: { nativeSession: { answer: async (...args) => { sent.push(args[3]); return { ok: true, value: {} }; } },
    openLink: async (...args) => { opened.push(args); return opens.shift(); } } } });
  const event = { runtimeSessionId: 'rs1', connectionEpoch: 'e1', provider: 'claude', transport: 'claude-sdk', sequence: 1, type: 'request.opened', receivedAtMs: 1, turnId: null,
    payload: { requestId: 'r1', kind: 'elicitation', title: 'MCP', ...payload } };
  const [request] = applyEvents(emptyModel(), [event]).model.requests;
  const harness = hookHarness('src/features/native-session/NativeRequestCard.tsx', { '@phosphor-icons/react': { Check: () => null }, './i18n': { t: fill },
    './feed-parts': { Markdown: READER } }, { lazy: open => Object.assign(() => null, { open }) });
  t.after(() => harness.dispose());
  const deep = tree => elements(tree).flatMap(node => typeof node.type === 'function' ? deep(node.type(node.props)) : [node]);
  const all = () => deep(harness.render('NativeRequestCard', { request, terminalId: 't1', sessionId: 'rs1' }).result);
  const button = label => all().find(node => node.type === 'button' && node.props.children === label), inputs = () => all().filter(node => node.type === 'input');
  return { sent, opened, all, button, inputs, type: (index, value) => inputs()[index].props.onChange({ target: { value } }),
    texts: () => all().map(textOf).filter(Boolean), radios: () => all().filter(node => node.props.role === 'radio'), title: () => textOf(all().find(node => node.type === 'strong')),
    click: async label => { button(label).props.onClick({ currentTarget: { closest: selector => selector === '[data-project-id]' ? { dataset: { projectId: 'p1' } } : null } }); await settle(); } };
}

test('a form shows the sender’s message above its questions, names the helper that asks, and sends typed values as strings', async t => {
  const view = card(t, { preview: 'Set up the server', asker: 'reviewer', questions: [
    { id: 'name', question: 'Name' }, { id: 'tls', question: 'Use TLS?', type: 'boolean' }, { id: 'port', question: 'Port', type: 'integer' }, { id: 'rate', question: 'Rate', type: 'number' }] });
  const nodes = view.all(), message = nodes.findIndex(node => node.type === 'pre');
  assert.equal(view.title(), '它需要你填写信息');
  assert.equal(textOf(nodes[message]), 'Set up the server');
  assert.ok(message < nodes.findIndex(node => node.type === 'fieldset'));
  assert.ok(view.texts().includes('由助手 reviewer 提出'));
  assert.deepEqual([view.radios().length, view.inputs().length], [2, 3], 'yes or no is two options and no field of words');
  view.type(0, 'main'); view.radios()[1].props.onClick(); view.type(1, ' 8080 '); view.type(2, '-0.5');
  await view.click('提交回答');
  assert.deepEqual(view.sent, [{ answers: { name: 'main', tls: 'false', port: '8080', rate: '-0.5' } }]);
});

test('a number field says in place what is wrong and nothing is sent until it is right', t => {
  const view = card(t, { questions: [{ id: 'port', question: 'Port', type: 'integer' }, { id: 'rate', question: 'Rate', type: 'number', required: false }] });
  const alerts = () => view.all().filter(node => node.props.role === 'alert').map(textOf), shut = () => view.button('提交回答').props.disabled;
  assert.deepEqual([alerts(), shut()], [[], true], 'an empty field is no mistake yet');
  for (const wrong of ['1.5', 'abc', '0x10', '99999999999999999999']) { view.type(0, wrong); assert.deepEqual([alerts(), shut()], [['请填写整数。'], true], wrong); }
  const field = view.inputs()[0].props, told = view.all().find(node => node.props.role === 'alert').props;
  assert.deepEqual([field['aria-invalid'], field['aria-describedby']], [true, told.id]);
  view.type(0, '-3'); assert.deepEqual([alerts(), shut(), view.inputs()[0].props['aria-invalid']], [[], false, undefined]);
  for (const wrong of ['x', 'Infinity', '1e999']) { view.type(1, wrong); assert.deepEqual([alerts(), shut()], [['请填写数字。'], true], `${wrong}: an optional one too`); }
  view.type(1, '1e3'); assert.deepEqual([alerts(), shut()], [[], false]);
});

test('an optional question is marked and left out when empty; the others are still needed', async t => {
  const view = card(t, { questions: [{ id: 'a', question: 'A' }, { id: 'b', question: 'B', required: false }, { id: 'c', question: 'C', required: false, multiSelect: true, options: ['x'] }] });
  assert.deepEqual(view.all().filter(node => node.type === 'legend').map(node => elements(node.props.children).filter(part => part.type === 'span').map(textOf)), [[], ['（可选）'], ['（可选）']]);
  assert.equal(view.button('提交回答').props.disabled, true);
  view.type(0, 'yes'); await view.click('提交回答');
  assert.deepEqual(view.sent, [{ answers: { a: 'yes' } }]);
  const none = card(t, { questions: [{ id: 'b', question: 'B', required: false }] });
  await none.click('提交回答');
  assert.deepEqual(none.sent, [{ answers: {} }]);
});

test('a link shows its whole address, opens through the project only on a click, and is confirmed apart from that', async t => {
  const url = `https://example.com/sign-in?state=${'a'.repeat(300)}`;
  const view = card(t, { preview: 'Sign in', link: { url } }, { opens: [{ ok: false, error: 'no browser' }, { ok: true, value: { kind: 'external' } }] });
  assert.equal(view.title(), '它请你打开一个网页');
  assert.ok(view.texts().includes('Sign in') && view.texts().includes(url), 'the message and the full address');
  assert.deepEqual([view.opened, view.button('我已完成').props.disabled], [[], true]);
  await view.click('打开网页');
  assert.deepEqual([view.opened, view.button('我已完成').props.disabled, view.texts().includes('no browser')], [[['p1', url]], true, true], 'one that did not open is not confirmed');
  await view.click('打开网页');
  assert.deepEqual([view.sent, view.button('我已完成').props.disabled, view.texts().includes('no browser')], [[], false, false], 'opening answers nothing');
  await view.click('我已完成');
  assert.deepEqual(view.sent, [{ decision: 'allow' }]);
});

test('an unsafe or unreadable link is plain text: nothing opens or confirms it, it can only be refused', async t => {
  for (const [link, shown] of [[{ url: 'javascript:alert(1)' }, 'javascript:alert(1)'], [{ url: 'file:///etc/passwd' }, 'file:///etc/passwd'], [{ url: 'example.com' }, 'example.com'],
    [{ url: 7 }, '{"url":7}'], ['https://example.com', '"https://example.com"']]) {
    const view = card(t, { link });
    assert.ok(view.texts().includes(shown), shown);
    assert.deepEqual(['打开网页', '我已完成', '允许本次'].map(label => view.button(label)), [undefined, undefined, undefined], shown);
    await view.click('拒绝');
    assert.deepEqual([view.opened, view.sent], [[], [{ decision: 'deny' }]]);
  }
});

test('unknown types and fields read as an ordinary question, and one without the new fields looks as before', t => {
  const odd = card(t, { asker: 5, preview: '', questions: [{ id: 'q', question: 'Q', type: 'object', required: 'no' }] });
  assert.deepEqual([odd.inputs()[0].props.type, odd.button('提交回答').props.disabled, odd.texts()], ['text', true, ['它需要你填写信息', 'Q', '提交回答', '不回答']]);
  const question = card(t, { kind: 'question', preview: '{"raw":1}', questions: [{ id: 'q', question: 'Q' }] });
  assert.deepEqual(question.texts(), ['它有问题要问你', 'Q', '提交回答', '不回答']);
});

test('a plan is read as Markdown in a part of the card that scrolls by itself, and is started or planned further', async t => {
  for (const [label, decision] of [['开始执行', 'allow'], ['继续规划', 'deny']]) {
    const view = card(t, { kind: 'plan', title: '它写好了计划，等你确认', preview: '# Plan' }), nodes = view.all(), part = nodes.find(node => node.props.className === 'native-told');
    const reader = nodes.find(node => node.props.className === 'native-plan').props.children.props.children;
    assert.deepEqual([part.props.role, part.props.tabIndex, part.props['aria-label'], reader.props.text], ['region', 0, '计划', '# Plan']);
    assert.equal((await reader.type.open()).default, READER, 'the conversation’s own reader');
    assert.deepEqual([nodes.some(node => node.type === 'pre'), view.button('允许本次'), view.button('拒绝')], [false, undefined, undefined]);
    await view.click(label);
    assert.deepEqual(view.sent, [{ decision }]);
  }
  const bare = card(t, { kind: 'plan', title: '', preview: null });
  assert.deepEqual([bare.title(), bare.all().some(node => node.props.className === 'native-told'), bare.button('源码')], ['它写好了计划，等你确认', false, undefined]);
  assertRule(readCss('src/features/native-session/native-request.css'), '.native-request .native-told', { overflow: 'auto', 'max-height': 'min(380px, 50cqh)' });
});

test('a plan’s link definitions and comments are read with it, and code stays as it is', t => {
  const { readingMarked } = require('../src/features/reading/markdown-escape.ts');
  const plan = '# Plan\n<!-- note one -->\n\n[a]: https://e.com "hidden one"\n[a]: https://e.com "hidden two"\n\n> [b]: x "hidden three"\n\n- [c]: y\n- [ ] open\n\n```\n[d]: z\n```\n';
  const part = card(t, { kind: 'plan', preview: plan }).all().find(node => node.props.className === 'native-plan');
  const html = readingMarked.parse(part.props.children.props.children.props.text).replaceAll('&#91;', '[');
  for (const shown of ['note one', 'hidden one', 'hidden two', '[b]: x', 'hidden three', '[c]: y', 'type="checkbox"', '<code>[d]: z']) assert.ok(html.includes(shown), shown);
  assert.equal(part.props.children.props.fallback, plan);
});

test('a question that takes no words of your own shows its options alone, on every kind of card', async t => {
  const questions = [{ id: 'env', question: 'Where?', options: [{ label: 'dev' }, { label: 'prod' }], allowFreeText: false }];
  const form = card(t, { questions });
  assert.deepEqual([form.radios().length, form.inputs().length], [2, 0]);
  form.radios()[1].props.onClick(); await form.click('提交回答');
  assert.deepEqual(form.sent, [{ answers: { env: 'prod' } }]);
  assert.equal(card(t, { questions: [{ ...questions[0], allowFreeText: true }] }).inputs().length, 1);
  assert.equal(card(t, { kind: 'question', questions }).inputs().length, 0);
});
