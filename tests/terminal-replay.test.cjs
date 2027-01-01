const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Terminal } = require('@xterm/xterm');
const jsx = require('react/jsx-runtime');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { registerTerminalIpc, detachTerminalViews } = require('../electron/features/terminal/ipc.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { registerWindowLifecycle } = require('../electron/app/window-events.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { acceptShellEvent, CsiQueries, InputGate } = require('../electron/terminal-input.cjs');
const { RemoteConnection } = require('../electron/remote-connection.cjs');

// The grapheme add-on reads the head of its table at the start of the memory behind a Buffer. In Node's shared pool other bytes can stand there;
// without the pool each Buffer has its own memory. The app's page has no Buffer, so this concerns tests only.
Buffer.poolSize = 0;

function shell(remote, written, outputs) {
  const noop = () => {}, sessions = new Map(), project = { id: 'pane', path: 'project', kind: remote ? 'ssh' : 'local' };
  let output, now = 0;
  const resizes = [], log = [], exits = [];
  class Pty {
    onData(fn) { output = fn; }
    onExit(fn) { exits.push(fn); }
    write(data) { written.push(data); }
    resize(...size) { resizes.push(size); }
  }
  createTerminalLifecycle({
    sessions, findProject: () => project, randomUUID: () => 'session', restorePlans: new Map(), startupErrors: new Map(),
    store: { settings: {}, setRestore: noop, findTerminal: () => ({ record: { ownerShell: true } }) },
    fs: { statSync: () => ({ isDirectory: () => true }), readdirSync: () => [] }, path, runtimeDir: 'runtime', integrationDir: 'integration',
    process: { platform: 'win32', env: {} }, withoutAppImage: () => ({}), createTerminalEnvironment: () => ({}), writeBootstrap: noop,
    pty: { spawn: () => new Pty() }, RemoteConnection: typeof remote === 'function' ? remote : Pty, prepareAskpass: noop, InputGate, captureBranch: noop, remoteBranch: noop, broadcast: noop,
    diagnosticLog: { record: entry => log.push(entry) }, t: text => text,
    send: (_, packet) => outputs.forEach(listener => listener(packet)),
  }).startTerminal(project.id);
  const session = sessions.get(project.id);
  session.gate.now = () => now;
  const print = (data, flush = true) => { output(data); if (flush) session.flush(); };
  return { sessions, session, print, resizes, log, exit: () => exits.forEach(fn => fn({ exitCode: 0 })), advance: time => { now += time; } };
}

// What a test holds up by hand, each as the call that lets it go on. The pane's cleanup lets go of all that is left.
const heldUp = new Set();

// Keep xterm's real parser, input events and answers. Only drawing needs a window.
function pane(t, remote = false) {
  const noop = () => {}, observer = class { observe() {} disconnect() {} };
  // room: the size that fits every pane, none while they are hidden; undefined leaves xterm's size alone. A terminal's own room goes first.
  const room = { size: undefined }, hosts = [];
  const written = [], handlers = {}, outputs = new Set(), pastes = new Set(), sizes = new Set(), views = new Map();
  const page = new EventTarget(), host = Object.assign(new EventEmitter(), { webContents: new EventEmitter(), isDestroyed: () => false });
  const { sessions, session, print, resizes, log, exit, advance } = shell(remote, written, outputs);
  registerWindowLifecycle({ window: host, getSettings: () => ({}), isQuitting: () => true, onRendererReset: contents => detachTerminalViews(sessions, contents) });
  let terminal, held = null;
  // hold() keeps pastes on their way to the page until the returned function delivers them.
  const hold = () => { held = []; return () => { const late = held; held = null; for (const deliver of late) deliver(); }; };
  const send = (seq, data) => outputs.forEach(listener => listener({ id: 'pane', sessionId: session.sessionId, seq, data, replyView: session.replyView }));
  const register = (name, handler) => { handlers[name] = handler; };
  registerTerminalIpc({ handle: register, listen: register, findProject: noop, getSession: () => session, getPage: () => host.webContents,
    send: (channel, packet) => {
      if (channel === 'terminal:size') return sizes.forEach(listener => listener(packet));
      const deliver = () => pastes.forEach(listener => listener(packet));
      if (held) held.push(deliver); else deliver();
    } });
  // Before stubGlobals, whose own cleanup takes the page away: a closed view still tells main how its clipboard read ended.
  t.after(async () => {
    t.mock.timers.reset();
    for (const view of views.values()) view.dispose();
    for (const letGo of heldUp) letGo();
    heldUp.clear();
    // xterm parses in a task of its own, which comes once every promise settled above has been followed to its end.
    const last = new Terminal(); await parsed(last); last.dispose();
    clearTimeout(session.flushTimer); session.gate.dispose();
  });
  stubGlobals(t, {
    document: { documentElement: { dataset: {} } }, MutationObserver: observer,
    ResizeObserver: class extends observer { constructor(changed) { super(); hosts.push(changed); } },
    requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
    // The pane settles at once after a size change.
    window: Object.assign(page, { setTimeout: run => { run(); }, agentrix: {
      onTerminalData: listener => { outputs.add(listener); return () => outputs.delete(listener); },
      onTerminalSize: listener => { sizes.add(listener); return () => sizes.delete(listener); },
      onTerminalPaste: listener => { pastes.add(listener); return () => pastes.delete(listener); }, pasteTerminal: handlers['terminal:paste'],
      attachTerminal: async (...args) => ({ ok: true, value: handlers['terminal:attach'](...args) }),
      terminalSnapshotParsed: handlers['terminal:parsed'], detachTerminal: handlers['terminal:detach'],
      terminalPacketParsed: handlers['terminal:packet-parsed'],
      writeTerminal: handlers['terminal:write'], terminalFocus: noop,
      holdTerminal: async (...args) => handlers['terminal:hold'](...args),
      syncTerminal: async (...args) => handlers['terminal:sync'](...args), resizeTerminal: async (...args) => handlers['terminal:resize'](...args),
      readClipboard: async () => ({ ok: true, value: 'echo 1\necho 2' }), clipboardImage: async () => ({ ok: true, value: '/tmp/picture.png' }),
    } }),
  });
  const side = () => (room.size === null ? 0 : 400);
  const element = () => ({ closest: () => null, setAttribute: noop, removeAttribute: noop, get clientWidth() { return side(); }, get clientHeight() { return side(); } });
  // changed: the panes that hear of it, all of them unless named. The others read it when they next fit.
  const fitTo = (size, changed = hosts) => { room.size = size; for (const run of changed) run(); };
  const make = () => hookHarness('src/features/terminal/TerminalPane.tsx', {
    'react/jsx-runtime': { ...jsx, jsx: (type, props) => { if (props.className === 'terminal-host') props.ref.current = element(); return jsx.jsx(type, props); } },
    '@xterm/xterm': { Terminal: class extends Terminal {
      open() {
        terminal = this;
        // xterm answers a colour question from the theme service that its real open() makes of these options.
        this._core._themeService = { colors: { background: { rgba: parseInt(this.options.theme.background.slice(1), 16) } } };
        // Run capture then xterm's focus report in the same dispatch, as in the browser.
        const capture = {};
        this.area = {
          addEventListener(name, fn, early) { if (early) capture[name] = fn; },
          removeEventListener(name, fn) { if (capture[name] === fn) delete capture[name]; },
          dispatchEvent: event => {
            Object.defineProperty(event, 'currentTarget', { value: this.textarea, writable: true });
            capture[event.type]?.(event);
            this.input(event.type === 'focus' ? '\x1b[I' : '\x1b[O', false);
            event.currentTarget = null;
          },
        };
        this._core.textarea = this.area;
      }
      get textarea() { return this.area; }
    } },
    './terminal-fit': { fitTerminal: term => { const size = term.room ?? room.size; if (size) term.resize(...size); } },
    './terminal-links': { createTerminalLinkProvider: noop }, './terminal-styling': require('../src/features/terminal/terminal-styling.ts'),
    './terminal-theme': require('../src/features/terminal/terminal-theme.ts'), './terminal-font': { terminalFontFamily: () => 'monospace' },
    './terminal-renderer': { gpuRenderer: () => ({ set: noop, dispose: noop }), setTerminalWeight: noop, terminalRenderer: () => 'dom', useTerminalRenderer: () => 'dom' },
    './i18n': { t: text => text }, './platform': { isWindows: true },
  });
  const mount = (sessionId = session.sessionId, onError = assert.fail) => {
    const view = make();
    view.render('TerminalPane', { id: 'pane', sessionId, remote: !!remote, fontSize: 14, onError });
    views.set(terminal, view);
    return terminal;
  };
  const close = (term = terminal) => { views.get(term).dispose(); views.delete(term); };
  return { mount, close, written, sessions, session, send, print, advance, host, hold, fitTo, resizes, log, exit };
}

async function parsed(terminal) {
  await Promise.resolve();
  await new Promise(resolve => terminal.write('', resolve));
}

// Main's answer to a new size has reached the view.
const answered = async () => { for (let i = 0; i < 10; i++) await null; };

const device = '\x1b[c', attributes = '\x1b[?1;2c';
const status = '\x1b[5n', cursor = '\x1b[6n';
const on = '\x1b[?2004h', off = '\x1b[?2004l', guarded = text => '\x1b[200~' + text + '\x1b[201~';

const press = (term, code = 'KeyV') => term._core._customKeyEventHandler({ type: 'keydown', code, ctrlKey: code === 'KeyV', shiftKey: code === 'Insert', preventDefault() {} });
// The clipboard is read when the returned function gives its text, or the failure.
function clipboard() {
  const read = Promise.withResolvers();
  window.agentrix.readClipboard = () => read.promise;
  const answer = result => read.resolve(typeof result === 'string' ? { ok: true, value: result } : result);
  heldUp.add(() => answer(''));
  return answer;
}

// Main's answers to the pastes made from here on. The view that pasted hears each before the test does.
function pasteAnswers() {
  const { holdTerminal } = window.agentrix, answers = [];
  window.agentrix.holdTerminal = (...args) => { answers.push(holdTerminal(...args)); return answers.at(-1); };
  return answers;
}

// Output holding this stops xterm there: reached resolves once it has, and release lets it go on.
const stop = '\x1b[z';
function stall(term) {
  const reached = Promise.withResolvers(), resume = Promise.withResolvers();
  term.parser.registerCsiHandler({ final: 'z' }, () => { reached.resolve(); return resume.promise; });
  const release = () => resume.resolve(true);
  heldUp.add(release);
  return { reached: reached.promise, release };
}

// Timers of this length wait until the returned function is called: it runs the oldest of them, or all. The rest run as ever.
function timeLimit(t, length = 2000) {
  const set = setTimeout, clear = clearTimeout, waiting = new Map();
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...args) => {
    if (ms !== length) return set(run, ms, ...args);
    const timer = { unref() {} };
    waiting.set(timer, run);
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => { if (!waiting.delete(timer)) clear(timer); });
  return (count = waiting.size) => { for (const [timer, run] of [...waiting].slice(0, count)) { waiting.delete(timer); run(); } };
}

test('a clipboard read and a parser still held up as a test ends are over before its page goes', async t => {
  const receipts = []; let parsedOn;
  await t.test('a test that lets go of neither', async t => {
    const { mount, close, print } = pane(t), term = mount(); await parsed(term);
    const { reached } = stall(term); print(stop); await reached;
    parsedOn = parsed(term);
    window.agentrix.terminalSnapshotParsed = (_, receipt) => receipts.push(receipt.empty);
    clipboard(); press(term); close(term);
  });
  assert.deepEqual(receipts, [true]);
  await parsedOn;
});

