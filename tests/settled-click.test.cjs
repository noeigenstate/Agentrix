// A press on what answers, allows, denies or dismisses counts only where it has stood still for 700 ms (settleClicks, NativeRequestCard.tsx): in the left
// column and in the conversation alike.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const CARD = 'src/features/native-session/NativeRequestCard.tsx', icons = new Proxy({}, { get: () => () => null }), words = { t: text => text };

// A scroll box whose buttons stand where the test puts them, on a clock of its own. reads: how often a place was read; asked: how often the whole box was searched.
function place(t) {
  const at = { now: 10_000, reads: 0, asked: 0 }, told = { size: new Set(), parts: new Set() }, on = {}, page = {}, sent = [];
  let seen = true;
  const stand = (kind, tells) => class { constructor(tell) { this.tell = () => tell(tells); } observe() { told[kind].add(this.tell); } disconnect() { told[kind].delete(this.tell); } };
  const button = (name, top) => ({ name, top, offsetLeft: 0, offsetParent: null, get offsetTop() { at.reads++; return this.top; }, closest() { return this; } });
  const listens = to => ({ addEventListener: (name, run) => { to[name] = run; }, removeEventListener: name => { delete to[name]; } });
  const box = { scrollTop: 0, children: [], contains: node => node !== page, buttons: [], querySelectorAll() { at.asked++; return this.buttons; }, ...listens(on),
    // The list the browser keeps up by itself.
    getElementsByClassName: () => ({ get length() { return box.buttons.length; }, [Symbol.iterator]: () => box.buttons[Symbol.iterator]() }) };
  const document = { visibilityState: 'visible', documentElement: { hasAttribute: () => !seen }, ...listens(page) };
  stubGlobals(t, { document, performance: { now: () => at.now }, ResizeObserver: stand('size', []), MutationObserver: stand('parts', [{ target: box }]) });
  const stop = rendererLoader({ '@phosphor-icons/react': icons, './i18n': words })(CARD).settleClicks(box);
  stubGlobals(t, {}, () => { globalThis.document = document; stop(); assert.deepEqual([Object.keys(on), Object.keys(page), told.size.size, told.parts.size], [[], [], 0, 0]); });
  const tell = kind => told[kind].forEach(run => run()), draw = (...buttons) => { box.buttons = buttons; tell('parts'); };
  const event = (target, detail) => ({ target, detail, timeStamp: at.now, stopped: false, kept: false, stopPropagation() { this.stopped = true; }, preventDefault() { this.kept = true; } });
  const down = target => { on.pointerdown(event(target)); const press = event(target); on.mousedown(press); return press; };
  const up = (target, detail = 1) => { const click = event(target, detail); on.click(click); if (!click.stopped) sent.push(target.name); };
  return { at, box, button, draw, down, up, sent, click: target => { down(target); up(target); }, wait: ms => { at.now += ms; },
    resized: () => tell('size'), scrolled: () => on.scroll(), see: now => { seen = now; page.visibilitychange(); },
    // A key in a field of the box: grow is what it does to the layout, which the browser tells of in the next frame.
    type: grow => { page.beforeinput({ type: 'beforeinput', target: box }); grow(); page.input({ type: 'input', target: box }); tell('size'); } };
}

test('the second click of a double click sends nothing from the card that opened under it, 120, 400 or 650 ms later; one at rest is answered at once', t => {
  for (const gap of [120, 400, 650]) {
    const page = place(t), first = page.button('npm test', 100), next = page.button('git push --force', 100);
    page.draw(first); page.wait(5000);
    page.click(first); page.draw(next); page.wait(gap); page.click(next);
    assert.deepEqual(page.sent, ['npm test'], `${gap} ms`);
    page.wait(700); page.click(next);
    assert.deepEqual(page.sent, ['npm test', 'git push --force']);
  }
});

test('the request below that moves up into the place of the one withdrawn takes no click for 700 ms, and again from when it last moved', t => {
  const page = place(t), first = page.button('first', 100), second = page.button('second', 300);
  page.draw(first, second); page.wait(5000);
  page.draw(second); page.wait(160);
  second.top = 100; page.resized(); page.wait(650); page.click(second);
  assert.deepEqual(page.sent, []);
  page.wait(50); page.click(second);
  assert.deepEqual(page.sent, ['second']);
});

test('a newer question that pushes the options down takes the click meant for another one; one that comes below and moves nothing does not', t => {
  const page = place(t), paid = page.button('paid', 100), ordered = page.button('ordered', 148);
  page.draw(paid, ordered); page.wait(5000);
  page.draw(paid, ordered); page.click(ordered);
  assert.deepEqual(page.sent, ['ordered']);
  paid.top = 148; ordered.top = 196; page.draw(paid, ordered); page.wait(30); page.click(paid);
  assert.deepEqual(page.sent, ['ordered']);
});

