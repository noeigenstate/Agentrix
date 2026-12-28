require('./fixtures/team-isolation.cjs');
const { test, resources } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { run, openDispatchMemory } = require('../integration/dispatch.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { workerRefusal } = require('../electron/features/cli-adapters/workers.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { globsOverlap, findScopeConflicts, checkoutConflicts } = require('../electron/features/agents/dispatch-scope.cjs');

test('scope overlap matches whole directories and partial names even before the files exist', () => {
  for (const [a, b, expected] of [
    ['lib/**/api/*.cjs', 'lib/api/user*.cjs', true], ['lib/**/item*.ts', '**/api/*test.ts', true],
    ['lib/*/a', 'lib/a', false], ['lib/**/item*.ts', 'lib/**/item*.js', false],
    ['x/a*b*c', 'x/ab*bc', true], ['x/a*b', 'x/b*a', false], ['**', 'new/file', true],
    ['src/foo**', 'src/foo/bar.ts', true], ['src/**a.ts', 'src/x/a.ts', true], ['src/***.ts', 'src/x/y.ts', true],
    ['**a.ts', 'x/y/a.ts', true], ['src/a**b.ts', 'src/a/x/b.ts', true], ['src/a**b.ts', 'src/a/*/b.*', true],
    ['src/**a.ts', 'src/xa.ts', false], ['src/a**b.ts', 'src/ax*b.ts', false], ['src/foo**', 'src/bar/**', false],
  ]) assert.deepEqual([globsOverlap(a, b), globsOverlap(b, a)], [expected, expected], a + ' vs ' + b);
});

test('names that differ only in letter case are one file on Windows and macOS and two on Linux', () => {
  const run = { runId: 'peer', seat: 'backend', title: 'Case', allow: ['src/A.js'] };
  for (const [platform, same] of [['win32', true], ['darwin', true], ['linux', false]]) {
    for (const [a, b] of [['src/a.js', 'SRC/A.js'], ['src/A*.js', 'src/ab.js'], ['Src/**/x*', 'src/*/Xy']]) assert.equal(globsOverlap(a, b, platform), same, `${platform}: ${a}`);
    for (const files of [[], ['src/A.js']]) {
      assert.deepEqual(findScopeConflicts(['src/a.js'], [run], { repo: { files }, platform }).map(found => found.paths), same ? [['src/A.js']] : []);
    }
  }
});

test('a checkout nested in the project shares only the files a pattern of the outer one reaches, whichever starts first', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-nested-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = folder => path.join(root, folder);
  for (const folder of ['lib', 'vendor/repo/src', 'vendor/module/src', 'plain/src']) fs.mkdirSync(at(folder), { recursive: true });
  const git = folder => execFileSync('git', ['init', '--quiet', '--template='], { cwd: at(folder), windowsHide: true });
  git(''); git('vendor/repo');
  // A linked worktree and a submodule have a .git file.
  fs.writeFileSync(at('vendor/module/.git'), `gitdir: ${at('vendor/repo/.git')}\n`);
  const paths = async (a, b) => (await checkoutConflicts(at(a[0]), [a[1]], [[{ id: 'peer', seat: 'backend', title: 'Peer', cwd: at(b[0]), allow: [b[1]] }]]))[0].length;
  for (const inner of ['vendor/repo', 'vendor/module']) {
    for (const [a, b, found] of [
      [[inner, 'src/a.js'], ['', 'src/a.js'], 0], [[inner + '/src', 'a.js'], ['', 'src/a.js'], 0], [[inner + '/src', 'src/a.js'], [inner, 'src/a.js'], 1],
      [[inner, 'src/a.js'], ['', 'vendor/**'], 1], [[inner + '/src', 'a.js'], ['lib', 'vendor/**'], 1], [[inner, 'src/a.js'], ['lib', 'src/**'], 0],
      [['vendor/repo', 'src/a.js'], ['vendor/module', 'src/a.js'], 0], [['plain', 'src/a.js'], ['', 'src/a.js'], 1],
    ]) assert.deepEqual([await paths(a, b), await paths(b, a)], [found, found], `${a} vs ${b}`);
  }
});

