const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { InputGate } = require('../electron/terminal-input.cjs');

const LIMIT = 1024 * 1024;

// A shell started by the real lifecycle behind the real IPC. Only the PTY and the window are fakes; calls holds what both were
// told, in order. The 16 ms output buffer stays full until something sends it.
function pane(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const noop = () => {}, calls = [], exits = [], handlers = {}, sessions = new Map(), project = { id: 'pane', path: 'project', kind: 'local' };
  let print, fault;
  const terminal = {
    onData(fn) { print = fn; }, onExit(fn) { exits.push(fn); }, write: noop,
    resize(...size) { if (fault) throw fault; calls.push(size); },
  };
  createTerminalLifecycle({
    sessions, findProject: () => project, randomUUID: () => 'session', restorePlans: new Map(), startupErrors: new Map(),
    store: { settings: {}, setRestore: noop, findTerminal: () => null }, fs: { statSync: () => ({ isDirectory: () => true }), readdirSync: () => [] },
    path: require('node:path'), runtimeDir: 'runtime', integrationDir: 'integration', process: { platform: 'win32', env: {} }, withoutAppImage: () => ({}),
    createTerminalEnvironment: () => ({}), writeBootstrap: noop, pty: { spawn: () => terminal }, InputGate, captureBranch: noop, broadcast: noop,
    send: (_, { data, exited }) => calls.push(exited ? [data, 'ended'] : data),
  }).startTerminal('pane');
  const register = (name, fn) => { handlers[name] = fn; };
  registerTerminalIpc({ handle: register, listen: register, findProject: noop, getSession: id => sessions.get(id), send: (...event) => calls.push(event) });
  const resize = (cols, rows, sessionId = 'session') => handlers['terminal:resize']('pane', cols, rows, sessionId);
  return { calls, sessions, session: sessions.get('pane'), resize, print: data => print(data), exit: () => exits.forEach(fn => fn({ exitCode: 0 })),
    fail: error => { fault = error; }, sync: (...args) => handlers['terminal:sync'](...args), attach: view => handlers['terminal:attach']('pane', view),
    detach: view => handlers['terminal:detach']('pane', view) };
}

// The history cut at its marks: what each size printed.
const segments = ({ data, sizes }) => sizes.map(({ at, cols, rows }, i) => [cols, rows, data.slice(at, sizes[i + 1]?.at)]);

// What every view of the session is told once the terminal has a new size.
const sized = (seq, cols, rows) => ['terminal:size', { id: 'pane', sessionId: 'session', seq, cols, rows }];

test('a resize sends the output printed at the old size, resizes the terminal, tells every view and answers true', t => {
  const { calls, resize, print } = pane(t);
  print('old');
  assert.equal(resize(42, 12), true);
  print('!');
  assert.equal(resize(42, 12), true);
  assert.deepEqual(calls, ['old', [42, 12], sized(2, 42, 12), '!', sized(4, 42, 12)], 'the size it already has is told again, and the PTY hears nothing');
  resize(80, 20); print('?'); resize(60, 12);
  assert.deepEqual(calls.slice(5), [[80, 20], sized(5, 80, 20), '?', [60, 12], sized(7, 60, 12)]);
});

test('a refused resize returns false and sends, resizes and marks nothing', t => {
  const { calls, session, sessions, resize, print, attach, fail } = pane(t);
  print('kept');
  for (const size of [[1, 2], [2, 1], [501, 2], [2, 251], [2.5, 10], ['90', 22], [NaN, 22], []]) assert.equal(resize(...size), false, String(size));
  for (const stale of ['old', '', null, 1]) assert.equal(resize(42, 12, stale), false);
  sessions.set('pane', { nativeStructured: true, sessionId: 'session' });
  assert.equal(resize(42, 12), false, 'a native conversation has no terminal');
  sessions.clear();
  assert.equal(resize(42, 12), false);
  assert.deepEqual(calls, []);
  sessions.set('pane', session); fail(new Error('gone'));
  assert.throws(() => resize(42, 12), /gone/);
  assert.deepEqual(attach().sizes, [{ at: 0, cols: 90, rows: 22 }], 'a size the terminal did not take is not marked');
  assert.deepEqual(calls, ['kept']);
});

test('a terminal whose shell has ended still takes sizes: they are marked and told, and the PTY that is gone hears none', t => {
  const { calls, resize, print, exit, attach } = pane(t);
  assert.equal(attach().exited, undefined);
  print('last'); exit();
  assert.deepEqual([[42, 12], [90, 22], [90, 22]].map(size => resize(...size)), [true, true, true]);
  assert.equal(resize(42, 12, 'old'), false);
  assert.deepEqual(calls, [['last', 'ended'], sized(2, 42, 12), sized(3, 90, 22), sized(4, 90, 22)]);
  assert.deepEqual([segments(attach()), attach().exited], [[[90, 22, 'last'], [42, 12, ''], [90, 22, '']], true]);
});

