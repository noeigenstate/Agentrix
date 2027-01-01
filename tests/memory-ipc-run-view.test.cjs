// The member window reads a run of a local project outside Git, wherever in the project it works, as it reads one in Git.
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
// With a ceiling only Git can say where a repository ends, and a slow start of Git loses the place of the record. These folders are in none.
delete process.env.GIT_CEILING_DIRECTORIES;
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMainMemory, registerMemoryIpc } = require('../electron/features/memory/ipc.cjs');
const { createTeamFolders } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { standaloneTeamDirectory } = require('../electron/session-files.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { run, detachedRuns, detachedEnd } = require('../integration/dispatch.cjs');

const step = id => ({ id, at: 1, endedAt: 2, act: 'read', phase: 'learn', status: 'done', count: 1, area: 'agents', phrase: null, check: null,
  items: ['a.ts'], said: null, detail: null });

function place(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-run-view-'))), project = { id: 'p', kind: 'local', path: path.join(root, 'project') };
  const sub = path.join(project.path, 'sub'), dataDir = path.join(root, 'data'), temporary = path.join(root, 'other');
  for (const dir of [sub, dataDir, temporary]) fs.mkdirSync(dir, { recursive: true });
  const folders = createTeamFolders({ dataDir, projects: () => [project], projectOf: () => project, report: assert.ifError, temporary }), handlers = {};
  const open = () => {
    const memory = createMainMemory({ userData: dataDir, report: () => {} });
    registerMemoryIpc({ handle: (channel, fn) => { handlers[channel] = fn; }, findProject: () => project, openProjectMemory: memory.openProjectMemory });
    return memory;
  };
  const f = { root, project, sub, dataDir, folders, memory: open(), view: id => handlers['memory:run-view']('p', id), async restart() { await f.memory.flush(); f.memory = open(); } };
  const temps = [project.path, sub].map(dir => standaloneTeamDirectory(dir));
  t.after(async () => {
    await f.memory.flush();
    for (const dir of [root, ...temps]) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return f;
}

// A run as the lead starts it, to its end; `during` looks at it while its CLI works.
async function member(f, cwd, during) {
  const bootstrap = path.join(fs.mkdtempSync(path.join(f.dataDir, 'runtime-')), 'pane.json'), brief = path.join(f.root, 'brief.md');
  fs.writeFileSync(bootstrap, JSON.stringify({ projectId: 'p', sessionKey: 'key', projectPath: f.project.path, pipeName: path.join(f.root, 'unused'), ...f.folders.open(f.project) }));
  fs.writeFileSync(brief, 'Synthetic task');
  const env = { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: bootstrap, PATH: '', CODEX_HOME: path.join(f.root, 'home'), SYNTHETIC_CODEX_MODE: 'account-report' };
  let id, peer, seen;
  const code = await run(['codex', '--role', 'exec', '--title', 'Synthetic', '--model', 'synthetic-model', '--effort', 'high', '--cwd', cwd, '--brief', brief,
    '--out', path.join(f.root, 'answer.md'), '--allow', 'src/**'], {
    env, stdout: { write() {} },
    onEvent(event) {
      if (event.type !== 'dispatch.started') return;
      ({ id } = event);
      // A detached start files the receipt before it launches the helper.
      detachedRuns(cwd, true, undefined, env).create({ id, argv: [], cwd, createdAt: Date.now() });
      seen = during(id).finally(() => peer.send('complete-turn'));
      seen.catch(() => {});
    },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/codex-app-server.cjs'), ...args] }),
    launch: (file, args, options) => peer = spawn(file, args, { ...options, stdio: [...options.stdio, 'ipc'] }),
  });
  await seen;
  assert.equal(code, 0);
  return id;
}

for (const where of ['the project’s folder', 'a subfolder']) test(`outside Git the window shows the steps of a member in ${where}, while it runs and after its end`, { timeout: 30000 }, async t => {
  const f = place(t), cwd = where === 'a subfolder' ? f.sub : f.project.path;
  const id = await member(f, cwd, async id => {
    assert.ok(await f.memory.appendRunSteps(id, [step('a')], { project: f.project, cwd }));
    const view = await f.view(id);
    assert.deepEqual([view?.state, view?.steps.map(item => item.id)], ['running', ['a']]);
  });
  await f.restart();
  const view = await f.view(id);
  assert.deepEqual([view?.endedAt > 0, view?.steps.map(item => item.id)], [true, ['a']]);
});

test('outside Git a run whose helper is gone ends as its receipt in the private folder says', async t => {
  const f = place(t), id = '11111111-1111-4111-8111-111111111111', { teamFolder: directory } = f.folders.open(f.project);
  fs.mkdirSync(path.join(f.project.path, '.agentrix'), { mode: 0o700 });
  const db = openMemoryDb(path.join(f.project.path, '.agentrix', 'memory.db'));
  try { createMemoryWriter(db, { spoolDir: null }).createRun({ run_id: id, title: 'Synthetic', cwd: f.project.path, started_at: 10 }); } finally { db.close(); }
  detachedRuns(f.project.path, true, { directory, apart: true }).create({ id, argv: [], cwd: f.project.path, createdAt: 10, settled: true,
    ended: { ...detachedEnd(id, { reason: 'killed' }), stoppedBy: 'owner' } });
  await f.memory.openProjectMemory(f.project, 'handoff', {});
  assert.equal((await f.view(id)).state, 'stopped');
});
