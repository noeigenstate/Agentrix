const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Terminal } = require('@xterm/xterm');
const jsx = require('react/jsx-runtime');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { terminalColorReply } = require('../src/features/terminal/terminal-theme.ts');
const { registerTerminalIpc, detachTerminalViews } = require('../electron/features/terminal/ipc.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { registerWindowLifecycle } = require('../electron/app/window-events.cjs');
const { CsiQueries, InputGate } = require('../electron/terminal-input.cjs');

function shell(remote, written, outputs) {
  const noop = () => {}, sessions = new Map(), project = { id: 'pane', path: 'project', kind: remote ? 'ssh' : 'local' };
  let output, now = 0;
  class Pty {
    onData(fn) { output = fn; }
    onExit() {}
    write(data) { written.push(data); }
  }
  createTerminalLifecycle({
    sessions, findProject: () => project, randomUUID: () => 'session', restorePlans: new Map(), startupErrors: new Map(),
    store: { settings: {}, setRestore: noop, findTerminal: () => ({ record: { ownerShell: true } }) },
    fs: { statSync: () => ({ isDirectory: () => true }) }, path: require('node:path'), runtimeDir: 'runtime', integrationDir: 'integration',
    process: { platform: 'win32', env: {} }, withoutAppImage: () => ({}), createTerminalEnvironment: () => ({}), writeBootstrap: noop,
    pty: { spawn: () => new Pty() }, RemoteConnection: Pty, prepareAskpass: noop, InputGate, captureBranch: noop, broadcast: noop,
    send: (_, packet) => outputs.forEach(listener => listener(packet)),
  }).startTerminal(project.id);
  const session = sessions.get(project.id);
  session.gate.now = () => now;
  const print = (data, flush = true) => { output(data); if (flush) session.flush(); };
  return { sessions, session, print, advance: time => { now += time; } };
}

// Keep xterm's real parser, input events and the light theme's colour handler. Only drawing needs a window.
function pane(t, remote = false) {
  const noop = () => {}, observer = class { observe() {} disconnect() {} };
  const written = [], handlers = {}, outputs = new Set(), views = new Map();
  const page = new EventTarget(), host = Object.assign(new EventEmitter(), { webContents: new EventEmitter() });
  const { sessions, session, print, advance } = shell(remote, written, outputs);
  registerWindowLifecycle({ window: host, getSettings: () => ({}), isQuitting: () => true, onRendererReset: contents => detachTerminalViews(sessions, contents) });
  let terminal;
  const send = (seq, data) => outputs.forEach(listener => listener({ id: 'pane', sessionId: session.sessionId, seq, data, replyView: session.replyView }));
  const register = (name, handler) => { handlers[name] = handler; };
  registerTerminalIpc({ handle: register, listen: register, findProject: noop, getSession: () => session, getPage: () => host.webContents });
  stubGlobals(t, {
    document: { documentElement: { dataset: { theme: 'light' } } }, MutationObserver: observer, ResizeObserver: observer,
    requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
    window: Object.assign(page, { setTimeout, agentrix: {
      onTerminalData: listener => { outputs.add(listener); return () => outputs.delete(listener); }, onTerminalPaste: () => noop,
      attachTerminal: async (...args) => ({ ok: true, value: handlers['terminal:attach'](...args) }),
      terminalSnapshotParsed: handlers['terminal:parsed'], detachTerminal: handlers['terminal:detach'],
      terminalPacketParsed: handlers['terminal:packet-parsed'],
      writeTerminal: handlers['terminal:write'], terminalFocus: noop,
    } }),
  }, () => { for (const view of views.values()) view.dispose(); clearTimeout(session.flushTimer); session.gate.dispose(); });
  const make = () => hookHarness('src/features/terminal/TerminalPane.tsx', {
    'react/jsx-runtime': { ...jsx, jsx: (type, props) => { if (props.className === 'terminal-host') props.ref.current = {}; return jsx.jsx(type, props); } },
    '@xterm/xterm': { Terminal: class extends Terminal {
      open() {
        terminal = this;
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
      }
      get textarea() { return this.area; }
    } },
    './terminal-fit': {}, './terminal-links': { createTerminalLinkProvider: noop }, './terminal-styling': require('../src/features/terminal/terminal-styling.ts'),
    './terminal-theme': require('../src/features/terminal/terminal-theme.ts'), './terminal-font': { terminalFontFamily: () => 'monospace' },
    './terminal-renderer': { gpuRenderer: () => ({ set: noop, dispose: noop }), setTerminalWeight: noop, terminalRenderer: () => 'dom', useTerminalRenderer: () => 'dom' },
    './i18n': { t: text => text }, './platform': { isWindows: true },
  });
  const mount = (sessionId = session.sessionId) => {
    const view = make();
    view.render('TerminalPane', { id: 'pane', sessionId, remote, fontSize: 14, onError: assert.fail });
    views.set(terminal, view);
    return terminal;
  };
  const close = (term = terminal) => { views.get(term).dispose(); views.delete(term); };
  return { mount, close, written, session, send, print, advance, host };
}

async function parsed(terminal) {
  await Promise.resolve();
  await new Promise(resolve => terminal.write('', resolve));
}

const device = '\x1b[c', attributes = '\x1b[?1;2c';
const status = '\x1b[5n', cursor = '\x1b[6n';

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
  const replies = column => ['\x1b[?1;2c', '\x1b[1;' + column + 'R', terminalColorReply(11), '\x1b[O', '\x1b[?1004;1$y'];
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
