const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { createRoleArtifacts, readRoleBinding } = require('../integration/role-artifacts.cjs');
const { leadRunRegistry, readLeadRolesSync } = require('../electron/features/agents/lead-runs.cjs');
const { createTerminalRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { ended: endedEvent, running } = require('./helpers/dispatch-events.cjs');

// A pane's bootstrap (one conversation's signing key) beside a project, and the role temp folder.
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-lead-notified-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectPath = path.join(root, 'project'), runtime = path.join(root, 'runtime'), temp = path.join(root, 'temp');
  // The pane's runtime folder is the owner's alone: lead-runs refuses a bootstrap in a folder others can enter.
  for (const dir of [projectPath, runtime, temp]) fs.mkdirSync(dir, { mode: 0o700 });
  const bootstrap = path.join(runtime, 'pane.json');
  const sign = () => {
    fs.writeFileSync(bootstrap, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'pane', projectPath, sessionKey: randomUUID(), pipeName: 'x' }),
      { mode: 0o600 });
    fs.writeFileSync(bootstrap + '.mode.env', 'format=agentrix.session-mode\nversion=1\nmode=conductor\n', { mode: 0o600 });
  };
  sign();
  return { root, projectPath, temp, bootstrap, restart: sign };
}

// Main's room launch: the owner's run, signed into the pane's manifest with the owner's message.
async function ownerRun(fx, answer) {
  const artifacts = await createRoleArtifacts(fx.temp), id = randomUUID(), out = path.join(artifacts.folder, 'answer.md');
  const entry = { id, seat: 'reviewer', title: '审查 · 回答主人', cwd: fx.projectPath, out, artifacts, agent: 'claude', allow: [], readOnly: true,
    calledAt: Date.now(), observedStartAt: Date.now(), ownerMessageId: randomUUID() };
  await leadRunRegistry(fx.bootstrap, fx.temp, new Map(), Date.now, readRoleBinding).save([entry]);
  if (answer !== undefined) fs.writeFileSync(out, answer);
  return entry;
}

function leadTools(fx, ended = new Set()) {
  const engine = async (args, { onEvent, onTiming }) => {
    for (const id of args.slice(1, args.indexOf('--cwd'))) {
      onTiming({ id, startedAt: Date.now() - 1000, ...(ended.has(id) && { endedAt: Date.now() }) });
      onEvent(ended.has(id) ? endedEvent(id) : running(id));
    }
  };
  return createRoleTools({ env: { AGENTRIX_BOOTSTRAP: fx.bootstrap }, cwd: fx.projectPath, engine, tempRoot: fx.temp }).tools;
}

test('the lead reads a run the owner called, sees it marked as the owner’s, and cannot stop or answer it', async t => {
  const fx = fixture(t), running = await ownerRun(fx), done = await ownerRun(fx, 'The owner’s answer');
  const tools = leadTools(fx, new Set([done.id]));
  const { roles } = await tools.roles_status();
  assert.deepEqual(roles.map(role => [role.id, role.calledBy]).sort(), [[done.id, 'owner'], [running.id, 'owner']].sort());
  const result = await tools.role_result({ id: done.id });
  assert.equal(result.answer, 'The owner’s answer');
  assert.equal(result.calledBy, 'owner');
  await assert.rejects(tools.stop_role({ id: running.id }), /called by the owner directly/);
  await assert.rejects(tools.answer_role({ id: running.id, wait: randomUUID(), choice: 1 }), /called by the owner directly/);
});

test('a result whose answer is empty returns the answer file, and says so', async t => {
  const fx = fixture(t), run = await ownerRun(fx, 'Written to the answer file');
  fs.writeFileSync(path.join(run.artifacts.folder, 'result.json'), JSON.stringify({ format: 'agentrix.role-result', version: 1, runId: run.id,
    source: 'final-text', answer: '', needsDecision: null, needsApproval: [], findings: [], calls: 0, at: Date.now() }), { mode: 0o600 });
  const result = await leadTools(fx, new Set([run.id])).role_result({ id: run.id });
  assert.equal(result.answer, 'Written to the answer file');
  assert.equal(result.answerSource, 'answer-file');
  assert.equal(result.notice, '未调用 finish_role');
});

test('a run told to a resumed conversation under its previous manifest is taken into the new one before the lead is told', async t => {
  const fx = fixture(t), run = await ownerRun(fx, 'Answer from before the restart');
  const [lead] = readLeadRolesSync(fx.bootstrap, { terminalId: 'pane', recovery: true });
  const thread = 'thread-1', written = [];
  // The notice record carried the run over from the conversation before the restart; the restart signed a new manifest.
  fs.mkdirSync(path.join(fx.root, 'terminal-role-notices'));
  fs.writeFileSync(path.join(fx.root, 'terminal-role-notices', 'pane.json'),
    JSON.stringify({ version: 1, runs: [{ id: run.id, cwd: fx.projectPath, thread, lead }], notices: [] }));
  fx.restart();
  await assert.rejects(leadTools(fx).role_result({ id: run.id }), /No role run/);

  const s = {
    terminalId: 'pane', sessionId: 'pty', sessionKey: JSON.parse(fs.readFileSync(fx.bootstrap, 'utf8')).sessionKey, bootstrapFile: fx.bootstrap,
    agent: 'claude', cliActive: true, nativeStructured: false, status: 'running', claudeSessionId: thread,
    cliState: { sessionId: 'pty', state: 'idle', phase: 'ready', queue: 0 }, roleNoticeScreen: { sessionId: 'pty', inputPresent: true },
    roleNoticeKeyAt: 0, roleNoticeOutputAt: 0, terminal: { write: data => written.push(data) },
  };
  const notices = createTerminalRoleNotices({ directory: fx.root, now: () => Date.now() + 1000, sessions: new Map([['pane', s]]),
    routing: { seatsInfo: () => ({ conductor: true }) }, readRoleReceipt: async () => ({ id: run.id, settled: true, exitCode: 0 }),
    report: assert.ifError });
  await notices.pollTerminalRoles(s, { id: 'proj', kind: 'local', path: fx.projectPath });
  assert.equal(written.length, 1, 'the lead is told once');
  assert.ok(written[0].includes(run.id));
  const result = await leadTools(fx, new Set([run.id])).role_result({ id: run.id });
  assert.equal(result.answer, 'Answer from before the restart');
  assert.equal(result.calledBy, 'owner');
});