test('a non-Git writer conflicts on a future file, while a reader and a finished run do not', () => {
  const peer = { id: 'worker', seat: 'developer#2', title: 'Write', allow: ['lib/**/new*.js'] };
  const others = [{ ...peer, readOnly: true }, { ...peer, end: 'exit' }, peer];
  assert.deepEqual(findScopeConflicts(['lib/new.js'], others, { repo: null }),
    [{ runId: 'worker', seat: 'developer#2', title: 'Write', paths: ['lib/new.js'] }]);
});

test('overlapping globs report matching files when known and the requested pattern for a future file', () => {
  const run = { runId: 'peer', seat: 'backend', title: 'Routes', allow: ['lib/**/api-*.js'] };
  const allow = ['lib/routes/*-test.js'];
  for (const [files, paths] of [[['lib/routes/api-test.js', 'lib/routes/unrelated.js'], ['lib/routes/api-test.js']], [[], allow]]) {
    assert.deepEqual(findScopeConflicts(allow, [run], { repo: { files } }), [{ runId: 'peer', seat: 'backend', title: 'Routes', paths }]);
  }
});

async function until(predicate) {
  for (let n = 0; n < 600; n++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Synthetic scope fixture timed out');
}
const opened = file => until(() => fs.existsSync(file));
function boardEvent(t, kind) {
  const watch = fs.watch;
  t.mock.method(fs, 'watch', (directory, listener) => {
    const handle = watch(directory, listener);
    queueMicrotask(() => {
      if (kind === 'replaced') {
        const stat = fs.statSync;
        t.mock.method(fs, 'statSync', (file, options) => {
          const value = stat(file, options);
          return file === directory && options?.bigint ? { ...value, ino: value.ino + 1n } : value;
        });
      }
      listener('change', kind === 'unknown' ? 'gone-peer.json' : kind === 'nameless' ? undefined : path.basename(directory));
    });
    return handle;
  });
}
async function fixture(t, extraFiles = {}) {
  const lifetime = resources(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-scope-'))), main = path.join(root, 'main'), linked = path.join(root, 'linked');
  fs.mkdirSync(main); fs.writeFileSync(path.join(main, '.gitignore'), '.dispatch/\n');
  for (const name of ['a', 'b']) { fs.mkdirSync(path.join(main, name)); fs.writeFileSync(path.join(main, name, 'base.txt'), 'original'); }
  fs.mkdirSync(path.join(main, 'skills/sample'), { recursive: true });
  fs.writeFileSync(path.join(main, 'skills/sample/SKILL.md'), 'Original skill.');
  for (const [relative, content] of Object.entries(extraFiles)) {
    const full = path.join(main, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  const git = args => execFileSync('git', args, { cwd: main, stdio: 'ignore', windowsHide: true });
  git(['init', '-q']); git(['add', '-A']); git(['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', 'Synthetic fixture']);
  git(['worktree', 'add', '-qb', 'synthetic-linked', linked]);
  const workers = [];
  // Main's Claude SDK broker stand-in: a run makes its edits once its write gate opens and ends once it is released.
  const control = createDispatchControl({ resolveRun: ({ runId, projectId, cwd, allow, readOnly }) => ({ runId, projectId, agent: 'claude', cwd, allow, readOnly }) });
  const { address } = await control.listen();
  lifetime.defer('close control', () => control.close());
  const bootstrap = path.join(root, 'bootstrap.json');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: address, projectId: 'p', sessionKey: 'synthetic-session', controlCapability: 'synthetic-capability' }));
  control.onRequest('claude-sdk.run', async (_run, payload, stream) => {
    const worker = workers.find(item => payload.prompt.includes(item.sessionId));
    worker.prompt = payload.prompt;
    const emit = event => stream.emit({ providerSessionId: worker.sessionId, turnId: 'synthetic-turn', ...event });
    emit({ type: 'turn.started', payload: { origin: 'user' } });
    await opened(worker.writeGate);
    for (const [target, content] of worker.writes) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content); }
    fs.writeFileSync(worker.written, 'done');
    await opened(worker.release);
    if (worker.answer) emit({ type: 'item.upsert', payload: { kind: 'agent-message', status: 'completed', content: { text: worker.answer } } });
    emit({ type: 'turn.completed', payload: { status: 'completed' } });
    return { status: 'completed' };
  });
  lifetime.defer('finish scope helpers', async () => {
    for (const worker of workers) { fs.writeFileSync(worker.writeGate, 'go'); fs.writeFileSync(worker.release, 'done'); }
    await Promise.allSettled(workers.map(worker => worker.result));
  });
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  function start(name, allow, writes, cwd = linked, flags = [], permission = 'acceptEdits') {
    const base = path.join(root, randomUUID()), brief = base + '.md';
    const worker = { sessionId: randomUUID(), writes: writes.map(([file, text]) => [path.join(cwd, file), text]),
      writeGate: base + '.write', written: base + '.written', release: base + '.release', prompt: '' };
    // The session id in the brief tells the broker stand-in which worker a run is.
    fs.writeFileSync(brief, 'Synthetic task ' + worker.sessionId);
    fs.mkdirSync(path.join(cwd, '.dispatch'), { recursive: true });
    let stdout = '', startEvent, end;
    const started = Promise.withResolvers();
    const allowArgs = (Array.isArray(allow) ? allow : [allow]).flatMap(glob => ['--allow', glob]);
    const result = run(['claude', '--role', 'exec', '--title', name, '--model', 'synthetic-model', '--effort', 'high', '--permission', permission,
      '--cwd', cwd, '--brief', brief, '--out', path.join(cwd, '.dispatch', name + '.md'), ...allowArgs, ...flags], {
      env: { PATH: '', AGENTRIX_BOOTSTRAP: bootstrap, AGENTRIX_DATA_DIR: path.join(root, 'profile') }, stdout: { write: text => { stdout += text; } },
      onEvent(event) {
        if (event.type === 'dispatch.started') { startEvent = event; started.resolve(event); }
        if (event.type === 'dispatch.ended') end = event;
      },
      launch: () => assert.fail('a Claude role must not launch a CLI'),
    });
    Object.assign(worker, { result, started: started.promise, startEvent: () => startEvent, end: () => end, stdout: () => stdout, brief: () => worker.prompt });
    workers.push(worker); return worker;
  }
  return { root, main, linked, start };
}