for (const [name, chunks] of [
  ['standard', [cursor + status + device + '\x1b[4$p']],
  ['empty parameters', ['\x1b[6;n\x1b[;6n\x1b[5;;n\x1b[;7c\x1b[>;;c']],
  ['extra parameters', ['\x1b[6;9;5n\x1b[5;6n\x1b[0;3c\x1b[1;0c\x1b[?1;1004;1004h']],
  ['leading zeros', ['\x1b[0006n\x1b[005n\x1b[00c\x1b[>000c']],
  ['private prefixes', ['\x1b[?06;n\x1b[?5n\x1b[>6n\x1b[=6n\x1b[>c\x1b[=c\x1b[?c\x1b[?6$p']],
  ['8-bit CSI', ['\x9b6n\x9b?6n\x9b5n\x9b>0c\x9b6$p']],
  ['split across packets', ['\x1b', '[?', '006;', '3n\x9b', '5;', 'n\x1b[>', 'c\x1b[?1$', 'p']],
  ['controls and subparameters', ['\x1b[6\0n\x1b[6:8n\x1b[6\x18n\x1b[6\x1an\x1b[6\x7fn']],
  ['invalid or unsupported', ['\x1b[6$n\x1b[6 n\x1b[??6n\x1b[6?n\x1b[6$;n\x1b[6$$p\x1b[18t']],
  ['parameter limit', ['\x1b[?' + '1004;'.repeat(32) + '1004h\x1b[6' + ';'.repeat(32) + 'n']],
  ['a byte order mark inside a query', ['\x1b[6', '\uFEFF', 'n>\x1b\uFEFF[6\uFEFFn\x1b[\uFEFF5n']],
]) test('main recognizes exactly the CSI replies xterm sends for ' + name, async t => {
  const term = new Terminal(), queries = new CsiQueries(), replies = [], recognized = [];
  t.after(() => term.dispose());
  const kinds = { R: 'cursor', n: 'status', c: 'attributes', y: 'mode', O: 'focus' };
  term.onData(data => replies.push(kinds[data.at(-1)]));
  for (const chunk of chunks) {
    queries.write(chunk, kind => recognized.push(kind));
    await new Promise(resolve => term.write(chunk, resolve));
    assert.deepEqual(recognized, replies);
  }
});

for (const remote of [false, true]) for (const event of ['render-process-gone', 'did-navigate', 'destroyed', 'closed']) {
  test((remote ? 'SSH' : 'local') + ' releases all views of a lost page on ' + event + ' without replaying startup', async t => {
    t.mock.method(console, 'error', () => {});
    const { mount, print, host, session, written } = pane(t, remote);
    const a = mount(), other = mount();
    await Promise.all([parsed(a), parsed(other)]);
    print(cursor); other.input('k', true);
    if (event === 'closed') host.emit(event);
    else host.webContents.emit(event, null, { reason: 'crashed' });
    assert.deepEqual([session.views.size, session.gate.open, written], [0, 0, ['k']]);
    if (event === 'render-process-gone') host.webContents.emit('did-navigate');
    if (event === 'closed' || event === 'destroyed') host.webContents = new EventEmitter();
    print(device);
    const b = mount(); await parsed(b);
    print(device); await parsed(b);
    assert.deepEqual([session.views.size, written], [1, ['k', attributes]]);
  });
}

test('repeated focus requests stay silent in history and only the responder reports live focus', async t => {
  const { mount, close, print, written } = pane(t);
  const focus = '\x1b[?1004;1004h';
  await parsed(mount()); close(); print(focus);
  const a = mount(), b = mount();
  await Promise.all([parsed(a), parsed(b)]);
  assert.deepEqual(written, []);
  print(focus); await Promise.all([parsed(a), parsed(b)]);
  assert.deepEqual(written, ['\x1b[O', '\x1b[O']);
});

for (const late of [false, true]) test('mixed cursor queries share one packet deadline and release keys after parsing, late=' + late, async t => {
  const { mount, print, written, session, advance } = pane(t);
  const term = mount(); await parsed(term);
  print('\x1b[06n>' + cursor + status);
  term.input('x', true);
  if (late) advance(600);
  await parsed(term);
  assert.deepEqual(written, late ? ['x', '\x1b[0n'] : ['\x1b[1;1R', '\x1b[1;2R', '\x1b[0n', 'x']);
  assert.equal(session.gate.open, 0);
});

function fillHistory(print, keep = 0) {
  for (let i = 0; i < 15; i++) print('\0'.repeat(65536));
  print('\0'.repeat(65536 - keep));
}

test('a clipped packet stays history when the first view closed after its first answer', async t => {
  const { mount, close, print, written } = pane(t);
  const first = mount(); await parsed(first);
  const closed = Promise.withResolvers();
  first.onData(() => { close(); closed.resolve(); });
  print(device, false); print(status); await closed.promise;
  fillHistory(print, status.length);
  await parsed(mount());
  assert.deepEqual(written, [attributes]);
});

test('only the view parsing the whole packet answers when a second view sees its clipped tail', async t => {
  const { mount, print, written } = pane(t);
  const first = mount(); await parsed(first);
  const resume = Promise.withResolvers();
  first.parser.registerCsiHandler({ final: 'z' }, () => resume.promise);
  print('\x1b[z' + device, false); print(status);
  fillHistory(print, status.length);
  await parsed(mount());
  resume.resolve(true); await parsed(first);
  assert.deepEqual(written, [attributes, '\x1b[0n']);
});

test('a cursor question lost before the first attach cannot take the new answer', async t => {
  const { mount, print, written, advance } = pane(t);
  print(cursor); advance(600); fillHistory(print); print(cursor);
  const term = mount(); await parsed(term); term.input('x', true);
  assert.deepEqual(written, ['\x1b[1;1R', 'x']);
});

test('a lost cursor question cannot hold keys on reconnect even without another cursor reply', async t => {
  const { mount, close, print, written, advance } = pane(t);
  await parsed(mount()); close();
  print(cursor); advance(600); fillHistory(print); print(status);
  const term = mount(); await parsed(term); term.input('x', true);
  assert.deepEqual(written, ['x']);
});

test('clipping an offline cursor query cannot hold even the key typed at that exact output', async t => {
  const { mount, close, print, written, session } = pane(t);
  await parsed(mount()); close();
  print(cursor);
  window.agentrix.writeTerminal('pane', 'x');
  fillHistory(print);
  assert.deepEqual(written, ['x']);
  const term = mount(); await parsed(term); term.input('y', true);
  assert.deepEqual(written, ['x', 'y']);
  assert.equal(session.gate.open, 0);
});

for (const away of [600, 31000]) test('a split cursor query stays history after ' + away + ' ms and the next live one still works', async t => {
  const { mount, close, print, written, advance } = pane(t);
  await parsed(mount()); close();
  print('\x1b[6'); print('n'); advance(away);
  if (away > 30000) print(cursor);
  const term = mount(); await parsed(term); term.input('x', true);
  assert.deepEqual(written, ['x']);
  print('\x1b'); print('['); print('6n'); term.input('y', true); await parsed(term);
  assert.deepEqual(written, ['x', '\x1b[1;1R', 'y']);
});

test('a second view cannot answer a query after a split sequence before it is clipped', async t => {
  const { mount, print, written } = pane(t);
  const first = mount(); await parsed(first);
  const resume = Promise.withResolvers();
  first.parser.registerCsiHandler({ final: 'z' }, () => resume.promise);
  print('\x1b[z\x1b['); print('c' + status);
  fillHistory(print, 1 + status.length);
  await parsed(mount());
  resume.resolve(true); await parsed(first);
  assert.deepEqual(written, [attributes, '\x1b[0n']);
});

test('alternate cursor queries get live replies but no replies on reconnect', async t => {
  const { mount, close, print, written, session } = pane(t);
  const first = mount(); await parsed(first);
  const variants = '\x1b[06n\x9b6n\x1b[6\0n';
  print(variants); await parsed(first); close();
  print(variants); await parsed(mount());
  assert.deepEqual(written, Array(3).fill('\x1b[1;1R'));
  assert.equal(session.gate.open, 0);
});

test('a split cursor query with extra parameters holds keys and drops only its late position', async t => {
  const { mount, print, written, session, advance } = pane(t);
  const term = mount(); await parsed(term);
  print('\x9b?006;'); print('9;n' + status); term.input('x', true);
  assert.deepEqual([session.gate.open, written], [1, []]);
  advance(600); await parsed(term);
  assert.deepEqual(written, ['x', '\x1b[0n']);
});

for (const remote of [false, true]) test((remote ? 'SSH' : 'local') + ' reload answers live queries once and never types replay replies into the shell', async t => {
  const { mount, close, written, session, send, print } = pane(t, remote);
  const queries = '\x1b[c\x1b[6n\x1b]11;?\x07\x1b[?1004h\x1b[?1004$p';
  const replies = column => ['\x1b[?1;2c', '\x1b[1;' + column + 'R', '\x1b]11;rgb:0000/0000/0000\x1b\\', '\x1b[O', '\x1b[?1004;1$y'];
  print('PS' + queries + '\x1b[');
  await parsed(mount());
  assert.deepEqual(written.splice(0), replies(3), 'queries printed before the first view opened still need an answer');
  close();
  // The attach flush belongs to history. A later packet completes a query begun in that history.
  print('5n>\x1b[', false);
  const terminal = mount();
  print('c');
  await Promise.resolve();
  terminal.input('pwd\r', true);
  send(session.seq, 'c');
  print(queries);
  await parsed(terminal);
  assert.deepEqual(written, ['pwd\r', '\x1b[?1;2c', ...replies(4)]);
  assert.equal(terminal.buffer.active.getLine(0).translateToString(true), 'PS>');
});

test('an SSH view discarded before parsing forfeits its startup replies for the rest of the session', async t => {
  const { mount, close, print, written } = pane(t, true);
  print(device);
  mount(); close();
  mount(); await Promise.resolve(); close();
  await parsed(mount('old'));
  await parsed(mount()); close();
  await parsed(mount());
  assert.deepEqual(written, []);
});

test('a cursor question asked without a view retires before the next answer and key', async t => {
  const { mount, close, print, written, advance, session } = pane(t);
  print(device); await parsed(mount()); close();
  print('\x1b[6n'); advance(600);
  assert.equal(session.gate.open, 0);
  const term = mount(); await parsed(term);
  print('>\x1b[6n'); await parsed(term); term.input('x', true);
  assert.deepEqual(written, [attributes, '\x1b[1;2R', 'x']);
  assert.equal(session.gate.open, 0);
});

test('the first snapshot holds keys and paste behind its remaining cursor queries only after attach', async t => {
  const { mount, print, advance, written } = pane(t);
  print(cursor); window.agentrix.writeTerminal('pane', 'early');
  advance(250); print('>' + cursor);
  const term = mount(), block = '\x1b[200~text\x1b[201~';
  advance(101); term.input('中', true); term.input(block, true);
  assert.deepEqual(written, ['early']);
  await parsed(term);
  assert.deepEqual(written, ['early', '\x1b[1;2R', '中', block]);
});

