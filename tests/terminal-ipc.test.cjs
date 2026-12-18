const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerTerminalIpc, detachTerminalViews } = require('../electron/features/terminal/ipc.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { acceptShellEvent, InputGate } = require('../electron/terminal-input.cjs');

test('terminal start forwards only the terminal id from the renderer', () => {
  const handlers = new Map(), starts = [];
  registerTerminalIpc({ handle: (name, fn) => handlers.set(name, fn), listen() {}, startTerminal: (...args) => starts.push(args) });
  handlers.get('terminal:start')('terminal', true, { sessionKey: 'renderer-value' });
  assert.deepEqual(starts, [['terminal']]);
});

test('only the first attach can answer its snapshot and only until that view finishes parsing', () => {
  const handlers = {}, written = [], register = (name, fn) => { handlers[name] = fn; };
  const gate = { input: data => written.push(data), disconnect: () => written.push('release') };
  const s = { sessionId: 'new', seq: 2, chunks: ['\x1b[c\x1b[c'], flush() {}, gate };
  registerTerminalIpc({ handle: register, listen: register, findProject() {}, getSession: () => s });
  const attach = view => handlers['terminal:attach']('p', view);
  const detach = view => handlers['terminal:detach']('p', view);
  const parsed = view => handlers['terminal:parsed']('p', view);
  const write = (view, data = '\x1b[0n') => handlers['terminal:write']('p', data, view && { ...view, seq: s.seq });
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(viewId => ({ sessionId: 'new', viewId }));
  const old = { ...a, sessionId: 'old' };
  for (const invalid of [old, {}, null, { ...a, viewId: '' }, { ...a, viewId: 1 }]) {
    assert.equal(attach(invalid).sessionId, null);
    write(invalid);
  }
  // A read without a view joins nothing: the first real view still gets the session's one chance to answer.
  assert.deepEqual(attach(), { sessionId: 'new', seq: 2, data: '\x1b[c\x1b[c' });
  assert.equal(s.views, undefined);
  assert.equal(attach(a).first, true);
  assert.equal(attach(a).first, false);
  assert.equal(attach(b).first, false);
  parsed(old); detach(old); write(a, 'typing'); write(b); write(old);
  write(a); parsed(a); parsed(a); write(a); detach(a); write(b);
  assert.deepEqual(written.splice(0), ['\x1b[0n']);
  detach(b); parsed(a);
  assert.equal(attach(b).first, false);
  assert.equal(attach(c).first, false);
  parsed(c); attach(d); attach(b); detach(d);
  s.seq++; write(b); write(c); write(undefined, 'x'); detach(b); detach(b); s.seq++; write(b); write(c, '\x1b[?1;2c');
  s.status = 'exited'; write(c);
  assert.deepEqual(written, ['release', '\x1b[0n', 'x', '\x1b[?1;2c']);
});

test('only the current page and responder can acknowledge their live packet, and a page reset leaves other pages connected', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const handlers = {}, written = [], register = (name, fn) => { handlers[name] = fn; };
  const gate = new InputGate(data => written.push(data));
  t.after(() => gate.dispose());
  const s = { sessionId: 's', seq: 0, chunks: [], flush() {}, gate }, sessions = new Map([['p', s]]);
  const first = {}, second = {}, a = { sessionId: 's', viewId: 'a' }, b = { ...a, viewId: 'b' };
  let page = first;
  registerTerminalIpc({ handle: register, listen: register, findProject() {}, getSession: () => s, getPage: () => page });
  const attach = view => handlers['terminal:attach']('p', view);
  attach(a); page = second; attach(b);
  gate.output('\x1b[6n', ++s.seq); gate.input('x');
  const ack = (view, seq) => handlers['terminal:packet-parsed']('p', view, seq);
  ack(a, 1); ack(b, 1);
  assert.deepEqual(written, []);
  detachTerminalViews(sessions, first); detachTerminalViews(sessions, first);
  assert.deepEqual([s.views.size, s.replyView, written], [1, 'b', []]);
  for (const seq of [0, 1]) handlers['terminal:write']('p', '\x1b[0n', { ...b, seq });
  gate.output('\x1b[6n', ++s.seq); gate.input('y');
  for (const seq of [0, 1, 3, '2', null]) ack(b, seq);
  ack({ ...b, sessionId: 'old' }, 2); ack(a, 2);
  assert.equal(gate.open, 2);
  ack(b, 2); ack(b, 2);
  assert.deepEqual([gate.open, written], [1, []]);
  t.mock.timers.tick(351);
  assert.deepEqual(written, ['x', 'y']);
});

