const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');
const { InputGate } = require('../electron/terminal-input.cjs');
const { retryFileOperation } = require('../electron/file-retry.cjs');
const { WorkspaceStore } = require('../electron/state.cjs');

function fixture(t, extraDeps = {}) {
  const runtimeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-terminal-cleanup-')));
  t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
  const sessionId = randomUUID(), id = 'terminal', otherId = randomUUID();
  const files = session => [`${session}.json`, `${session}-claude-env.sh`, `${session}-skills.txt`, `${session}-claude-settings-${'a'.repeat(32)}.json`, `${session}-claude-settings-Abc123`];
  for (const name of [...files(sessionId), ...files(otherId), 'unrelated.json']) fs.writeFileSync(path.join(runtimeDir, name), 'fixture');
  const s = { projectId: 'project', terminalId: id, sessionId, bootstrapFile: path.join(runtimeDir, `${sessionId}.json`), skillNoteFile: path.join(runtimeDir, `${sessionId}-skills.txt`),
    flush() {}, gate: { dispose() {} }, promptQueue: { reset() {} }, completionWork: { reset: () => false }, approval: { context() {} } };
  const sessions = new Map([[id, s]]), calls = [];
  let onExit;
  s.terminal = { kill() { calls.push('kill'); assert.ok(fs.existsSync(s.bootstrapFile)); }, onData() {}, onExit(fn) { onExit = fn; } };
  const lifecycle = createTerminalLifecycle({ fs, path, sessions, nativeSessions: null, nativeSpecs: new Map(), readingHistory: { close() {} }, AgentCalls, disposeDispatchInbox: terminal => calls.push(['inbox', terminal]), endSkillSession() {}, stopUsageAccount() {},
    routing: { endSession(project, session) { calls.push([project, session]); } }, clearTimeout, broadcast() {}, store: { setRestore() {} },
    restorePlans: new Map(), startupErrors: new Map(), quitting: false, bindDispatchInbox() {}, captureBranch() {},
    report(error) { throw error; }, t: () => '', ...extraDeps });
  return { runtimeDir, files, sessionId, otherId, id, s, sessions, calls, lifecycle, exit() { lifecycle.bindTerminalEvents(s, { id: s.projectId }, {}); onExit({ exitCode: 0 }); } };
}

test('a paste still on its way when its session is disposed fails instead of waiting for a write', async t => {
  const f = fixture(t), handlers = {}, register = (name, fn) => { handlers[name] = fn; };
  registerTerminalIpc({ handle: register, listen: register, findProject() {}, getSession: id => f.sessions.get(id), send() {} });
  Object.assign(f.s, { status: 'shell', replyView: 'view', gate: new InputGate(() => {}) });
  const request = handlers['terminal:paste'](f.id, 'spoken', f.sessionId);
  f.lifecycle.disposeTerminal(f.id);
  await assert.rejects(request, /终端已变化/);
});

test('a paste still behind a cursor question when its session is disposed fails, and its text never reaches the shell', async t => {
  const f = fixture(t), handlers = {}, written = [], register = (name, fn) => { handlers[name] = fn; };
  let packet;
  registerTerminalIpc({ handle: register, listen: register, findProject() {}, getSession: id => f.sessions.get(id), send: (_name, value) => { packet = value; } });
  Object.assign(f.s, { status: 'shell', replyView: 'view', gate: new InputGate(data => written.push(data)) });
  f.s.gate.output('\x1b[6n', 1);
  const request = handlers['terminal:paste'](f.id, 'spoken', f.sessionId);
  handlers['terminal:write'](f.id, 'spoken', undefined, f.sessionId, packet.pasteId);
  f.lifecycle.disposeTerminal(f.id);
  await assert.rejects(request, /终端已变化/);
  assert.deepEqual(written, []);
});

test('a runtime folder removed from outside does not make terminal cleanup throw in main', t => {
  const f = fixture(t);
  f.s.terminal.kill = () => {};
  fs.rmSync(f.runtimeDir, { recursive: true, force: true });
  assert.doesNotThrow(() => f.lifecycle.disposeTerminal(f.id));
  assert.equal(f.sessions.has(f.id), false);
});

test('a terminal that cannot be killed during quit is reported once and cleanup continues', t => {
  const reports = [], cause = new Error('kill failed');
  const f = fixture(t, { quitting: true, report: error => reports.push(error) });
  f.s.terminal.kill = () => { throw cause; };
  f.lifecycle.disposeTerminal(f.id);
  f.lifecycle.disposeTerminal(f.id);
  assert.deepEqual(reports.map(error => [error.message, error.cause]), [['没能结束终端。', cause]]);
  assert.equal(fs.existsSync(f.s.bootstrapFile), false);
});