test('Ctrl+F3 and pasted protocol text stay in typing order behind a buffered cursor query', async t => {
  const { mount, print, session, written } = pane(t), term = mount();
  await parsed(term); print(cursor, false);
  const keys = ['中', '\x1b[1;5R', '\x1b[?1004;1$y'];
  for (const key of keys) term.input(key, true);
  window.agentrix.writeTerminal('pane', attributes);
  session.flush(); await parsed(term);
  assert.deepEqual(written, ['\x1b[1;1R', ...keys, attributes]);
});

test('a full-size paste reaches the shell with both xterm markers while larger inputs are refused', async t => {
  const { mount, print, session, written } = pane(t), term = mount();
  print('\x1b[?2004h'); await parsed(term); session.status = 'shell';
  const text = 'x'.repeat(1024 * 1024), paste = value => window.agentrix.pasteTerminal('pane', value, session.sessionId);
  paste(text); term.input(text + 'x', true); term.paste(text + 'x');
  assert.throws(() => paste(text + 'x'), /文字太长，终端一次最多能接收 1048576 个字符/);
  assert.ok(written.length === 1 && written[0] === '\x1b[200~' + text + '\x1b[201~');
});

test('two views paste once through the responder, then once through its successor', async t => {
  const { mount, close, print, session, written } = pane(t), first = mount(), second = mount();
  print('\x1b[?2004h'); await Promise.all([parsed(first), parsed(second)]); session.status = 'shell';
  const text = 'x'.repeat(1024 * 1024), secondPaste = t.mock.method(second, 'paste');
  window.agentrix.pasteTerminal('pane', text, session.sessionId);
  assert.ok(written.length === 1 && written[0] === '\x1b[200~' + text + '\x1b[201~' && !secondPaste.mock.callCount());
  close(first);
  window.agentrix.pasteTerminal('pane', 'next', session.sessionId);
  assert.deepEqual(written.slice(1), ['\x1b[200~next\x1b[201~']);
});

test('a paste on its way to a view that closes is written once by its successor', async t => {
  const { mount, close, hold, session, written } = pane(t), first = mount(), second = mount();
  await Promise.all([parsed(first), parsed(second)]); session.status = 'shell';
  const release = hold(), request = window.agentrix.pasteTerminal('pane', 'spoken', session.sessionId);
  close(first); release();
  await request;
  assert.deepEqual(written, ['spoken']);
});

test('a paste sent to the only view is written once when a second view joins before it arrives', async t => {
  const { mount, hold, session, written } = pane(t), first = mount();
  await parsed(first); session.status = 'shell';
  const release = hold(), request = window.agentrix.pasteTerminal('pane', 'spoken', session.sessionId);
  await parsed(mount()); release();
  await request;
  assert.deepEqual(written, ['spoken']);
});

test('a paste whose last view closes, or that no view can take, fails instead of reporting success', async t => {
  const { mount, close, hold, session, written } = pane(t), term = mount();
  await parsed(term); session.status = 'shell';
  const paste = async () => window.agentrix.pasteTerminal('pane', 'spoken', session.sessionId);
  const release = hold(), request = assert.rejects(paste(), /终端已变化/);
  close(term); release();
  await request;
  await assert.rejects(paste(), /终端已变化/);
  assert.deepEqual([written, session.pastes.size], [[], 0]);
});

test('a paste reaching a view before its history is drawn waits for the paste mode in that history', async t => {
  const { mount, print, session, written } = pane(t);
  print('\x1b[?2004h'); session.status = 'shell';
  const term = mount(), request = window.agentrix.pasteTerminal('pane', 'two\nlines', session.sessionId);
  assert.deepEqual(written, []);
  await parsed(term); await request;
  assert.deepEqual(written, ['\x1b[200~two\rlines\x1b[201~']);
});

test('history is drawn at the size the PTY has, so the prompt and the cursor stay where the PTY put them', async t => {
  const { mount, print, session } = pane(t);
  assert.deepEqual(session.size, { cols: 90, rows: 22 });
  // One full row at 90 columns, two at xterm's default 80.
  print('x'.repeat(90) + '\x1b[2;1HPS> ');
  const term = mount(); await parsed(term);
  print('\x1b[2;5Hdir'); await parsed(term);
  const { active } = term.buffer, row = index => active.getLine(index).translateToString(true);
  assert.deepEqual([term.cols, term.rows, row(0), row(1), row(2), active.cursorX, active.cursorY], [90, 22, 'x'.repeat(90), 'PS> dir', '', 7, 1]);
});

const rowsOf = term => Array.from({ length: term.buffer.active.length }, (_, row) => term.buffer.active.getLine(row).translateToString(true));

test('a packet that comes while the history is drawn keeps the PTY’s size, and the pane is fitted after it', async t => {
  const { mount, print, written, fitTo, resizes } = pane(t), prompt = 'PS C:\\' + 'a'.repeat(52) + '> ';
  fitTo([42, 12]); print(prompt);
  const term = mount(); await Promise.resolve();
  print('\x1b[1;61Hecho hi' + cursor); await parsed(term);
  assert.deepEqual(written, ['\x1b[1;68R']);
  assert.equal(rowsOf(term).join(''), prompt + 'echo hi');
  assert.deepEqual([[term.cols, term.rows], resizes], [[42, 12], [[42, 12]]]);
});

for (const phase of ['main reads the history', 'the history is drawn', 'output is live']) test('each paste sees only the output that came before it, while ' + phase, async t => {
  const { mount, print, session, written } = pane(t);
  session.status = 'shell'; print('PS> ');
  const paste = text => window.agentrix.pasteTerminal('pane', text, session.sessionId), term = mount();
  if (phase === 'the history is drawn') await Promise.resolve();
  if (phase === 'output is live') await parsed(term);
  print(on); const first = paste('echo 1\necho 2');
  print(off); const second = paste('echo 3');
  await parsed(term); await Promise.all([first, second]);
  assert.deepEqual(written, [guarded('echo 1\recho 2'), 'echo 3']);
});

for (const [name, code, image] of [['Ctrl+V', 'KeyV'], ['Shift+Insert', 'Insert'], ['Ctrl+V with a picture over SSH', 'KeyV', true]]) {
  test(name + ' pastes behind the output already here, as dictation does', async t => {
    const { mount, print, written } = pane(t, image), text = image ? '/tmp/picture.png ' : 'echo 1\recho 2';
    if (image) window.agentrix.readClipboard = async () => ({ ok: true, value: '' });
    print('PS> ' + on);
    const term = mount(); await Promise.resolve();
    press(term, code); await parsed(term); await parsed(term);
    print(' '); await parsed(term); // xterm parses the first write after a paste at once.
    print(off); press(term, code); await parsed(term); await parsed(term);
    assert.deepEqual(written, [guarded(text), text]);
  });
}

test('what is typed after a paste or dictation follows it, and a cursor question before it is still answered first', async t => {
  const { mount, print, session, written } = pane(t), term = mount();
  await parsed(term); session.status = 'shell';
  window.agentrix.readClipboard = async () => ({ ok: true, value: 'echo 1' });
  print('>' + cursor); press(term); await Promise.resolve(); term.input('\r', true);
  await parsed(term); await parsed(term);
  assert.deepEqual(written.splice(0), ['\x1b[1;2R', 'echo 1', '\r']);
  print('>' + cursor); const request = window.agentrix.pasteTerminal('pane', 'echo 2', session.sessionId); term.input('\r', true);
  await parsed(term); await request;
  assert.deepEqual(written, ['\x1b[1;3R', 'echo 2', '\r']);
});

test('a paste counts from its key on: keys and dictation made while the clipboard is read wait for it, or for its failure', async t => {
  const { mount, session, written } = pane(t), errors = [], term = mount(undefined, message => errors.push(message));
  await parsed(term); session.status = 'shell';
  for (const [result, text] of [['echo hi', ['echo hi']], ['', []], [{ ok: false, error: 'busy' }, []]]) {
    const read = clipboard();
    term.input('a', true); press(term); term.input('b', true);
    const request = window.agentrix.pasteTerminal('pane', 'spoken', session.sessionId); term.input('\r', true);
    await parsed(term);
    assert.deepEqual(written, ['a']);
    read(result); await request; await parsed(term);
    assert.deepEqual(written.splice(0), ['a', ...text, 'b', 'spoken', '\r']);
  }
  assert.deepEqual(errors, ['busy']);
});

for (const text of ['late', '']) test('closing an SSH view while the clipboard is read ends its paste without sending a picture, text=' + !!text, async t => {
  const { mount, close, written } = pane(t, true), term = mount(), read = clipboard(), errors = [], answers = pasteAnswers();
  const image = t.mock.method(window.agentrix, 'clipboardImage'), sync = t.mock.method(window.agentrix, 'syncTerminal');
  await parsed(term); press(term); term.input('k', true); close(term); await answers[0];
  read(text); await answered(); await parsed(mount(undefined, message => errors.push(message)));
  assert.deepEqual(errors, text ? [notReady] : []);
  assert.deepEqual([image.mock.callCount(), sync.mock.callCount(), written], [0, 0, ['k']]);
});

const busy = '剪贴板暂时不可用，请重试。', notReady = '终端已变化或尚未就绪，请复制文字后手动粘贴。';
const tooLong = '粘贴的文字太长，SSH 一次最多能发送 1 MB，请分段手动粘贴。';
const tooLongHere = '粘贴的文字太长，终端一次最多能接收 1048576 个字符，请分段手动粘贴。';

test('a failed paste answers its own view even without any push, and a repeated warning is silent', async t => {
  const { mount, close, hold, session } = pane(t), errors = [];
  const listen = t.mock.method(window.agentrix, 'onTerminalPaste'), request = t.mock.method(window.agentrix, 'holdTerminal');
  const term = mount(undefined, message => errors.push(message));
  await parsed(term);
  const release = hold(), [receive] = listen.mock.calls[0].arguments;
  session.terminal.write = () => false;
  press(term); await request.mock.calls[0].result;
  assert.deepEqual(errors, [notReady]);
  release();
  const [id, view, pasteId] = request.mock.calls[0].arguments;
  receive({ id, sessionId: view.sessionId, replyView: view.viewId, pasteId, text: '', error: notReady });
  close(term); await parsed(mount(undefined, message => errors.push(message)));
  assert.deepEqual(errors, [notReady]);
});

test('a reload passes an unreceived paste warning to the new view once and never repeats a successful paste', async t => {
  const { mount, close, host, hold, written } = pane(t), errors = [], answers = pasteAnswers(), first = mount(), other = mount();
  await Promise.all([parsed(first), parsed(other)]);
  clipboard()('ok'); press(first); await answers[0];
  const read = clipboard(); press(first); close(first);
  const release = hold(); read({ ok: false, error: 'busy' }); await answers[1];
  host.webContents.emit('did-navigate'); close(other); release();
  const next = mount(undefined, message => errors.push(message)); await parsed(next);
  close(next); await parsed(mount(undefined, message => errors.push(message)));
  assert.deepEqual([written, errors], [['ok'], [notReady]]);
});

test('a warning left without a view is forgotten when the shell exits', async t => {
  const { mount, close, exit } = pane(t), term = mount(), errors = [], answers = pasteAnswers(), read = clipboard();
  await parsed(term); press(term); close(term); read('late'); await answers[0]; await answered();
  exit(); await parsed(mount(undefined, message => errors.push(message)));
  assert.deepEqual(errors, []);
});