test('no-result strips quote prefixes and standalone alerts before taking the last lines', async t => {
  const f = await fixture(t), worker = f.start('alert', 'a/**', []);
  worker.answer = '> [!WARNING]\r\n> Paused.\r\n> [!TIP]\r\n> Check a > b.\r\n> [!NOTE] inline';
  fs.writeFileSync(worker.writeGate, 'go'); fs.writeFileSync(worker.release, 'done');
  await worker.result;
  assert.equal(worker.end().reason, 'no-result');
  assert.equal(worker.end().detail, 'Paused. / Check a > b. / [!NOTE] inline');
});

test('the end result reports branch-only and commit-only changes without moving either ref back', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: f.linked, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
  const state = () => ({ branch: git('symbolic-ref', '--short', 'HEAD'), commit: git('rev-parse', 'HEAD') });
  for (const [name, change] of [['branch', () => git('switch', '-c', 'synthetic-new')],
    ['commit', () => git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '--allow-empty', '-qm', 'Synthetic change')]]) {
    const before = state(), worker = f.start(name, 'a/**', []);
    await worker.started;
    change();
    const after = state();
    fs.writeFileSync(worker.writeGate, 'go'); fs.writeFileSync(worker.release, 'done');
    assert.equal(await worker.result, 0);
    const nameOfRef = 'refs/heads/' + after.branch;
    assert.deepEqual(worker.end().gitChange, { before, after, refCount: 1,
      refs: [{ name: nameOfRef, before: name === 'branch' ? null : before.commit, after: after.commit }] });
    assert.match(worker.stdout(), /Git HEAD changed during run \(author unknown\)/);
    assert.deepEqual(state(), after);
  }
});

