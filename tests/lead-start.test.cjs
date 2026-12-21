// A pane with no session is the conversation already, with its message box: no picker, no plain-terminal entry, and the orchestrator seat's CLI
// starts when the pane is in use or with the owner's first message, which the conversation that takes the pane over sends.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const starts = require('../src/features/terminal/lead-starts.ts');
const first = require('../src/shared/first-message.ts');
const capabilities = require('../electron/features/cli-adapters/capabilities.mjs');
const fitting = require('../src/shared/useFittingHint.ts');

const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);
const elements = node => Array.isArray(node) ? node.flatMap(elements)
  : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
const routingOf = (model, conductor = true) => ({ conductor, lead: 'orchestrator', leadAgent: null, effective: { orchestrator: { model, effort: 'high' } } });
const installed = (patch = {}) => ({ npm: true, installing: null, error: '', message: '', claude: { installed: true }, codex: { installed: true }, agy: { installed: true }, ...patch });

function leadStart(calls, {
  routing = routingOf('opus'), agents = installed(), kind = 'local', armed = true, native = true, startError = null, resumed = null,
  next = { path: 'subscription', reason: null }, listed = [], terminals = [{ id: 't1', sessionId: null, status: 'stopped' }], split = false, kept = false, error = null,
  hooks = {}, terminalError = null, startGate = null, sshWithheld = null, fit = 0,
} = {}) {
  // How earlier starts in a pane ended outlives a start screen; each view begins with none unless it plays a remount (`kept`).
  if (!kept) for (const id of ['t1', 'new']) { starts.forgetLeadStarts(id); first.takeFirstMessage(id); first.keepDraft(id, ''); }
  const success = value => ({ ok: true, value });
  const bridge = {
    usage: async () => success({ agents: { claude: { next }, codex: { next: { path: 'native', reason: null } }, agy: { next: { path: 'native', reason: null } } } }),
    start: async (...args) => { calls.push(['start', ...args]); return startError ? { ok: false, error: startError } : success({ runtimeSessionId: 'rs1' }); },
    // A resume main refuses (its history could not be read) carries the reason; `resumed` is another answer of main's, such as the empty one.
    // startGate: called as the start reaches main; main's answer waits for the promise it returns, while the start is on its way.
    resume: async (...args) => {
      calls.push(['resume', ...args]); await startGate?.();
      return startError ? { ok: false, error: startError } : resumed ?? success({ runtimeSessionId: 'rs2' });
    },
    history: async (...args) => { calls.push(['history', ...args]); return success(listed); },
  };
  // State changes the view made, and how many there were when the start read main's state: one more means it settled.
  let changes = 0, readAt = null;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: {
    dispatchEvent: event => { calls.push(['event', event.type, event.detail]); return true; },
    agentrix: {
      routingSeats: async () => routing, onRouting: () => () => {},
      getState: async () => { readAt = changes; return success({ projects: [{ id: 'p', terminals }] }); },
      addTerminal: async (...args) => { calls.push(['add', ...args]); return success('new'); },
      // Main's own receipt for a started terminal carries no value.
      startTerminal: async id => { calls.push(['terminal', id]); return terminalError ? { ok: false, error: terminalError } : success(undefined); },
      nativeSession: native ? bridge : undefined,
    },
  } });
  let wake;
  const harness = hookHarness('src/features/terminal/LeadStart.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill },
    './cli-names': { cliNames: (_joiner, remote) => remote ? 'Antigravity 或 Codex' : 'Claude Code、Antigravity 或 Codex' },
    // `sshWithheld`: a CLI that stands for one without the SSH capability (every registered CLI has it).
    ...(sshWithheld && { './capabilities.mjs': { ...capabilities, support: (manifest, name, ...rest) => name === 'ssh.native' && manifest.id === sshWithheld
      ? { ok: false, reason: capabilities.UNSUPPORTED['ssh.native'] } : capabilities.support(manifest, name, ...rest) } }),
    './native-bridge.ts': { nativeBridge: () => window.agentrix.nativeSession ?? null },
    './native-store.ts': { refreshNativeSession: id => calls.push(['refresh', id]) },
    // The conversation's own parts: the room's history above, and the owner's words as the reading view draws them.
    './RoomHistory': { RoomHistory: props => React.createElement('div', { className: 'room-stub', 'data-terminal': props.terminalId }) },
    './feed-parts': { TimelineStep: props => React.createElement('div', { className: `step is-${props.kind}` }, props.children),
      UserMessage: props => React.createElement('p', { className: 'owner-words' }, props.text) },
    './UserAvatar': { UserAvatar: () => null },
    // `fit`: which hint the box has room for (the measuring is tests/forced-layout.test.cjs).
    './useFittingHint': { ...fitting, useFittingHint: (_box, hints) => hints[fit] ?? '' },
  }, hooks, () => { changes++; wake?.(); });
  const errors = [], props = { terminalId: 't1', projectId: 'p', kind, agents, armed, split, error,
    onNewTerminal: () => calls.push(['new terminal']),
    onAction: async promise => { const result = await promise; if (!result.ok) errors.push(result.error); return result.ok ? result.value : undefined; } };
  const render = (patch = {}) => { Object.assign(props, patch); return harness.render('LeadStart', props).result; };
  const button = text => elements(render()).find(node => node.type === 'button' && React.Children.toArray(node.props.children).includes(text));
  const box = () => elements(render()).find(node => node.type === 'textarea');
  const type = words => { box().props.onChange({ target: { value: words } }); render(); };
  const press = (patch = {}) => {
    let taken = 0;
    box().props.onKeyDown({ key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false }, preventDefault: () => { taken++; }, ...patch }); render();
    return taken;
  };
  async function waitFor(predicate) {
    for (;;) {
      const update = new Promise(resolve => { wake = resolve; });
      if (predicate(renderToStaticMarkup(render()))) return;
      await update;
    }
  }
  const run = () => waitFor(text => !text.includes('正在读取总指挥的设置'));
  const started = () => waitFor(() => calls.some(([kind]) => kind === 'refresh'));
  const settled = () => waitFor(() => readAt !== null && changes > readAt);
  return { render, run, started, settled, waitFor, button, box, type, press, errors, text: () => renderToStaticMarkup(render()), changes: () => changes,
    done() { harness.dispose(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; } };
}

