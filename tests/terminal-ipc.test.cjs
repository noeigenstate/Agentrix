const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerTerminalIpc, detachTerminalViews } = require('../electron/features/terminal/ipc.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { acceptShellEvent, InputGate } = require('../electron/terminal-input.cjs');

// What a session keeps of its output, before any.
const history = { chunks: [], bytes: 0, trimmed: 0, sizes: [{ at: 0, cols: 90, rows: 22 }] };

test('terminal start forwards only the terminal id from the renderer', () => {
  const handlers = new Map(), starts = [];
  registerTerminalIpc({ handle: (name, fn) => handlers.set(name, fn), listen() {}, startTerminal: (...args) => starts.push(args) });
  handlers.get('terminal:start')('terminal', true, { sessionKey: 'renderer-value' });
  assert.deepEqual(starts, [['terminal']]);
});

test('only the first attach can answer its snapshot and only until that view finishes parsing', () => {
  const handlers = {}, written = [], register = (name, fn) => { handlers[name] = fn; };
  const gate = { input: data => written.push(data), disconnect: () => written.push('release') };
  const s = { ...history, sessionId: 'new', seq: 2, chunks: ['\x1b[c\x1b[c'], flush() {}, gate };
  registerTerminalIpc({ handle: register, listen: register, findProject() {}, getSession: () => s });
  const attach = view => handlers['terminal:attach']('p', view);
  const detach = view => handlers['terminal:detach']('p', view);
  const parsed = view => handlers['terminal:parsed']('p', view);
  let seq = s.seq; // The latest output's.
  const write = (view, data = '\x1b[0n') => handlers['terminal:write']('p', data, view && { ...view, seq });
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(viewId => ({ sessionId: 'new', viewId }));
  const old = { ...a, sessionId: 'old' };
  for (const invalid of [old, {}, null, { ...a, viewId: '' }, { ...a, viewId: 1 }]) {
    assert.equal(attach(invalid).sessionId, null);
    write(invalid);
  }
  // A read without a view joins nothing: the first real view still gets the session's one chance to answer.
  assert.deepEqual(attach(), { sessionId: 'new', seq: 2, data: '\x1b[c\x1b[c', sizes: history.sizes });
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
  seq = ++s.seq; write(b); write(c); write(undefined, 'x'); detach(b); detach(b); seq = ++s.seq; write(b); write(c, '\x1b[?1;2c');
  s.status = 'exited'; write(c);
  assert.deepEqual(written, ['release', '\x1b[0n', 'x', '\x1b[?1;2c']);
});

test('only the current page and responder can acknowledge their live packet, and a page reset leaves other pages connected', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const handlers = {}, written = [], told = [], register = (name, fn) => { handlers[name] = fn; };
  const gate = new InputGate(data => written.push(data));
  t.after(() => gate.dispose());
  const s = { ...history, sessionId: 's', seq: 0, flush() {}, gate }, sessions = new Map([['p', s]]);
  const first = {}, second = {}, a = { sessionId: 's', viewId: 'a' }, b = { ...a, viewId: 'b' };
  let page = first;
  registerTerminalIpc({ handle: register, listen: register, findProject() {}, getSession: () => s, getPage: () => page, send: (...event) => told.push(event) });
  const attach = view => handlers['terminal:attach']('p', view);
  attach(a); page = second; attach(b);
  gate.output('\x1b[6n', ++s.seq); gate.input('x');
  const ack = (view, seq) => handlers['terminal:packet-parsed']('p', view, seq);
  ack(a, 1); ack(b, 1);
  assert.deepEqual(written, []);
  detachTerminalViews(sessions, first); detachTerminalViews(sessions, first);
  assert.deepEqual([s.views.size, s.replyView, written], [1, 'b', []]);
  assert.deepEqual(told, [['terminal:size', { id: 'p', sessionId: 's', seq: 2, again: true }]], 'the page that stays asks for its size again, once');
  for (const seq of [0, 1]) handlers['terminal:write']('p', '\x1b[0n', { ...b, seq });
  gate.output('\x1b[6n', ++s.seq); gate.input('y');
  for (const seq of [0, 1, 4, '3', null]) ack(b, seq);
  ack({ ...b, sessionId: 'old' }, 3); ack(a, 3);
  assert.equal(gate.open, 2);
  ack(b, 3); ack(b, 3);
  assert.deepEqual([gate.open, written], [1, []]);
  t.mock.timers.tick(351);
  assert.deepEqual(written, ['x', 'y']);
});

