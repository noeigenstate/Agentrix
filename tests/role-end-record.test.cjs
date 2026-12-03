const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { createRoleArtifacts, readRoleBinding } = require('../integration/role-artifacts.cjs');
const { leadRunRegistry } = require('../electron/features/agents/lead-runs.cjs');
const { ended: endedEvent } = require('./helpers/dispatch-events.cjs');

// One pane's bootstrap (its signing key and lead scope) beside a project, and the role temp folder, all owner-only.
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-role-end-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectPath = path.join(root, 'project'), runtime = path.join(root, 'runtime'), temp = path.join(root, 'temp');
  for (const dir of [projectPath, runtime, temp]) fs.mkdirSync(dir, { mode: 0o700 });
  const bootstrap = path.join(runtime, 'pane.json'), sessionKey = randomUUID();
  const sign = (leadScope = null) => {
    fs.writeFileSync(bootstrap, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'pane', projectPath, sessionKey, pipeName: 'x',
      ...(leadScope && { leadScope }) }), { mode: 0o600 });
    fs.writeFileSync(bootstrap + '.mode.env', 'format=agentrix.session-mode\nversion=1\nmode=conductor\n', { mode: 0o600 });
  };
  sign();
  return { projectPath, temp, bootstrap, sign };
}

// A role run the lead started, signed into the pane's manifest, with its answer on disk.
async function leadRun(fx, answer) {
  const artifacts = await createRoleArtifacts(fx.temp), id = randomUUID(), out = path.join(artifacts.folder, 'answer.md');
  const entry = { id, seat: 'reviewer', title: 'Review', cwd: fx.projectPath, out, artifacts, agent: 'claude', allow: [], readOnly: true,
    calledAt: Date.now(), observedStartAt: Date.now() };
  await leadRunRegistry(fx.bootstrap, fx.temp, new Map(), Date.now).save([entry]);
  fs.writeFileSync(out, answer, { mode: 0o600 });
  return entry;
}

const writeBinding = (run, taskId) => fs.writeFileSync(path.join(run.artifacts.folder, '.agentrix-role-binding.json'),
  JSON.stringify({ runId: run.id, taskId, seat: 'reviewer', dbPath: path.join(run.cwd, 'memory.db'), cwd: run.cwd }), { mode: 0o600 });

// A fresh conductor process for the pane: it knows its runs only from the signed manifest.
function leadTools(fx) {
  const engine = async (args, { onEvent, onTiming }) => {
    for (const id of args.slice(1, args.indexOf('--cwd'))) {
      onTiming({ id, startedAt: Date.now() - 1000, endedAt: Date.now() });
      onEvent(endedEvent(id));
    }
  };
  return createRoleTools({ env: { AGENTRIX_BOOTSTRAP: fx.bootstrap }, cwd: fx.projectPath, engine, tempRoot: fx.temp }).tools;
}

test('role_result returns the answer on disk when the run’s memory binding is malformed', async t => {
  const fx = fixture(t), run = await leadRun(fx, 'Answer on disk');
  writeBinding(run, 'not-a-task-id');
  await assert.rejects(readRoleBinding(run.artifacts.folder, run.id), /Invalid role memory binding/);
  const result = await leadTools(fx).role_result({ id: run.id });
  assert.equal(result.answer, 'Answer on disk');
  assert.equal(result.outcome, 'handed back');
});

test('a run the legacy import mis-claimed still reads back, binding included', async t => {
  const fx = fixture(t), run = await leadRun(fx, 'Answer of a mis-claimed run');
  writeBinding(run, 'legacy:jrn:' + run.id);
  assert.equal((await readRoleBinding(run.artifacts.folder, run.id)).taskId, 'legacy:jrn:' + run.id);
  writeBinding({ ...run, artifacts: run.artifacts }, 'legacy:jrn:' + randomUUID());
  await assert.rejects(readRoleBinding(run.artifacts.folder, run.id), /Invalid role memory binding/);
  assert.equal((await leadTools(fx).role_result({ id: run.id })).answer, 'Answer of a mis-claimed run');
});

test('role_result refuses a run that belongs to another conversation of the pane', async t => {
  const fx = fixture(t);
  fx.sign(randomUUID());
  const run = await leadRun(fx, 'Another conversation’s answer');
  fx.sign(randomUUID());
  await assert.rejects(leadTools(fx).role_result({ id: run.id }), { message: `No role run ${run.id} in this conversation.` });
});
