const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRoleArtifacts } = require('../integration/role-artifacts.cjs');
const { leadRunRegistry } = require('../electron/features/agents/lead-runs.cjs');

// A pane's bootstrap beside a project, and a temp root reached through a junction (Windows) or symlink to the real folder.
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-lead-runs-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectPath = path.join(root, 'project'), runtime = path.join(root, 'runtime'), temp = path.join(root, 'temp'), linked = path.join(root, 'linked');
  for (const dir of [projectPath, runtime, temp]) fs.mkdirSync(dir, { mode: 0o700 });
  fs.symlinkSync(temp, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const bootstrap = path.join(runtime, 'pane.json');
  fs.writeFileSync(bootstrap, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'pane', projectPath, sessionKey: randomUUID(), pipeName: 'x' }),
    { mode: 0o600 });
  fs.writeFileSync(bootstrap + '.mode.env', 'format=agentrix.session-mode\nversion=1\nmode=conductor\n', { mode: 0o600 });
  return { projectPath, linked, bootstrap };
}

test('a run whose folder lies under the real path of a linked temp root stays valid and is read back', async t => {
  const fx = fixture(t), artifacts = await createRoleArtifacts(fx.linked), id = randomUUID();
  const entry = { id, seat: 'backend', title: 'Synthetic run', cwd: fx.projectPath, out: path.join(artifacts.folder, 'answer.md'), artifacts,
    agent: 'claude', allow: [], readOnly: false, calledAt: Date.now(), observedStartAt: Date.now() };
  const registry = leadRunRegistry(fx.bootstrap, fx.linked, new Map(), Date.now);
  assert.equal(registry.validate(entry), true);
  await registry.save([entry]);
  const runs = new Map();
  await leadRunRegistry(fx.bootstrap, fx.linked, runs, Date.now).load();
  assert.equal(runs.get(id)?.out, entry.out);
});