test('a closed reader lost to a reload can no longer finish its read, so its warning goes to the next page', async t => {
  const { mount, close, host, written } = pane(t), term = mount(), errors = [], read = clipboard();
  await parsed(term); press(term); close(term);
  host.webContents.emit('did-navigate');
  const next = mount(undefined, message => errors.push(message)); await parsed(next);
  assert.deepEqual(errors, [notReady]);
  read('late'); await parsed(next);
  assert.deepEqual([written, errors], [[], [notReady]]);
});

test('a clipboard silent for a second gives its paste up: the keys after it go on, and what it says later is not pasted', async t => {
  const pass = timeLimit(t, 1000), { mount, written } = pane(t, true), errors = [], term = mount(undefined, message => errors.push(message));
  const image = t.mock.method(window.agentrix, 'clipboardImage');
  await parsed(term);
  for (const late of ['late', '']) {
    const read = clipboard();
    press(term); term.input('\x03', true); await parsed(term);
    assert.deepEqual([written, errors], [[], []]);
    pass(); await answered();
    assert.deepEqual([written.splice(0), errors.splice(0)], [['\x03'], [busy]]);
    read(late); await parsed(term); await parsed(term);
    assert.deepEqual([written, errors, image.mock.callCount()], [[], [], 0]);
  }
});

test('keys never wait for a picture on its way to the server, and its path is pasted once it is there', async t => {
  const { mount, print, written } = pane(t, true), errors = [], term = mount(undefined, message => errors.push(message));
  await parsed(term); clipboard()('');
  for (const result of [{ ok: true, value: '/tmp/a.png' }, { ok: false, error: 'lost' }, { ok: true, value: null }]) {
    const sent = Promise.withResolvers();
    window.agentrix.clipboardImage = () => sent.promise;
    press(term); term.input('a', true); await parsed(term);
    assert.deepEqual(written.splice(0), ['a']);
    print(on, false); sent.resolve(result); await answered(); term.input('b', true); await parsed(term); await parsed(term);
    assert.deepEqual(written.splice(0), result.value ? [guarded('/tmp/a.png '), 'b'] : ['b']);
  }
  assert.deepEqual(errors, ['lost']);
});

for (const stuck of ['output is still parsed', 'main does not answer']) test('a key waits at most two seconds for the pastes before it, which fail and stay unwritten, while ' + stuck, async t => {
  const pass = timeLimit(t), { mount, print, session, written } = pane(t), errors = [], term = mount(undefined, message => errors.push(message));
  await parsed(term); session.status = 'shell';
  const { reached, release } = stall(term), sync = Promise.withResolvers();
  const requests = [];
  if (stuck === 'main does not answer') window.agentrix.syncTerminal = () => sync.promise;
  else {
    print(stop); await reached;
    requests.push(assert.rejects(window.agentrix.pasteTerminal('pane', 'spoken', session.sessionId), /终端已变化/));
  }
  press(term); await answered(); term.input('\x03', true);
  assert.deepEqual([written, errors], [[], []]);
  pass(); await Promise.all(requests); await answered();
  assert.deepEqual([written, errors], [['\x03'], [notReady]]);
  release(); sync.resolve(true); await parsed(term); await parsed(term); term.input('k', true);
  assert.deepEqual([written, errors], [['\x03', 'k'], [notReady]]);
});

const speak = (session, text) => window.agentrix.pasteTerminal('pane', text, session.sessionId);

test('what is typed in any view follows the text on its way through another', async t => {
  const { mount, print, session, written, fitTo } = pane(t);
  fitTo(null); const hidden = mount(); await parsed(hidden); session.status = 'shell';
  fitTo([90, 22], []); const shown = mount(); await parsed(shown);
  // The hidden view answers for the session, so dictation goes through it.
  print('>'); const request = speak(session, 'echo 1'); shown.input('\r', true);
  await Promise.all([request, parsed(hidden), parsed(shown)]);
  assert.deepEqual(written.splice(0), ['echo 1', '\r']);
  const read = clipboard(); press(shown); hidden.input('\x03', true);
  await parsed(hidden); assert.deepEqual(written, []);
  read('echo 2'); await parsed(shown); await parsed(shown);
  assert.deepEqual(written, ['echo 2', '\x03']);
});

for (const stage of ['dictation', 'a paste it still reads', 'a paste it has read']) {
  test('a view that closes leaves ' + stage + ' to the next view, with the key typed after it behind', async t => {
    const { mount, close, print, session, written } = pane(t), first = mount(); await parsed(first); session.status = 'shell';
    const { reached } = stall(first), read = clipboard(); print(stop + on); await reached;
    const request = stage === 'dictation' ? speak(session, 'echo hi') : press(first);
    if (stage === 'a paste it has read') { read('echo hi'); await answered(); }
    first.input('\r', true);
    const next = mount(); close(first); read('echo hi');
    await request; await parsed(next); await parsed(next);
    assert.deepEqual(written, [guarded('echo hi'), '\r']);
  });
}

for (const [cause, told, end] of [
  ['the shell ends', notReady, ({ exit }) => exit()],
  ['the shell does not take it', notReady, ({ session, read }) => { session.terminal.write = () => false; read('clip'); }],
  ['its text is too long', tooLongHere, ({ read }) => read('x'.repeat(1024 * 1024 + 1))],
  ['the clipboard cannot be read', notReady, ({ read }) => read({ ok: false, error: 'busy' })],
  ['the clipboard has no text', false, ({ read }) => read('')],
  ['the text is written', false, ({ read }) => read('clip')],
  ['no view is left', false, ({ close, read }) => { close(); read({ ok: false, error: 'busy' }); }],
]) test('the next view tells of a failed paste whose own view has left, once, and of nothing else: ' + cause, async t => {
  const f = pane(t), errors = [], read = clipboard(), first = f.mount(), second = f.mount(undefined, message => errors.push(message));
  await Promise.all([parsed(first), parsed(second)]); f.session.status = 'shell';
  press(first); f.close(first); await answered();
  end({ ...f, read }); await parsed(second); await parsed(second);
  assert.deepEqual([errors, f.session.pastes.size], [told ? [told] : [], 0]);
});

test('a warning still on the way when two views leave reaches just the last view, and an acknowledged one stays there', async t => {
  const { mount, close, exit, hold, written } = pane(t), first = mount(), second = mount(), errors = [], later = [];
  const last = mount(undefined, message => errors.push(message)), read = clipboard(), answers = pasteAnswers();
  await Promise.all([parsed(first), parsed(second), parsed(last)]);
  const release = hold();
  press(first); exit(); close(first); await answers[0];
  close(second); release(); read('late');
  const next = mount(undefined, message => later.push(message)); close(last); await parsed(next);
  assert.deepEqual([written, errors, later], [[], [notReady], []]);
});

for (const kind of ['a paste', 'dictation']) test(kind + ' holds the key after it two seconds in all, also when a cursor question comes at the last moment', async t => {
  const { mount, print, session, written, advance } = pane(t), errors = [], term = mount(undefined, message => errors.push(message));
  await parsed(term); session.status = 'shell';
  const { reached, release } = stall(term); print(stop); await reached;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = ms => { advance(ms); t.mock.timers.tick(ms); };
  const request = kind === 'dictation' ? assert.rejects(speak(session, 'spoken'), /终端已变化/) : press(term);
  term.input('k', true); await answered();
  tick(1999); print(cursor, false); release(); await answered(); tick(0);
  assert.deepEqual([written, session.pastes.size], [[], 1], 'its view has written the text, which now waits for the answer');
  tick(1); await request; await answered();
  assert.deepEqual([written, errors], [['k'], kind === 'dictation' ? [] : [notReady]]);
  tick(16); tick(0); await answered(); tick(400);
  assert.deepEqual([written, errors.length], [['k', '\x1b[1;1R'], kind === 'dictation' ? 0 : 1]);
});

test('a shell that ends while the clipboard is read takes no paste, and the owner is told once', async t => {
  const { mount, exit, written } = pane(t), errors = [], term = mount(undefined, message => errors.push(message)); await parsed(term);
  const write = t.mock.method(window.agentrix, 'writeTerminal');
  for (const ended of [false, true]) {
    const read = clipboard(); press(term);
    if (!ended) exit();
    read('abc'); await parsed(term); await parsed(term);
    assert.deepEqual([errors.splice(0), write.mock.callCount(), written], [[notReady], 0, []]);
  }
});

test('a shell that ends just before the pasting view closes in the same turn leaves one warning in the next view', async t => {
  const { mount, exit, close, written } = pane(t), errors = [], first = mount(), next = mount(undefined, message => errors.push(message));
  await Promise.all([parsed(first), parsed(next)]);
  const read = clipboard();
  press(first); exit(); close(first); read('late');
  await parsed(next);
  assert.deepEqual([written, errors], [[], [notReady]]);
});

for (const closed of [true, false]) test('main learns the pasting view left after answering, already closed=' + closed, async t => {
  const { mount, exit, close, written } = pane(t), firstErrors = [], nextErrors = [], answers = pasteAnswers(), read = clipboard();
  const first = mount(undefined, message => firstErrors.push(message)), next = mount(undefined, message => nextErrors.push(message));
  await Promise.all([parsed(first), parsed(next)]);
  const detach = window.agentrix.detachTerminal;
  let leaving;
  window.agentrix.detachTerminal = (...args) => { leaving = args; };
  press(first); exit();
  if (closed) close(first);
  await answers[0];
  if (!closed) close(first);
  detach(...leaving); read('late'); await parsed(next);
  assert.deepEqual([written, firstErrors, nextErrors], [[], closed ? [] : [notReady], closed ? [notReady] : []]);
});

test('a shell that ends fails every text on its way, also those behind one still read, and each is told once', async t => {
  const { mount, exit, session, written } = pane(t), errors = [], term = mount(undefined, message => errors.push(message)), read = clipboard();
  await parsed(term); session.status = 'shell'; press(term);
  clipboard()('second'); press(term);
  const spoken = assert.rejects(speak(session, 'voice'), /终端已变化/); term.input('\r', true); await parsed(term);
  assert.deepEqual([session.pastes.size, errors], [3, []]);
  exit(); await spoken; read('first'); await parsed(term);
  assert.deepEqual([written, errors, session.pastes.size], [[], [notReady, notReady], 0]);
});

test('a text the terminal fails to write is told once, in its pane, with the cause in the log; the key behind it goes on', async t => {
  const { mount, print, session, written, log } = pane(t), errors = [], term = mount(undefined, message => errors.push(message)); await parsed(term);
  const { terminal } = session, write = terminal.write, answers = pasteAnswers();
  terminal.write = data => { if (data === 'text') throw Object.assign(new Error('gone'), { code: 'EPIPE' }); write(data); };
  for (const question of ['', cursor]) {
    const read = clipboard(); print(question, false); press(term); term.input('k', true); read('text'); await parsed(term);
    session.flush(); assert.equal(await answers.at(-1), false);
    assert.deepEqual([written.splice(0).at(-1), errors.splice(0)], ['k', [notReady]]);
    assert.deepEqual(log.splice(0), [{ event: 'terminal_write_failed', terminalId: 'pane', code: 'EPIPE', reason: 'gone' }]);
  }
});

test('a paste main cannot take gives its place up at once', async t => {
  const { mount, session, written } = pane(t), errors = [], term = mount(undefined, message => errors.push(message)); await parsed(term);
  window.agentrix.syncTerminal = async () => false;
  const read = clipboard(), answers = pasteAnswers(); press(term); term.input('k', true); read('text');
  assert.equal(await answers[0], false);
  assert.deepEqual([written, errors, session.pastes.size], [['k'], [notReady], 0]);
});