test('a press that began before the time was over, or before the change, sends nothing however late it ends, and takes no focus', t => {
  const page = place(t), a = page.button('a', 100);
  page.draw(a); page.wait(690);
  assert.equal(page.down(a).kept, true);
  page.wait(500); page.up(a);
  page.wait(5000); assert.equal(page.down(a).kept, false);
  a.top = 140; page.draw(a); page.wait(900); page.up(a);
  assert.deepEqual(page.sent, []);
});

test('time counts only while the window is seen: shown again, a card that came meanwhile, or stood there before, takes no click for 700 ms', t => {
  const page = place(t), a = page.button('a', 100), b = page.button('b', 100);
  page.draw(a); page.wait(5000);
  page.see(false); page.draw(b); page.wait(5000);
  page.see(true); page.wait(60); page.click(b); page.wait(600); page.click(b);
  assert.deepEqual(page.sent, []);
  page.wait(700); page.see(true); page.click(b);
  assert.deepEqual(page.sent, ['b'], 'word that it is still seen starts nothing again');
});

test('发送 pushed down by the owner’s own typing is answered at once; pushed by anything else, before or after the key, it is not', t => {
  const page = place(t), send = page.button('send', 100);
  page.draw(send); page.wait(5000);
  page.type(() => { send.top = 144; }); page.wait(150); page.click(send);
  assert.deepEqual(page.sent, ['send']);
  send.top = 200; page.type(() => { send.top = 222; }); page.wait(150); page.click(send);
  page.wait(700); page.type(() => {}); send.top = 260; page.resized(); page.wait(150); page.click(send);
  assert.deepEqual(page.sent, ['send']);
});

test('a double click on 发送 never sends the words kept in the next card, nor does a key typed there make it older', t => {
  for (const gap of [120, 400, 650]) {
    const page = place(t), first = page.button('first', 100), next = page.button('next', 100);
    page.draw(first); page.wait(5000); page.type(() => { first.top = 144; });
    page.click(first); page.draw(next); page.type(() => { next.top = 144; }); page.wait(gap); page.click(next);
    assert.deepEqual(page.sent, ['first'], `${gap} ms`);
  }
});

test('a key answers as before, and what answers nothing is left alone', t => {
  const page = place(t), a = page.button('a', 100), line = { name: 'line', closest: () => null };
  page.draw(a); page.up(a, 0); page.click(line);
  assert.deepEqual(page.sent, ['a', 'line']);
});

test('the owner’s own scrolling is no move, nor is a reply that grows above with its end kept in view; places are read on a change alone', t => {
  const page = place(t), a = page.button('a', 500);
  page.draw(a); page.wait(5000);
  page.box.scrollTop = 200; page.scrolled(); page.resized(); page.click(a);
  a.top = 540; page.box.scrollTop = 240; page.resized(); page.scrolled(); page.click(a);
  assert.deepEqual(page.sent, ['a', 'a']);
  const { reads } = page.at;
  for (let press = 0; press < 5; press++) { page.scrolled(); page.click(a); }
  assert.equal(page.at.reads, reads);
});

test('while an answer grows and no button stands the box is not searched; one that comes then is new, also in the place of one that went', t => {
  const page = place(t), a = page.button('a', 100), { asked } = page.at;
  for (let size = 0; size < 50; size++) { page.box.scrollTop += 20; page.resized(); page.scrolled(); }
  assert.equal(page.at.asked, asked);
  page.draw(a); page.wait(650); page.click(a);
  assert.deepEqual(page.sent, []);
  page.wait(50); page.click(a);
  assert.deepEqual(page.sent, ['a']);
  page.draw(); page.wait(5000); page.resized(); page.draw(a); page.wait(650); page.click(a);
  assert.deepEqual(page.sent, ['a'], 'gone for a while, it counts from when it came back');
});

