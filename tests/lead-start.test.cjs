// A pane with no session is the conversation already, with its message box: no picker, no plain-terminal entry, and the orchestrator seat's CLI
// starts when the pane is in use or with the owner's first message, which the conversation that takes the pane over sends.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const starts = require('../src/features/terminal/lead-starts.ts');
const first = require('../src/shared/first-message.ts');
const { workspaceShown } = require('../src/shared/workspace-gone.ts');
const capabilities = require('../electron/features/cli-adapters/capabilities.mjs');
const fitting = require('../src/shared/useFittingHint.ts');
const { followTeamMode } = require('../src/features/agents/team-mode.ts');

const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);
const elements = node => Array.isArray(node) ? node.flatMap(elements)
  : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
const routingOf = (model, conductor = true) => ({ conductor, lead: 'orchestrator', leadAgent: null, effective: { orchestrator: { model, effort: 'high' } } });
const installed = (patch = {}) => ({ npm: true, installing: null, error: '', message: '', claude: { installed: true }, codex: { installed: true }, agy: { installed: true }, ...patch });

// Closing the panes lets go of everything kept for them: words, starts on their way and how earlier ones ended.
function closePanes() {
  const here = [{ id: 'p', terminals: ['t1', 't2', 'new'].map(id => ({ id })) }];
  workspaceShown(here); workspaceShown([]); workspaceShown(here);
}

function leadStart(calls, {
  routing = routingOf('opus'), agents = installed(), kind = 'local', armed = true, native = true, startError = null, resumed = null,
  next = { path: 'subscription', reason: null }, listed = [], terminals = [{ id: 't1', sessionId: null, status: 'stopped' }], split = false, kept = false, error = null,
  hooks = {}, terminalError = null, startGate = null, stateGate = null, addGate = null, showGate = null, sshWithheld = null, fit = 0, settleClicks = () => () => {},
} = {}) {
  // How earlier starts in a pane ended outlives a start screen; each view begins with none unless it plays a remount (`kept`).
  if (!kept) closePanes();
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
      getState: async () => { readAt = changes; await stateGate?.(); return success({ projects: [{ id: 'p', terminals }] }); },
      addTerminal: async (...args) => { calls.push(['add', ...args]); await addGate?.(); return success('new'); },
      // Main's own receipt for a started terminal carries no value.
      startTerminal: async id => { calls.push(['terminal', id]); return terminalError ? { ok: false, error: terminalError } : success(undefined); },
      nativeSession: native ? bridge : undefined,
    },
  } });
  // showGate: whether the conversation main started shows in the pane (native-store.ts); it does at once unless the test says when.
  let wake;
  const harness = hookHarness('src/features/terminal/LeadStart.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill },
    './cli-names': { cliNames: (_joiner, remote) => remote ? 'Antigravity 或 Codex' : 'Claude Code、Antigravity 或 Codex' },
    // `sshWithheld`: a CLI that stands for one without the SSH capability (every registered CLI has it).
    ...(sshWithheld && { './capabilities.mjs': { ...capabilities, support: (manifest, name, ...rest) => name === 'ssh.native' && manifest.id === sshWithheld
      ? { ok: false, reason: capabilities.UNSUPPORTED['ssh.native'] } : capabilities.support(manifest, name, ...rest) } }),
    './native-bridge.ts': { nativeBridge: () => window.agentrix.nativeSession ?? null },
    './native-store.ts': { refreshNativeSession: async id => { calls.push(['refresh', id]); return showGate ? showGate() : true; } },
    // The conversation's own parts: the room's history above, and the owner's words as the reading view draws them.
    './RoomHistory': { RoomHistory: props => React.createElement('div', { className: 'room-stub', 'data-terminal': props.terminalId }) },
    './feed-parts': { TimelineStep: props => React.createElement('div', { className: `step is-${props.kind}` }, props.children),
      UserMessage: props => React.createElement('p', { className: 'owner-words' }, props.text) },
    './NativeRequestCard': { settleClicks }, './UserAvatar': { UserAvatar: () => null }, './voice-input': { dictateInto: () => () => {} }, './VoiceButton': { VoiceButton: () => null },
    // `fit`: which hint the box has room for (the measuring is tests/forced-layout.test.cjs).
    './useFittingHint': { ...fitting, useFittingHint: (_box, hints) => hints[fit] ?? '' },
  }, hooks, () => { changes++; wake?.(); });
  // The words and the starts live outside the box: their news draws it again as its own state does.
  const off = [first.watchFirstMessage, starts.watchLeadStarts].map(watch => watch?.(() => { changes++; wake?.(); }));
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
    done() { harness.dispose(); off.forEach(stop => stop?.()); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; } };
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

