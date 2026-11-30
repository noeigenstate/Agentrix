// A pane with no session starts the orchestrator seat's CLI: no picker, no second choice, and nothing until the pane is in use.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const starts = require('../src/features/terminal/lead-starts.ts');

const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);
const elements = node => Array.isArray(node) ? node.flatMap(elements)
  : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
const routingOf = (model, conductor = true) => ({ conductor, lead: 'orchestrator', leadAgent: null, effective: { orchestrator: { model, effort: 'high' } } });
const installed = (patch = {}) => ({ npm: true, installing: null, error: '', message: '', claude: { installed: true }, codex: { installed: true }, agy: { installed: true }, ...patch });
const outside = { target: { closest: () => null } };

function leadStart(calls, {
  routing = routingOf('opus'), agents = installed(), kind = 'local', armed = true, history = {}, native = true, startError = null,
  next = { path: 'terminal', reason: 'set_terminal' }, listed = [], terminals = [{ id: 't1', sessionId: null, status: 'stopped' }], split = false, kept = false,
} = {}) {
  // How earlier starts in a pane ended outlives a start screen; each view begins with none unless it plays a remount (`kept`).
  if (!kept) for (const id of ['t1', 'new']) starts.forgetLeadStarts(id);
  const success = value => ({ ok: true, value });
  const bridge = {
    usage: async () => success({ agents: { claude: { next }, codex: { next: { path: 'native', reason: null } }, agy: { next: { path: 'native', reason: null } } } }),
    start: async (...args) => { calls.push(['start', ...args]); return startError ? { ok: false, error: startError } : success({ runtimeSessionId: 'rs1' }); },
    resume: async (...args) => { calls.push(['resume', ...args]); return success({ runtimeSessionId: 'rs2' }); },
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
      agentHistory: async () => success(history),
      agentLaunch: async (...args) => { calls.push(['launch', ...args]); return success(true); },
      // Main's own receipt for a started terminal carries no value.
      startTerminal: async id => { calls.push(['terminal', id]); return success(undefined); },
      nativeSession: native ? bridge : undefined,
    },
  } });
  let wake;
  const harness = hookHarness('src/features/terminal/LeadStart.tsx', {
    '@phosphor-icons/react': { CircleNotch: () => null, Terminal: () => null }, './i18n': { t: fill },
    './native-bridge.ts': { nativeBridge: () => window.agentrix.nativeSession ?? null },
    './native-store.ts': { refreshNativeSession: id => calls.push(['refresh', id]) },
  }, {}, () => { changes++; wake?.(); });
  const errors = [], props = { terminalId: 't1', projectId: 'p', kind, agents, armed, split, onOpenTerminal: id => calls.push(['open', id]),
    onNewTerminal: () => calls.push(['new terminal']),
    onAction: async promise => { const result = await promise; if (!result.ok) errors.push(result.error); return result.ok ? result.value : undefined; } };
  const render = (patch = {}) => { Object.assign(props, patch); return harness.render('LeadStart', props).result; };
  const button = text => elements(render()).find(node => node.type === 'button' && React.Children.toArray(node.props.children).includes(text));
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
  return { render, run, started, settled, waitFor, button, errors, text: () => renderToStaticMarkup(render()),
    done() { harness.dispose(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; } };
}

test('a pane with no session starts the orchestrator seat’s CLI, continuing its latest conversation, with conductor mode on or off', async () => {
  for (const conductor of [true, false]) for (const [model, agent, other] of [['opus', 'claude', 'codex'], ['gpt-6.2-sol', 'codex', 'claude']]) {
    for (const history of [{ [agent]: { id: 'previous', at: 1 } }, { [other]: { id: 'other', at: 1 } }]) {
      const calls = [], view = leadStart(calls, { routing: { ...routingOf(model, conductor), leadAgent: other }, history });
      try {
        await view.started();
        assert.deepEqual(calls, [['start', 't1', { agent, resume: !!history[agent] }], ['refresh', 't1']], `${model} ${conductor}`);
        assert.doesNotMatch(view.text(), /选择助手|开始新开发|继承开发历史|只打开终端/);
        assert.match(view.text(), new RegExp(`正在启动 ${agent === 'claude' ? 'Claude Code' : 'Codex'}…`));
      } finally { view.done(); }
    }
  }
});

