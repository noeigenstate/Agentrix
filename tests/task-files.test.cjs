// The files the members of a task changed (electron/app/task-files.cjs), read from the project's own record. No CLI runs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { openDispatchMemory, startMemoryRun } = require('../electron/features/agents/dispatch-memory.cjs');
const { waitFor } = require('../scripts/wait.mjs');
const { createTaskFiles } = require('../electron/app/task-files.cjs');

// The app shell with the record's answers as memory/ipc.cjs gives them: states by run, and files by run.
function shell(more) {
  const h = { clock: 0, reads: [], told: [], reports: [], states: {}, files: {}, available: true };
  const host = { store: { projects: [{ id: 'p', kind: 'local' }, { id: 'far', kind: 'ssh' }] }, report: error => { h.reports.push(error.message); },
    readRunState: async (_project, id) => { h.reads.push(id); return { available: true, view: h.states[id] ? { state: h.states[id] } : null }; },
    readRunFiles: async (_project, id) => h.available ? { available: true, facts: h.files[id] ? [{ type: 'changed-files', id, files: h.files[id] }] : [] }
      : { available: false, facts: [] }, ...more };
  const { filesOfRuns } = createTaskFiles(host, { changed: id => h.told.push(id), now: () => h.clock });
  h.now = (ids, projectId = 'p') => filesOfRuns(projectId, ids);
  // The answer once the look that asking starts has come as far as `done` says.
  h.ask = async (ids, done) => { h.now(ids); await waitFor(done); return h.now(ids); };
  return h;
}

test('the files of ended runs come from the project record, sorted and without doubles', async t => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-task-files-')));
  let memory;
  t.after(() => { memory?.close(); return fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 3 }); });
  initMemoryTestGit(cwd);
  const env = dispatchEnvironment();
  memory = openDispatchMemory(cwd, { env });
  const run = (allow, changed) => {
    const id = randomUUID(), { memory: own } = startMemoryRun({ id, env, head: null, brief: Buffer.from('Build it'), fingerprint: () => null,
      openMemory: openDispatchMemory, options: { cwd, title: 'Build it', role: 'exec', agent: 'claude', allow } });
    own.close();
    if (changed) memory.writer.finalizeRun({ run_id: id, reason: 'exit', exit_code: 0, run_changed_files: changed });
    return id;
  };
  const runs = [run(['src/**'], ['src/b.js', 'src/a.js', 'other.js']), run(['src/**', 'tests/**'], ['tests/a.js', 'src/b.js']), run(['src/**'])];
  const h = shell({ readRunState: async (_project, runId) => ({ available: true, view: memory.reader.runState(runId) }),
    readRunFiles: async (_project, runId) => ({ available: true, facts: memory.reader.listRunFacts({ runId, types: ['changed-files'] }) }) });
  assert.deepEqual(await h.ask(runs, () => h.told.length === 1), ['src/a.js', 'src/b.js', 'tests/a.js']);
  assert.deepEqual([h.told, h.reports], [['p'], []]);
});

test('an ended run is read once; one at work, unknown or unreadable is asked again after a minute', async () => {
  const h = shell();
  Object.assign(h.states, { ended: 'done', idle: 'stopped', busy: 'running' });
  Object.assign(h.files, { ended: ['a.js'], busy: ['b.js'] });
  const all = ['ended', 'idle', 'busy', 'unknown'];
  assert.deepEqual(await h.ask(all, () => h.told.length === 1), ['a.js']);
  assert.deepEqual([h.reads, h.told], [all, ['p']]);
  h.states.busy = 'failed';
  h.available = false;
  h.clock = 60_000;
  assert.deepEqual(await h.ask(all, () => h.reads.length === 6), ['a.js']);
  assert.deepEqual(h.reads.slice(4), ['busy', 'unknown']);
  h.available = true;
  h.clock = 120_000;
  assert.deepEqual(await h.ask(all, () => h.told.length === 2), ['a.js', 'b.js']);
  assert.deepEqual([h.reads.slice(6), h.told], [['busy', 'unknown'], ['p', 'p']]);
});

test('at most 200 files, no globs; nothing for a server, a project that is gone, or a record that fails', async () => {
  const h = shell();
  Object.assign(h.states, { many: 'done', wide: 'done' });
  Object.assign(h.files, { many: Array.from({ length: 250 }, (_, i) => `f${String(249 - i).padStart(3, '0')}.js`), wide: ['src/**'] });
  const files = await h.ask(['many', 'wide'], () => h.told.length === 1);
  assert.deepEqual([files.length, files[0], files.at(-1)], [200, 'f000.js', 'f199.js']);
  assert.deepEqual(h.now(['wide']), []);
  h.reads.length = 0;
  assert.deepEqual([h.now(['new'], 'far'), h.now(['new'], 'gone'), h.now([])], [[], [], []]);
  assert.deepEqual(h.reads, []);
  const failing = shell({ readRunState: async () => { throw new Error('locked'); } });
  assert.deepEqual([await failing.ask(['x'], () => failing.reports.length === 1), failing.reports, failing.told], [[], ['locked'], []]);
});