test('a pane with no session starts the orchestrator seat’s CLI, continuing its latest conversation, with conductor mode on or off', async () => {
  for (const conductor of [true, false]) for (const [model, agent, other] of [['opus', 'claude', 'codex'], ['gpt-6.2-sol', 'codex', 'claude']]) {
    for (const history of [{ [agent]: { id: 'previous', at: 1 } }, { [other]: { id: 'other', at: 1 } }]) {
      const calls = [], view = leadStart(calls, { routing: { ...routingOf(model, conductor), leadAgent: other }, history });
      try {
        await view.started();
        assert.deepEqual(calls, [['resume', 't1', { agent }], ['refresh', 't1']], `${model} ${conductor}: main picks the saved or latest conversation`);
        assert.doesNotMatch(view.text(), /选择助手|开始新开发|继承开发历史|只打开终端|点一下这里/);
        assert.match(view.text(), new RegExp(`正在启动 ${agent === 'claude' ? 'Claude Code' : 'Codex'}…`));
      } finally { view.done(); }
    }
  }
});

test('a pane not in use is the conversation: pressing, typing and Tab start nothing; the first message starts the orchestrator’s CLI and waits for the view that takes over', async () => {
  const calls = [], view = leadStart(calls, { armed: false });
  try {
    await view.run();
    const text = view.text();
    assert.doesNotMatch(text, /点一下这里|只打开终端/, 'no start screen and no plain-terminal entry');
    const room = elements(view.render()).find(node => node.props?.scroller && node.props.terminalId === 't1');
    assert.equal(room?.props.session, null, 'the pane’s earlier conversations are shown above');
    assert.match(text, /<textarea[^>]*aria-label="给 Claude Code 发消息"[^>]*placeholder="给它发消息 · Enter 发送，Shift\+Enter 换行"/);
    // Keyboard project switching puts the focus in a card's `.reading-composer textarea` first (tests/app-shortcuts.test.cjs).
    assert.match(text, /<div class="reading-composer"><textarea/, 'the box is where switching to this card puts the focus');
    const pane = elements(view.render())[0];
    assert.equal(pane.props.onPointerDown, undefined, 'a press is no start');
    assert.equal(pane.props.onFocus, undefined, 'focus is no start');
    view.type('  做个登录页  ');
    view.press({ shiftKey: true }); view.press({ nativeEvent: { isComposing: true } });
    for (const key of ['Tab', 'Escape', 'ArrowDown', 'a']) view.press({ key });
    assert.deepEqual(calls, [], 'opening the app and typing start no CLI');
    assert.equal(view.press(), 1, 'Enter is taken'); await view.started();
    assert.deepEqual(calls, [['resume', 't1', { agent: 'claude' }], ['refresh', 't1']]);
    assert.equal(first.heldFirstMessage('t1')?.text, '做个登录页', 'the trimmed words wait for the conversation that takes the pane over');
    assert.equal(view.box().props.value, '', 'the box emptied');
    assert.match(view.text(), /<div class="step is-user">[\s\S]*<p class="owner-words">做个登录页<\/p>[\s\S]*正在启动 Claude Code…/, 'the words show as the owner’s, then one line while the CLI starts');
  } finally { view.done(); }
});