test('main takes the first write of a paste and drops its repeats; a shell that ended first fails the request', async () => {
  const handlers = {}, sent = [], written = [], register = (name, fn) => { handlers[name] = fn; };
  const s = { ...history, sessionId: 's', status: 'shell', seq: 0, flush() {}, gate: new InputGate(data => written.push(data)) };
  registerTerminalIpc({ handle: register, listen: register, findProject() {}, getSession: () => s, scheduleState() {},
    send: (channel, packet) => { if (channel === 'terminal:paste') sent.push(packet); } });
  for (const viewId of ['a', 'b']) handlers['terminal:attach']('p', { sessionId: 's', viewId });
  const write = (data, pasteId) => handlers['terminal:write']('p', data, undefined, 's', pasteId);
  const request = handlers['terminal:paste']('p', 'spoken', 's');
  assert.equal(sent[0].replyView, 'a');
  handlers['terminal:write']('p', '\x1b[1;2R', { sessionId: 's', viewId: 'a', seq: 0 }, 's', sent[0].pasteId);
  assert.equal(s.pastes.get(sent[0].pasteId).taken, false, 'a reply cannot claim a paste');
  // The first view closes with its write on the way, so the successor is asked too. Either write may come first.
  handlers['terminal:detach']('p', { sessionId: 's', viewId: 'a' });
  assert.deepEqual(sent[1], { ...sent[0], replyView: 'b' });
  write('spoken', sent[0].pasteId); write('spoken', sent[1].pasteId);
  await request;
  write('key');
  assert.deepEqual(written, ['spoken', 'key']);
  const late = handlers['terminal:paste']('p', 'late', 's');
  s.gate.dispose(); assert.equal(write('late', sent[2].pasteId), false);
  await assert.rejects(late, /终端已变化/);
  assert.deepEqual(written, ['spoken', 'key']);
});

for (const held of [false, true]) test('a text the shell does not take fails at once, alone and without a second report, held=' + held, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const handlers = {}, sent = [], reports = [], written = [], register = (name, fn) => { handlers[name] = fn; };
  const fault = new Error('write failed'), gate = new InputGate(data => {
    if (data === 'refused') return false;
    if (data.startsWith('broken')) throw fault;
    written.push(data);
  }, { report: error => reports.push(error) });
  const s = { sessionId: 's', status: 'shell', replyView: 'a', flush() {}, gate };
  registerTerminalIpc({ handle: register, listen: register, getSession: () => s, send: (_, packet) => sent.push(packet) });
  const write = packet => handlers['terminal:write']('p', packet.text, undefined, 's', packet.pasteId);
  if (held) gate.output('\x1b[6n', 1);
  const speak = text => handlers['terminal:paste']('p', text, 's');
  const requests = [assert.rejects(speak('broken'), /终端已变化/), assert.rejects(speak('refused'), /终端已变化/), speak('taken')];
  gate.input('k');
  // Behind a cursor question a text is only on its way yet.
  assert.deepEqual(sent.map(write), [held, held, true]);
  t.mock.timers.tick(351);
  assert.deepEqual([s.pastes.size, written, reports], [0, ['taken', 'k'], []]);
  assert.deepEqual(sent.map(write), [false, false, false]);
  await Promise.all(requests);
  // Keys have no view that tells of them.
  gate.output('\x1b[6n', 2); gate.input('broken'); gate.input('broken too'); t.mock.timers.tick(351);
  assert.deepEqual(reports, [fault]);
});

