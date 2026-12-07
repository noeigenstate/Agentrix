const { createUsageHost } = require('../electron/features/agents/usage-host.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { encodeClaudeCwd, findClaudeSession, listClaudeSessions, promptTitle, READ_BUDGET } = require('../electron/claude-sessions.cjs');
const { TranscriptTail, ActionLog, claudeRecord } = require('../electron/agent-actions.cjs');
const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
const { claudeResumeCommand } = require('../electron/session-restore.cjs');
const { HISTORY_WINDOW } = require('../electron/transcript-window.cjs');
const { agentCommand } = require('../electron/features/agents/agent-command.cjs');
const { agentSettings } = require('../electron/features/agents/agent-settings.cjs');
const { defineMain } = require('./helpers/main-modules.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');

const user = content => ({ type: 'user', uuid: 'prompt', message: { content } });
async function fixture(t, cwd = 'E:\\不负芳华\\project') {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-claude-sessions-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const folder = path.join(home, 'projects', encodeClaudeCwd(cwd));
  await fs.mkdir(folder, { recursive: true });
  const write = async (id, records, when = 1000000) => {
    const file = path.join(folder, `${id}.jsonl`);
    await fs.writeFile(file, records.map(record => JSON.stringify(record)).join('\n') + '\n');
    await fs.utimes(file, when / 1000, when / 1000);
    return file;
  };
  return { home, cwd, folder, write };
}

test('Claude cwd encoding replaces every separator, punctuation and Unicode character separately', () => {
  assert.equal(encodeClaudeCwd('E:\\不负芳华\\pg-worktrees\\bisect\\.test-output\\narrow-claude-1791451017450\\one'),
    'E-------pg-worktrees-bisect--test-output-narrow-claude-1791451017450-one');
  assert.equal(encodeClaudeCwd('/tmp/a_b.c +é😀'), '-tmp-a-b-c----');
});

test('session lookup prefers the encoded project and admits only verified legacy aliases', async t => {
  // An alias folder is admitted by the folder its records name, which is an absolute path of the system that wrote them.
  const f = await fixture(t, process.platform === 'win32' ? undefined : '/srv/不负芳华/project');
  const known = await f.write('known', [{ ...user('hello'), cwd: f.cwd }]);
  const other = path.join(f.home, 'projects', 'edge-encoding'); await fs.mkdir(other);
  await fs.writeFile(path.join(other, 'other.jsonl'), '{}\n');
  assert.equal(await findClaudeSession(f.cwd, 'known', f.home), known);
  assert.equal(await findClaudeSession(f.cwd, 'other', f.home), null);
  await fs.rename(f.folder, path.join(f.home, 'projects', 'legacy-encoding'));
  assert.equal(await findClaudeSession(f.cwd, 'known', f.home), path.join(f.home, 'projects', 'legacy-encoding', 'known.jsonl'));
  assert.equal(await findClaudeSession(f.cwd, 'missing', f.home), null);
  for (const id of ['../other', 'bad\rcommand', '', null]) assert.equal(await findClaudeSession(f.cwd, id, f.home), null);
});

test('titles accept text blocks, trim whitespace and skip metadata, tool results, commands and caveats', () => {
  assert.equal(promptTitle(user('  Fix\n this   project  ')), 'Fix this project');
  assert.equal(promptTitle(user([{ type: 'image' }, { type: 'text', text: 'A prompt' }])), 'A prompt');
  assert.equal(promptTitle(user('好'.repeat(130))).length, 120);
  for (const record of [
    { ...user('meta'), isMeta: true }, { ...user('child'), isSidechain: true },
    { type: 'assistant', message: { content: 'answer' } },
    user([{ type: 'text', text: 'hidden' }, { type: 'tool_result' }]),
    user('<command-name>/resume</command-name>'), user('<command-message>help</command-message>'),
    user('<local-command-stdout>done</local-command-stdout>'), user('<local-command-caveat>hidden</local-command-caveat>'),
    user('[Caveat: The messages below were generated while running local commands.]'), user('Caveat: local commands'), user([]),
  ]) assert.equal(promptTitle(record), '');
});

test('session list extracts the first real prompt, counts records and excludes the current id', async t => {
  const f = await fixture(t);
  await f.write('current', [user('current')], 3000000);
  await f.write('older', [user('old')], 1000000);
  await f.write('newer', [{ ...user('meta'), isMeta: true }, user('<command-name>/model</command-name>'),
    user([{ type: 'tool_result' }]), user('First real prompt'), user('Later prompt'), { type: 'assistant' }], 2000000);
  await fs.writeFile(path.join(f.folder, 'ignore.txt'), 'nothing');
  await fs.mkdir(path.join(f.folder, 'child.jsonl'));
  const list = await listClaudeSessions(f.cwd, 'current', f.home);
  assert.deepEqual(list, [
    { id: 'newer', title: 'First real prompt', updatedAt: 2000000, messages: 6 },
    { id: 'older', title: 'old', updatedAt: 1000000, messages: 1 },
  ]);
});

test('session list takes the newest 30 and missing project folders return an empty list', async t => {
  const f = await fixture(t);
  for (let index = 0; index < 35; index++) await f.write(`session-${index}`, [user(`prompt ${index}`)], 1000000 + index * 1000);
  const list = await listClaudeSessions(f.cwd, null, f.home);
  assert.equal(list.length, 30); assert.equal(list[0].id, 'session-34'); assert.equal(list.at(-1).id, 'session-5');
  assert.deepEqual(await listClaudeSessions('/missing', null, f.home), []);
});

test('large transcripts never read titles beyond 256 KiB and estimate message density', async t => {
  const f = await fixture(t);
  const line = JSON.stringify({ type: 'assistant', message: { content: 'x'.repeat(500) } }) + '\n';
  const records = Math.ceil(READ_BUDGET / Buffer.byteLength(line)) + 30;
  await fs.writeFile(path.join(f.folder, 'large.jsonl'), line.repeat(records) + JSON.stringify(user('Too late to be read')) + '\n');
  await fs.writeFile(path.join(f.folder, 'broken.jsonl'), '{bad json}\n' + JSON.stringify(user('Valid prompt')) + '\n{"type":"user"');
  const list = await listClaudeSessions(f.cwd, null, f.home);
  assert.equal(list.find(item => item.id === 'large').title, '');
  assert.ok(Math.abs(list.find(item => item.id === 'large').messages - records) <= 2);
  assert.equal(list.find(item => item.id === 'broken').title, 'Valid prompt');
  assert.equal(list.find(item => item.id === 'broken').messages, 1);
});

function mainHarness(t, f) {
  const project = { id: 'project', path: f.cwd, kind: 'local' };
  const restore = { cwd: f.cwd, agent: 'claude' };
  let resets = 0;
  const s = { terminalId: 'terminal', projectId: project.id, sessionId: 'pty', sessionKey: 'key', agent: 'claude', cliActive: true,
    actions: new ActionLog(), conversation: new ConversationLog(), promptQueue: { reset() {} }, submissions: { reset() {} } };
  const reset = s.conversation.reset.bind(s.conversation); s.conversation.reset = () => { resets++; reset(); };
  const sessions = new Map([[s.terminalId, s]]);
  const store = { projects: [project], findTerminal: () => ({ record: { restore } }),
    setRestore: (_id, value) => Object.assign(restore, value), expectCompletion() {} };
  // Reads here happen when the test asks: a write told by the file watch (codex-activity.test.cjs) would start one
  // while a large file is still being written.
  const context = vm.createContext({ adapterOf: require('../electron/features/cli-adapters/registry.cjs').adapterOf, path, sessions, store,
    readingHistory: { summary: () => null, close() {} }, prepareReading: async () => {}, TranscriptTail, AgentCalls: require('../electron/features/agents/agent-calls.cjs').AgentCalls, createInterventions: require('../electron/features/agents/interventions.cjs').createInterventions, monitorActivity: (read, changed, options) => monitorActivity(read, changed, { ...options, watch: null }), claudeConversation, claudeRecord,
    claudeConfigDir: () => f.home, findClaudeSession: (cwd, id) => findClaudeSession(cwd, id, f.home),
    describeActions() {}, routing: null, findProject: () => project, broadcast() {}, scheduleState() {}, acceptShellEvent: () => true, startHookLaunch() {}, noteSettings() {}, readEvery: () => 1000,
    startSkillSession() {}, endSkillSession() {},
    ...require('../electron/features/agents/agent-usage.cjs'), claudeAccount: async () => null, setInterval: (run, ms) => setInterval(run, ms).unref(), clearInterval, agentCommand: require('../electron/features/agents/agent-command.cjs').agentCommand,
    claudeAccounts: { account: null, setActive() {}, refresh() {} }, claudeAccountFiles: () => [],
    quitting: false, Date, claudeResumeCommand, restorePlans: new Map(), agentCommand, sshHandoff: async () => false,
    // The handoff of earlier work is written on start (handoff.cjs, tested on its own).
    writeHandoff: async () => false, handoffFile: id => path.join(f.home, 'handoff', `${id}.md`), memoryDir: () => path.join(f.home, 'memory'), scrubProjectSkills: async () => [],
  });
  Object.assign(context, createDispatchIntake(context));
  const usageHost = createUsageHost(context);
  Object.assign(context, usageHost);
  defineMain(context, 'followClaude', 'followClaudeSession', 'publishCliState', 'acceptDispatchEvent');
  context.now = context.Date?.now;
  Object.assign(context, createShellEvents(context));
  Object.assign(context, createTerminalLifecycle(context));
  t.after(() => { s.activityMonitor?.stop(); usageHost.disposeClaudeAccounts(); });
  return { project, s, store, sessions, context, restore, resets: () => resets };
}

function activityHarness(t, f) {
  const h = mainHarness(t, f);
  h.project.seenEvents = [];
  h.s.promptQueue.finish = () => {};
  h.store.complete = () => false;
  Object.assign(h.context, {
    summarizeTask: () => '', isLocalAgentCommand: () => false, notifyCompletion() {},
    promptText: require('../electron/prompt-queue.cjs').promptText,
    memoryFolder: () => f.cwd, roundsOf: () => [], remember: async () => {},
    setTimeout: () => ({ unref() {} }),
  });
  defineMain(h.context, 'applyActivity', 'claudeActivity');
  h.context.openCodexFromShell = createShellEvents(h.context).openCodexFromShell;
  return h;
}

const pendingTool = id => ({ type: 'assistant', uuid: id, message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: `${id}.txt` } }] } });

