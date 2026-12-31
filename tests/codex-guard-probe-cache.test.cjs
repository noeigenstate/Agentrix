// The guard probe (an ephemeral thread that reads the process-name stop guard's key and hash) runs once per Codex program,
// version and hook, then each later thread, in this process or another one's helper, is trusted from the kept result.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime, ROLE_INSTRUCTIONS } = require('../electron/features/codex-app-server/index.cjs');
const { createGuardCache } = require('../electron/features/codex-app-server/process-guard.cjs');

const PROCESS_GUARD = { command: process.execPath, args: ['dispatch.cjs', 'guard-command'] };
let servers = 0;

// An app-server answering in memory, as a real process would be named: `spawnfile` is the program it runs.
function codexServer({ program, version = '0.177.1', trusted = true, folderHooks = [{ key: 'owner-hook', source: 'user' }] }) {
  const calls = [], cwd = os.tmpdir(), thread = `thread-${++servers}`;
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.spawnfile = program;
  const send = message => child.stdout.write(JSON.stringify(message) + '\n');
  child.stdin = new Writable({ write(chunk, _encoding, callback) {
    const { id, method, params } = JSON.parse(chunk.toString());
    calls.push({ method, params });
    if (id != null) queueMicrotask(() => answer(id, method, params));
    callback();
  } });
  function answer(id, method, params) {
    const sandbox = { 'danger-full-access': 'dangerFullAccess', 'read-only': 'readOnly' }[params?.sandbox] || 'dangerFullAccess';
    if (method === 'initialize') send({ id, result: { userAgent: `codex_cli_rs/${version}` } });
    else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) send({ id, error: { code: -32602, message: 'Required threadId' } });
    else if (method === 'hooks/list' && params.cwds) send({ id, result: { data: [{ cwd, hooks: folderHooks }] } });
    else if (method === 'hooks/list') {
      const probe = calls.find(call => call.method === 'thread/start' && call.params.ephemeral).params.config;
      const own = { key: 'agentrix-guard', source: 'sessionFlags', eventName: 'preToolUse', command: probe['hooks.PreToolUse'][0].hooks[0].command, currentHash: 'sha256:guard' };
      send({ id, result: { data: [{ cwd, hooks: [...folderHooks, ...trusted ? [own] : []] }] } });
    } else if (method === 'thread/start') send({ id, result: { thread: { id: params.ephemeral ? 'probe-thread' : thread }, cwd,
      sandbox: { type: sandbox }, approvalPolicy: params.approvalPolicy ?? 'never', approvalsReviewer: 'user' } });
    else send({ id, result: {} });
  }
  const probed = () => calls.some(call => call.method === 'thread/start' && call.params.ephemeral);
  const started = () => calls.filter(call => call.method === 'thread/start' && !call.params.ephemeral).at(-1).params;
  return { child, calls, cwd, probed, started };
}

async function start(t, server, guardCache, spec = { owner: 'dispatch', allow: ['**'] }) {
  const unavailable = [];
  const session = createCodexRuntime({ resolveExecutable: async () => 'codex', spawnProcess: () => server.child, stopChild: async () => {},
    processGuard: PROCESS_GUARD, onGuardUnavailable: reason => unavailable.push(reason), guardCache }).create({ cwd: server.cwd, env: {}, ...spec }, () => {});
  t.after(() => session.close());
  await session.start();
  return unavailable;
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-guard-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const program = path.join(root, 'codex.exe');
  fs.writeFileSync(program, 'program');
  return { program, folder: path.join(root, 'cache') };
}
const TRUSTED = { 'owner-hook': { enabled: false }, 'agentrix-guard': { trusted_hash: 'sha256:guard' } };

test('a guard probe that succeeded is not repeated for the same program, version and hook, in this process or the next', async t => {
  const { program, folder } = fixture(t);
  const first = codexServer({ program });
  await start(t, first, createGuardCache({ directory: folder }));
  assert.equal(first.probed(), true);
  assert.deepEqual(first.started().config['hooks.state'], TRUSTED);
  // Another helper process: a new cache over the same folder.
  const second = codexServer({ program });
  assert.deepEqual(await start(t, second, createGuardCache({ directory: folder })), []);
  assert.equal(second.probed(), false, 'no probe thread');
  assert.deepEqual(second.started().config['hooks.state'], TRUSTED, 'the thread trusts the guard all the same');
  // An owner's session is guarded as before.
  const owner = codexServer({ program });
  await start(t, owner, createGuardCache({ directory: folder }), { owner: 'gui', permissions: 'full' });
  assert.equal(owner.probed(), false);
  assert.deepEqual(owner.started().config['hooks.state'], TRUSTED);
});

test('a new Codex version or a changed program file probes again; a failed probe keeps nothing', async t => {
  const { program, folder } = fixture(t);
  const cache = createGuardCache({ directory: folder });
  await start(t, codexServer({ program }), cache);
  const updated = codexServer({ program, version: '0.178.0' });
  await start(t, updated, cache);
  assert.equal(updated.probed(), true, 'a new version probes');
  fs.utimesSync(program, new Date(2000, 0, 1), new Date(2000, 0, 1));
  const replaced = codexServer({ program, version: '0.178.0' });
  await start(t, replaced, cache);
  assert.equal(replaced.probed(), true, 'a program file changed in place probes');

  const other = fixture(t), failing = createGuardCache({ directory: other.folder });
  assert.deepEqual(await start(t, codexServer({ program: other.program, trusted: false }), failing), ['hook_untrusted']);
  const retried = codexServer({ program: other.program });
  await start(t, retried, failing);
  assert.equal(retried.probed(), true, 'the failure was not kept');
});

test('a kept guard key that names one of the folder\'s own hooks is not trusted: the probe runs', async t => {
  const { program, folder } = fixture(t);
  const cache = createGuardCache({ directory: folder });
  await start(t, codexServer({ program }), cache);
  const clash = codexServer({ program, folderHooks: [{ key: 'agentrix-guard', source: 'project' }] });
  await start(t, clash, cache);
  assert.equal(clash.probed(), true);
});

test('a session whose program is not known, such as a stand-in in memory, is probed every time', async t => {
  const { folder } = fixture(t);
  const cache = createGuardCache({ directory: folder });
  for (let index = 0; index < 2; index++) {
    const server = codexServer({ program: undefined });
    await start(t, server, cache);
    assert.equal(server.probed(), true);
  }
});

test('a kept file that is not the cache\'s own shape is ignored', async t => {
  const { program, folder } = fixture(t);
  await start(t, codexServer({ program }), createGuardCache({ directory: folder }));
  for (const name of fs.readdirSync(folder)) fs.writeFileSync(path.join(folder, name), JSON.stringify({ format: 'other', trust: { key: 'x', hash: 'y' } }));
  const server = codexServer({ program });
  await start(t, server, createGuardCache({ directory: folder }));
  assert.equal(server.probed(), true);
});

test('a dispatched role is told to skip Codex\'s progress updates; an owner\'s session keeps its own instructions', async t => {
  const { program, folder } = fixture(t);
  const role = codexServer({ program });
  await start(t, role, createGuardCache({ directory: folder }));
  assert.ok(role.started().config.developer_instructions.startsWith(ROLE_INSTRUCTIONS));
  assert.match(ROLE_INSTRUCTIONS, /no intermediary updates/i);
  const owner = codexServer({ program });
  await start(t, owner, createGuardCache({ directory: folder }), { owner: 'gui', permissions: 'full', context: 'LOCAL_NOTE' });
  assert.equal(owner.started().config.developer_instructions, 'LOCAL_NOTE');
});