test('in a narrow card the box shows the longest hint that fits, and keeps the full one as its tooltip and description', async () => {
  const full = '给它发消息 · Enter 发送，Shift+Enter 换行';
  for (const [fit, hint] of [[0, full], [2, '给它发消息'], [9, '发消息']]) {
    const view = leadStart([], { armed: false, fit });
    try {
      await view.run();
      const { placeholder, title, 'aria-describedby': note } = view.box().props;
      assert.deepEqual([placeholder, title], [hint, hint === full ? undefined : full]);
      assert.equal(elements(view.render()).find(node => note && node.props.id === note)?.props.children, title, 'the description is the full hint');
    } finally { view.done(); }
  }
});

test('an empty box sends nothing, and the send button sends the words as Enter does', async () => {
  const calls = [], view = leadStart(calls, { armed: false });
  try {
    await view.run();
    const send = () => elements(view.render()).find(node => node.type === 'button' && node.props['aria-label'] === '发送');
    assert.equal(send().props.disabled, true);
    view.type('   '); view.press(); assert.deepEqual(calls, []);
    view.type('hello'); assert.equal(send().props.disabled, false);
    send().props.onClick(); await view.started();
    assert.equal(first.heldFirstMessage('t1')?.text, 'hello');
  } finally { view.done(); }
});

test('a small card’s first message waits for the split it starts in', async () => {
  const calls = [], view = leadStart(calls, { armed: false, split: true, terminals: [{ id: 't1', sessionId: 's1', status: 'shell' }] });
  try {
    await view.run();
    view.type('hello'); view.press(); await view.waitFor(() => calls.some(([kind]) => kind === 'refresh'));
    assert.deepEqual(calls, [['add', 'p', false], ['resume', 'new', { agent: 'claude' }], ['refresh', 'new']]);
    assert.deepEqual([first.heldFirstMessage('new')?.text, first.heldFirstMessage('t1')], ['hello', null]);
  } finally { view.done(); }
});

test('a start that fails gives the first message back to the box, with the reason in one sentence', async () => {
  const calls = [], view = leadStart(calls, { armed: false, kind: 'ssh', agents: null, routing: routingOf('gpt-6.2-sol'), startError: '远端未找到 Codex 程序。' });
  try {
    await view.run();
    view.type('hello'); view.press();
    await view.waitFor(text => text.includes('远端未找到 Codex 程序。'));
    assert.equal(first.heldFirstMessage('t1'), null, 'nothing is left waiting for a conversation that did not start');
    assert.equal(view.box().props.value, 'hello', 'the words are back');
    assert.doesNotMatch(view.text(), /owner-words/, 'and no longer shown as sent');
  } finally { view.done(); }
});

