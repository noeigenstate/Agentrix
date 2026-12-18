const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const storage = require('../electron/features/memory/db.cjs');

const dbModule = require.resolve('../electron/features/memory/db.cjs');
const teamDir = checkout => path.join(checkout, '.git', 'agentrix');
test.beforeEach(() => assert.notEqual(process.env.AGENTRIX_ALLOW_SELF_MEMORY, '1'));

function temporaryDirectory(t) {
  const base = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(base, 'agentrix-memory-guard-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), base);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function initGit(checkout) {
  fs.mkdirSync(checkout, { recursive: true });
  initMemoryTestGit(checkout);
}

function storageAt(root) {
  const memory = path.join(root, 'electron', 'features', 'memory');
  fs.cpSync(path.dirname(dbModule), memory, { recursive: true });
  const shared = path.join(root, 'electron', 'shared');
  fs.mkdirSync(shared, { recursive: true });
  fs.copyFileSync(require.resolve('../electron/shared/privacy-scrub.cjs'), path.join(shared, 'privacy-scrub.cjs'));
  // The writer compares repository paths and commands with the glob rules of the dispatch boundaries.
  fs.copyFileSync(require.resolve('../electron/boundaries.cjs'), path.join(root, 'electron', 'boundaries.cjs'));
  // The import asks whether a run's process is still alive.
  const team = path.join(root, 'electron', 'features', 'team');
  fs.mkdirSync(team, { recursive: true });
  fs.copyFileSync(require.resolve('../electron/features/team/run-liveness.cjs'), path.join(team, 'run-liveness.cjs'));
  const manifests = path.join(root, 'electron', 'features', 'cli-adapters', 'manifests');
  fs.mkdirSync(manifests, { recursive: true });
  // The writer asks the CLI adapters whether two authors are of different model families; that file reads the manifest projection.
  for (const file of ['families.cjs', 'worker.cjs']) fs.copyFileSync(require.resolve('../electron/features/cli-adapters/manifests/' + file), path.join(manifests, file));
  return require(path.join(memory, 'db.cjs'));
}

function assertGuarded(db) {
  db.close();
  assert.equal(db.available, false);
  assert.equal(db.reason, 'memory_db_self_guard');
}

function assertOpened(db) {
  db.close();
  assert.equal(db.available, true, db.reason);
}

test('the path check protects only the injected checkout memory directory', () => {
  const checkout = path.resolve('source-fixture');
  const directory = teamDir(checkout);
  assert.equal(storage.isSelfMemoryPath(path.join(directory, 'memory.db'), directory), true);
  assert.equal(storage.isSelfMemoryPath(path.join(directory, 'backups', 'memory.db'), directory), true);
  assert.equal(storage.isSelfMemoryPath(path.join(directory + '-other', 'memory.db'), directory), false);
  assert.equal(storage.isSelfMemoryPath(path.join(teamDir(path.resolve('another-checkout')), 'memory.db'), directory), false);
});

test('a project inside the source checkout cannot create or open its Git memory', t => {
  const checkout = temporaryDirectory(t);
  initGit(checkout);
  const source = storageAt(checkout);
  const nestedProject = path.join(checkout, 'project-without-git');
  fs.mkdirSync(nestedProject);
  const { dbPath, dir } = source.resolveDbPath(nestedProject, { create: true });
  assert.equal(path.relative(teamDir(checkout), dir), '');
  assertGuarded(source.openMemoryDb(dbPath, { readOnly: true, quickCheck: true, inspectRecovery: true }));
  assertGuarded(source.openMemoryDb(dbPath, { waitForLock: false, drain: false }));
  assertGuarded(source.openMemoryDb(dbPath));
  assert.equal(fs.existsSync(dir), false);
  fs.mkdirSync(dir);
  const alias = path.join(checkout, 'memory-alias');
  fs.symlinkSync(dir, alias, 'junction');
  assertGuarded(source.openMemoryDb(path.join(alias, 'memory.db')));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('the source guard leaves a v5 database and its queue intact', t => {
  const checkout = temporaryDirectory(t);
  initGit(checkout);
  const source = storageAt(checkout);
  const dir = teamDir(checkout), filename = path.join(dir, 'memory.db');
  const db = storage.openMemoryDb(filename);
  try {
    assert.equal(db.available, true, db.reason);
    db.exec('PRAGMA user_version = 5');
  } finally { db.close(); }
  const pending = storage.spoolWrite(dir, 'appendTimeline', { args: [{ body: 'queued fixture' }] });
  const before = fs.readdirSync(dir, { recursive: true }).sort();
  const database = fs.readFileSync(filename), queued = fs.readFileSync(pending);

  const alias = path.join(checkout, 'memory-alias');
  fs.symlinkSync(dir, alias, 'junction');
  assertGuarded(source.openMemoryDb(path.join(alias, 'memory.db')));
  assertGuarded(source.openMemoryDb(filename, { readOnly: true, quickCheck: true }));
  assert.throws(() => source.spoolWrite(alias, 'appendTimeline', {}), { code: 'memory_db_self_guard' });
  assert.throws(() => source.acquireInitLock(alias), { code: 'memory_db_self_guard' });
  assert.deepEqual(fs.readdirSync(dir, { recursive: true }).sort(), before);
  assert.deepEqual(fs.readFileSync(filename), database);
  assert.deepEqual(fs.readFileSync(pending), queued);
});

test('a write folder checked once is checked again after it is replaced by a link to the source memory', t => {
  const checkout = temporaryDirectory(t);
  initGit(checkout);
  const source = storageAt(checkout), protectedDir = teamDir(checkout), spool = path.join(checkout, 'spool');
  fs.mkdirSync(spool);
  fs.mkdirSync(protectedDir);
  source.spoolWrite(spool, 'appendTimeline', { args: [{ body: 'outside the source memory' }] });
  source.spoolWrite(spool, 'appendTimeline', { args: [{ body: 'from the checked folder' }] });
  fs.rmSync(spool, { recursive: true });
  fs.symlinkSync(protectedDir, spool, 'junction');
  assert.throws(() => source.spoolWrite(spool, 'appendTimeline', {}), { code: 'memory_db_self_guard' });
  assert.throws(() => source.prepareReceipt(spool, 'appendTimeline', { id: 'receipt' }), { code: 'memory_db_self_guard' });
  assert.deepEqual(fs.readdirSync(protectedDir), []);
});

test('direct backup export and rebuild refuse source memory before creating any destination', async t => {
  const checkout = temporaryDirectory(t);
  initGit(checkout);
  storageAt(checkout);
  const files = path.join(checkout, 'electron', 'features', 'memory');
  const { exportBackupJsonl, rebuildFromBackup } = require(path.join(files, 'backup.cjs'));
  const protectedDir = teamDir(checkout), protectedDb = path.join(protectedDir, 'memory.db');
  const protectedBackup = path.join(protectedDir, 'backups');
  const outsideBackup = path.join(checkout, 'other-backups');
  using safeDb = storage.openMemoryDb(path.join(checkout, 'safe.db'));
  const refusal = { code: 'memory_db_self_guard' };
  await assert.rejects(exportBackupJsonl(safeDb, protectedBackup), refusal);
  assert.equal(fs.existsSync(protectedDir), false);
  await assert.rejects(rebuildFromBackup(protectedDb, protectedBackup), refusal);
  await assert.rejects(exportBackupJsonl({ dbPath: protectedDb }, outsideBackup), refusal);
  await assert.rejects(rebuildFromBackup(protectedDb, outsideBackup), refusal);
  await assert.rejects(rebuildFromBackup(safeDb.dbPath, outsideBackup, { spoolDir: protectedDir }), refusal);
  assert.equal(fs.existsSync(protectedDir), false);
  assert.equal(fs.existsSync(outsideBackup), false);
});

test('source code in a linked worktree protects its shared Git memory', t => {
  const checkout = temporaryDirectory(t);
  initGit(checkout);
  const worktree = path.join(checkout, 'worktree');
  const gitDir = path.join(checkout, '.git', 'worktrees', 'worktree');
  const source = storageAt(worktree);
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: ../.git/worktrees/worktree\n');
  fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
  assertGuarded(source.openMemoryDb(path.join(teamDir(checkout), 'memory.db')));
  assert.equal(fs.existsSync(teamDir(checkout)), false);
});

test('the app archive and its external dispatch helper do not acquire the source guard', t => {
  const checkout = temporaryDirectory(t);
  initGit(checkout);
  const archive = path.join(checkout, 'resources', 'app.asar');
  initGit(archive);
  assertOpened(storageAt(archive).openMemoryDb(path.join(teamDir(archive), 'memory.db')));
  const helper = storageAt(path.join(checkout, 'resources', 'integration'));
  assertOpened(helper.openMemoryDb(path.join(teamDir(checkout), 'memory.db')));
});

test('the real source module opens memory in a separate temporary Git repository', t => {
  const checkout = temporaryDirectory(t);
  initGit(checkout);
  const { dbPath } = storage.resolveDbPath(checkout, { create: true });
  assertOpened(storage.openMemoryDb(dbPath));
  assert.equal(fs.existsSync(dbPath), true);
});