test('the views that stay when one leaves are told the size once more, behind the output so far, to ask again; the PTY hears nothing', t => {
  const { calls, session, resize, print, exit, attach, detach } = pane(t), [a, b, c] = ['a', 'b', 'c'].map(viewId => ({ sessionId: 'session', viewId }));
  const again = (seq, cols, rows) => ['terminal:size', { ...sized(seq, cols, rows)[1], again: true }];
  for (const view of [a, b, c]) attach(view);
  resize(42, 12); print('old'); calls.length = 0;
  detach({ ...a, sessionId: 'old' }); detach({ ...a, viewId: 'unknown' });
  assert.deepEqual(calls, [], 'no view of this session has left');
  detach(a); detach(a);
  assert.deepEqual(calls.splice(0), ['old', again(3, 42, 12)]);
  assert.deepEqual([attach().seq, segments(attach())], [3, [[90, 22, ''], [42, 12, 'old']].slice(1)], 'the history has no new size');
  exit(); detach(b);
  assert.deepEqual(calls.splice(0), [['', 'ended'], again(5, 42, 12)], 'an ended shell’s views go on alike');
  detach(c);
  assert.deepEqual([calls, session.views.size], [[], 0], 'none is left to ask');
});

test('a sync sends what is still buffered; another session, an ended one and a native one get false', t => {
  const { calls, session, sessions, sync, print, exit } = pane(t);
  print('\x1b[?2004h');
  for (const stale of ['old', undefined, null]) assert.equal(sync('pane', stale), false);
  assert.deepEqual(calls, []);
  assert.equal(sync('pane', 'session'), true);
  assert.equal(sync('pane', 'session'), true, 'nothing buffered');
  assert.deepEqual(calls, ['\x1b[?2004h']);
  sessions.set('pane', { nativeStructured: true, sessionId: 'session' });
  assert.equal(sync('pane', 'session'), false);
  assert.equal(sync('missing', 'session'), false);
  sessions.set('pane', session); exit();
  assert.equal(sync('pane', 'session'), false);
});

test('the history names the size each part was printed at, and its last size is the terminal’s', t => {
  const { resize, print, attach } = pane(t), view = { sessionId: 'session', viewId: 'view' };
  resize(80, 20); resize(118, 31);
  assert.deepEqual(attach().sizes, [{ at: 0, cols: 118, rows: 31 }], 'nothing printed yet: only the size it has now');
  print('wide'); resize(42, 12); print('nar'); print('row');
  resize(60, 12); resize(42, 12);
  const between = [[60, 12, ''], [42, 12, '']];
  assert.deepEqual(segments(attach()), [[118, 31, 'wide'], [42, 12, 'narrow'], ...between], 'sizes nothing was printed at stay, in order');
  resize(90, 22); resize(90, 22);
  const read = attach(view);
  assert.deepEqual(segments(read), [[118, 31, 'wide'], [42, 12, 'narrow'], ...between, [90, 22, '']], 'the same size again is no mark');
  assert.deepEqual([read.cols, read.rows, read.first], [90, 22, true]);
  assert.deepEqual(read.sizes, attach().sizes, 'a read without a view names the same sizes');
});

test('of more than 32 sizes at one place the lowest, the narrowest and the last stay', t => {
  const { resize, print, attach } = pane(t), at = () => attach().sizes.slice(1).map(({ cols, rows }) => [cols, rows]);
  print('x'); resize(80, 5); resize(20, 30);
  for (let i = 0; i < 30; i++) resize(100 + i, 20);
  assert.equal(at().length, 32);
  resize(90, 22);
  assert.deepEqual(at(), [[80, 5], [20, 30], [90, 22]]);
  print('y'); resize(80, 20);
  assert.deepEqual(segments(attach()).at(-2), [90, 22, 'y']);
});

test('size marks move with a trimmed history, and what was trimmed joins the first', t => {
  const { session, resize, print, attach } = pane(t);
  const a = 'a'.repeat(100), b = 'b'.repeat(100), c = 'c'.repeat(100);
  print(a); resize(80, 20); print(b); print(b); resize(42, 12); print(c);
  const fill = 'x'.repeat(LIMIT - 250);
  print(fill); // Drops the first size's read and the first of the two at 80 by 20.
  assert.deepEqual(segments(attach()), [[80, 20, b], [42, 12, c + fill]]);
  resize(118, 31); print(a);
  assert.deepEqual(segments(attach()), [[42, 12, c + fill], [118, 31, a]], 'a mark set after trimming stays in place');
  print('y'.repeat(LIMIT));
  assert.deepEqual(attach().sizes, [{ at: 0, cols: 118, rows: 31 }]);
  // Marks whose text is long gone are not kept.
  for (let i = 0; i < 20; i++) { resize(80 + i, 20); print('z'.repeat(LIMIT)); }
  assert.ok(session.sizes.length <= 2, session.sizes.length + ' marks kept');
});