// A pane over a real connection to a server. link.open: whether the link takes what is sent. paste gives what that sent and told.
async function server(t) {
  const sent = [], link = { attach: () => 1, detach() {}, open: true };
  link.send = ({ op, data }) => { if (op === 'input' && link.open) sent.push(Buffer.from(data, 'base64').toString()); return link.open; };
  const { mount, close, session } = pane(t, class extends RemoteConnection {
    constructor(project, options) { super(project, { ...options, integrationDir: path.resolve(__dirname, '../integration'), auth: { hasPending: () => false } }, () => link); }
  }), errors = [], answers = pasteAnswers(), term = mount(undefined, message => errors.push(message));
  t.after(() => session.terminal.close());
  await parsed(term);
  const paste = async (text = 'clip') => {
    const read = clipboard(); press(term); read(text);
    await answers.at(-1).catch(error => assert.equal(error.message, tooLong));
    return [sent.splice(0), errors.splice(0)];
  };
  const print = data => { session.terminal.receive({ type: 'data', data: Buffer.from(data).toString('base64') }); session.flush(); };
  return { term, print, session, sent, link, paste, mount, close, errors, answers };
}

for (const text of ['中'.repeat(349525) + 'xx', 'x'.repeat(1024 * 1024 + 1)]) {
  test('the next SSH view tells why a paste read during takeover was too long, length=' + text.length, async t => {
    const { term, mount, close, session, sent, errors, answers } = await server(t), nextErrors = [], read = clipboard();
    session.terminal.receive({ type: 'ready', info: { root: '/srv' } }); session.status = 'shell';
    const next = mount(undefined, message => nextErrors.push(message)); await parsed(next);
    press(term); close(term); read(text);
    await assert.rejects(answers[0], { message: tooLong }); await parsed(next);
    assert.deepEqual([sent, errors, nextErrors], [[], [], [tooLong]]);
  });
}

test('text for a server fails while its connection is not ready or does not take it, and is told once', async t => {
  const { session, sent, link, paste } = await server(t);
  assert.deepEqual(await paste(), [[], [notReady]], 'connecting');
  session.terminal.receive({ type: 'ready', info: { root: '/srv' } }); session.status = 'shell';
  assert.deepEqual(await paste(), [['clip'], []]);
  await speak(session, 'voice'); assert.deepEqual(sent.splice(0), ['voice']);
  link.open = false;
  assert.deepEqual(await paste(), [[], [notReady]], 'the link refuses it');
  await assert.rejects(async () => speak(session, 'voice'), /终端已变化/);
});

test('a text of more bytes than the server writes in one go, its marks included, is not sent and is told once; the next one goes on', async t => {
  const { term, print, session, sent, paste } = await server(t), most = 1024 * 1024;
  const bytes = length => '中'.repeat(length / 3) + 'x'.repeat(length % 3);
  session.terminal.receive({ type: 'ready', info: { root: '/srv' } }); session.status = 'shell';
  for (const [mode, marks] of [[off, 0], [on, guarded('').length]]) {
    print(mode); await parsed(term);
    const full = bytes(most - marks), over = bytes(most - marks + 1), size = ([texts, errors]) => [texts.map(text => Buffer.byteLength(text)), errors];
    assert.deepEqual(size(await paste(full)), [[most], []]);
    assert.deepEqual(size(await paste(over)), [[], [tooLong]]);
    await assert.rejects(async () => speak(session, over), { message: tooLong });
    await speak(session, full); term.input('k', true);
    assert.deepEqual(size([sent.splice(0), []]), [[most, 1], []]);
  }
  assert.deepEqual(await paste('x'.repeat(most + 1)), [[], [tooLong]]);
});

test('a text out of time is not handed to the next view', async t => {
  const pass = timeLimit(t), { mount, close, print, session, written } = pane(t), first = mount(), second = mount();
  await Promise.all([parsed(first), parsed(second)]); session.status = 'shell';
  const { reached, release } = stall(first); print(stop); await reached;
  const request = assert.rejects(window.agentrix.pasteTerminal('pane', 'spoken', session.sessionId), /终端已变化/);
  first.input('k', true); pass(); close(first); release(); await request; await parsed(second);
  assert.deepEqual(written, ['k']);
});

test('a paste takes the paste mode main has received but not sent yet', async t => {
  const { mount, print, written } = pane(t), term = mount();
  await parsed(term);
  for (const [mode, text] of [[on, guarded('echo 1\recho 2')], [off, 'echo 1\recho 2']]) {
    print(mode, false); press(term); await answered(); await parsed(term);
    assert.deepEqual(written.splice(0), [text]);
  }
});

test('a hidden pane draws its history at the PTY’s size without telling main, and shown it still has all it had parsed', async t => {
  const { mount, print, session, written, fitTo, resizes } = pane(t);
  session.status = 'shell'; fitTo(null); print('x'.repeat(87) + cursor + on);
  const term = mount(); await parsed(term);
  assert.deepEqual([[term.cols, term.rows], resizes, written.splice(0)], [[90, 22], [], ['\x1b[1;88R']]);
  // Main has lost the text and the paste mode by now, and the packet before the pane shows ends inside a sequence.
  fillHistory(print); print('\x1b['); await parsed(term);
  fitTo([118, 31]); print('6n'); await parsed(term);
  await window.agentrix.pasteTerminal('pane', 'a\nb', session.sessionId);
  assert.deepEqual([rowsOf(term)[0], written], ['x'.repeat(87), ['\x1b[1;88R', guarded('a\rb')]]);
  assert.deepEqual([[term.cols, term.rows], resizes], [[118, 31], [[118, 31]]]);
});

test('a pane shown and hidden again before its turn changes neither size, and shown for good it is fitted once behind what came', async t => {
  const { mount, print, written, fitTo, resizes } = pane(t), sizes = [];
  fitTo(null); print('PS> ');
  const term = mount(); await parsed(term);
  term.onResize(({ cols, rows }) => sizes.push([cols, rows]));
  fitTo([118, 31]); await Promise.resolve(); fitTo(null); await parsed(term);
  assert.deepEqual([sizes, resizes], [[], []]);
  const { reached, release } = stall(term);
  print(stop + '\x1b[1;100H' + cursor); await reached;
  fitTo([100, 25]); fitTo([118, 31]); release(); await parsed(term); await parsed(term);
  assert.deepEqual([written, sizes, resizes], [['\x1b[1;90R'], [[118, 31]], [[118, 31]]]);
});

test('after two seconds the PTY hears the pane’s size at once, and the terminal takes it behind the output already here', async t => {
  const pass = timeLimit(t), { mount, print, session, written, fitTo, resizes } = pane(t), prompt = 'PS C:\\' + 'a'.repeat(52) + '> ';
  session.status = 'shell'; fitTo([42, 12]); print(prompt + stop);
  const term = mount(), { reached, release } = stall(term); await reached;
  print('\x1b[1;61Hecho hi' + cursor + on);
  const request = window.agentrix.pasteTerminal('pane', 'a\nb', session.sessionId);
  pass(1); await answered(); // The paste came after the history and has time left.
  assert.deepEqual([[term.cols, term.rows], resizes], [[90, 22], [[42, 12]]]);
  print('\x1b[4;50Hx'); // Printed for 42 columns, where the cursor stops at the last one.
  release(); await parsed(term); await request;
  assert.deepEqual(written, ['\x1b[1;68R', guarded('a\rb')]);
  const rows = rowsOf(term);
  assert.deepEqual([rows.slice(0, 2).join(''), rows[3]], [prompt + 'echo hi', ' '.repeat(41) + 'x']);
  assert.deepEqual([[term.cols, term.rows], resizes], [[42, 12], [[42, 12]]]);
});

test('a size still behind output is the last one asked for, also when the pane returns to its first, and dies with its view', async t => {
  const { mount, close, print, fitTo, resizes } = pane(t), sizes = [];
  fitTo([90, 22]); const term = mount(); await parsed(term);
  term.onResize(({ cols, rows }) => sizes.push([cols, rows]));
  const first = stall(term); print(stop); await first.reached;
  fitTo([50, 14]); fitTo([90, 22]); first.release(); await parsed(term);
  assert.deepEqual([sizes, resizes.splice(0)], [[[50, 14], [90, 22]], [[50, 14], [90, 22]]]);
  const second = stall(term); print(stop); await second.reached;
  fitTo([60, 16]); close(term);
  const late = t.mock.method(term, 'resize'); second.release(); await parsed(term);
  assert.deepEqual([late.mock.callCount(), resizes], [0, [[60, 16]]]);
});

test('a history whose callback is lost is over once it is parsed: the pane follows its room and later questions are answered', async t => {
  const pass = timeLimit(t), { mount, print, written, fitTo, resizes } = pane(t);
  fitTo([118, 31]); print('PS> ');
  const term = mount(), write = term.write.bind(term);
  term.write = (data, done) => write(data, data === 'PS> ' ? undefined : done);
  await parsed(term); pass();
  assert.deepEqual([[term.cols, term.rows], resizes], [[118, 31], [[118, 31]]]);
  print('X' + cursor); await parsed(term);
  print('Y' + cursor); await parsed(term);
  assert.deepEqual(written, ['\x1b[1;6R', '\x1b[1;7R']);
});

test('a view names its session with each size, so a hidden one shown late cannot resize the session that took its pane', async t => {
  const { mount, print, session, fitTo, resizes } = pane(t), asked = t.mock.method(window.agentrix, 'resizeTerminal');
  fitTo(null); print('old'); const term = mount(), own = session.sessionId; await parsed(term);
  session.sessionId = 'replacement';
  fitTo([118, 31]); await parsed(term); await parsed(term);
  assert.deepEqual(asked.mock.calls.map(call => call.arguments), [['pane', 118, 31, own]]);
  assert.deepEqual(resizes, []);
});

test('pastes and sizes do not need the callback of an empty write', async t => {
  const { mount, print, written, fitTo, resizes } = pane(t), term = mount(), write = term.write.bind(term);
  const parsed = () => new Promise(resolve => write('', resolve));
  await parsed(); await parsed();
  term.write = (data, done) => write(data, data ? done : undefined);
  window.agentrix.readClipboard = async () => ({ ok: true, value: 'echo 1' });
  print('>'); press(term); await answered(); await parsed();
  assert.deepEqual(written, ['echo 1']);
  print('x'); fitTo([118, 31]); await answered(); await parsed();
  assert.deepEqual([term.cols, term.rows], [118, 31]);
  fitTo(null); print('y'); fitTo([42, 12]); await parsed(); await answered(); await parsed();
  assert.deepEqual([[term.cols, term.rows], resizes], [[42, 12], [[118, 31], [42, 12]]]);
});

for (const hidden of [false, true]) test('a lost history callback costs no later answer, xterm’s list of writes hidden=' + hidden, async t => {
  const pass = timeLimit(t), { mount, print, written } = pane(t);
  print('PS> ' + on);
  const term = mount(), write = term.write.bind(term), queue = term._core._writeBuffer;
  term.write = (data, done) => write(data, data.startsWith('PS> ') ? undefined : done);
  if (hidden) term._core._writeBuffer = { write: queue.write.bind(queue), handleUserInput: queue.handleUserInput.bind(queue) };
  await Promise.resolve();
  if (hidden) { await parsed(term); pass(); }
  print('X' + cursor); await parsed(term);
  print('Y' + cursor); await parsed(term);
  assert.deepEqual(written, ['\x1b[1;6R', '\x1b[1;7R']);
});

