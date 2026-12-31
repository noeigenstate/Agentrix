// A member main narrows to reading as it starts (dispatch-registration.cjs) is still stopped and written to: the real helper, control channel,
// registration and board with the repository's stand-in Codex, in Git and in a project without it.
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');
const { createInterventions } = require('../electron/features/agents/interventions.cjs');
const { RunInbox } = require('../electron/features/team/inbox.cjs');
const { coordinationTeam } = require('../electron/features/team/team.cjs');
const { locateTeam } = require('../electron/features/team/team-locate.cjs');
const { createTeamFolders } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { run } = require('../integration/dispatch.cjs');

const PEER = path.join(__dirname, 'fixtures/codex-app-server.cjs');
const ENDED = /已结束/;

function project(t, git) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-narrowed-')));
  const ends = [];
  t.after(async () => {
    for (const end of ends) await end();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const cwd = path.join(root, 'project'), dataDir = path.join(root, 'data'), temporary = path.join(root, 'temporary');
  for (const dir of [path.join(cwd, 'src'), dataDir, temporary]) fs.mkdirSync(dir, { recursive: true });
  if (git) execFileSync('git', ['init', '-q'], { cwd, stdio: 'ignore', windowsHide: true });
  const saved = { id: 'p', kind: 'local', path: cwd, positions: { researcher: 'talk', manager: 'p' }, terminals: [{ id: 'talk' }] };
  const folders = createTeamFolders({ dataDir, projects: () => [saved], projectOf: () => saved, report: error => { throw error; }, temporary });
  const bootstrap = path.join(fs.mkdtempSync(path.join(dataDir, 'runtime-')), 'pane.json');
  const write = fields => fs.writeFileSync(bootstrap, JSON.stringify({ projectId: 'talk', projectPath: cwd, ...folders.open(saved), ...fields }), { mode: 0o600 });
  write({});
  const env = { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: bootstrap, PATH: git ? process.env.PATH : '', CODEX_HOME: path.join(root, 'home') };
  const api = (id, pushControl) => {
    const target = { terminalId: 't', callId: `dispatch:${id}`, parentSessionId: 'lead', confirmed: true, done: false, route: 'dispatch', runId: id,
      title: 'Synthetic', cwd, projectPath: cwd, local: true };
    const made = createInterventions({ resolve: () => target, pushControl, teamFolder: folders.folderOf });
    return { stop: options => made.stopAgent('t', target.callId, options), say: text => made.interveneAgent('t', target.callId, text) };
  };
  return { root, cwd, ends, saved, write, env, api, team: () => coordinationTeam(cwd, { create: true, env }).team };
}

// A writer by its own arguments, started from the Researcher's pane: main answers its registration with "only reads".
async function member(f) {
  const session = { terminalId: 'talk', agent: 'claude', cliActive: true, sessionKey: randomUUID(), controlCapability: randomUUID() };
  const deps = { sessions: new Map([['talk', session]]), store: { findTerminal: () => ({ project: f.saved }) }, locateTeam, routing: { seatsInfo: () => ({ conductor: true, roles: [] }) } };
  const control = createDispatchControl({ pushMs: 2 ** 31 - 1, resolveRun: registration => resolveRegistration(deps, registration) });
  f.ends.push(() => control.close());
  const { address } = await control.listen(), brief = path.join(f.root, 'brief.md'), out = path.join(f.root, 'answer.md');
  f.write({ sessionKey: session.sessionKey, controlAddress: address, controlCapability: session.controlCapability, pipeName: address + '-unused' });
  fs.writeFileSync(brief, 'Synthetic task');
  const started = Promise.withResolvers(), ready = Promise.withResolvers();
  const result = run(['codex', '--role', 'exec', '--title', 'Synthetic', '--model', 'synthetic-model', '--effort', 'high', '--cwd', f.cwd, '--brief', brief, '--out', out, '--allow', 'src/**'], {
    env: { ...f.env, SYNTHETIC_CODEX_MODE: 'worker' }, stdout: { write() {} }, openMemory: () => ({ available: false, reason: 'fixture' }),
    onEvent: event => { if (event.type === 'dispatch.started') started.resolve(event.id); },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [PEER, ...args] }),
    launch(file, args, options) {
      const peer = spawn(file, args, { ...options, stdio: [...options.stdio, 'ipc'] });
      f.ends.unshift(async () => { if (peer.exitCode === null && peer.signalCode === null) peer.kill('SIGKILL'); await result; });
      return peer.once('message', message => { if (message === 'turn-ready') ready.resolve(peer); });
    },
  });
  const [id, peer] = await Promise.race([Promise.all([started.promise, ready.promise]), result.then(code => assert.fail(`ended with ${code}`))]);
  return { id, peer, result, out, api: f.api(id, control.pushControl) };
}