test('in a narrow card the box shows the longest hint that fits, none when even the shortest does not, and keeps the full one as its tooltip and description', async () => {
  const full = '给它发消息 · Enter 发送，Shift+Enter 换行';
  for (const [fit, hint] of [[0, full], [2, '给它发消息'], [3, '发消息'], [9, '']]) {
    const view = leadStart([], { armed: false, fit });
    try {
      await view.run();
      const { placeholder, title, 'aria-describedby': note } = view.box().props;
      assert.deepEqual([placeholder, title], [hint, hint === full ? undefined : full]);
      assert.equal(elements(view.render()).find(node => note && node.props.id === note)?.props.children, title, 'the description is the full hint');
    } finally { view.done(); }
  }
});

test('the pane reads its lead with the project’s names and team mode: one read for all, none drawn again for the same team', async t => {
  const view = leadStart([], { armed: false }), names = hookHarness('src/shared/useSeatNames.ts'), reads = [];
  let answer = async () => routingOf('opus'), change;
  Object.assign(window.agentrix, { onRouting: listener => { change = listener; return () => {}; },
    routingSeats: (...ids) => { reads.push(ids); return answer(); } });
  const stop = followTeamMode('p');
  t.after(() => { stop(); names.dispose(); view.done(); });
  names.render('useTeam', 'p');
  await view.run();
  assert.deepEqual(reads.splice(0), [['p', null]]);
  const before = view.changes();
  change(); await drained();
  assert.deepEqual([reads.splice(0), view.changes()], [[['p', null]], before], 'a change is read once, and the same lead draws nothing');
  answer = async () => routingOf('gpt-6.2-sol');
  change(); await drained();
  assert.equal(view.box().props['aria-label'], '给 Codex 发消息', 'a saved lead reaches the pane');
  answer = async () => { throw new Error('no answer'); };
  change(); await drained();
  assert.match(view.text(), /读不到模型路由里的总指挥/, 'a failed read is said');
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

test('the words never go through React’s value, which would restyle the whole app at each key', async () => {
  const view = leadStart([], { armed: false });
  try {
    await view.run(); view.type('hello');
    assert.equal(view.box().props.value, 'hello');
    assert.match(view.text(), /<textarea[^>]*><\/textarea>/, 'PlacedWords puts them into the box (tests/fps-typing.test.cjs)');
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
  closePanes(); first.holdFirstMessage('t1', 'left over');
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
    view.button('打开「编码助手」设置').props.onClick();
    view.button('团队与模型').props.onClick();
    assert.deepEqual(calls, [['event', 'agentrix:open-settings', { section: 'agents' }], ['event', 'agentrix:open-seats', { projectId: 'p', terminalId: 't1' }]]);
    view.type('hello'); view.press();
    assert.deepEqual(calls.length, 2, 'a message starts nothing that cannot start');
    assert.equal(view.box().props.value, 'hello', 'and stays in the box');
  } finally { view.done(); }
});

const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
// Main's answer where no CLI leads: each CLI's state, and why its models could not be read or that they still are.
const leaderless = (cliStates, more) => ({ conductor: true, lead: 'orchestrator', leadAgent: null, effective: { orchestrator: {} }, cliStates, ...more });
const NO_CLI = { claude: 'missing', codex: 'missing', agy: 'missing' };

test('a CLI that is installed but not signed in is told as that, with its sign-in command, never as not installed; 重试 looks again and starts it', async () => {
  for (const [id, command] of [['claude', 'claude'], ['codex', 'codex login'], ['agy', 'agy']]) {
    const calls = [], view = leadStart(calls, { routing: leaderless({ ...NO_CLI, [id]: 'ready' }, { catalogErrors: { [id]: 'auth_required' } }) });
    try {
      await view.run();
      const notice = /role="alert">([^<]*)</.exec(view.text())[1];
      assert.ok(notice.includes('登录') && notice.includes(` ${command} `) || notice.includes(` ${command}，`), notice);
      assert.doesNotMatch(notice, /安装 /);
      const answer = Promise.withResolvers();
      window.agentrix.refreshRouting = (...args) => { calls.push(['look', ...args]); return answer.promise; };
      view.button('重试').props.onClick();
      assert.match(view.text(), /role="status">.*正在检查/);
      assert.deepEqual(calls, [['look', 'p', null, 'manual']]);
      answer.resolve(routingOf('opus')); await view.started();
      assert.deepEqual(calls.at(-1), ['refresh', 't1']);
    } finally { view.done(); }
  }
});

test('a look that finds it still signed out, or that fails, says so again; models still being read are not said to be missing; a server keeps its own words', async () => {
  const signedOut = leaderless({ ...NO_CLI, agy: 'ready' }, { catalogErrors: { agy: 'auth_required' } });
  for (const answer of [async () => signedOut, async () => { throw new Error('gone'); }]) {
    const calls = [], view = leadStart(calls, { routing: signedOut });
    try {
      await view.run(); window.agentrix.refreshRouting = answer;
      view.button('重试').props.onClick();
      await view.waitFor(text => text.includes('role="alert"'));
      assert.deepEqual([/还没有登录/.test(view.text()), calls], [true, []]);
    } finally { view.done(); }
  }
  const reading = leadStart([], { routing: leaderless({ ...NO_CLI, agy: 'ready' }, { catalogPending: { agy: true } }) });
  try { await settle(); assert.doesNotMatch(reading.text(), /role="alert"/); } finally { reading.done(); }
  const server = leadStart([], { routing: signedOut, kind: 'ssh' });
  try { await server.run(); assert.match(server.text(), /还没有可以做总指挥的编码助手/); } finally { server.done(); }
});

test('while it is not settled which program leads, the start waits with its usual sign, and goes on as soon as main knows', async () => {
  const waiting = { ...routingOf('gpt-6.2-sol'), leadPending: true, looking: ['claude'] }, unfound = { ...routingOf('gpt-6.2-sol'), looking: ['codex'] };
  for (const routing of [waiting, unfound]) for (const ask of ['click', 'message']) {
    const calls = [], view = leadStart(calls, { routing, armed: ask === 'click', agents: installed({ codex: { installed: routing === waiting } }) });
    let change;
    Object.assign(window.agentrix, { onRouting: listener => { change = listener; return () => {}; } });
    try {
      view.render(); await settle();
      if (ask === 'message') { view.type('hello'); view.press(); await settle(); }
      assert.match(view.text(), /role="status">.*正在读取总指挥的设置…/);
      assert.deepEqual([calls, /role="alert"/.test(view.text())], [[], false]);
      window.agentrix.routingSeats = async () => routingOf('opus');
      view.render({ agents: installed() }); change();
      await view.started();
      assert.deepEqual(calls, [['resume', 't1', { agent: 'claude' }], ['refresh', 't1']]);
    } finally { view.done(); }
  }
});

test('a pane with a saved conversation starts that one’s program, whatever the seat names, and says so when it is missing', async () => {
  const routing = { ...routingOf('opus'), savedLeads: { t1: 'codex' } };
  const calls = [], view = leadStart(calls, { routing });
  try {
    await view.started();
    assert.deepEqual(calls, [['resume', 't1', { agent: 'codex' }], ['refresh', 't1']]);
    assert.match(view.text(), /正在启动 Codex…/);
  } finally { view.done(); }
  const none = [], missing = leadStart(none, { routing, agents: installed({ codex: { installed: false } }) });
  try {
    await missing.run();
    assert.deepEqual(none, []);
    assert.match(missing.text(), /总指挥用的 Codex 还没有安装，请在设置的「编码助手」里安装。/);
  } finally { missing.done(); }
  const other = [], beside = leadStart(other, { routing: { ...routing, savedLeads: { t2: 'codex' } } });
  try { await beside.started(); assert.deepEqual(other[0], ['resume', 't1', { agent: 'claude' }], 'another pane’s says nothing here'); } finally { beside.done(); }
});

test('a start main refuses for the sign-in names the command too', async () => {
  for (const startError of ['agy_auth_required', '请先登录 Google Antigravity CLI（agy）。']) {
    const view = leadStart([], { startError, routing: routingOf('gemini-3-pro') });
    try { await view.waitFor(text => text.includes('role="alert"')); assert.match(view.text(), /请在终端运行 agy 并按提示登录/); } finally { view.done(); }
  }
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
    halted.button('打开「编码助手」设置').props.onClick();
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
      assert.match(view.text(), /<p class="lead-start-notice" role="alert">总指挥用的 Claude Code 还没有安装，请在设置的「编码助手」里安装。<\/p>/);
      view.button('打开「编码助手」设置').props.onClick();
      assert.deepEqual(calls, [['event', 'agentrix:open-settings', { section: 'agents' }]]);
      calls.length = 0;
      view.render({ agents: installed() }); await view.started();
      assert.deepEqual(calls, [['resume', 't1', { agent: 'claude' }], ['refresh', 't1']]);
    } finally { view.done(); }
  }
});