test('a pane main left without a session (a restart that failed) tells main’s reason, keeps its box open and starts only when the owner asks', async () => {
  for (const ask of ['message', 'retry']) {
    const calls = [], view = leadStart(calls, { armed: true, error: '对话打不开。' });
    try {
      await view.run();
      assert.deepEqual(calls, [], 'the pane in use does not start by itself: no fail, retry, fail again');
      assert.doesNotMatch(view.text(), /正在启动/, 'a start would have begun in the render that read the seat');
      assert.match(view.text(), /<p class="lead-start-notice" role="alert">对话打不开。<\/p>/);
      assert.equal(view.box().props.disabled, undefined, 'the box is not locked');
      if (ask === 'message') { view.type('hello'); view.press(); } else view.button('重试').props.onClick();
      await view.started();
      assert.deepEqual(calls, [['resume', 't1', { agent: 'claude' }], ['refresh', 't1']], ask);
      assert.doesNotMatch(view.text(), /对话打不开。/, 'the reason the owner asked past is no longer told');
    } finally { view.done(); }
  }
});

test('words left waiting by a start whose CLI went away come back to the box', async () => {
  starts.forgetLeadStarts('t1'); first.holdFirstMessage('t1', 'left over');
  const calls = [], view = leadStart(calls, { armed: false, kept: true });
  try {
    await view.run();
    assert.equal(view.box().props.value, 'left over');
    assert.equal(first.heldFirstMessage('t1'), null);
  } finally { view.done(); }
});

test('words not sent outlive the box: a card expanded or collapsed draws it anew with them, a box handed another pane takes them along, and sending leaves none', async () => {
  const card = leadStart([], { armed: false, split: true });
  try { await card.run(); card.type('做个登录页'); } finally { card.done(); }
  first.keepDraft('new', '先看设计稿');
  const calls = [], pane = leadStart(calls, { armed: false, kept: true, terminals: [{ id: 't1', sessionId: 's1', status: 'shell' }, { id: 'new', sessionId: null, status: 'stopped' }] });
  try {
    await pane.run();
    assert.equal(pane.box().props.value, '做个登录页', 'the box drawn anew for the pane has its words');
    pane.render({ terminalId: 'new' });
    assert.deepEqual([pane.box().props.value, first.draftOf('t1')], ['先看设计稿\n\n做个登录页', ''], 'the words follow the box, after the new pane’s own');
    pane.press(); await pane.started();
    assert.equal(first.draftOf('new'), '', 'sent words are no draft');
  } finally { pane.done(); }
});

test('a first message whose start fails comes back before the words written while it started: neither is lost', async () => {
  const gate = Promise.withResolvers(), reached = Promise.withResolvers();
  const view = leadStart([], { armed: false, startError: 'Codex 还没有登录。', routing: routingOf('gpt-6.2-sol'), startGate: () => { reached.resolve(); return gate.promise; } });
  try {
    await view.run();
    view.type('第一条'); view.press(); await reached.promise;
    view.type('第二条'); gate.resolve();
    await view.waitFor(text => text.includes('Codex 还没有登录。'));
    assert.deepEqual([view.box().props.value, first.draftOf('t1')], ['第一条\n\n第二条', '第一条\n\n第二条']);
  } finally { view.done(); }
});

test('with no CLI that can lead, the conversation says so in one sentence with the ways to install one and to Team & models; nothing starts and no plain terminal is offered', async () => {
  const calls = [], view = leadStart(calls, { routing: { conductor: true, lead: 'orchestrator', leadAgent: null, effective: { orchestrator: {} } } });
  try {
    await view.run();
    assert.match(view.text(), /<p class="lead-start-notice" role="alert">还没有可以做总指挥的编码助手：请安装 Claude Code、Antigravity 或 Codex，再到「团队与模型」里选总指挥。<\/p>/);
    assert.doesNotMatch(view.text(), /只打开终端|点一下这里/);
    view.button('打开智能体设置').props.onClick();
    view.button('团队与模型').props.onClick();
    assert.deepEqual(calls, [['event', 'agentrix:open-settings', { section: 'agents' }], ['event', 'agentrix:open-seats', { projectId: 'p', terminalId: 't1' }]]);
    view.type('hello'); view.press();
    assert.deepEqual(calls.length, 2, 'a message starts nothing that cannot start');
    assert.equal(view.box().props.value, 'hello', 'and stays in the box');
  } finally { view.done(); }
});

