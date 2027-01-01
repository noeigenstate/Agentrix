// The files changed on a task (electron/app/task-files.cjs): its members' from the project's own record, and the manager's own. No CLI runs.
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
const { runScopeFiles } = require('../electron/features/memory/team-evidence.cjs');

// The app shell with the record's answers as memory/ipc.cjs gives them: states by run, and files by run.
function shell(more) {
  const h = { clock: 0, reads: [], told: [], reports: [], states: {}, files: {}, available: true };
  const host = { store: { projects: [{ id: 'p', kind: 'local' }, { id: 'far', kind: 'ssh' }] }, report: error => { h.reports.push(error.message); },
    readRunState: async (_project, id) => { h.reads.push(id); return { available: true, view: h.states[id] ? { state: h.states[id] } : null }; },
    readRunFiles: async (_project, id) => h.available ? { available: true, facts: h.files[id] ? [{ type: 'changed-files', id, files: h.files[id] }] : [] }
      : { available: false, facts: [] }, ...more };
  const { filesOf } = createTaskFiles(host, { changed: id => h.told.push(id), now: () => h.clock });
  h.both = (ids, projectId = 'p') => filesOf(projectId, 1, ids);
  h.now = (...of) => h.both(...of).files;
  // The answer once the look that asking starts has come as far as `done` says.
  h.ask = async (ids, done) => { h.now(ids); await waitFor(done); return h.now(ids); };
  return h;
}

// A project with its own record, and runs in it that ended with these changed files.
function record(t) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-task-files-')));
  let memory;
  t.after(() => { memory?.close(); return fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 3 }); });
  initMemoryTestGit(cwd);
  const env = dispatchEnvironment();
  memory = openDispatchMemory(cwd, { env });
  const run = (allow, changed, reason = 'exit') => {
    const id = randomUUID(), { memory: own } = startMemoryRun({ id, env, head: null, brief: Buffer.from('Build it'), fingerprint: () => null,
      openMemory: openDispatchMemory, options: { cwd, title: 'Build it', role: 'exec', agent: 'claude', allow } });
    own.close();
    if (changed) memory.writer.finalizeRun({ run_id: id, reason, exit_code: 0, run_changed_files: changed });
    return id;
  };
  return { cwd, memory, run };
}

test('the files of ended runs come from the project record, sorted and without doubles', async t => {
  const { memory, run } = record(t);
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
  assert.deepEqual([files.length, files[0], files.at(-1), h.both(['many', 'wide']).fileCount], [200, 'f000.js', 'f199.js', 250]);
  assert.deepEqual(h.now(['wide']), []);
  h.reads.length = 0;
  assert.deepEqual([h.now(['new'], 'far'), h.now(['new'], 'gone'), h.now([])], [[], [], []]);
  assert.deepEqual(h.reads, []);
  const failing = shell({ readRunState: async () => { throw new Error('locked'); } });
  assert.deepEqual([await failing.ask(['x'], () => failing.reports.length === 1), failing.reports, failing.told], [[], ['locked'], []]);
});

test('a run with too many files to record still says how many, and a run that went on in the same scope does not count them twice', async () => {
  const h = shell(), names = Array.from({ length: 450 }, (_, i) => `src/f${String(i).padStart(3, '0')}.js`), run = { allow_globs_json: '["src/**","docs"]' };
  const wide = runScopeFiles(run, [...names, 'else.js']), long = runScopeFiles({}, names.map(name => 'x'.repeat(400) + name));
  assert.deepEqual([wide.length, wide.slice(0, 4)], [300, ['src/**', 'docs', '.agentrix/changed-files/450/*', 'src/f000.js']]);
  assert.deepEqual([long.slice(0, 2), long.length < 130, Buffer.byteLength(JSON.stringify(long)) <= 48 * 1024], [['**', '.agentrix/changed-files/450/*'], true, true]);
  const literal = Array.from({ length: 300 }, (_, i) => `dir${i}`);
  assert.deepEqual(runScopeFiles({ allow_globs_json: JSON.stringify(literal) }, Array.from({ length: 301 }, (_, i) => `dir1/${i}`)), literal);
  Object.assign(h.states, { one: 'failed', two: 'done', old: 'done' });
  Object.assign(h.files, { one: runScopeFiles(run, names.slice(0, 400)), two: wide, old: ['src/**', 'docs'] });
  assert.equal((await h.ask(['one', 'two', 'old'], () => h.told.length === 1)).length, 200);
  assert.deepEqual([h.both(['one', 'two', 'old']).fileCount, h.both(['old'])], [450, { files: [], fileCount: 0, filesPartial: true }]);
  assert.deepEqual(h.both(['one', 'two']).filesPartial, undefined);
});

test('the manager’s own files join those of its members; a run that holds some back is looked up and told once it is known', async () => {
  const asked = [], h = shell({ turnFiles: { of: (project, no, changedBy) => { asked.push([project.id, no]); 
    return changedBy('other') ? { files: ['a.js', 'own.js'], partial: false } : { files: ['a.js'], partial: true }; } } });
  Object.assign(h.states, { mine: 'done' });
  Object.assign(h.files, { mine: ['a.js', 'b.js'] });
  assert.deepEqual([await h.ask(['mine'], () => h.told.length === 1), h.both(['mine']).filesPartial], [['a.js', 'b.js'], true]);
  Object.assign(h.states, { other: 'stopped' });
  h.clock = 60_000;
  assert.deepEqual([await h.ask(['mine'], () => h.told.length === 2), h.both(['mine']), asked[0]],
    [['a.js', 'b.js', 'own.js'], { files: ['a.js', 'b.js', 'own.js'], fileCount: 3 }, ['p', 1]]);
});

test('the number of a big run is no file: 1.7.5 drops it as a glob, and what a stopped run may have changed does not name it', async t => {
  const { cwd, memory, run } = record(t), names = Array.from({ length: 301 }, (_, i) => `src/f${i}.js`);
  const wide = runScopeFiles({ allow_globs_json: '["src/**"]' }, names);
  assert.deepEqual([wide.length, wide.filter(file => !file.includes('*') && file.startsWith('.agentrix'))], [300, []]);
  const id = run(['src/**'], names, 'killed'), { trail } = memory.leadTrail(id);
  assert.deepEqual([trail.mayHaveChanged.slice(0, 2), JSON.stringify(trail).includes('changed-files')], [['src/**', 'src/f0.js'], false]);
  assert.doesNotMatch(JSON.stringify(memory.runTrail(id, cwd)), /changed-files/);
});