test('every button that sends is under the rule in both places; the card’s line and the way to the conversation are not', t => {
  stubGlobals(t, { window: { agentrix: {} } });
  const load = rendererLoader({ '@phosphor-icons/react': icons, './i18n': words, './feed-parts': { Markdown: () => null }, './native-store.ts': {} }, /^\.{1,2}\/(?!.*\.(?:json|css|mjs)$)/);
  const { QuestionCard } = load('src/features/owner-questions/QuestionCard.tsx'), { NativeRequestCard } = load(CARD);
  const question = { id: 'a', projectId: 'p1', terminalId: 't1', at: 1, text: 'Which?', options: ['Paid', 'Ordered'], messageId: 'm', written: false, task: null };
  const ask = rest => React.createElement(NativeRequestCard, { terminalId: 't1', sessionId: 's', request: { id: 'r', kind: 'command', blocking: true, title: '', preview: 'x', questions: [], at: 1, ...rest } });
  const marked = node => [...renderToStaticMarkup(node).matchAll(/<button([^>]*)>(.*?)<\/button>/g)].filter(([, props]) => props.includes('press-settled'))
    .map(([, props, inside]) => inside.replace(/<[^>]*>/g, '') || /aria-label="(.*?)"/.exec(props)[1]);
  assert.deepEqual(marked(React.createElement(QuestionCard, { item: { key: 'question:a', at: 1, projectId: 'p1', question }, project: 'Shop', open: true, leaving: false, language: 'zh' })),
    ['Paid推荐', 'Ordered', '发送', '不用回答']);
  assert.deepEqual([marked(ask()), marked(ask({ questions: [{ question: 'Q', options: ['A'] }] })), marked(ask({ link: 'https://example.com' }))],
    [['允许本次', '拒绝'], ['提交回答', '不回答'], ['打开网页', '我已完成', '拒绝']]);
  const { SwitchQuestion, ModeQuestion } = load('src/features/native-session/SwitchNotice.tsx'), { TeamChange } = load('src/features/room/TeamChange.tsx');
  const moving = { changeId: 1, requestId: 'r', phase: 'awaiting-choice', background: { count: 2, known: true }, target: {} }, at = { terminalId: 't1', sessionId: 's' };
  assert.deepEqual([SwitchQuestion, ModeQuestion].map(Question => marked(React.createElement(Question, { ...at, state: moving }))), [['等它们结束', '现在切换'], ['等它们结束', '停止并切换']]);
  const team = change => marked(React.createElement(TeamChange, { change: { changeId: 'c', action: 'create', access: 'all', ...change }, name: 'A', lead: 'L', projectId: 'p1', terminalId: 't1' }));
  assert.deepEqual([team({ state: 'asking' }), team({ state: 'done', undoable: true })], [['允许', '不允许'], ['撤销']]);
});

test('another switch question asked in the place of the one before is a card of its own, so its buttons are new to the rule', () => {
  const view = hookHarness('src/features/native-session/SwitchNotice.tsx', { './i18n': words, './native-words': { modeBackgroundWords: () => '' }, './native-bridge.ts': {} });
  const keyOf = (requestId, phase) => view.render('ModeQuestion', { terminalId: 't1', sessionId: 's', state: { changeId: 1, requestId, phase, background: null } }).result.key;
  assert.notEqual(keyOf('a', 'awaiting-choice'), keyOf('b', 'awaiting-choice'));
  assert.equal(keyOf('a', 'awaiting-choice'), keyOf('a', 'waiting-background'));
  view.dispose();
});

test('the column holds its cards to the rule for as long as it has any', t => {
  stubGlobals(t, { document: { activeElement: null, body: {} }, window: { agentrix: {} } });
  const watched = [], box = { contains: () => false }, question = { id: 'a', projectId: 'p1', terminalId: 't1', at: 1, text: 'Which?', options: [], messageId: 'm', written: true, task: null };
  const view = hookHarness('src/features/owner-questions/ColumnQuestions.tsx', { '@phosphor-icons/react': icons, './i18n': words, './QuestionCard': { QuestionCard: 'card' },
    './native-store.ts': { useNativeValue: select => select(new Map()), nativeShown: () => true }, './active-terminal': {}, './owner-mention.ts': {},
    './NativeRequestCard': { settleClicks: node => { watched.push(node); return () => watched.pop(); } } }, { memo: part => part, useRef: first => ({ current: first === null ? box : first }) });
  const draw = questions => view.render('ColumnQuestions', { projectId: 'p1', questions, projects: [], language: 'zh', folded: false });
  draw([question]);
  assert.deepEqual(watched, [box]);
  view.dispose();
  assert.deepEqual(watched, []);
});

test('停止并新建 is under the rule, 取消 that only closes the question is not', () => {
  const { NewConversationAsk } = rendererLoader({ './i18n': words })('src/features/native-session/NewConversationAsk.tsx');
  const buttons = [...renderToStaticMarkup(React.createElement(NewConversationAsk, { count: 2, onAnswer() {} })).matchAll(/<button([^>]*)>(.*?)<\/button>/g)];
  assert.deepEqual(buttons.map(([, props, text]) => [text, props.includes('press-settled')]), [['停止并新建', true], ['取消', false]]);
});