test('Git ref changes are reported even when HEAD stays in place', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: f.linked, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
  const commit = git('rev-parse', 'HEAD'), before = { branch: 'synthetic-linked', commit };
  git('update-ref', 'refs/heads/deleted', commit);
  const worker = f.start('refs', 'a/**', []);
  await worker.started;
  git('update-ref', '-d', 'refs/heads/deleted');
  git('update-ref', 'refs/tags/synthetic-tag', commit);
  git('update-ref', 'refs/remotes/origin/synthetic-branch', commit);
  fs.writeFileSync(worker.writeGate, 'go'); fs.writeFileSync(worker.release, 'done');
  assert.equal(await worker.result, 0);
  assert.deepEqual(worker.end().gitChange, { before, after: before, refCount: 3, refs: [
    { name: 'refs/heads/deleted', before: commit, after: null },
    { name: 'refs/remotes/origin/synthetic-branch', before: null, after: commit },
    { name: 'refs/tags/synthetic-tag', before: null, after: commit },
  ] });
  assert.match(worker.stdout(), /Git refs changed during run \(author unknown\)/);
  assert.doesNotMatch(worker.stdout(), /Git HEAD changed/);
});

test('read-only scope checks retain peer and owner edits with unknown authorship', { timeout: 15000 }, async t => {
  const f = await fixture(t), readOnly = f.start('reader', 'b/**', [], f.linked, [], 'dontAsk');
  await readOnly.started;
  const writable = f.start('writer', 'a/**', [['a/base.txt', 'Writable role draft']]);
  await writable.started;
  fs.writeFileSync(writable.writeGate, 'go');
  await until(() => fs.existsSync(writable.written));
  fs.writeFileSync(path.join(f.linked, 'b/base.txt'), 'Owner draft');
  fs.writeFileSync(readOnly.writeGate, 'go'); fs.writeFileSync(readOnly.release, 'done');
  assert.equal(await readOnly.result, 0);
  assert.match(readOnly.stdout(), /files changed during run: 2 \(author unknown\)/);
  assert.deepEqual(readOnly.end().scope.files, ['a/base.txt', 'b/base.txt']);
  assert.equal(fs.readFileSync(path.join(f.linked, 'a/base.txt'), 'utf8'), 'Writable role draft');
  assert.equal(fs.readFileSync(path.join(f.linked, 'b/base.txt'), 'utf8'), 'Owner draft');
  fs.writeFileSync(writable.release, 'done'); await writable.result;
});