test('a pane not in use starts nothing until the owner presses or types in it; focus, Tab and its own buttons do not count', async () => {
  for (const [handler, key] of [['onPointerDown'], ['onKeyDown', 'a'], ['onKeyDown', 'Enter']]) {
    const calls = [], view = leadStart(calls, { armed: false });
    try {
      await view.run();
      assert.deepEqual(calls, [], 'opening the app starts no CLI');
      assert.match(view.text(), /点一下这里，用 Claude Code 开始/);
      elements(view.render())[0].props[handler]({ key, target: { closest: selector => selector === 'button' ? {} : null } });
      view.render();
      assert.deepEqual(calls, [], `${handler} on a button`);
      elements(view.render())[0].props[handler]({ ...outside, key }); await view.started();
      assert.deepEqual(calls, [['start', 't1', { agent: 'claude', resume: false }], ['refresh', 't1']], handler);
    } finally { view.done(); }
  }
});

test('Tab moving the focus through small cards starts no CLI: only a click or typing in the pane does', async () => {
  const calls = [], view = leadStart(calls, { armed: false });
  try {
    await view.run();
    const pane = elements(view.render())[0];
    assert.equal(pane.props.onFocus, undefined, 'focus alone is no touch');
    for (const key of ['Tab', 'Shift', 'Escape', 'ArrowDown']) pane.props.onKeyDown({ ...outside, key });
    view.render();
    assert.deepEqual(calls, []);
  } finally { view.done(); }
});

test('a CLI that twice exits right after starting is not started again by itself; the pane says so and offers retry, a new terminal and settings', async () => {
  const remount = (calls, options) => leadStart(calls, { kept: true, ...options });
  const first = [], view = leadStart(first);
  try { await view.started(); } finally { view.done(); }
  const second = [], again = remount(second);
  try { await again.started(); assert.equal(second.filter(([kind]) => kind === 'start').length, 1, 'one quick exit: started again'); } finally { again.done(); }
  const calls = [], halted = remount(calls);
  try {
    await halted.waitFor(text => text.includes('连续两次一启动就退出了'));
    assert.deepEqual(calls, [], 'no third start by itself');
    assert.equal(halted.button('只打开终端'), undefined);
    halted.button('新建终端').props.onClick();
    halted.button('打开智能体设置').props.onClick();
    assert.deepEqual(calls, [['new terminal'], ['event', 'agentrix:open-settings', { section: 'agents' }]]);
    calls.length = 0;
    halted.button('重试').props.onClick(); await halted.started();
    assert.deepEqual(calls, [['start', 't1', { agent: 'claude', resume: false }], ['refresh', 't1']], 'the owner’s retry starts it');
  } finally { halted.done(); }
  starts.noteLeadStarted('t1'); starts.leadKeepsExiting('t1');
  starts.noteLeadStarted('t1', Date.now() - 60_000);
  const lasted = [], later = remount(lasted, { armed: true });
  try { await later.started(); assert.equal(lasted.filter(([kind]) => kind === 'start').length, 1, 'a run that lasted resets the count'); } finally { later.done(); }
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
      assert.deepEqual(calls, [['start', 't1', { agent: 'claude', resume: false }], ['refresh', 't1']]);
    } finally { view.done(); }
  }
});

test('an incomplete install and an Antigravity too old to run say so; an old Claude Code still starts', async () => {
  const cases = [
    [routingOf('opus'), installed({ claude: { installed: true, incomplete: true } }), /Claude Code 的安装不完整，请在智能体设置里查看。/],
    [routingOf('agy:gemini-4-neon'), installed({ agy: { installed: true, reason: 'too_old' } }), /Antigravity 版本过低，请在智能体设置里升级。/],
  ];
  for (const [routing, agents, words] of cases) {
    const calls = [], view = leadStart(calls, { routing, agents });
    try { await view.run(); assert.deepEqual(calls, []); assert.match(view.text(), words); assert.ok(view.button('打开智能体设置')); } finally { view.done(); }
  }
  const calls = [], old = leadStart(calls, { agents: installed({ claude: { installed: true, reason: 'too_old' } }) });
  try { await old.started(); assert.deepEqual(calls[0], ['start', 't1', { agent: 'claude', resume: false }]); } finally { old.done(); }
});