test('a CLI that twice exits right after starting is not started again by itself; the pane says so and offers retry, a new terminal and settings', async () => {
  const remount = (calls, options) => leadStart(calls, { kept: true, ...options });
  const first = [], view = leadStart(first);
  try { await view.started(); } finally { view.done(); }
  const second = [], again = remount(second);
  try { await again.started(); assert.equal(second.filter(([kind]) => kind === 'resume').length, 1, 'one quick exit: started again'); } finally { again.done(); }
  const calls = [], halted = remount(calls);
  try {
    await halted.waitFor(text => text.includes('连续两次一启动就退出了'));
    assert.deepEqual(calls, [], 'no third start by itself');
    assert.doesNotMatch(halted.text(), /只打开终端/);
    halted.button('新建终端').props.onClick();
    halted.button('打开智能体设置').props.onClick();
    assert.deepEqual(calls, [['new terminal'], ['event', 'agentrix:open-settings', { section: 'agents' }]]);
    calls.length = 0;
    halted.button('重试').props.onClick(); await halted.started();
    assert.deepEqual(calls, [['resume', 't1', { agent: 'claude' }], ['refresh', 't1']], 'the owner’s retry starts it');
  } finally { halted.done(); }
  starts.noteLeadStarted('t1'); starts.leadKeepsExiting('t1');
  starts.noteLeadStarted('t1', Date.now() - 60_000);
  const lasted = [], later = remount(lasted, { armed: true });
  try { await later.started(); assert.equal(lasted.filter(([kind]) => kind === 'resume').length, 1, 'a run that lasted resets the count'); } finally { later.done(); }
  for (const id of ['t1']) { starts.forgetLeadStarts(id); starts.noteLeadStarted(id, Date.now() - 1000); starts.leadKeepsExiting(id); starts.noteLeadStarted(id, Date.now() - 1000); }
  const asked = [], message = remount(asked, { armed: false });
  try {
    await message.waitFor(text => text.includes('连续两次一启动就退出了'));
    message.type('hello'); message.press(); await message.started();
    assert.equal(asked.filter(([kind]) => kind === 'resume').length, 1, 'the owner’s message is the owner asking: it starts again');
  } finally { message.done(); }
});

test('a seat CLI that is not installed is said in the pane with the settings button, and starts once it is installed', async () => {
  for (const agents of [installed({ claude: { installed: false } }), installed({ claude: { installed: false }, codex: { installed: false }, agy: { installed: false } })]) {
    const calls = [], view = leadStart(calls, { agents });
    try {
      await view.run();
      assert.deepEqual(calls, []);
      assert.match(view.text(), /<p class="lead-start-notice" role="alert">总指挥用的 Claude Code 还没有安装，请在智能体设置里安装。<\/p>/);
      view.button('打开智能体设置').props.onClick();
      assert.deepEqual(calls, [['event', 'agentrix:open-settings', { section: 'agents' }]]);
      calls.length = 0;
      view.render({ agents: installed() }); await view.started();
      assert.deepEqual(calls, [['resume', 't1', { agent: 'claude' }], ['refresh', 't1']]);
    } finally { view.done(); }
  }
});