test('a size main refuses is not taken and is asked for again', async t => {
  const { mount, print, written, fitTo, resizes } = pane(t), term = mount(), asked = t.mock.method(window.agentrix, 'resizeTerminal');
  await parsed(term);
  for (let i = 0; i < 2; i++) { fitTo([501, 31]); await answered(); }
  print('\x1b[31;501H' + cursor); await parsed(term);
  assert.deepEqual([[term.cols, term.rows], resizes, asked.mock.callCount(), written], [[90, 22], [], 2, ['\x1b[22;90R']]);
  fitTo([500, 250]); await answered();
  assert.deepEqual([[term.cols, term.rows], resizes], [[500, 250], [[500, 250]]]);
  // Refused late, once the pane has asked for another: that one still counts as asked for.
  const resize = window.agentrix.resizeTerminal, answer = Promise.withResolvers();
  window.agentrix.resizeTerminal = async (...args) => { const taken = await resize(...args); if (!taken) await answer.promise; return taken; };
  fitTo([501, 31]); fitTo([42, 12]); answer.resolve(); await answered(); fitTo([42, 12]); await answered();
  assert.deepEqual(resizes, [[500, 250], [42, 12]]);
});

test('a pane shown again asks for its size anew, as another view may have changed the PTY’s', async t => {
  const { mount, session, fitTo, resizes } = pane(t);
  fitTo(null); const term = mount(); await parsed(term);
  await window.agentrix.resizeTerminal('pane', 42, 12, session.sessionId); // The other view, which leaves after it.
  fitTo([90, 22]); await parsed(term); await answered();
  assert.deepEqual([[term.cols, term.rows], resizes], [[90, 22], [[42, 12], [90, 22]]]);
});

test('a hidden view takes the size another view gave the PTY, behind the output before it, and answers at that size', async t => {
  const { mount, close, print, written, fitTo, resizes } = pane(t), sizes = [];
  fitTo(null); const first = mount(); await parsed(first);
  first.onResize(({ cols, rows }) => sizes.push([cols, rows]));
  print('\x1b[1;61H' + cursor, false); // Printed for 90 columns, and still in main when the size changes.
  fitTo([42, 12], []); const second = mount(); await parsed(second); await answered();
  print('\x1b[1;61H' + cursor); await Promise.all([parsed(first), parsed(second)]);
  assert.deepEqual(written, ['\x1b[1;61R', '\x1b[1;42R']);
  assert.deepEqual([[first, second].map(term => [term.cols, term.rows]), sizes, resizes], [[[42, 12], [42, 12]], [[42, 12]], [[42, 12]]]);
  close(second); fitTo([90, 22]); await parsed(first); await answered();
  assert.deepEqual([[first.cols, first.rows], resizes], [[90, 22], [[42, 12], [90, 22]]]);
});

test('a pane asks for its size again once the view that changed it has left, also before main’s answer or after a size it never heard of, and not before', async t => {
  const { mount, close, print, written, fitTo, resizes } = pane(t), { resizeTerminal: resize, onTerminalSize: listen } = window.agentrix;
  let lost = false;
  window.agentrix.onTerminalSize = told => listen(packet => { if (!lost) told(packet); });
  const term = mount(), answer = Promise.withResolvers(); term.room = [42, 12]; await parsed(term);
  window.agentrix.resizeTerminal = async (...args) => { const taken = await resize(...args); await answer.promise; return taken; };
  const column = async () => { print('\x1b[1;100H' + cursor); await parsed(term); return written.splice(0)[0]; };
  for (const late of [true, false]) {
    lost = !late; const other = mount(); other.room = [118, 31]; await parsed(other); lost = false;
    resizes.length = 0;
    for (let i = 0; i < 3; i++) { fitTo(); await answered(); } // Both dragged a little, with room for as much as before.
    assert.deepEqual([resizes, await column()], [[], late ? '\x1b[1;100R' : '\x1b[1;42R']);
    close(other); await parsed(term); await parsed(term);
    assert.deepEqual([resizes, await column(), [term.cols, term.rows]], [[[42, 12]], '\x1b[1;42R', [42, 12]]);
    answer.resolve(); await answered();
  }
});

const at = term => [term.buffer.active.cursorX, term.buffer.active.cursorY];
// Each width in turn, from 48 columns on, with the cell behind the same text.
for (const [name, text, places] of [
  ['a prompt', 'title\r\n\r\n' + 'p'.repeat(63) + ' ', [[77, 64, 2], [48, 16, 3], [30, 4, 4], [100, 64, 2], [63, 1, 3]]],
  ['wide characters', 'title\r\n' + '路径中文'.repeat(8) + '> ', [[77, 66, 1], [63, 4, 2], [48, 18, 2], [30, 6, 3], [64, 2, 2]]],
  ['a cursor moved back in its line', 'title\r\n' + 'q'.repeat(100) + '\x1b[20D', [[77, 19, 2], [48, 0, 3], [100, 96, 1], [30, 6, 4]]],
  ['a prompt below a full screen', 'line\r\n'.repeat(30) + 'p'.repeat(63) + ' ', [[77, 64, 11], [30, 4, 11], [63, 1, 11]]],
]) test('the cursor stays behind its text as the width changes, and ConPTY hears so: ' + name, async t => {
  const { mount, print, written, fitTo } = pane(t);
  fitTo([48, 12]); const term = mount(); await parsed(term);
  print(text); await parsed(term);
  for (const [cols, x, y] of places) {
    fitTo([cols, 12]); await parsed(term);
    written.length = 0; print(cursor); await parsed(term);
    assert.deepEqual([cols, at(term), written], [cols, [x, y], [`\x1b[${y + 1};${x + 1}R`]]);
  }
});

test('output after a new width follows the prompt, in the view that saw it live and in one that draws the history', async t => {
  const { mount, print, fitTo } = pane(t), prompt = 'p'.repeat(63) + ' ';
  fitTo([48, 12]); const term = mount(); await parsed(term);
  print(prompt); fitTo([64, 12]); await parsed(term);
  assert.deepEqual(at(term), [64, 0], 'a row filled to its end');
  fitTo([77, 12]); print('dir'); await parsed(term);
  const other = mount(); await parsed(other);
  for (const view of [term, other]) assert.deepEqual([view.buffer.active.getLine(0).translateToString(true), at(view)], [prompt + 'dir', [67, 0]]);
});

test('a new width leaves the cursor alone where its line is not wrapped anew: over SSH and in a full-screen program', async t => {
  const { mount, print, fitTo } = pane(t, true);
  fitTo([48, 12]); const term = mount(); await parsed(term);
  print('p'.repeat(63) + ' '); fitTo([77, 12]); await parsed(term);
  assert.deepEqual(at(term), [16, 1]);
  print('\x1b[?1049h\x1b[H' + 'f'.repeat(90)); fitTo([100, 12]); await parsed(term);
  assert.deepEqual(at(term), [13, 1]);
});

test('a view that joins as the other changes the size and leaves asks for its own size once, and ends at it', async t => {
  const { mount, close, fitTo, resizes } = pane(t), listen = window.agentrix.onTerminalSize, sizes = [];
  fitTo([42, 12]); const other = mount(); await parsed(other);
  window.agentrix.onTerminalSize = told => listen(packet => sizes.push(() => told(packet)));
  const term = mount(); term.room = [42, 12];
  fitTo([118, 31]); close(other);
  await parsed(term); fitTo([118, 31]); await parsed(term);
  assert.deepEqual(resizes, [[42, 12], [118, 31], [42, 12]], 'the pane asks for its size as it joins');
  for (let i = 0; i < 2; i++) { while (sizes.length) sizes.shift()(); await parsed(term); await parsed(term); }
  assert.deepEqual([[term.cols, term.rows], resizes.slice(3)], [[42, 12], []], 'what main told before the view joined asks for nothing more');
});

test('a view that hears the other has left while it still joins draws its history first, and then asks once', async t => {
  const { mount, close, print, fitTo, resizes } = pane(t), other = mount(); await parsed(other);
  print('x'.repeat(60) + '\x1b[1;61Hy');
  const term = mount(); fitTo([42, 12], []); close(other); // Main has answered the attach, and the view has yet to hear it.
  await parsed(term); await parsed(term);
  assert.deepEqual([[term.cols, term.rows], rowsOf(term).join(''), resizes], [[42, 12], 'x'.repeat(60) + 'y', [[42, 12]]]);
});

test('each view left when another leaves asks for its own size once, and the last one asked for stays', async t => {
  // Each view hears of a size in its turn, as from main: not while another is still being told of the one before.
  const tell = told => packet => queueMicrotask(() => told(packet));
  const { mount, close, host, fitTo, resizes } = pane(t), listen = window.agentrix.onTerminalSize;
  window.agentrix.onTerminalSize = told => listen(tell(told));
  const terms = [[42, 12], [60, 14], [118, 31]].map(room => Object.assign(mount(), { room }));
  const settled = async () => { for (const term of terms) { await parsed(term); await parsed(term); } };
  await settled(); resizes.length = 0;
  const [first, second, third] = terms; close(third); await settled(); fitTo(); await settled();
  assert.deepEqual([[first, second].map(term => [term.cols, term.rows]), resizes.splice(0)], [[[60, 14], [60, 14]], [[42, 12], [60, 14]]]);
  // A window that goes takes all of its views, and none is left to ask.
  host.webContents.emit('did-navigate'); await settled();
  assert.deepEqual(resizes, []);
});

for (const late of [false, true]) test('a pane back at a size while its next request is under way asks again, and then no more, main’s answer late=' + late, async t => {
  const { mount, fitTo, resizes } = pane(t), { resizeTerminal: resize, onTerminalSize: listen } = window.agentrix, sizes = [], answer = Promise.withResolvers();
  let take;
  window.agentrix.onTerminalSize = told => { take = () => told(sizes.shift()); return listen(packet => sizes.push(packet)); };
  window.agentrix.resizeTerminal = async (...args) => { const taken = await resize(...args); if (late) await answer.promise; return taken; };
  const term = mount(); await parsed(term);
  fitTo([42, 12]); fitTo([118, 31]);
  await answered(); take(); fitTo([42, 12]); await answered();
  while (sizes.length) take();
  answer.resolve(); await answered();
  fitTo([42, 12]); await parsed(term);
  assert.deepEqual([[term.cols, term.rows], resizes], [[42, 12], [[42, 12], [118, 31], [42, 12]]]);
});