test('an approved terminal restart preserves dispatched calls and a refused restart changes nothing', async () => {
  const handlers = new Map(), events = [];
  let approved = false;
  registerTerminalIpc({ handle: (name, fn) => handlers.set(name, fn), listen() {},
    confirmTerminalClose: async () => approved,
    forgetRestorePlan: id => events.push(['forget', id]),
    disposeTerminal: (id, options) => events.push(['dispose', id, options]),
    startTerminal: id => events.push(['start', id]) });
  assert.equal(await handlers.get('terminal:restart')('terminal'), false);
  assert.deepEqual(events, []);
  approved = true;
  assert.equal(await handlers.get('terminal:restart')('terminal'), true);
  assert.deepEqual(events, [['forget', 'terminal'], ['dispose', 'terminal', { preserveCalls: true }], ['start', 'terminal']]);
});

test('injected restartPane is awaited by terminal:restart and terminal:restartProject without skipping Antigravity panes', async () => {
  const handlers = new Map(), restarted = [];
  const gate = Promise.withResolvers();
  const project = { id: 'p1', terminals: [{ id: 't2' }, { id: 't3' }] };
  const sessions = new Map([
    ['p1', { nativeMode: 'agy-acp' }],
    ['t2', { nativeMode: 'codex-app-server' }],
  ]);
  registerTerminalIpc({
    handle: (name, fn) => handlers.set(name, fn), listen() {},
    findProject: () => project,
    hasSession: id => sessions.has(id),
    getSession: id => sessions.get(id),
    confirmTerminalClose: async () => true,
    confirmProjectRestart: async (_id, panes) => { restarted.push(['confirm', panes]); return true; },
    restartPane: async id => {
      restarted.push(['begin', id]);
      if (id === 'p1') await gate.promise;
      restarted.push(['end', id]);
    },
  });
  const single = handlers.get('terminal:restart')('p1');
  for (let i = 0; i < 5 && !restarted.some(([k, id]) => k === 'begin' && id === 'p1'); i++) await Promise.resolve();
  assert.deepEqual(restarted, [['begin', 'p1']]);
  gate.resolve();
  assert.equal(await single, true);
  assert.deepEqual(restarted, [['begin', 'p1'], ['end', 'p1']]);

  restarted.length = 0;
  assert.equal(await handlers.get('terminal:restartProject')('p1'), true);
  assert.deepEqual(restarted[0], ['confirm', ['p1', 't2']]);
  assert.ok(restarted.some(([k, id]) => k === 'end' && id === 'p1'));
  assert.ok(restarted.some(([k, id]) => k === 'end' && id === 't2'));
});

test('a prompt report leaves a line the owner began at a prompt or ahead of the first one open; a key typed to a running command does not', () => {
  const listeners = new Map(), written = [];
  const s = { status: 'starting', ready: false, sessionKey: 'key', terminalId: 'p', projectId: 'p', gate: { input: data => written.push(data) } };
  const sessions = new Map([['p', s]]);
  registerTerminalIpc({ handle() {}, listen: (name, fn) => listeners.set(name, fn), getSession: id => sessions.get(id), scheduleState() {} });
  const { onEvent } = createShellEvents({ sessions, store: { projects: [{ id: 'p' }], findTerminal: () => ({ record: {} }), setRestore() {} },
    acceptDispatchEvent: () => false, acceptShellEvent, broadcast() {} });
  const type = data => listeners.get('terminal:write')('p', data);
  let sequence = 0;
  const prompt = () => onEvent({ projectId: 'p', sessionKey: 'key', type: 'shell-prompt', sequence: ++sequence });
  const idle = () => s.ready && !s.inputDirty;
  type('pw'); prompt();
  assert.equal(idle(), false, 'typed ahead of the first prompt: the line is half typed when the prompt comes');
  type('d\r'); prompt();
  assert.equal(idle(), true, 'its end and the next prompt leave the shell idle');
  // An interactive program takes its own keys: leaving it with one key is no line of the shell's.
  type('less notes\r'); type('q'); prompt();
  assert.equal(idle(), true);
  // A prompt drawn again under a half-typed line (a screen redraw) changes nothing of the line.
  type('ls'); prompt();
  assert.equal(idle(), false);
  for (const end of ['\x03', '\x15', ' -l\r']) { type('ls'); type(end); prompt(); assert.equal(idle(), true, JSON.stringify(end)); }
  type('\x1b[1;1R'); assert.equal(idle(), true, 'a reply of the terminal itself is no typing');
  assert.equal(written.length, 12, 'every key reached the shell as typed');
});