for (const aliasPeer of [false, true]) test('N1: disjoint workers sharing a linked worktree preserve each other even after the peer finishes'
  + (aliasPeer ? ' (Windows short-path canonicalization)' : ''), { timeout: 20000 }, async t => {
  const f = await fixture(t), x = f.start('x', 'a/**', [['a/base.txt', 'worker X edit'], ['a/new.txt', 'worker X new']]);
  await until(() => x.stdout().includes('[dispatch] started'));
  let cwd = f.linked;
  if (aliasPeer) {
    cwd = path.join(f.root, 'LINKED~1');
    fs.symlinkSync(f.linked, cwd, process.platform === 'win32' ? 'junction' : 'dir');
    // Reproduce fs.realpathSync retaining an 8.3-style alias while native expands it.
    const original = fs.realpathSync;
    const unresolved = (file, ...args) => path.resolve(file) === cwd ? cwd : original(file, ...args);
    unresolved.native = original.native;
    t.mock.method(fs, 'realpathSync', unresolved);
    assert.notEqual(fs.realpathSync(cwd), fs.realpathSync.native(cwd));
  }
  const y = f.start('y', 'b/**', [['b/base.txt', 'worker Y edit'], ['b/new.txt', 'worker Y new']], cwd);
  await until(() => y.stdout().includes('[dispatch] started'));
  fs.writeFileSync(x.writeGate, 'go'); fs.writeFileSync(y.writeGate, 'go');
  await until(() => fs.existsSync(x.written) && fs.existsSync(y.written));
  fs.writeFileSync(y.release, 'done'); assert.equal(await y.result, 0);
  assert.equal(y.end().reason, 'no-result');
  assert.deepEqual(y.end().scope.files, ['a/base.txt', 'a/new.txt', 'b/base.txt', 'b/new.txt']);
  assert.match(y.stdout(), /files changed during run: 4 \(author unknown\)/);
  assert.equal(fs.readFileSync(path.join(f.linked, 'a/base.txt'), 'utf8'), 'worker X edit');
  assert.equal(fs.readFileSync(path.join(f.linked, 'a/new.txt'), 'utf8'), 'worker X new');
  fs.writeFileSync(x.release, 'done'); assert.equal(await x.result, 0);
  assert.equal(x.end().reason, 'no-result');
  assert.match(x.stdout(), /files changed during run: 4 \(author unknown\)/);
  assert.equal(fs.readFileSync(path.join(f.linked, 'b/base.txt'), 'utf8'), 'worker Y edit');
  assert.equal(fs.readFileSync(path.join(f.linked, 'b/new.txt'), 'utf8'), 'worker Y new');
});

test('overlapping workers keep in-scope skill edits and preserve peer changes', { timeout: 20000 }, async t => {
  const f = await fixture(t), x = f.start('x', 'a/**', [['a/base.txt', 'peer edit'], ['a/new.txt', 'peer new file']]);
  await until(() => x.stdout().includes('[dispatch] started'));
  const y = f.start('skill-worker', 'skills/**', [['skills/sample/SKILL.md', 'In-scope worker edit.']]);
  await until(() => y.stdout().includes('[dispatch] started'));
  fs.writeFileSync(x.writeGate, 'go'); fs.writeFileSync(y.writeGate, 'go');
  await until(() => fs.existsSync(x.written) && fs.existsSync(y.written));
  fs.writeFileSync(y.release, 'done'); assert.equal(await y.result, 0);
  assert.equal(y.end().reason, 'no-result');
  assert.match(y.stdout(), /files changed during run: 3 \(author unknown\)/);
  assert.equal(fs.readFileSync(path.join(f.linked, 'skills/sample/SKILL.md'), 'utf8'), 'In-scope worker edit.');
  assert.equal(fs.readFileSync(path.join(f.linked, 'a/base.txt'), 'utf8'), 'peer edit');
  assert.equal(fs.readFileSync(path.join(f.linked, 'a/new.txt'), 'utf8'), 'peer new file');
  fs.writeFileSync(x.release, 'done'); assert.equal(await x.result, 0);
});