test('an incomplete install and a CLI too old to run natively say so, and nothing starts', async () => {
  const cases = [
    [routingOf('opus'), installed({ claude: { installed: true, incomplete: true } }), /Claude Code 的安装不完整，请在智能体设置里查看。/],
    [routingOf('agy:gemini-4-neon'), installed({ agy: { installed: true, reason: 'too_old' } }), /Antigravity 版本过低，请在智能体设置里升级。/],
    [routingOf('opus'), installed({ claude: { installed: true, reason: 'too_old' } }), /Claude Code 版本过低，请在智能体设置里升级。/],
  ];
  for (const [routing, agents, words] of cases) {
    const calls = [], view = leadStart(calls, { routing, agents });
    try { await view.run(); assert.deepEqual(calls, []); assert.match(view.text(), words); assert.ok(view.button('打开智能体设置')); } finally { view.done(); }
  }
});

test('Antigravity continues through main’s resume, and starts a new conversation only on main’s empty answer', async () => {
  for (const [resumed, expected] of [[null, [['resume', 't1', { agent: 'agy' }]]], [{ ok: true, value: {} }, [['resume', 't1', { agent: 'agy' }], ['start', 't1', { agent: 'agy' }]]]]) {
    const calls = [], view = leadStart(calls, { routing: routingOf('agy:gemini-4-neon'), resumed });
    try {
      await view.started();
      assert.deepEqual(calls, [...expected, ['refresh', 't1']], 'the renderer reads no history list of its own');
    } finally { view.done(); }
  }
});

test('a history that could not be read is told with 重试 and never starts a new conversation', async () => {
  const reason = '读取 Antigravity 的历史对话超时，请重试。';
  const calls = [], view = leadStart(calls, { routing: routingOf('agy:gemini-4-neon'), startError: reason });
  try {
    await view.waitFor(text => text.includes(reason));
    assert.deepEqual(calls, [['resume', 't1', { agent: 'agy' }], ['refresh', 't1']]);
    assert.match(view.text(), new RegExp(`<p class="lead-start-notice" role="alert">${reason}</p>`));
    view.button('重试').props.onClick(); await view.waitFor(() => calls.filter(([kind]) => kind === 'refresh').length === 2);
    assert.deepEqual(calls.map(([kind]) => kind), ['resume', 'refresh', 'resume', 'refresh'], 'the retry asks main again; nothing new starts');
  } finally { view.done(); }
});

test('a start main refuses is told once, in the pane and in main’s words, and can be tried again', async () => {
  const calls = [], view = leadStart(calls, { routing: routingOf('gpt-6.2-sol'), startError: 'Codex 还没有登录。' });
  try {
    await view.waitFor(text => text.includes('Codex 还没有登录。'));
    assert.deepEqual([calls, view.errors], [[['resume', 't1', { agent: 'codex' }], ['refresh', 't1']], []], 'no message goes to the corner');
    assert.match(view.text(), /<p class="lead-start-notice" role="alert">Codex 还没有登录。<\/p>/);
    view.button('重试').props.onClick(); await view.waitFor(() => calls.filter(([kind]) => kind === 'refresh').length === 2);
    assert.equal(calls.filter(([kind]) => kind === 'resume').length, 2);
    assert.equal(calls.filter(([kind]) => kind === 'start').length, 0, 'a refused resume never starts a new conversation');
  } finally { view.done(); }
});

test('a remote pane’s own start asks main for the pane’s terminal and starts no conversation itself; the first message starts one at once', async () => {
  // Main opens the conversation in that terminal after its look at the server's network; a seat that cannot run there is said in the terminal.
  for (const model of ['gpt-6.2-sol', 'opus']) {
    const calls = [], view = leadStart(calls, { kind: 'ssh', agents: null, routing: routingOf(model) });
    try {
      await view.waitFor(() => calls.length > 0); await view.settled();
      assert.deepEqual([calls, view.errors], [[['terminal', 't1']], []], `${model}: another computer’s install is not checked here`);
    } finally { view.done(); }
  }
  const refused = [], pane = leadStart(refused, { kind: 'ssh', agents: null, routing: routingOf('gpt-6.2-sol'), terminalError: '项目目录不存在，请重新添加。' });
  try {
    await pane.waitFor(text => text.includes('项目目录不存在，请重新添加。'));
    pane.button('重试').props.onClick(); await pane.waitFor(() => refused.length === 2);
    assert.deepEqual([refused, pane.errors], [[['terminal', 't1'], ['terminal', 't1']], []], 'a refusal is told in the pane and tried again by 重试');
  } finally { pane.done(); }
  const asked = [], box = leadStart(asked, { kind: 'ssh', agents: null, armed: false, routing: routingOf('gpt-6.2-sol') });
  try {
    await box.run();
    box.type('hello'); box.press(); await box.started();
    assert.deepEqual(asked, [['resume', 't1', { agent: 'codex' }], ['refresh', 't1']], 'the owner’s words ask for the conversation: no terminal first');
  } finally { box.done(); }
});

