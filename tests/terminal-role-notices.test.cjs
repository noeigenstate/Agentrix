const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createTerminalRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { leadRunRegistry, roleEndText, roleWaitText } = require('../electron/features/agents/lead-runs.cjs');
const { defineMain } = require('./helpers/main-modules.cjs');
const { promptText } = require('../electron/prompt-queue.cjs');
const { isLocalAgentCommand } = require('../electron/agent-commands.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const http = require('node:http');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-role-notices-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const project = { id: 'project', kind: 'local', path: directory }, inputs = [], enters = [], roles = [], receipts = new Map();
  let now = 10000, conductor = true, phase = 'stable', broadcasts = 0;
  const screen = { sessionId: 'pty', inputPresent: true };
  const s = { terminalId: 'pane', sessionId: 'pty', cliProviderId: 'thread', cliActive: true, agent: 'claude', status: 'running',
    roleNoticeScreen: screen, cliState: { sessionId: 'pty', state: 'idle', phase: 'ready' },
    claudeTranscript: {}, roleNoticeTranscriptRead: true, activityMonitor: { async poll() {} }, promptQueue: { list: () => [] },
    // A batch is typed as one paste; the Enter that sends it goes by itself (enters).
    terminal: { write: data => (data === '\r' ? enters : inputs).push(data) } };
  const sessions = new Map([[s.terminalId, s]]);
  const create = extra => createTerminalRoleNotices({ sessions, now: () => now, directory, broadcast: () => { broadcasts++; },
    routing: { seatsInfo: () => ({ conductor }) }, nativeSessions: { switchState: () => ({ phase }) },
    readLeadRoles: async () => roles.slice(), readRoleReceipt: async (_cwd, id) => receipts.get(id), report: assert.ifError, ...extra });
  const add = receipt => { const id = randomUUID(); roles.push({ id, cwd: directory }); receipts.set(id, receipt); return id; };
  const advance = () => { now += 1000; };
  const frame = () => { s.roleNoticeScreen = { ...screen }; advance(); };
  return { s, project, directory, inputs, enters, roles, receipts, add, create, advance, frame, now: () => now, conductor: value => { conductor = value; },
    phase: value => { phase = value; }, broadcasts: () => broadcasts };
}
// A Claude Code lead in a turn: its working line and queue hint on screen, owner messages waiting in its queue.
const busy = f => {
  Object.assign(f.s.cliState, { state: 'working', phase: 'working' });
  f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, busy: true, queueShown: true };
  Object.assign(f.s, { conversation: { queue: [{}] }, promptQueue: { list: () => [{ state: 'queued' }] },
    completionWork: { reading: true } });
};

const finished = { settled: true, ended: { reason: 'exit', exitCode: 0 } };
const prompt = data => {
  assert.ok(data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~'), 'a batch is one paste, its Enter apart');
  return data.slice('\x1b[200~'.length, -'\x1b[201~'.length);
};
// What Claude Code records for a long paste: the typed text inside its paste block.
const pasted = text => `\n\n<pasted_content id="9f5e">\n${text}\n</pasted_content id="9f5e">\n`;
const TAG = /^\[Agentrix notice [\da-f-]{36}\] /;

// The screen Claude Code draws, as the renderer reports it: each change a newer revision.
const draw = (f, facts) => { f.s.roleNoticeScreen = { ...f.s.roleNoticeScreen, ...facts, revision: (f.s.roleNoticeScreen.revision ?? 0) + 1 }; };
// A multi-line handback naming a file: Claude Code reads such a paste in its own time and loses an Enter sent with it.
const handback = { seat: 'backend', needsApproval: [], needsDecision: [],
  answer: '**修好了。**\n\n' + '结论说明。'.repeat(100) + '\n\nC:\\fixture\\report\\setup-error.png' };

// A working lead whose Claude Code transcript main reads as it does over SSH: `write` adds records and reads them once.
function leadTranscript(f, delivery) {
  const records = [], clock = class extends Date { static now() { return f.now(); } };
  Object.assign(f.s, { projectId: f.project.id, activitySince: 0, activityInputAt: 0, promptQueue: { finish() {}, list: () => [] },
    actions: { settle() {} }, conversation: { settle() {}, list: [], endHistory() {} } });
  Object.assign(f.s.cliState, { state: 'working', phase: 'working' });
  f.s.terminal.request = async () => ({ records, historyDone: true });
  f.s.activityMonitor.stop = () => {};
  const deps = { sessions: new Map([[f.s.terminalId, f.s]]), Date: clock, setTimeout: () => ({ unref() {} }), broadcast() {}, scheduleState() {},
    store: { projects: [f.project] }, isLocalAgentCommand, promptText, recordMemoryRound() {}, usageHistory() {}, claudeConversation() {},
    describeActions() {}, claudeRecord() {}, noteSettings() {}, monitorActivity: read => ({ poll: read, stop() {} }),
    terminalRolePrompt: delivery.terminalRolePrompt, terminalRoleDropped: delivery.terminalRoleDropped,
    terminalRolePulled: delivery.terminalRolePulled,
    callsOf: () => ({ setFolder() {}, bindBackground() {}, backgroundRecord() {}, remoteRecords() {}, remoteSubagents: () => [], stopSubagents() {} }) };
  Object.assign(deps, createClaudeActivity(deps));
  deps.followClaude({ ...f.project, kind: 'ssh' }, f.s, { sessionId: 'thread', transcriptPath: '/fixture/thread.jsonl' });
  return async (...added) => {
    for (const record of added) { f.advance(); records.push({ sessionId: 'thread', timestamp: new Date(f.now()).toISOString(), ...record }); }
    await f.s.activityMonitor.poll();
  };
}
const queueOp = (operation, extra) => ({ type: 'queue-operation', operation, ...extra });
const DROPS = { clear: () => queueOp('clear'), popAll: () => queueOp('popAll'),
  cleared_on_cancel: content => queueOp('remove', { reason: 'cleared_on_cancel', content }),
  dropped_by_hook: content => queueOp('remove', { reason: 'dropped_by_hook', content }) };

// Claude Code's UserPromptSubmit HTTP hook for this pane, answered by the hook server.
function submitPrompt(port, prompt) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: '/h/pane/UserPromptSubmit', method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agentrix-key': 'key' } }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve(JSON.parse(text).hookSpecificOutput?.additionalContext ?? null));
    });
    request.on('error', reject);
    request.end(JSON.stringify({ session_id: 'thread', prompt_id: 'p', prompt }));
  });
}