test('two seconds after it was announced a text is over by the clock alone, and its number is good for no other', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { s, written, write, hold, sync } = dictation(() => {});
  let number = 0;
  for (const first of ['hold', 'sync', 'write', 'key']) {
    const pasteId = 'a:' + ++number, held = hold(pasteId);
    const late = { hold: () => hold(pasteId), sync: () => sync(pasteId, 'late'), write: () => write({ text: 'late', pasteId }), key: () => !write({ text: 'l' }) };
    write({ text: 'k' });
    t.mock.timers.setTime(Date.now() + 2000); // Main was busy: the time is up, and no timer has run.
    assert.equal(await late[first](), false, first);
    assert.deepEqual([await late.hold(), late.sync(), late.write(), await held], [false, false, false, false]);
    assert.deepEqual([written.splice(0), s.pastes.size], [first === 'key' ? ['k', 'l'] : ['k'], 0]);
  }
  const taken = hold('a:8'), given = hold('a:9');
  assert.deepEqual([write({ text: 'text', pasteId: 'a:8' }), write({ text: '', pasteId: 'a:9' })], [true, true]);
  assert.deepEqual([await taken, await given, await hold('a:8'), await hold('a:9'), written], [true, false, false, false, ['text']]);
});

test('each text is written by the clock of its own turn, and a number used again ends what is out of time', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { s, written, write, hold } = dictation(() => {}), pass = ms => t.mock.timers.setTime(Date.now() + ms); // No timer runs.
  s.gate.write = data => { written.push(data); if (data === 'one') pass(5); };
  const first = hold('a:1'), second = hold('a:2');
  write({ text: 'two', pasteId: 'a:2' }); write({ text: 'k' }); pass(1999);
  assert.equal(write({ text: 'one', pasteId: 'a:1' }), true);
  assert.deepEqual([written.splice(0), await first, await second], [['one', 'k'], true, false], 'the write before it took its time');
  const third = hold('a:3'); write({ text: 'j' }); pass(2100);
  assert.equal(await hold('a:3'), false);
  assert.deepEqual([written, s.pastes.size, write({ text: 'late', pasteId: 'a:3' })], [['j'], 0, false]);
  assert.equal(await third, false);
});

test('a text whose terminal a native session takes as it is written fails by its own answer alone; a key after it is refused', async () => {
  const { s, sent, written, paste, write, hold } = dictation(() => {});
  const held = hold('a:1'), spoken = assert.rejects(paste('spoken'), /终端已变化/);
  s.gate.dispose(); s.nativeStructured = true;
  assert.deepEqual([{ text: 'text', pasteId: 'a:1' }, sent[0], { text: '', pasteId: 'a:1' }, { text: 'unknown', pasteId: 'a:9' }].map(write), [false, false, false, false]);
  assert.deepEqual([await held, await hold('a:2')], [false, false]);
  await spoken;
  assert.throws(() => write({ text: 'k' }), /请使用原生会话输入框/);
  assert.deepEqual(written, []);
});

// Two views of one shell. With window.broken set, the window refuses every message. sent: the texts it was given.
function dictation(scheduleState) {
  const handlers = {}, sent = [], written = [], window = { broken: null }, register = (name, fn) => { handlers[name] = fn; };
  const s = { ...history, sessionId: 's', status: 'shell', seq: 0, flush() {}, gate: new InputGate(data => written.push(data)) };
  registerTerminalIpc({ handle: register, listen: register, findProject() {}, getSession: () => s, scheduleState,
    send: (channel, packet) => { if (window.broken) throw window.broken; if (channel === 'terminal:paste') sent.push(packet); } });
  for (const viewId of ['a', 'b']) handlers['terminal:attach']('p', { sessionId: 's', viewId });
  return { s, sent, written, window, paste: async text => handlers['terminal:paste']('p', text, 's'),
    write: ({ text, pasteId }) => handlers['terminal:write']('p', text, undefined, 's', pasteId),
    hold: (pasteId, pasteErrors) => handlers['terminal:hold']('p', { sessionId: 's', viewId: 'a', pasteErrors }, pasteId),
    parsed: receipt => handlers['terminal:parsed']('p', receipt),
    attach: viewId => handlers['terminal:attach']('p', { sessionId: 's', viewId }),
    sync: (pasteId, text) => handlers['terminal:sync']('p', 's', pasteId, text),
    leave: () => handlers['terminal:detach']('p', { sessionId: 's', viewId: 'a' }) };
}