test('a size another view brought is asked for again, also the one its next request is about to replace, and answers out of order change nothing', async t => {
  const { mount, fitTo, resizes } = pane(t), { resizeTerminal: resize, onTerminalSize: listen } = window.agentrix, sizes = [], held = [];
  let take;
  window.agentrix.onTerminalSize = told => { take = () => told(sizes.shift()); return listen(packet => sizes.push(packet)); };
  const term = mount(); await parsed(term);
  // The other view asks for the pane's coming size, which main tells, and then for a larger one as it leaves.
  await resize('pane', 42, 12); take();
  await resize('pane', 118, 31);
  fitTo([42, 12]); await answered();
  while (sizes.length) take();
  await parsed(term);
  assert.deepEqual([[term.cols, term.rows], resizes], [[42, 12], [[42, 12], [118, 31], [42, 12]]]);

  // The pane's own two answers come second first.
  window.agentrix.resizeTerminal = (...args) => { const taken = resize(...args), gate = Promise.withResolvers(); held.push(gate); return gate.promise.then(() => taken); };
  fitTo([118, 31]); fitTo([90, 22]);
  held[1].resolve(); await answered(); held[0].resolve(); await answered();
  take(); fitTo([118, 31]); held[2].resolve(); await answered();
  while (sizes.length) take();
  await parsed(term);
  assert.deepEqual([[term.cols, term.rows], resizes.slice(3)], [[118, 31], [[118, 31], [90, 22], [118, 31]]]);
});

test('a size another view asked for is not taken for the pane’s own request of the same size', async t => {
  const { mount, fitTo, resizes } = pane(t), { resizeTerminal: resize, onTerminalSize: listen } = window.agentrix, sizes = [];
  let take;
  window.agentrix.onTerminalSize = told => { take = () => told(sizes.shift()); return listen(packet => sizes.push(packet)); };
  const term = mount(); await parsed(term);
  await resize('pane', 118, 31); // The other view.
  for (const size of [[42, 12], [118, 31]]) { fitTo(size); await answered(); }
  take(); take(); fitTo([42, 12]); await answered();
  while (sizes.length) take();
  fitTo([42, 12]); await parsed(term);
  assert.deepEqual([[term.cols, term.rows], resizes], [[42, 12], [[118, 31], [42, 12], [118, 31], [42, 12]]]);
});

test('a view takes a size only as main tells it among the output, whichever view asked, and its own answer late changes nothing', async t => {
  const { mount, print, written, session, fitTo, resizes } = pane(t), answer = Promise.withResolvers(), resize = window.agentrix.resizeTerminal, term = mount();
  await parsed(term);
  window.agentrix.resizeTerminal = async (...args) => { const taken = await resize(...args); await answer.promise; return taken; };
  fitTo([42, 12]); print('\x1b[1;61H' + cursor); await parsed(term);
  assert.deepEqual([[term.cols, term.rows], written], [[42, 12], ['\x1b[1;42R']]);
  await resize('pane', 118, 31, session.sessionId); // Another view.
  answer.resolve(); await answered(); print('\x1b[1;100H' + cursor); await parsed(term);
  assert.deepEqual([[term.cols, term.rows], resizes, written], [[118, 31], [[42, 12], [118, 31]], ['\x1b[1;42R', '\x1b[1;100R']]);
});

test('the answer to a size main took just before the shell ended changes nothing when it comes late', async t => {
  const { mount, exit, fitTo } = pane(t), answer = Promise.withResolvers(), resize = window.agentrix.resizeTerminal, term = mount();
  await parsed(term);
  window.agentrix.resizeTerminal = async (...args) => { const taken = await resize(...args); await answer.promise; return taken; };
  fitTo([42, 12]); await answered(); exit(); fitTo([118, 31]); await parsed(term);
  answer.resolve(); await answered(); await parsed(term);
  assert.deepEqual([term.cols, term.rows], [118, 31]);
});

for (const ended of [false, true]) test('a pane made smaller and larger again shows the same after a reload, shell ended=' + ended, async t => {
  const { mount, close, print, exit, fitTo } = pane(t);
  fitTo([90, 22]); const term = mount(); print('\x1b[18;1Hbottom\x1b[1;1Htop'); await parsed(term);
  if (ended) exit();
  fitTo([42, 12]); await parsed(term);
  if (ended) { print('\x1b[1;61Hlast'); await parsed(term); } // Still on its way when the shell ended.
  fitTo([90, 22]); await parsed(term);
  const live = rowsOf(term); close(term);
  const next = mount(); await parsed(next); await parsed(next);
  assert.deepEqual([live.filter(Boolean), rowsOf(next)], [[ended ? 'top' + ' '.repeat(38) + 'last' : 'top'], live]);
});

test('a shell that has ended stays ended: what it had on the way still shows, marked so, and a late prompt report changes nothing', async t => {
  const { mount, close, print, exit, sessions, session, fitTo, resizes } = pane(t), packets = [];
  window.agentrix.onTerminalData(({ data, exited }) => packets.push([data, exited]));
  const { onEvent } = createShellEvents({ sessions, store: { projects: [{ id: 'pane' }] }, acceptDispatchEvent: () => false, acceptShellEvent, broadcast() {} });
  const term = mount(); await parsed(term);
  print('last ', false); exit(); print('late');
  onEvent({ projectId: 'pane', sessionKey: session.sessionKey, type: 'shell-prompt', sequence: 1 });
  fitTo([42, 12]); await parsed(term);
  assert.deepEqual([session.status, packets, rowsOf(term)[0], [term.cols, term.rows]], ['exited', [['last ', true], ['late', true]], 'last late', [42, 12]]);
  close(term); const next = mount(); await parsed(next); fitTo([60, 14], []); fitTo([60, 14]); await parsed(next);
  assert.deepEqual([rowsOf(next)[0], [next.cols, next.rows], resizes], ['last late', [60, 14], []]);
});

for (const left of ['', 'last']) test('a window that cannot be told of the end leaves the shell ended, output left=' + !!left, async t => {
  const { mount, print, exit, session, fitTo, resizes } = pane(t);
  const restore = window.agentrix.onTerminalData(() => { throw new Error('window gone'); });
  if (left) print(left, false);
  exit(); restore();
  const term = mount(); await parsed(term); fitTo([42, 12]); await parsed(term);
  assert.deepEqual([session.status, rowsOf(term)[0], [term.cols, term.rows], resizes], ['exited', left, [42, 12], []]);
});

test('a size the history already holds is not taken again, one that comes after it is', async t => {
  const { mount, print, session } = pane(t), sizes = [], { attachTerminal, resizeTerminal } = window.agentrix;
  const resize = (cols, rows) => resizeTerminal('pane', cols, rows, session.sessionId);
  print('x'.repeat(90));
  window.agentrix.attachTerminal = async (...args) => {
    resize(42, 12); resize(60, 14);
    const read = await attachTerminal(...args);
    resize(50, 10);
    return read;
  };
  const term = mount(); term.onResize(({ cols, rows }) => sizes.push([cols, rows]));
  await parsed(term); await parsed(term);
  assert.deepEqual(sizes, [[90, 22], [42, 12], [60, 14], [50, 10]]);
});

test('the terminal of an ended shell follows its pane through main as before, also in a view opened after the end', async t => {
  const { mount, close, print, exit, fitTo, resizes } = pane(t), term = mount();
  await parsed(term);
  print('\r\n' + 'x'.repeat(100), false); exit(); fitTo([118, 31]); await parsed(term);
  assert.deepEqual([[term.cols, term.rows], rowsOf(term)[1]], [[118, 31], 'x'.repeat(100)]);
  fitTo(null); fitTo([42, 12]); await parsed(term); await parsed(term);
  assert.deepEqual([term.cols, term.rows], [42, 12]);
  close(term); fitTo([60, 14], []);
  const next = mount(); await parsed(next);
  assert.deepEqual([[next.cols, next.rows], resizes], [[60, 14], []]);
});

test('a shell that ends while its view is still attaching keeps its history at the size it was printed at', async t => {
  const { mount, print, exit, fitTo, resizes } = pane(t);
  fitTo([42, 12]); print('x'.repeat(60) + '\x1b[1;61Hy');
  const term = mount(); exit(); await parsed(term); await parsed(term);
  assert.deepEqual([[term.cols, term.rows], rowsOf(term).join(''), resizes], [[42, 12], 'x'.repeat(60) + 'y', []]);
});

test('a size that reaches main just after the shell ended is still taken by the terminal', async t => {
  const { mount, exit, fitTo, resizes } = pane(t), way = Promise.withResolvers(), resize = window.agentrix.resizeTerminal, term = mount();
  await parsed(term); window.agentrix.resizeTerminal = async (...args) => { await way.promise; return resize(...args); };
  fitTo([118, 31]); exit(); way.resolve(); await parsed(term); await parsed(term);
  assert.deepEqual([[term.cols, term.rows], resizes], [[118, 31], []]);
});

test('a history printed at several sizes is drawn as the view that saw it live drew it', async t => {
  const { mount, close, print, written, fitTo } = pane(t), prompt = 'PS C:\\' + 'a'.repeat(52) + '> ';
  const seen = term => [term.cols, term.rows, term.buffer.active.cursorX, term.buffer.active.cursorY, ...rowsOf(term)];
  fitTo(null); const first = mount(); await parsed(first);
  print(prompt + '\x1b[1;61Hecho hi' + cursor); await parsed(first);
  fitTo([42, 12]); await parsed(first); await answered();
  print('\r\n' + 'b'.repeat(50)); await parsed(first);
  const live = seen(first); close(first);
  const next = mount(); await parsed(next);
  assert.deepEqual(seen(next), live);
  assert.deepEqual([rowsOf(next).join('').startsWith(prompt + 'echo hi'), written], [true, ['\x1b[1;68R']]);
});

test('emoji take two columns live and in the history a later view draws', async t => {
  const { mount, close, print } = pane(t), seen = term => [term.buffer.active.cursorX, rowsOf(term).filter(Boolean)];
  const first = mount(); print('✅ done\r\n中🚀|😀'); await parsed(first);
  const live = seen(first), rocket = first.buffer.active.getLine(1).getCell(4).getChars(); close(first);
  const next = mount(); await parsed(next);
  assert.deepEqual([live, rocket, seen(next)], [[7, ['✅ done', '中🚀|😀']], '|', live]);
});

// What each side writes after the pane is widened, recorded from the bundled ConPTY (cmd) and from bash 5.3: ConPTY rewraps the
// prompt itself and names the new cell, readline clears the rows it had used and prints the prompt again.
for (const [name, remote, widened] of [['ConPTY', false, () => '\x1b[2;101HX'], ['bash over SSH', true, prompt => '\r\x1b[K\r\x1b[A\x1b[K\r' + prompt + 'X']]) {
  test('a wrapped prompt follows a wider pane as ' + name + ' does', async t => {
    const { mount, print, fitTo } = pane(t, remote), prompt = 'a'.repeat(98) + '> ', term = mount();
    print('EARLIER\r\n' + prompt); await parsed(term);
    fitTo([118, 15]); await answered(); print(widened(prompt)); await parsed(term);
    assert.deepEqual(rowsOf(term).filter(Boolean), ['EARLIER', prompt + 'X']);
  });
}

test('a pane whose history never reports back still follows its room', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mount, print, fitTo, resizes } = pane(t);
  fitTo([42, 12]); print('PS> ');
  const term = mount(); t.mock.method(term, 'write', () => {});
  await Promise.resolve();
  fitTo([50, 14]);
  assert.deepEqual([[term.cols, term.rows], resizes], [[90, 22], []]);
  t.mock.timers.tick(2000); fitTo([118, 31]); await answered();
  assert.deepEqual([[term.cols, term.rows], resizes], [[118, 31], [[50, 14], [118, 31]]]);
});