test('an incomplete install and a CLI too old to run natively say so, and nothing starts', async () => {
  const cases = [
    [routingOf('opus'), installed({ claude: { installed: true, incomplete: true } }), /Claude Code 的安装不完整，请在设置的「编码助手」里查看。/],
    [routingOf('agy:gemini-4-neon'), installed({ agy: { installed: true, reason: 'too_old' } }), /Antigravity 版本过低，请在设置的「编码助手」里升级。/],
    [routingOf('opus'), installed({ claude: { installed: true, reason: 'too_old' } }), /Claude Code 版本过低，请在设置的「编码助手」里升级。/],
  ];
  for (const [routing, agents, words] of cases) {
    const calls = [], view = leadStart(calls, { routing, agents });
    try { await view.run(); assert.deepEqual(calls, []); assert.match(view.text(), words); assert.ok(view.button('打开「编码助手」设置')); } finally { view.done(); }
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

test('the page before a lead starts holds the buttons of its history to the rule for a press (settleClicks) until it goes', () => {
  const layout = [], watched = [], box = { scrollTo() {} };
  const view = leadStart([], { hooks: { useLayoutEffect: run => { layout.push(run); } }, settleClicks: node => { watched.push(node); return () => watched.pop(); } });
  try {
    const scroll = elements(view.render()).find(node => node.props.className === 'reading-scroll');
    assert.ok(elements(scroll.props.children).some(node => node.props.scroller === scroll.props.ref), 'the history is drawn in it');
    scroll.props.ref.current = box;
    layout.length = 0; view.render();
    const leave = layout.map(run => run());
    assert.deepEqual(watched, [box]);
    leave.forEach(stop => stop?.());
    assert.deepEqual(watched, []);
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

test('a start that ended before the card hands its box the new split keeps the words sent there, for the conversation about to open', async () => {
  const calls = [], view = leadStart(calls, { armed: false, split: true, terminals: [{ id: 't1', sessionId: 's1', status: 'shell' }] });
  try {
    await view.run(); view.type('hello'); view.press(); await view.started(); view.render({ terminalId: 'new' });
    assert.deepEqual([owners(view), view.box().props.value, first.heldFirstMessage('new')?.text, first.heldFirstMessage('t1')], ['hello', '', 'hello', null]);
  } finally { view.done(); }
});

// Right after the app opens nobody knows yet which CLIs are installed (`agents` null), nor, a moment earlier, whose the seat is.
const owners = view => (view.text().match(/<p class="owner-words">([^<]*)<\/p>/) ?? [])[1];
test('a message sent before the installed CLIs are known shows as sent at once and goes by itself, once, when they are', async () => {
  for (const armed of [false, true]) {
    const calls = [], view = leadStart(calls, { armed, agents: null });
    try {
      await view.run();
      view.type('hello'); view.press();
      assert.deepEqual([view.box().props.value, owners(view), calls], ['', 'hello', []], 'Enter is answered in the same frame, and nothing starts yet');
      assert.match(view.text(), /role="status">[\s\S]*正在检查 Claude Code…/, 'what it waits for is said in place');
      view.render({ agents: installed() }); await view.started();
      assert.deepEqual(calls, [['resume', 't1', { agent: 'claude' }], ['refresh', 't1']], `one start, armed ${armed}`);
      assert.deepEqual([first.heldFirstMessage('t1')?.text, owners(view)], ['hello', 'hello'], 'the conversation that takes the pane over sends it');
    } finally { view.done(); }
  }
});

test('a message that waited for a CLI that cannot start comes back to the box before the words written since, with the reason', async () => {
  const calls = [], view = leadStart(calls, { armed: false, agents: null });
  try {
    await view.run();
    view.type('hello'); view.press(); view.type('second');
    view.render({ agents: installed({ claude: { installed: false } }) });
    assert.deepEqual([view.box().props.value, owners(view), first.heldFirstMessage('t1'), calls], ['hello\n\nsecond', undefined, null, []]);
    assert.match(view.text(), /role="alert">总指挥用的 Claude Code 还没有安装，请在设置的「编码助手」里安装。/);
  } finally { view.done(); }
});

test('a message sent before the seat is read waits the same way, and one waiting outlives its box: a card expanded meanwhile still sends it', async () => {
  const early = [], view = leadStart(early, { armed: false });
  try {
    view.type('hello'); view.press();
    assert.deepEqual([view.box().props.value, owners(view)], ['', 'hello']);
    await view.started();
    assert.equal(early.filter(([kind]) => kind === 'resume').length, 1);
  } finally { view.done(); }
  const card = leadStart([], { armed: false, split: true, agents: null });
  try { await card.run(); card.type('do it'); card.press(); } finally { card.done(); }
  const calls = [], pane = leadStart(calls, { armed: true, kept: true, agents: null });
  try {
    await pane.run();
    assert.deepEqual([pane.box().props.value, owners(pane)], ['', 'do it'], 'still shown as sent');
    pane.render({ agents: installed() }); await pane.started();
    assert.deepEqual([calls.filter(([kind]) => kind === 'resume').length, first.heldFirstMessage('t1')?.text], [1, 'do it']);
  } finally { pane.done(); }
});

test('installed CLIs that could not be read hold nothing up: main starts the seat’s and says itself what is wrong', async () => {
  const view = leadStart([], { armed: false, agents: 'unreadable', startError: 'Claude Code 没有安装。' });
  try {
    await view.run(); view.type('hello'); view.press();
    await view.waitFor(text => text.includes('Claude Code 没有安装。'));
    assert.equal(view.box().props.value, 'hello');
  } finally { view.done(); }
});

const resumes = calls => calls.filter(([kind]) => kind === 'resume').length;
const waitingGate = () => { const gate = Promise.withResolvers(), reached = Promise.withResolvers(); return { ...gate, reached: reached.promise, enter: () => { reached.resolve(); return gate.promise; } }; };
test('a card expanded or collapsed while its start is on its way draws that start: never a second one, the words stay sent, and a failure is told there with the words back', async () => {
  for (const startError of [null, 'Codex 还没有登录。']) for (const at of ['stateGate', 'startGate']) {
    const calls = [], gate = waitingGate(), options = { startError, routing: routingOf('gpt-6.2-sol') };
    const card = leadStart(calls, { ...options, armed: false, split: true, [at]: gate.enter });
    await card.run(); card.type('hello'); card.press(); await gate.reached; card.done();
    const pane = leadStart(calls, { ...options, armed: true, kept: true, ...(at === 'stateGate' && { startGate: null }) });
    try {
      await pane.run();
      assert.deepEqual([owners(pane), pane.box().props.value], ['hello', ''], at);
      assert.match(pane.text(), /正在启动 Codex…/);
      gate.resolve();
      if (startError) { await pane.waitFor(text => text.includes(startError)); assert.deepEqual([pane.box().props.value, first.heldFirstMessage('t1')], ['hello', null]); }
      else { await pane.waitFor(() => calls.some(([kind]) => kind === 'refresh')); assert.equal(first.heldFirstMessage('t1')?.text, 'hello'); }
      assert.equal(resumes(calls), 1, `${at}: one start`);
    } finally { pane.done(); }
  }
});

test('a message sent while the pane’s own start is on its way stays sent in a box drawn anew', async () => {
  const calls = [], gate = waitingGate(), pane = leadStart(calls, { startGate: gate.enter });
  await pane.run(); await gate.reached; pane.type('hello'); pane.press(); pane.done();
  const card = leadStart(calls, { armed: false, split: true, kept: true });
  try {
    await card.run();
    assert.deepEqual([owners(card), card.box().props.value, first.heldFirstMessage('t1')?.text], ['hello', '', 'hello']);
    gate.resolve(); await card.started(); assert.equal(resumes(calls), 1);
  } finally { card.done(); }
});

test('a waiting message that a restored conversation took, or whose terminal closed, leaves the box free at once, and no box drawn later starts for it', async () => {
  for (const leave of [() => first.takeFirstMessage('t1'), closePanes]) {
    const calls = [], view = leadStart(calls, { armed: false, agents: null });
    try {
      await view.run(); view.type('hello'); view.press(); leave();
      assert.doesNotMatch(view.text(), /正在检查|owner-words/);
      view.type('next'); assert.equal(elements(view.render()).find(node => node.props['aria-label'] === '发送').props.disabled, false);
      view.type('');
    } finally { view.done(); }
    first.holdFirstMessage('t1', 'of another start');
    const again = leadStart(calls, { armed: false, kept: true });
    try { await again.run(); assert.deepEqual([calls, again.box().props.value], [[], 'of another start']); } finally { again.done(); }
  }
});

test('a start whose words a restored conversation took meanwhile starts nothing', async () => {
  const calls = [], gate = waitingGate(), view = leadStart(calls, { armed: false, stateGate: gate.enter });
  try {
    await view.run(); view.type('hello'); view.press(); await gate.reached;
    const before = view.changes(); assert.equal(first.takeFirstMessage('t1')?.text, 'hello', 'the words are under the pane from the moment they are sent');
    gate.resolve(); await view.waitFor(() => view.changes() > before + 1);
    assert.deepEqual(calls, []);
  } finally { view.done(); }
});

// Everything a view waits for here is a promise already answered, so this many turns let each step that follows run.
const drained = async () => { for (let turn = 0; turn < 50; turn++) await null; };
test('Enter pressed twice in one frame starts once', async () => {
  const calls = [], view = leadStart(calls, { armed: false });
  try {
    await view.run(); view.type('hello');
    const { onKeyDown } = view.box().props, enter = { key: 'Enter', shiftKey: false, nativeEvent: {}, preventDefault() {} };
    onKeyDown(enter); onKeyDown(enter); await view.started(); await drained();
    assert.deepEqual([resumes(calls), first.heldFirstMessage('t1')?.text], [1, 'hello']);
  } finally { view.done(); }
});

test('重试 that met a CLI not installed is over: installing it later starts nothing by itself', async () => {
  const calls = [], view = leadStart(calls, { armed: false, agents: null, error: '对话打不开。' });
  try {
    await view.run(); view.button('重试').props.onClick(); view.render();
    view.render({ agents: installed({ claude: { installed: false } }) }); view.render({ agents: installed() }); view.render();
    await drained();
    assert.deepEqual(calls, []);
    assert.doesNotMatch(view.text(), /正在启动/);
  } finally { view.done(); }
});

test('main’s state that cannot be read ends the start with the reason and the words back', async () => {
  const view = leadStart([], { armed: false, stateGate: () => Promise.reject(new Error('读取失败。')) });
  try {
    await view.run(); view.type('hello'); view.press(); await view.waitFor(text => text.includes('读取失败。'));
    assert.deepEqual([view.box().props.value, first.heldFirstMessage('t1')], ['hello', null]);
  } finally { view.done(); }
});

test('installed CLIs nobody tells of in five seconds, or that cannot be asked for, count as unreadable; a later answer still counts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = Promise.withResolvers();
  for (const getAgents of [undefined, () => late.promise]) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window'), LeadStart = () => null, none = () => null;
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: { getAgents, onAgents: () => () => {} } } });
    const harness = hookHarness('src/features/terminal/ProjectTerminals.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => none }), './i18n': { t: fill },
      './LeadStart': { LeadStart }, './TerminalPane': { TerminalPane: none }, './NativePathNote': { NativePathNote: none }, './NativeSessionView': { NativeSessionView: none },
      './draft-handoff.ts': { useHandoff: () => ({}) }, './native-store.ts': { useNativeValue: () => '', nativeShown: () => false, ensureNativeSession() {} },
      './useProjectReorder': { TERMINAL_SPLITS: {}, useReorder: () => ({}) } });
    const agents = () => elements(harness.render('ProjectTerminals', { project: { id: 'p', name: 'P', kind: 'local', terminals: [{ id: 't1', title: 'T', sessionId: null, status: 'stopped' }] },
      focused: false, activeId: null, setActiveId() {}, onExpand() {}, onAction: promise => promise, onError() {}, onOpenLink() {} }).result).find(node => node.type === LeadStart).props.agents;
    try {
      assert.equal(agents(), null); t.mock.timers.tick(4999); assert.equal(agents(), null);
      t.mock.timers.tick(1); assert.equal(agents(), 'unreadable');
      if (getAgents) { late.resolve({ ok: true, value: installed() }); await drained(); assert.equal(agents().claude.installed, true); }
    } finally { harness.dispose(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; }
  }
});

// Main has answered the start, and its conversation is not drawn in the pane yet.
test('a start is on its way until its conversation shows: a card expanded or collapsed before that keeps the words sent, starts nothing and counts no exit', async () => {
  for (const armed of [true, false]) {
    const calls = [], gate = waitingGate(), view = leadStart(calls, { armed: !armed, split: armed, showGate: gate.enter });
    await view.run(); view.type('hello'); view.press(); await gate.reached; await drained(); view.done();
    const next = leadStart(calls, { armed, split: !armed, kept: true });
    try {
      await next.run(); await drained();
      assert.deepEqual([owners(next), next.box().props.value, first.heldFirstMessage('t1')?.text, resumes(calls)], ['hello', '', 'hello', 1]);
      assert.match(next.text(), /正在启动 Claude Code…/);
      gate.resolve(true); await drained();
      assert.deepEqual([first.heldFirstMessage('t1')?.text, resumes(calls), starts.leadStartOf('t1', 0).notice], ['hello', 1, null]);
      assert.ok(starts.leadStartOf('t1', 0).ended, 'and the start is over');
    } finally { next.done(); }
  }
});

test('a conversation that never shows ends the start with the words back; a CLI that does so twice is not started again by itself', async () => {
  // The first start goes with a message, the second is the pane's own as it is drawn anew.
  for (const words of ['hello', '']) {
    const calls = [], view = leadStart(calls, { kept: !words, showGate: async () => false });
    try {
      if (words) { view.type(words); view.press(); }
      await view.waitFor(text => text.includes('没有启动成功。'));
      assert.deepEqual([view.box().props.value, first.heldFirstMessage('t1'), resumes(calls)], [words, null, 1]);
      view.type('');
    } finally { view.done(); }
  }
  const calls = [], halted = leadStart(calls, { kept: true });
  try { await halted.waitFor(text => text.includes('连续两次一启动就退出了')); assert.deepEqual(calls, []); } finally { halted.done(); }
});

test('a pane whose conversation runs in main starts none and adds no split: it takes the words once it shows; one that ended is free', async () => {
  for (const split of [true, false]) {
    const pane = { id: 't1', sessionId: null, status: 'codex', nativeRuntimeSessionId: 'rs1' };
    const calls = [], view = leadStart(calls, { armed: false, split, terminals: [pane] });
    try {
      await view.run(); view.type('hello'); view.press(); await view.started(); await drained();
      assert.deepEqual([calls, first.heldFirstMessage('t1')?.text], [[['refresh', 't1']], 'hello']);
    } finally { view.done(); }
    const again = [], ended = leadStart(again, { armed: false, split, terminals: [{ ...pane, status: 'exited' }] });
    try { await ended.run(); ended.type('hello'); ended.press(); await ended.started(); assert.equal(resumes(again), 1); } finally { ended.done(); }
  }
  const calls = [], starting = leadStart(calls, { terminals: [{ id: 't1', sessionId: null, status: 'stopped', agentStarting: true }] });
  try { await starting.settled(); await drained(); assert.deepEqual(calls, []); } finally { starting.done(); }
});

test('words sent to a pane whose CLI main is starting wait for its conversation, and come back with main’s reason when that start fails', async () => {
  const calls = [], view = leadStart(calls, { armed: false, terminals: [{ id: 't1', sessionId: null, status: 'stopped', agentStarting: true }] });
  try {
    await view.run(); view.type('hello'); view.press(); await view.settled(); await drained();
    assert.deepEqual([calls, owners(view), view.box().props.value], [[], 'hello', '']);
    view.type('world'); view.render({ error: 'spawn_failed' }); view.render();
    assert.deepEqual([first.heldFirstMessage('t1'), view.box().props.value, owners(view)], [null, 'hello\n\nworld', undefined]);
    assert.match(view.text(), /重试/);
  } finally { view.done(); }
});

const shell = [{ id: 't1', sessionId: 's1', status: 'shell' }];
test('closing the split a start added ends it: the pane it was asked in is free at once, and its next message starts there', async () => {
  const calls = [], gate = waitingGate(), view = leadStart(calls, { armed: false, split: true, startGate: gate.enter, terminals: shell });
  try {
    await view.run(); view.type('hello'); view.press(); await gate.reached;
    workspaceShown([{ id: 'p', terminals: [{ id: 't1' }] }]);
    assert.doesNotMatch(view.text(), /正在启动|owner-words/);
    view.type('second'); view.press(); await drained();
    assert.deepEqual([first.heldFirstMessage('new')?.text, resumes(calls)], ['second', 2], 'the closed split took its own words');
    gate.resolve(); await drained();
    assert.equal(first.heldFirstMessage('new')?.text, 'second');
  } finally { view.done(); }
});

test('a pane closed while main starts its CLI is asked nothing more', async () => {
  const calls = [], gate = waitingGate(), view = leadStart(calls, { startGate: gate.enter });
  try {
    await view.run(); view.render(); await gate.reached; closePanes(); gate.resolve(); await drained();
    assert.deepEqual(calls.map(([kind]) => kind), ['resume']);
  } finally { view.done(); }
});

test('a start that fails gives the words back to the box that shows it, whichever pane that stands for, and to the start’s own pane when none does', async () => {
  const free = [{ id: 't1', sessionId: null, status: 'stopped' }, { id: 't2', sessionId: null, status: 'stopped' }];
  for (const [panes, moved, back] of [[shell, null, 't1'], [shell, 'new', 'new'], [free, 't2', 't2'], [shell, 'closed', 'new']]) {
    const calls = [], gate = waitingGate(), terminals = [...panes];
    const view = leadStart(calls, { armed: false, split: true, startGate: gate.enter, startError: '启动失败。', terminals });
    try {
      await view.run(); view.type('hello'); view.press(); await gate.reached;
      if (moved === 'closed') view.done(); else if (moved) view.render({ terminalId: moved });
      if (panes === shell) terminals.push({ id: 'new', sessionId: null, status: 'stopped' });
      gate.resolve(); await drained();
      assert.deepEqual(['t1', 't2', 'new'].filter(id => first.draftOf(id) || first.heldFirstMessage(id)), [back], `${moved}: in one place`);
      assert.equal(first.draftOf(back), 'hello');
      if (moved === 'closed') continue;
      assert.match(view.text(), /启动失败。/);
      assert.equal(view.box().props.value, 'hello');
      view.press(); await drained();
      assert.deepEqual([view.box().props.value, resumes(calls)], ['hello', 2], 'sent again from there it starts again');
    } finally { if (moved !== 'closed') view.done(); }
  }
});

test('words a restored conversation took while the split was being added start nothing in it', async () => {
  const calls = [], gate = waitingGate(), view = leadStart(calls, { armed: false, split: true, addGate: gate.enter, terminals: shell });
  try {
    await view.run(); view.type('hello'); view.press(); await gate.reached;
    first.takeFirstMessage('t1'); gate.resolve(); await drained();
    assert.deepEqual(calls, [['add', 'p', false]]);
  } finally { view.done(); }
});

test('words that go with a start stay so when a waiting message joins them; one that joins none, or another that waits, still waits', () => {
  closePanes();
  for (const [there, text, waits] of [[false, 'there\n\nmoved', false], [true, 'there\n\nmoved', true], [null, 'moved', true]]) {
    if (there !== null) first.holdFirstMessage('t2', 'there', there);
    first.holdFirstMessage('t1', 'moved', true);
    first.moveWords('t1', 't2');
    assert.equal(first.heldFirstMessage('t1'), null);
    const held = first.takeFirstMessage('t2');
    assert.deepEqual([held.text, held.waits], [text, waits]);
  }
});

test('words given back to another pane’s box stand before those written there, and are nowhere else', () => {
  closePanes(); first.holdFirstMessage('t1', 'sent'); first.keepDraft('t2', 'since');
  first.returnFirstMessage('t1', 't2');
  assert.deepEqual([first.heldFirstMessage('t1'), first.draftOf('t1'), first.draftOf('t2')], [null, '', 'sent\n\nsince']);
});