test('a pane over a running shell gets its own split, and a second session of the same CLI starts fresh', async () => {
  const runs = [
    [{}, [['resume', 't1', { agent: 'claude' }], ['refresh', 't1']]],
    [{ split: true, terminals: [{ id: 't1', sessionId: 's1', status: 'shell' }] }, [['add', 'p', false], ['resume', 'new', { agent: 'claude' }], ['refresh', 'new']]],
    [{ split: true, terminals: [{ id: 't1', sessionId: null, status: 'stopped', ownerShell: true }] }, [['add', 'p', false], ['resume', 'new', { agent: 'claude' }], ['refresh', 'new']]],
    [{ terminals: [{ id: 't0', sessionId: 's0', status: 'codex', agent: 'claude', cliActive: true }, { id: 't1', sessionId: null, status: 'stopped' }] }, [['start', 't1', { agent: 'claude' }], ['refresh', 't1']]],
  ];
  for (const [options, expected] of runs) {
    const calls = [], view = leadStart(calls, options);
    try { await view.waitFor(() => calls.some(([kind]) => kind === 'refresh')); assert.deepEqual(calls, expected); } finally { view.done(); }
  }
});

test('a pane with a saved conversation continues it on retry, though another split runs the same CLI: never a new conversation in its place', async () => {
  const terminals = [{ id: 't0', sessionId: 's0', status: 'codex', agent: 'claude', cliActive: true }, { id: 't1', sessionId: null, status: 'stopped', savedConversation: true }];
  // A restart main left without a session, and a resume refused in the pane.
  for (const options of [{ error: '对话打不开。' }, { startError: '对话打不开。' }]) {
    const calls = [], view = leadStart(calls, { terminals, ...options });
    try {
      await view.waitFor(text => text.includes('对话打不开。'));
      view.button('重试').props.onClick(); await view.waitFor(() => calls.filter(([kind]) => kind === 'refresh').length === (options.error ? 1 : 2));
      assert.deepEqual(calls.filter(([kind]) => kind !== 'refresh'), (options.error ? [1] : [1, 2]).map(() => ['resume', 't1', { agent: 'claude' }]), JSON.stringify(options));
    } finally { view.done(); }
  }
});

test('a pane’s own start leaves a pane that a restore or the owner took meanwhile: nothing starts and no split is added', async () => {
  for (const terminal of [{ id: 't1', sessionId: 's1', status: 'shell' }, { id: 't1', sessionId: null, status: 'stopped', ownerShell: true }]) {
    for (const native of [true, false]) {
      const calls = [], view = leadStart(calls, { native, terminals: [terminal] });
      try {
        await view.settled();
        assert.deepEqual(calls, [], JSON.stringify(terminal));
      } finally { view.done(); }
    }
  }
});

test('no state of the pane offers a plain terminal: that is the menu’s 新建终端并分屏', async () => {
  for (const options of [{ armed: false }, { armed: false, agents: installed({ claude: { installed: false } }) }, { armed: true }, { startError: 'no' }]) {
    const calls = [], view = leadStart(calls, options);
    try {
      await (options.armed === false ? view.run() : view.started());
      assert.doesNotMatch(view.text(), /只打开终端|点一下这里/, JSON.stringify(options));
      assert.equal(calls.some(([kind]) => kind === 'terminal'), false);
    } finally { view.done(); }
  }
});