for (const main of [false, true]) test(`N1: exclusive scope violations are quarantined only in a linked worktree (main=${main})`, { timeout: 15000 }, async t => {
  const f = await fixture(t), cwd = main ? f.main : f.linked;
  if (!main) boardEvent(t, 'self'); // macOS also reports an event for the watched directory's own inode.
  const worker = f.start('exclusive', 'a/**',
    [['b/base.txt', 'worker violation'], ['b/new.txt', 'new worker violation'], ['skills/sample/SKILL.md', 'outside scope']], cwd);
  fs.writeFileSync(worker.writeGate, 'go'); fs.writeFileSync(worker.release, 'done');
  assert.equal(await worker.result, 0);
  assert.equal(worker.end().reason, main ? 'no-result' : 'scope');
  assert.match(worker.stdout(), main ? /files changed during run: 3 \(author unknown\)/ : /OUT OF SCOPE/);
  assert.equal(fs.readFileSync(path.join(cwd, 'b/base.txt'), 'utf8'), main ? 'worker violation' : 'original');
  assert.equal(fs.readFileSync(path.join(cwd, 'skills/sample/SKILL.md'), 'utf8'), main ? 'outside scope' : 'Original skill.');
  if (main) assert.equal(fs.readFileSync(path.join(cwd, 'b/new.txt'), 'utf8'), 'new worker violation');
  else {
    const quarantine = worker.stdout().match(/quarantined scope changes: (.*?) ·/)[1];
    assert.equal(fs.readFileSync(path.join(quarantine, 'b/base.txt'), 'utf8'), 'worker violation');
    assert.equal(fs.readFileSync(path.join(quarantine, 'b/new.txt'), 'utf8'), 'new worker violation');
    assert.equal(fs.readFileSync(path.join(quarantine, 'skills/sample/SKILL.md'), 'utf8'), 'outside scope');
    assert.equal(fs.existsSync(path.join(cwd, 'b/new.txt')), false); assert.match(worker.stdout(), /restored 3/);
    const memory = openDispatchMemory(cwd, { readOnly: true });
    try {
      const entry = memory.reader.fileHistory({ path: 'b/new.txt' }).entries.find(row => row.run_id === worker.end().id);
      assert.equal(entry.attribution_confidence, 'proven');
      const file = entry.files.find(row => row.file_path === 'b/new.txt');
      assert.deepEqual([file.op, file.lines_added, file.lines_deleted], ['A', 1, 0]);
    } finally { memory.close(); }
  }
});

for (const kind of ['unknown', 'nameless', 'replaced']) test(`N1: ${kind} board evidence still prevents restoration`, async t => {
  const f = await fixture(t); boardEvent(t, kind);
  const worker = f.start('uncertain-event', 'a/**', [['b/base.txt', 'unattributed edit']]);
  fs.writeFileSync(worker.writeGate, 'go'); fs.writeFileSync(worker.release, 'done');
  assert.equal(await worker.result, 0);
  assert.equal(worker.end().reason, 'no-result');
  assert.match(worker.stdout(), /files changed during run: 1 \(author unknown\)/);
  assert.equal(fs.readFileSync(path.join(f.linked, 'b/base.txt'), 'utf8'), 'unattributed edit');
});

test('L4: an owner edit in an exclusive worktree is preserved before restoring the dirty start snapshot', async t => {
  const f = await fixture(t), file = path.join(f.linked, 'b/base.txt');
  fs.writeFileSync(file, 'Owner draft before dispatch.');
  const worker = f.start('owner-edit', 'a/base.txt', [['b/base.txt', 'Worker violation.']], f.linked, ['--small']);
  fs.writeFileSync(worker.writeGate, 'go'); await until(() => fs.existsSync(worker.written));
  fs.writeFileSync(file, 'Owner edit during dispatch.'); fs.writeFileSync(worker.release, 'done');
  assert.equal(await worker.result, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), 'Owner draft before dispatch.');
  const quarantine = worker.stdout().match(/quarantined scope changes: (.*?) ·/)[1];
  assert.equal(fs.readFileSync(path.join(quarantine, 'b/base.txt'), 'utf8'), 'Owner edit during dispatch.');
  assert.match(worker.stdout(), /restored 1 out-of-scope paths/);
});

test('L4: backup failure leaves the current bytes live instead of overwriting them', async t => {
  const f = await fixture(t), file = path.join(f.linked, 'b/base.txt');
  const worker = f.start('backup-failure', 'a/**', [['b/base.txt', 'Current owner bytes.']]);
  fs.writeFileSync(worker.writeGate, 'go'); await until(() => fs.existsSync(worker.written));
  // Use an actual filesystem collision: Windows may give one file both an 8.3 and a long
  // path, so a rename mock comparing path strings can silently miss the backup operation.
  const blocker = path.join(projectTeam(f.linked).directory, 'scope-quarantine');
  fs.writeFileSync(blocker, 'Synthetic backup path blocker.', { flag: 'wx' });
  fs.writeFileSync(worker.release, 'done'); assert.equal(await worker.result, 0);
  assert.match(worker.stdout(), /scope restore failed: .*scope-quarantine/);
  assert.match(worker.stdout(), /OUT OF SCOPE: b\/base.txt/);
  assert.doesNotMatch(worker.stdout(), /restored 1 out-of-scope paths/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'Current owner bytes.');
  assert.equal(fs.readFileSync(blocker, 'utf8'), 'Synthetic backup path blocker.');
  assert.equal(fs.readdirSync(path.dirname(file)).some(name => name.startsWith('.dispatch-restore-')), false);
});