test('only the named view can acknowledge its paste warning, independently of later writes and repeated holds', async () => {
  const { hold, write, parsed, leave, sent, written } = dictation(), pasteId = 'a:1';
  const answer = hold(pasteId, true);
  parsed({ sessionId: 's', viewId: 'b', pasteId, readError: 'busy' });
  assert.equal(write({ pasteId, text: '' }), true);
  assert.deepEqual([await answer, sent.length], [false, 0], 'the answer alone tells the reader');
  parsed({ sessionId: 's', viewId: 'b', pasteId });
  parsed({ sessionId: 'old', viewId: 'a', pasteId });
  await hold(pasteId, true); write({ pasteId, text: 'late' }); leave(); leave();
  assert.deepEqual([written, sent.map(packet => packet.replyView)], [[], ['b']]);
});

test('a page reset keeps unanswered failures for the next view, without text, until its receipt', async () => {
  const { s, sent, hold, write, parsed, attach, sync } = dictation(), sessions = new Map([['p', s]]);
  const failed = hold('a:1', true), empty = hold('a:2', true), done = hold('a:3', true);
  write({ pasteId: 'a:1', text: '' }); sync('a:2', ''); write({ pasteId: 'a:3', text: 'sent' });
  assert.deepEqual(await Promise.all([failed, empty, done]), [false, false, true]);
  const reset = () => detachTerminalViews(sessions, undefined);
  reset(); attach('c'); attach('c'); reset(); attach('d');
  parsed({ sessionId: 's', viewId: 'd', pasteId: 'a:1' });
  reset(); attach('e');
  assert.deepEqual(sent.map(p => [p.replyView, p.pasteId, p.text]), [['c', 'a:1', ''], ['d', 'a:1', '']]);
});

test('dictation the window could not be told of fails with that error and is never handed to the next view', async () => {
  const { s, sent, written, window, paste, write, leave } = dictation();
  window.broken = new Error('window gone');
  await assert.rejects(paste('old'), /window gone/);
  assert.equal(s.pastes.size, 0);
  window.broken = null; leave();
  assert.deepEqual(sent, []);
  write({ text: 'old', pasteId: 1 });
  assert.deepEqual(written, [], 'its number is spent');
});

test('dictation that cannot be handed to the next view fails at once', async () => {
  const { s, window, paste, leave } = dictation();
  const requests = ['one', 'two'].map(text => assert.rejects(paste(text), /window gone/));
  window.broken = new Error('window gone'); leave();
  assert.equal(s.pastes.size, 0);
  await Promise.all(requests);
});

test('dictation whose prompt state cannot be reported fails and is cleared', async () => {
  const fault = new Error('state failed'), { s, sent, written, paste, write } = dictation(() => { throw fault; });
  s.ready = true;
  const request = assert.rejects(paste('abc'), /终端已变化/);
  assert.throws(() => write(sent[0]), fault);
  assert.deepEqual([s.pastes.size, written], [0, []]);
  await request;
});

test('a text that arrives after the key typed behind it leaves the shell’s line as that key left it', async () => {
  for (const [key, open] of [[null, true], ['x', true], ['\x15', false]]) {
    const { s, sent, written, paste, write } = dictation(() => {});
    s.ready = true;
    const request = paste('ls');
    if (key) write({ text: key });
    assert.equal(write(sent[0]), true); await request;
    assert.deepEqual([written, s.lineOpen], [['ls', ...(key ? [key] : [])], open]);
    assert.equal(write(sent[0]), false, 'its number is spent');
  }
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

test('a prompt report leaves a line the owner began at a prompt or ahead of the first one open; a key typed to a running command does not', () => checkPrompt(false));
test('shell-ready leaves a half-typed line open at the first prompt and running programs keep their keys', () => checkPrompt(true));

function checkPrompt(ready) {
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
  if (ready) onEvent({ projectId: 'p', sessionKey: 'key', type: 'shell-ready', sequence: ++sequence });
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
}
