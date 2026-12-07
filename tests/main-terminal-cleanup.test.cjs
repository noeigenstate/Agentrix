const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { retryFileOperation } = require('../electron/file-retry.cjs');
const { WorkspaceStore } = require('../electron/state.cjs');

function fixture(t, extraDeps = {}) {
  const runtimeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-terminal-cleanup-')));
  t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
  const sessionId = randomUUID(), id = 'terminal', otherId = randomUUID();
  const files = session => [`${session}.json`, `${session}-claude-env.sh`, `${session}-skills.txt`, `${session}-claude-settings-${'a'.repeat(32)}.json`, `${session}-claude-settings-Abc123`];
  for (const name of [...files(sessionId), ...files(otherId), 'unrelated.json']) fs.writeFileSync(path.join(runtimeDir, name), 'fixture');
  const s = { projectId: 'project', terminalId: id, sessionId, bootstrapFile: path.join(runtimeDir, `${sessionId}.json`), skillNoteFile: path.join(runtimeDir, `${sessionId}-skills.txt`),
    gate: { dispose() {} }, promptQueue: { reset() {} }, completionWork: { reset: () => false }, approval: { context() {} } };
  const sessions = new Map([[id, s]]), calls = [];
  let onExit;
  s.terminal = { kill() { calls.push('kill'); assert.ok(fs.existsSync(s.bootstrapFile)); }, onData() {}, onExit(fn) { onExit = fn; } };
  const lifecycle = createTerminalLifecycle({ fs, path, sessions, nativeSessions: null, nativeSpecs: new Map(), readingHistory: { close() {} }, AgentCalls, disposeDispatchInbox: terminal => calls.push(['inbox', terminal]), endSkillSession() {}, stopUsageAccount() {},
    routing: { endSession(project, session) { calls.push([project, session]); } }, clearTimeout, broadcast() {}, store: { setRestore() {} },
    restorePlans: new Map(), startupErrors: new Map(), quitting: false, bindDispatchInbox() {}, captureBranch() {},
    report(error) { throw error; }, t: () => '', ...extraDeps });
  return { runtimeDir, files, sessionId, otherId, id, s, sessions, calls, lifecycle, exit() { lifecycle.bindTerminalEvents(s, { id: s.projectId }, {}); onExit({ exitCode: 0 }); } };
}

test('a runtime folder removed from outside does not make terminal cleanup throw in main', t => {
  const f = fixture(t);
  fs.rmSync(f.runtimeDir, { recursive: true, force: true });
  assert.doesNotThrow(() => f.lifecycle.disposeTerminal(f.id));
  assert.equal(f.sessions.has(f.id), false);
});