test('a paste behind a cursor question succeeds once the shell has it, also when its view leaves', async t => {
  const { mount, close, print, session, written } = pane(t), term = mount();
  await parsed(term); session.status = 'shell';
  const paste = text => window.agentrix.pasteTerminal('pane', text, session.sessionId).then(() => written.splice(0));
  print(cursor, false); const answered = paste('spoken');
  await Promise.resolve(); // A request that ended with the question still open has read what was written by now: nothing.
  session.flush(); await parsed(term);
  assert.deepEqual(await answered, ['\x1b[1;1R', 'spoken']);
  // The view writes this one while main still holds a question printed after it was sent.
  const { reached, release } = stall(term); print(stop); await reached;
  const left = paste('next'); print(cursor, false); release(); await parsed(term);
  assert.deepEqual(written, []);
  close(term);
  assert.deepEqual(await left, ['next']);
});

test('a paste its view never writes fails at its time limit or with its shell, and a late write is dropped', async t => {
  const { mount, hold, session, written, exit } = pane(t);
  await parsed(mount()); session.status = 'shell';
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const refused = () => assert.rejects(window.agentrix.pasteTerminal('pane', 'spoken', session.sessionId), /终端已变化/);
  const release = hold(), silent = refused();
  t.mock.timers.tick(5000); await silent;
  release(); hold(); const ended = refused();
  exit(); await ended;
  assert.deepEqual([written, session.pastes.size], [[], 0]);
});

test('trimming a history of many small reads keeps the same text and deadlines without moving the list for every read', t => {
  const { session, print, advance } = pane(t), limit = 1024 * 1024, reads = limit / 16;
  let moved = 0;
  for (const list of [session.chunks, session.startupDeadlines]) for (const name of ['shift', 'splice']) list[name] = function (...args) {
    const result = Array.prototype[name].apply(this, args);
    moved += this.length;
    return result;
  };
  const read = index => String(index).padStart(16, '.');
  for (let i = 0; i < reads; i++) { advance(1); print(read(i), false); }
  const oldest = session.startupDeadlines[0];
  print('y'.repeat(4096 * 16), false);
  const text = session.chunks.join('');
  assert.ok(text === Array.from({ length: reads - 4096 }, (_, i) => read(i + 4096)).join('') + 'y'.repeat(4096 * 16));
  const first = session.chunks.findIndex(Boolean);
  assert.equal(session.startupDeadlines[first], oldest + 4096);
  // Enough more reads to turn the whole history over.
  for (let i = 0; i < reads; i++) print(read(i), false);
  assert.ok(session.chunks.join('') === Array.from({ length: reads }, (_, i) => read(i)).join(''));
  assert.equal(session.chunks.length, session.startupDeadlines.length);
  assert.ok(moved <= 8 * reads, moved + ' entries moved for ' + 2 * reads + ' reads');
});

test('a replaced view cannot type or send Shift+Enter into the next session but direct scripts still can', async t => {
  const { mount, session, written } = pane(t), term = mount();
  await parsed(term);
  session.sessionId = 'replacement'; term.input('old-view\r', true);
  term._core._customKeyEventHandler({ type: 'keydown', key: 'Enter', shiftKey: true, preventDefault() {} });
  assert.deepEqual([written, session.ownerTyped], [[], undefined]);
  window.agentrix.writeTerminal('pane', 'script');
  assert.deepEqual(written, ['script']);
});

test('a first snapshot reply cannot release keys held behind a live cursor question', async t => {
  const { mount, print, written } = pane(t);
  print(cursor);
  const term = mount();
  print('>' + cursor); term.input('a', true);
  await parsed(term);
  assert.deepEqual(written, ['\x1b[1;1R', '\x1b[1;2R', 'a']);
});

test('each startup cursor reply expires from the read completing its query, even without a packet receipt', async t => {
  const { mount, print, written, advance } = pane(t);
  print(cursor + '>\x1b[?6'); advance(250);
  print('n' + status);
  const term = mount(); advance(101); await parsed(term);
  assert.deepEqual(written, ['\x1b[?1;2R', '\x1b[0n']);
});

test('an expired startup cursor query with an empty parameter cannot take the next deadline', async t => {
  const { mount, print, written, advance } = pane(t);
  print('\x1b[6;n'); advance(600); print('>' + cursor + status);
  await parsed(mount());
  assert.deepEqual(written, ['\x1b[1;2R', '\x1b[0n']);
});

test('a cursor question lost from scrollback cannot consume the first reply on reconnect', async t => {
  const { mount, close, print, written, advance } = pane(t);
  await parsed(mount()); close();
  print('\x1b[6n'); advance(600);
  print('\0'.repeat(1024 * 1024 - 4)); print('\x1b[6n');
  const term = mount(); await parsed(term); term.input('x', true);
  assert.deepEqual(written, ['x']);
});

test('two parsers answer each query once even when a snapshot spans several live packets', async t => {
  const { mount, print, written } = pane(t);
  print(device);
  const first = mount(), second = mount();
  await Promise.all([parsed(first), parsed(second)]);
  print(device + device); print('\x1b[5n');
  const third = mount();
  await Promise.all([parsed(first), parsed(second), parsed(third)]);
  assert.deepEqual(written, [attributes, attributes, attributes, '\x1b[0n']);
});

test('late replies cannot land in the SSH session that took the pane', async t => {
  const { mount, print, session, written } = pane(t, true);
  const term = mount(); await parsed(term);
  print(device);
  session.sessionId = 'replacement';
  await parsed(term);
  assert.deepEqual(written, []);
});

test('the next view takes over without cancelling the deadline of a stalled packet', async t => {
  const { mount, close, print, written, advance } = pane(t);
  const first = mount(), other = mount();
  await Promise.all([parsed(first), parsed(other)]);
  const resume = Promise.withResolvers();
  first.parser.registerCsiHandler({ final: 'z' }, () => resume.promise);
  print('\x1b[z' + cursor); other.input('a', true); await parsed(other);
  close(first); resume.resolve(true);
  assert.deepEqual(written, []);
  advance(351);
  print(device); await parsed(other);
  assert.deepEqual(written, ['a', attributes]);
});

for (const late of [false, true]) test('a query buffered before the responder changes keeps its receipt and deadline, late=' + late, async t => {
  const { mount, close, print, session, written, advance } = pane(t);
  const first = mount(), other = mount();
  await Promise.all([parsed(first), parsed(other)]);
  print(cursor + status, false); first.input('k', true);
  close(first); session.flush();
  if (late) advance(600);
  await parsed(other);
  assert.deepEqual(written, late ? ['k', '\x1b[0n'] : ['\x1b[1;1R', '\x1b[0n', 'k']);
});

test('a cursor query split across a change of responder holds keys until the second packet finishes', async t => {
  const { mount, close, print, written } = pane(t);
  const first = mount(), other = mount();
  await Promise.all([parsed(first), parsed(other)]);
  print('\x1b[?6'); await Promise.all([parsed(first), parsed(other)]);
  close(first); print('n' + status); other.input('k', true); await parsed(other);
  assert.deepEqual(written, ['\x1b[?1;1R', '\x1b[0n', 'k']);
});

test('reloading immediately after a lost first receipt cannot repeat startup answers on the command line', async t => {
  const { mount, close, print, written } = pane(t);
  t.mock.method(window.agentrix, 'terminalSnapshotParsed', () => {}, { times: 1 });
  print(device + '\x1b[?1004h');
  const first = mount(); await parsed(first); close(first);
  const next = mount(); await parsed(next); next.input('ok\r', true);
  assert.deepEqual(written, [attributes, '\x1b[O', 'ok\r']);
});

test('destroying the first page during both snapshots grants its successor only later live packets', async t => {
  const { mount, close, print, written, host, advance } = pane(t);
  const page = host.webContents, resume = Promise.withResolvers();
  const pausedView = async () => {
    const term = mount(), paused = Promise.withResolvers();
    term.parser.registerCsiHandler({ final: 'z' }, () => { paused.resolve(); return resume.promise; });
    await paused.promise;
    return term;
  };
  print('\x1b[z');
  const first = await pausedView();
  print(cursor + status); first.input('k', true);
  host.webContents = new EventEmitter();
  const next = await pausedView();
  page.emit('destroyed'); close(first); advance(600);
  resume.resolve(true); await parsed(next);
  print(device); await parsed(next);
  assert.deepEqual(written, ['k', attributes]);
});

test('live answers and packet receipts work even if the first snapshot receipt was lost', async t => {
  const { mount, print, written } = pane(t);
  t.mock.method(window.agentrix, 'terminalSnapshotParsed', () => {}, { times: 1 });
  print(device);
  const first = mount(); await parsed(first);
  print(cursor + status); first.input('X', true); await parsed(first);
  const other = mount(); await parsed(other);
  print(device); await Promise.all([parsed(first), parsed(other)]);
  assert.deepEqual(written, [attributes, '\x1b[1;1R', '\x1b[0n', 'X', attributes]);
});

test('a slow view taking over cannot answer live output already handled by its predecessor', async t => {
  const { mount, close, print, written } = pane(t);
  const first = mount(), other = mount();
  await Promise.all([parsed(first), parsed(other)]);
  const resume = Promise.withResolvers();
  other.parser.registerCsiHandler({ final: 'z' }, () => resume.promise);
  print('\x1b[z' + device); await parsed(first);
  close(first); print(status);
  resume.resolve(true); await parsed(other);
  assert.deepEqual(written, [attributes, '\x1b[0n']);
});

test('a page reload without React cleanup leaves only the typed bytes in the next line, even with two views', async t => {
  const { mount, print, written } = pane(t);
  print(device); await parsed(mount());
  window.dispatchEvent(new Event('pagehide'));
  const first = mount(), other = mount();
  await Promise.all([parsed(first), parsed(other)]);
  other.input('ok', true);
  assert.deepEqual(written.splice(0), [attributes, 'ok']);
  print(device); await Promise.all([parsed(first), parsed(other)]);
  assert.deepEqual(written, [attributes]);
});

test('typing, pasted replies, mouse and focus changes pass through while a second view parses history', async t => {
  const { mount, close, print, written } = pane(t);
  print(device); await parsed(mount()); close(); await parsed(mount());
  const term = mount(); await Promise.resolve();
  const mouse = '\x1b[<0;2;3M', paste = '\x1b[200~abc\x1b[201~';
  for (const data of ['中', attributes, mouse, paste]) term.input(data, true);
  term.textarea.dispatchEvent(new Event('focus'));
  term.textarea.dispatchEvent(new Event('blur'));
  term.input('\x1b[O', false);
  await parsed(term);
  assert.deepEqual(written, [attributes, '中', attributes, mouse, paste, '\x1b[I', '\x1b[O']);
});

test('a user signal delivered through onData still precedes the key and cannot leak the next replay reply', async t => {
  const { mount, close, print, written } = pane(t);
  print(device); await parsed(mount()); close();
  const term = mount();
  term._core.coreService.onUserInput = fn => term.onData(data => { if (data === 'x') fn(); });
  await Promise.resolve(); term.input('x', true); await parsed(term);
  assert.deepEqual(written, [attributes, 'x']);
});

for (const event of [undefined, {}]) test('xterm without a callable onUserInput (' + typeof event + ') still answers and takes input', async t => {
  const { mount, close, print, written } = pane(t);
  print(device); await parsed(mount()); close();
  const term = mount(); term._core.coreService.onUserInput = event;
  await Promise.resolve(); term.input('x', true); await parsed(term);
  print('PS\x1b[5n'); await parsed(term);
  assert.deepEqual(written, [attributes, 'x', attributes, '\x1b[0n']);
  assert.equal(term.buffer.active.getLine(0).translateToString(true), 'PS');
});