test('typing the first message does not redraw the room’s earlier conversations: they are a memo whose props stay the same', async () => {
  // The room loads as a chunk of its own; here a chunk is its loader, opened by the test.
  const calls = [], view = leadStart(calls, { armed: false, hooks: { lazy: open => ({ open }) } });
  try {
    await view.run();
    const room = () => elements(view.render()).find(node => node.type?.open);
    const before = room();
    assert.equal((await before.type.open()).default.$$typeof, Symbol.for('react.memo'), 'the history is skipped when its props are the same');
    for (const words of ['h', 'he', 'hel', 'hell', 'hello']) {
      const last = room();
      view.type(words);
      const next = room(), keys = Object.keys(next.props);
      const changed = keys.filter(key => !Object.is(next.props[key], last.props[key]));
      assert.ok(keys.length === Object.keys(last.props).length && !changed.length, `typing "${words}" leaves its props the same: ${changed}`);
    }
    assert.equal(view.box().props.value, 'hello', 'every key reached the box');
  } finally { view.done(); }
});

test('a seat whose CLI cannot run in an SSH project is refused before anything is made: the box says why, keeps the words, adds no split and sends nothing', async () => {
  const reason = /<p class="lead-start-notice" role="alert">总指挥用的 Claude Code 不能在 SSH 项目里运行，所以这里只能打开终端。请在「团队与模型」里为总指挥选 Antigravity 或 Codex，再发消息。<\/p>/;
  // A small card whose pane is the terminal main left it, and a pane with nothing in it yet.
  for (const terminals of [[{ id: 't1', sessionId: 's1', status: 'shell' }], [{ id: 't1', sessionId: null, status: 'stopped' }]]) {
    const calls = [], view = leadStart(calls, { kind: 'ssh', agents: null, armed: false, split: true, routing: routingOf('opus'), terminals, sshWithheld: 'claude' });
    try {
      await view.run();
      assert.match(view.text(), reason, 'the collapsed card says it before anything is typed');
      view.type('测试');
      assert.equal(elements(view.render()).find(node => node.props['aria-label'] === '发送').props.disabled, true);
      // A start begins by changing the box (its words leave it, its line says it is starting): Enter that changes nothing began none.
      const before = view.changes();
      assert.deepEqual([view.press(), view.changes() - before], [1, 0]);
      assert.deepEqual([calls, view.box().props.value, first.heldFirstMessage('t1'), first.heldFirstMessage('new')], [[], '测试', null, null]);
      assert.match(view.text(), reason); assert.doesNotMatch(view.text(), /owner-words|正在启动/);
      view.button('团队与模型').props.onClick();
      assert.deepEqual(calls, [['event', 'agentrix:open-seats', { projectId: 'p', terminalId: 't1' }]]);
    } finally { view.done(); }
  }
});

test('a small card’s box stays one box when its own start adds a split: the words wait there for the conversation, and a start that fails brings them back with the reason', async () => {
  const gate = Promise.withResolvers(), reached = Promise.withResolvers(), calls = [];
  const startGate = () => { reached.resolve(); return gate.promise; };
  const view = leadStart(calls, { kind: 'ssh', agents: null, armed: false, split: true, routing: routingOf('gpt-6.2-sol'), startGate,
    startError: '远端未找到 Codex 程序。', terminals: [{ id: 't1', sessionId: 's1', status: 'shell' }] });
  try {
    await view.run();
    view.type('hello'); view.press();
    await reached.promise;
    // The card hands its box the split the start added, while the start is still on its way.
    view.render({ terminalId: 'new' });
    assert.deepEqual([first.heldFirstMessage('new')?.text, view.box().props.value], ['hello', ''], 'the words still wait under the split');
    assert.match(view.text(), /<p class="owner-words">hello<\/p>[\s\S]*正在启动 Codex…/, 'and the box still shows them sent, with its start on its way');
    gate.resolve();
    await view.waitFor(text => text.includes('远端未找到 Codex 程序。'));
    assert.deepEqual([view.box().props.value, first.heldFirstMessage('new'), calls.filter(([kind]) => kind === 'add').length], ['hello', null, 1]);
  } finally { view.done(); }
});
