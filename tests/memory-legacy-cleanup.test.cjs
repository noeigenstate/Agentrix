const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { exportBackupJsonl } = require('../electron/features/memory/backup.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { importLegacyProject } = require('../electron/features/memory/import-legacy.cjs');
const { cleanupLegacyFiles } = require('../electron/features/memory/legacy-cleanup.cjs');

function location(t) {
  const base = fs.realpathSync.native(os.tmpdir()), teamDir = fs.mkdtempSync(path.join(base, 'agentrix-cleanup-'));
  initMemoryTestGit(teamDir);
  const db = openMemoryDb(path.join(teamDir, 'memory.db'));
  t.after(() => {
    db.close();
    assert.equal(path.dirname(path.resolve(teamDir)), base);
    fs.rmSync(teamDir, { recursive: true, force: true });
  });
  const file = name => path.join(teamDir, name);
  const write = (name, contents) => fs.writeFileSync(file(name), contents);
  const cleanup = async refresh => {
    const { files } = await importLegacyProject(db, { teamDir });
    await cleanupLegacyFiles(db, teamDir, files, refresh);
    const { value } = db.prepare("SELECT value FROM meta WHERE key='legacy.cleanup'").get();
    return Object.fromEntries(JSON.parse(value).files.map(row => [row.name, row]));
  };
  return { db, teamDir, file, write, cleanup };
}

const line = row => JSON.stringify(row) + '\n';
const fact = { type: 'control-receipt', id: 'run', messageId: 'message', status: 'delivered', at: 1 };

test('legacy deletion waits for an empty board, backs up every projection, and keeps malformed or nonregular files', async t => {
  const { db, file, write, cleanup } = location(t);
  const protectedDirs = ['board', 'detached', 'inbox', 'scope-quarantine'];
  for (const name of protectedDirs) {
    fs.mkdirSync(file(name));
    write(name + '/sentinel', 'retain');
  }
  write('board/role.json', JSON.stringify({ pid: process.pid }));
  write('journal.jsonl', line(fact) + line({ type: 'skip', id: 'retired' }) + line({ type: 'end', id: 'old-run', time: 9 }));
  write('memory.jsonl', line({ title: 'Valid', text: 'Valid part of corrupt file', at: 7 }) + '{truncated\n');
  write('memory.legacy.md', 'Keep the unevaluated preface.\n');
  fs.symlinkSync(file('inbox'), file('memory.jsonl.unowned.archive'), process.platform === 'win32' ? 'junction' : 'dir');
  let results = await cleanup(() => assert.fail('A live role blocks cleanup and its backup'));
  assert.equal(results['journal.jsonl'].reason, 'live_role');
  assert.equal(db.prepare('SELECT count(*) AS n FROM run_facts').get().n, 1);
  assert.ok(fs.existsSync(file('journal.jsonl')));
  fs.unlinkSync(file('board/role.json'));
  results = await cleanup();
  const journal = results['journal.jsonl'];
  assert.deepEqual([journal.lines, journal.mapped, journal.retired, journal.malformed, journal.missing, journal.status], [3, 2, 1, 0, 0, 'deleted']);
  assert.equal(results['memory.jsonl'].reason, 'malformed');
  assert.equal(results['memory.jsonl'].mapped, 1);
  assert.equal(results['memory.jsonl.unowned.archive'].reason, 'not_regular');
  assert.ok(fs.lstatSync(file('memory.jsonl.unowned.archive')).isSymbolicLink());
  assert.equal(fs.existsSync(file('journal.jsonl')), false);
  assert.equal(fs.existsSync(file('memory.legacy.md')), false);
  assert.ok(fs.existsSync(file('memory.jsonl')));
  for (const name of protectedDirs) assert.equal(fs.readFileSync(file(name + '/sentinel'), 'utf8'), 'retain');
  for (const backup of ['memory-backup.jsonl', 'memory-backup.1.jsonl']) {
    const records = fs.readFileSync(file('backups/' + backup), 'utf8').trimEnd().split('\n').map(JSON.parse);
    assert.deepEqual(records[0], { format: 'agentrix.memory-backup', version: 5, backupVersion: 2 });
    assert.deepEqual(records.filter(row => row.table === 'run_facts').map(({ row }) => JSON.parse(row.fact_json)), [fact]);
    assert.ok(records.some(row => row.table === 'timeline' && row.row.body === 'Keep the unevaluated preface.'));
  }
});

test('legacy deletion retries when backup fails, a file changes or unlink is denied', async t => {
  const { db, file, write, cleanup } = location(t);
  const name = 'journal.jsonl.001.archive.pending', filename = file(name);
  write(name, line(fact));
  const failed = await cleanup(() => { throw new Error('test backup failure'); });
  assert.equal(failed[name].reason, 'backup_failed');
  assert.ok(fs.existsSync(filename));
  const newer = { type: 'withdrawn', id: 'run', messageId: fact.messageId, at: 2 };
  const changed = await cleanup(async () => {
    await exportBackupJsonl(db);
    fs.appendFileSync(filename, line(newer));
  });
  assert.equal(changed[name].reason, 'changed');
  assert.equal(db.prepare('SELECT count(*) AS n FROM run_facts').get().n, 1);
  const unlink = fs.unlinkSync;
  const patch = t.mock.method(fs, 'unlinkSync', target => {
    if (path.resolve(target) === filename) throw Object.assign(new Error('busy fixture'), { code: 'EBUSY' });
    return unlink(target);
  });
  const occupied = await cleanup();
  patch.mock.restore();
  assert.equal(occupied[name].reason, 'unlink_failed');
  assert.ok(fs.existsSync(filename));
  assert.equal(db.prepare('SELECT count(*) AS n FROM run_facts').get().n, 2);
  assert.equal((await cleanup())[name].status, 'deleted');
  assert.equal(fs.existsSync(filename), false);
  write(name, line(fact));
  assert.equal((await cleanup())[name].status, 'deleted');
  assert.equal(db.prepare('SELECT count(*) AS n FROM run_facts').get().n, 2);
});
