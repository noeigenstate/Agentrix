// What a member may do is main's decision, by the pane that starts it: the real helper, control channel and registration, with the
// repository's stand-in Codex, whose helper chooses the sandbox by itself (dispatch-registration.cjs, integration/dispatch.cjs).
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { connectDispatchControl, createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');
const { coordinationTeam } = require('../electron/features/team/team.cjs');
const { run } = require('../integration/dispatch.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const PEER = path.join(__dirname, 'fixtures/codex-app-server.cjs');
const PANES = { researcher: 'talk', manager: 'p' };

async function project(t, answer = result => result) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-rights-'))), cwd = path.join(root, 'project');
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  const saved = { id: 'p', kind: 'local', path: cwd, positions: PANES, terminals: [{ id: 'talk' }] };
  const sessions = new Map(Object.values(PANES).map(id => [id, { terminalId: id, agent: 'claude', cliActive: true, sessionKey: randomUUID(), controlCapability: randomUUID() }]));
  const deps = { sessions, store: { findTerminal: () => ({ project: saved }) }, locateTeam: async () => ({ status: 'outside_git' }), routing: { seatsInfo: () => ({ conductor: true, roles: [] }) } };
  const control = createDispatchControl({ resolveRun: async registration => answer(await resolveRegistration(deps, registration)) });
  t.after(() => control.close());
  const { address } = await control.listen();
  return { root, cwd, address, sessions };
}

// Starts one Codex member of the position's pane. Resolves to what Codex was asked for, its brief, and its entry on the team's board.
async function member({ root, cwd: folder, address, sessions }, position, { cwd = folder, flags = ['--allow', 'src/**'] } = {}) {
  const at = fs.mkdtempSync(path.join(root, 'run-')), file = name => path.join(at, name), { sessionKey, controlCapability } = sessions.get(PANES[position]);
  fs.writeFileSync(file('boot.json'), JSON.stringify({ projectId: PANES[position], projectPath: folder, sessionKey, controlAddress: address, controlCapability, pipeName: 'none' }), { mode: 0o600 });
  fs.writeFileSync(file('brief.md'), 'Synthetic task');
  let peer, entry;
  const env = { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: file('boot.json'), AGENTRIX_DATA_DIR: file('data'), AGENTRIX_STANDALONE_TEAM_ROOT: root,
    CODEX_HOME: at, SYNTHETIC_CODEX_LOG: file('rpc') };
  const done = run(['codex', '--role', 'exec', '--title', 'member', '--model', 'gpt-6.1-sol', '--effort', 'high', '--cwd', cwd, '--brief', file('brief.md'), '--out', file('out.md'), ...flags],
    { env, stdout: { write() {} }, openMemory: () => ({ available: false, reason: 'fixture' }), resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [PEER, ...args] }),
      launch: (...args) => { entry = coordinationTeam(cwd, { env }).team.live()[0]; return peer = spawn(...args); } });
  // A request without parameters only asks whether Codex knows the method.
  const requests = () => fs.existsSync(file('rpc')) ? fs.readFileSync(file('rpc'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const sent = method => requests().find(request => request.method === method && Object.keys(request.params).length)?.params;
  try {
    await waitFor(() => sent('turn/start'), 'the member’s first turn');
    return { thread: sent('thread/start'), brief: sent('turn/start').input[0].text, entry };
  } finally { peer?.kill(); await done; }
}
const rights = ({ thread, brief, entry }) => ({ full: thread.sandbox === 'danger-full-access', files: brief.includes('src/**'), told: brief.includes('This task is read-only'),
  board: [entry.readOnly, entry.allow] });
const READS = { full: false, files: false, told: true, board: [true, []] }, WRITES = { full: true, files: true, told: false, board: [false, ['src/**']] };

test('a Codex member the Researcher’s pane starts only reads, whatever its helper was told; the manager’s keeps what it was given', async t => {
  const h = await project(t);
  assert.deepEqual(rights(await member(h, 'researcher')), READS);
  assert.deepEqual(rights(await member(h, 'researcher', { flags: [] })), READS);
  assert.deepEqual(rights(await member(h, 'manager')), WRITES);
  assert.deepEqual(rights(await member(h, 'manager', { flags: ['--read-only'] })), READS, 'main’s answer widens nothing');
});

test('a folder main refuses to bind gives the Researcher’s member no more', async t => {
  const h = await project(t), cwd = path.join(h.root, 'elsewhere');
  fs.mkdirSync(cwd);
  assert.deepEqual(rights(await member(h, 'researcher', { cwd })), READS);
  assert.deepEqual(rights(await member(h, 'manager', { cwd })), WRITES);
});

test('an older main says nothing and an older helper hears nothing: both go on as before', async t => {
  const old = await project(t, ({ readsOnly: _unknown, ...result }) => result);
  assert.deepEqual(rights(await member(old, 'researcher')), WRITES);
  const h = await project(t), { sessionKey, controlCapability: capability } = h.sessions.get('talk'), told = [];
  const connect = more => connectDispatchControl({ address: h.address, runId: randomUUID(), projectId: 'talk', sessionKey, capability, cwd: h.cwd, agent: 'codex', allow: ['src/**'], ...more });
  for (const client of [await connect(), await connect({ onReadOnly: () => told.push('reads') })]) {
    assert.equal(client.connected, true);
    client.close();
  }
  assert.deepEqual(told, ['reads']);
});