test('N1: unavailable board history makes a linked worktree report-only', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  t.mock.method(fs, 'watch', () => { throw new Error('Synthetic watcher unavailable'); });
  const worker = f.start('uncertain', 'a/**', [['b/base.txt', 'uncertain author edit'], ['b/new.txt', 'uncertain author new']]);
  fs.writeFileSync(worker.writeGate, 'go'); fs.writeFileSync(worker.release, 'done');
  assert.equal(await worker.result, 0);
  assert.equal(worker.end().reason, 'no-result');
  assert.match(worker.stdout(), /files changed during run: 2 \(author unknown\)/);
  assert.equal(fs.readFileSync(path.join(f.linked, 'b/base.txt'), 'utf8'), 'uncertain author edit');
  assert.equal(fs.readFileSync(path.join(f.linked, 'b/new.txt'), 'utf8'), 'uncertain author new');
});

const autoTestRepoFiles = {
  'src/features/sample/BOUNDARY.md': '# Boundary: Sample\n\n## Owns\n- `src/features/sample/**`\n',
  'src/features/sample/widget.css': '.sample-widget { color: var(--warning); }\n',
  'tests/BOUNDARY.md': '# Boundary: Tests\n\n## Owns\n- `tests/**`\n',
  'tests/widget.test.cjs': "const css = readCss('src/features/sample/widget.css');\n",
  'tests/indirect.test.cjs': "const other = require('../a/base.txt');\n",
  'tests/boundary-sample.test.cjs': "const css = readCss('src/features/sample/widget.css');\n",
};

