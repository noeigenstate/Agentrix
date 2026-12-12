require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerClaudeWorker, registerAgyWorker } = require('../electron/features/native-session/worker.cjs');
const { adapterOf, adapterOfModel } = require('../electron/features/cli-adapters/registry.cjs');
const { SHIM_MARKER } = require('../electron/shared/agentrix-shims.cjs');

// Another Agentrix's shim folder, as its planner's terminal names it, and the user's own folders beside it.
function outerPlanner(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-role-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shims = path.join(root, 'shims'), own = path.join(root, 'own');
  fs.mkdirSync(path.join(shims, 'hooks'), { recursive: true }); fs.mkdirSync(own);
  fs.writeFileSync(path.join(shims, SHIM_MARKER), '');
  const userBashEnv = path.join(own, 'bashrc');
  const env = { PATH: [shims, own].join(path.delimiter), AGENTRIX_SHIMS: shims, BASH_ENV: path.join(shims, 'hooks', 'bash-env.sh'),
    AGENTRIX_SHIM_USER_BASH_ENV: userBashEnv, ZDOTDIR: path.join(shims, 'hooks', 'zsh'), AGENTRIX_SHIM_NODE: process.execPath,
    AGENTRIX_DISPATCH_DEPTH: '1', AGENTRIX_RUN_ID: 'outer-run', AGENTRIX_RUN_PROOF: 'outer-proof', KEEP: 'kept' };
  return { root, shims, own, userBashEnv, env };
}

// The environment a Claude role's session is created with, from the env main hands the worker.
async function claudeRoleEnv(source, cwd) {
  let handler, spec;
  const claude = { refreshAvailability: async () => {}, apiState: () => ({ status: 'ready' }), route: () => ({ billing: 'api' }),
    create: async value => { spec = value; throw new Error('synthetic stop after create'); } };
  registerClaudeWorker({ control: { onRequest(_name, fn) { handler = fn; } }, claude, env: () => source });
  const run = { runId: 'claude-role', projectId: 'project', cwd, worktree: cwd, allow: ['**'], readOnly: false };
  await assert.rejects(handler(run, { prompt: 'Synthetic task' }, { emit() {}, onControl: () => () => {} }), /synthetic stop/);
  return spec.env;
}

async function agyRoleEnv(source, cwd) {
  let handler, spec;
  registerAgyWorker({ control: { onRequest(_name, fn) { handler = fn; } }, adapterOf, adapterOfModel, env: () => source,
    runtimeOf: () => ({ create: async value => { spec = value; throw new Error('synthetic stop after create'); } }) });
  const run = { agent: 'agy', local: true, runId: 'agy-role', projectId: 'project', cwd, allow: ['**'], readOnly: false };
  await assert.rejects(handler(run, { prompt: 'Synthetic task', model: 'gemini-3.8-flash' }, { emit() {}, onControl: () => () => {} }), /synthetic stop/);
  return spec.env;
}

test("a role started by an Agentrix that runs inside another one's planner gets the user's BASH_ENV back, not the planner's hook", async t => {
  const { root, own, userBashEnv, env } = outerPlanner(t), original = { ...env };
  for (const [name, read] of [['Claude', claudeRoleEnv], ['Antigravity', agyRoleEnv]]) {
    const roleEnv = await read(env, root);
    assert.equal(roleEnv.BASH_ENV, userBashEnv, name);
    assert.equal(roleEnv.ZDOTDIR, undefined, `${name}: the planner's zsh folder is dropped, the user had none`);
    assert.equal(roleEnv.PATH, own, `${name}: no shim folder on PATH`);
    assert.deepEqual(Object.keys(roleEnv).filter(key => /^AGENTRIX_/i.test(key)), [], name);
    assert.equal(roleEnv.KEEP, 'kept', name);
  }
  assert.deepEqual(env, original, "main's environment is never changed");
});

test('a hook variable that still names an Agentrix hook is dropped even after AGENTRIX_SHIMS was lost; a user hook stays', async t => {
  const { root, shims, own, env } = outerPlanner(t);
  const lost = { PATH: own, BASH_ENV: env.BASH_ENV, CLAUDE_ENV_FILE: path.join(shims, 'hooks', 'claude-env.sh') };
  const roleEnv = await claudeRoleEnv(lost, root);
  assert.equal(roleEnv.BASH_ENV, undefined); assert.equal(roleEnv.CLAUDE_ENV_FILE, undefined);
  const plain = { PATH: own, BASH_ENV: path.join(own, 'bashrc'), ZDOTDIR: own, CLAUDE_ENV_FILE: path.join(own, 'claude-env.sh') };
  const kept = await claudeRoleEnv(plain, root);
  for (const name of ['PATH', 'BASH_ENV', 'ZDOTDIR', 'CLAUDE_ENV_FILE']) assert.equal(kept[name], plain[name], name);
});