test('Antigravity continues its newest listed conversation, or starts a new one when it has none', async () => {
  for (const listed of [[{ id: 'newest', title: 'Newest', at: null }, { id: 'older', title: null, at: null }], []]) {
    const calls = [], view = leadStart(calls, { routing: routingOf('agy:gemini-4-neon'), listed });
    try {
      await view.started();
      assert.deepEqual(calls, [['history', 't1', 'agy'], listed.length ? ['resume', 't1', { agent: 'agy', sessionId: 'newest' }] : ['start', 't1', { agent: 'agy' }], ['refresh', 't1']]);
    } finally { view.done(); }
  }
});

test('API only without a saved key starts nothing and says where to save one', async () => {
  const calls = [], view = leadStart(calls, { next: { path: null, reason: 'no_key' } });
  try {
    await view.waitFor(text => text.includes('只用 API 运行，但还没有保存 API key'));
    assert.deepEqual(calls, []);
    assert.match(view.text(), /只用 API 运行，但还没有保存 API key/);
    view.button('打开智能体设置').props.onClick();
    assert.deepEqual(calls, [['event', 'agentrix:open-settings', { section: 'runtime' }]]);
  } finally { view.done(); }
});

test('a start main refuses is told once, in the pane and in main’s words, and can be tried again', async () => {
  const calls = [], view = leadStart(calls, { kind: 'ssh', agents: null, routing: routingOf('gpt-6.2-sol'), startError: '远端未找到 Codex 程序。' });
  try {
    await view.waitFor(text => text.includes('远端未找到 Codex 程序。'));
    assert.deepEqual([calls, view.errors], [[['start', 't1', { agent: 'codex', resume: false }], ['refresh', 't1']], []],
      'another computer’s install is not checked here, and no message goes to the corner');
    assert.match(view.text(), /<p class="lead-start-notice" role="alert">远端未找到 Codex 程序。<\/p>/);
    view.button('重试').props.onClick(); await view.waitFor(() => calls.filter(([kind]) => kind === 'refresh').length === 2);
    assert.equal(calls.filter(([kind]) => kind === 'start').length, 2);
  } finally { view.done(); }
});

test('without the native path the seat CLI starts in the terminal; a pane over a running shell gets its own split, and a second split starts fresh', async () => {
  const history = { claude: { id: 'previous', at: 1 } };
  const runs = [
    [{}, [['launch', 't1', 'claude', 'continue']]],
    [{ split: true, terminals: [{ id: 't1', sessionId: 's1', status: 'shell' }] }, [['add', 'p', false], ['launch', 'new', 'claude', 'continue']]],
    [{ split: true, terminals: [{ id: 't1', sessionId: null, status: 'stopped', ownerShell: true }] }, [['add', 'p', false], ['launch', 'new', 'claude', 'continue']]],
    [{ terminals: [{ id: 't0', sessionId: 's0', status: 'codex', agent: 'claude', cliActive: true }, { id: 't1', sessionId: null, status: 'stopped' }] }, [['launch', 't1', 'claude', 'new']]],
  ];
  for (const [options, expected] of runs) {
    const calls = [], view = leadStart(calls, { native: false, history, ...options });
    try { await view.waitFor(() => calls.some(([kind]) => kind === 'launch')); assert.deepEqual(calls, expected); } finally { view.done(); }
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

test('只打开终端 starts only the plain terminal and opens it, beside the start and beside a reason nothing started', async () => {
  for (const agents of [installed(), installed({ claude: { installed: false } })]) {
    const calls = [], view = leadStart(calls, { armed: false, agents });
    try {
      await view.run();
      view.button('只打开终端').props.onClick(); await view.waitFor(() => calls.some(([kind]) => kind === 'open'));
      assert.deepEqual(calls, [['terminal', 't1'], ['open', 't1']], 'the lead is not started by the plain terminal');
    } finally { view.done(); }
  }
  const calls = [], starting = leadStart(calls);
  try { await starting.started(); assert.equal(starting.button('只打开终端'), undefined, 'no second start while the lead starts'); } finally { starting.done(); }
});