test('auto-allowed direct tests pass runtime and post-run scope checks without widening BOUNDARY.md', { timeout: 20000 }, async t => {
  const f = await fixture(t, autoTestRepoFiles);
  const updatedTest = "const css = readCss('src/features/sample/widget.css'); // updated\n";
  const worker = f.start('auto-direct', 'src/features/sample/widget.css', [
    ['src/features/sample/widget.css', '.sample-widget { color: var(--info); }\n'],
    ['tests/widget.test.cjs', updatedTest],
  ], f.linked, ['--small']);
  const started = await worker.started;
  assert.deepEqual(started.autoAllowedTests, ['tests/widget.test.cjs']);
  assert.equal(started.autoTestsSkipped, undefined);

  const live = projectTeam(f.linked).live().find(entry => entry.id === started.id);
  assert.deepEqual(live.allow, ['src/features/sample/widget.css', 'tests/widget.test.cjs']);
  assert.equal(workerRefusal({ cwd: f.linked, readOnly: false, allow: live.allow },
    { operation: 'edit', paths: ['tests/widget.test.cjs'] }), null);
  assert.equal(workerRefusal({ cwd: f.linked, readOnly: false, allow: live.allow },
    { operation: 'edit', paths: ['tests/indirect.test.cjs'] }), 'outside_scope');
  assert.equal(workerRefusal({ cwd: f.linked, readOnly: false, allow: live.allow },
    { operation: 'edit', paths: ['tests/boundary-sample.test.cjs'] }), 'outside_scope');

  assert.match(worker.brief(), /# Auto-allowed direct tests[\s\S]*- `tests\/widget\.test\.cjs`/);
  assert.match(worker.brief(), /# Module boundary: src\/features\/sample\/BOUNDARY\.md/);
  assert.doesNotMatch(worker.brief(), /# Module boundary: tests\/BOUNDARY\.md/);

  fs.writeFileSync(worker.writeGate, 'go');
  fs.writeFileSync(worker.release, 'done');
  assert.equal(await worker.result, 0);
  assert.equal(worker.end().reason, 'no-result');
  assert.equal(worker.end().scope.state, 'ok');
  assert.equal(fs.readFileSync(path.join(f.linked, 'tests/widget.test.cjs'), 'utf8'), updatedTest);
  const memory = openDispatchMemory(f.linked, { readOnly: true });
  try {
    const runRow = memory.db.prepare('SELECT allow_globs_json FROM runs WHERE id=?').get(worker.end().id);
    assert.deepEqual(JSON.parse(runRow.allow_globs_json), ['src/features/sample/widget.css', 'tests/widget.test.cjs']);
    const changeRow = memory.db.prepare('SELECT id, out_of_scope_count FROM changes WHERE run_id=?').get(worker.end().id);
    assert.equal(changeRow.out_of_scope_count, 0);
    const fileRow = memory.db.prepare('SELECT in_scope FROM change_files WHERE change_id=? AND file_path=?')
      .get(changeRow.id, 'tests/widget.test.cjs');
    assert.equal(fileRow.in_scope, 1);
  } finally { memory.close(); }
});

test('--no-auto-tests disables automatic direct test expansion for runtime and post-run checks', { timeout: 20000 }, async t => {
  const f = await fixture(t, autoTestRepoFiles);
  const worker = f.start('no-auto', 'src/features/sample/widget.css', [
    ['tests/widget.test.cjs', 'unauthorized edit\n'],
  ], f.linked, ['--no-auto-tests']);
  const started = await worker.started;
  assert.equal(started.autoAllowedTests, undefined);
  assert.equal(started.autoTestsSkipped, undefined);

  const live = projectTeam(f.linked).live().find(entry => entry.id === started.id);
  assert.deepEqual(live.allow, ['src/features/sample/widget.css']);
  assert.equal(workerRefusal({ cwd: f.linked, readOnly: false, allow: live.allow },
    { operation: 'edit', paths: ['tests/widget.test.cjs'] }), 'outside_scope');
  assert.doesNotMatch(worker.brief(), /# Auto-allowed direct tests/);

  fs.writeFileSync(worker.writeGate, 'go');
  fs.writeFileSync(worker.release, 'done');
  assert.equal(await worker.result, 0);
  assert.equal(worker.end().reason, 'scope');
  assert.match(worker.stdout(), /OUT OF SCOPE: tests\/widget\.test\.cjs/);
  assert.equal(fs.readFileSync(path.join(f.linked, 'tests/widget.test.cjs'), 'utf8'), autoTestRepoFiles['tests/widget.test.cjs']);
});

test('auto-allowed tests exclude tests owned by a running peer and report broad_scope skips', { timeout: 20000 }, async t => {
  const f = await fixture(t, autoTestRepoFiles);
  const peer = f.start('peer-test-owner', 'tests/widget.test.cjs', []);
  await peer.started;
  const worker = f.start('css-editor', 'src/features/sample/widget.css', []);
  const started = await worker.started;
  assert.equal(started.autoAllowedTests, undefined);
  assert.equal(started.autoTestsSkipped, undefined);
  const live = projectTeam(f.linked).live().find(entry => entry.id === started.id);
  assert.deepEqual(live.allow, ['src/features/sample/widget.css']);
  fs.writeFileSync(worker.writeGate, 'go'); fs.writeFileSync(worker.release, 'done');
  fs.writeFileSync(peer.writeGate, 'go'); fs.writeFileSync(peer.release, 'done');
  assert.equal(await worker.result, 0);
  assert.equal(await peer.result, 0);

  const broad = f.start('broad-editor', 'src/**', []);
  const broadStarted = await broad.started;
  assert.equal(broadStarted.autoAllowedTests, undefined);
  assert.equal(broadStarted.autoTestsSkipped, 'broad_scope');
  fs.writeFileSync(broad.writeGate, 'go'); fs.writeFileSync(broad.release, 'done');
  assert.equal(await broad.result, 0);
});