const acts = { stop: api => api.stop(), 'stop at quit': api => api.stop({ noResume: true }), message: api => api.say('Owner correction') };
for (const git of [true, false]) for (const [name, act] of Object.entries(acts)) {
  test(`a ${name} reaches a narrowed member at work ${git ? 'in Git' : 'outside Git'}`, { timeout: 60000 }, async t => {
    const f = project(t, git), { id, peer, result, out, api } = await member(f), team = f.team();
    const [row] = team.live();
    assert.deepEqual([row.id, row.readOnly, row.allow, row.controls], [id, true, [], true]);
    const receipt = await act(api);
    assert.ok(['delivered', 'consumed'].includes(receipt.status), JSON.stringify(receipt));
    if (name === 'message') peer.send('complete-turn');
    assert.equal(await result, name === 'message' ? 0 : 1);
    if (name === 'message') assert.equal(fs.readFileSync(out, 'utf8'), 'Owner correction');
    assert.deepEqual(team.live(), [], 'the row went with the run');
    await assert.rejects(api.stop(), error => ENDED.test(error.message) && error.runEnded === true);
  });
}

async function registered(t) {
  const f = project(t, true), team = f.team(), id = randomUUID();
  const options = { title: 'Synthetic', role: '执行', agent: 'codex', model: 'm', cwd: f.cwd, allow: ['src/**'], seat: 'exec' };
  const register = () => team.register(options, id);
  register();
  return { team, id, register, inbox: new RunInbox(team, id), api: f.api(id), row: () => team.live()[0] };
}

test('narrowing changes its own fields alone, also of a run a stop is closing, and brings no ended run back', async t => {
  const f = await registered(t);
  await f.inbox.open();
  await f.inbox.readyRoom('room', 'exec');
  await f.api.stop({ noResume: true });
  const before = f.row();
  f.team.narrow(f.id);
  assert.deepEqual(f.row(), { ...before, readOnly: true, allow: [] });
  assert.deepEqual([before.controls, before.closing, before.room], [true, true, 'room']);
  f.team.release(f.id);
  assert.throws(() => f.team.narrow(f.id), { code: 'ENOENT' });
  assert.deepEqual(f.team.live(), []);
});

test('a run at work is never said to have ended: not begun, closing, or without its channel', async t => {
  const f = await registered(t), refused = (act, words, runEnded) => assert.rejects(act(), error => {
    assert.match(error.message, words);
    assert.doesNotMatch(error.message, ENDED);
    // Asked again by who ends a conversation's members (close-roles.cjs) until the inbox opens or the run is over.
    assert.equal(!!error.runEnded, runEnded);
    return true;
  });
  await refused(f.api.stop, /还没准备好/, true);
  await refused(() => f.api.say('看一下'), /还没准备好/, false);
  await f.inbox.open();
  await f.api.stop({ noResume: true });
  await refused(f.api.stop, /未能确认角色已经停止/, true);
  // As a helper of beta.20 leaves its row.
  f.register();
  await refused(f.api.stop, /没有接上消息通道.*不能单独停下/, false);
  await refused(() => f.api.say('看一下'), /没有接上消息通道.*没有送达/, false);
  f.team.release(f.id);
  await assert.rejects(f.api.stop(), error => error.message === '角色已结束。' && error.runEnded === true);
});
