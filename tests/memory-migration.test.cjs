const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { importLegacyProject } = require('../electron/features/memory/import-legacy.cjs');
const { cleanupLegacyFiles } = require('../electron/features/memory/legacy-cleanup.cjs');

function location(t) {
  const base = fs.realpathSync.native(os.tmpdir()), teamDir = fs.mkdtempSync(path.join(base, 'agentrix-memory-migration-'));
  initMemoryTestGit(teamDir);
  const db = openMemoryDb(path.join(teamDir, 'memory.db'));
  t.after(() => {
    db.close();
    assert.equal(path.dirname(path.resolve(teamDir)), base);
    fs.rmSync(teamDir, { recursive: true, force: true });
  });
  const file = name => path.join(teamDir, name);
  return { db, teamDir, file, write: (name, text) => fs.writeFileSync(file(name), text) };
}

const heading = '<!-- Generated project memory. Record findings through Agentrix. Older entries may be in memory.jsonl.*.archive. -->\n';
const row = { v: 1, type: 'memory.entry', at: 0, title: '### 2026-01-03 · Historical heading', text: 'Indented example\n\n    content', source: 'legacy-markdown' };
const generated = heading + '\n' + row.title + '\n\n' + row.text + '\n';

test('old Markdown with the same heading and body matches an earlier JSONL projection despite a different parsed date', async t => {
  const { teamDir, db, write } = location(t);
  write('memory.jsonl', JSON.stringify(row) + '\n');
  write('memory.legacy.md', '\uFEFF' + row.title + '\n\n' + row.text + '\n');
  write('memory.md', generated);
  const { files, timeline } = await importLegacyProject(db, { teamDir });
  assert.equal(timeline, 1);
  assert.deepEqual(files.map(file => file.mapped), [1, 1, 1]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM timeline WHERE kind='legacy_memory'").get().n, 1);
  const cleaned = await cleanupLegacyFiles(db, teamDir, files);
  assert.ok(cleaned.every(file => file.status === 'deleted'));
});

test('a Markdown view verified before a failed delete can be retried after its JSONL source is removed', async t => {
  const { teamDir, db, file, write } = location(t);
  write('memory.jsonl', JSON.stringify(row) + '\n');
  write('memory.md', generated);
  const unlink = fs.unlinkSync;
  const patch = t.mock.method(fs, 'unlinkSync', filename => {
    if (filename === file('memory.md')) throw Object.assign(new Error('occupied fixture'), { code: 'EBUSY' });
    return unlink(filename);
  });
  const original = await importLegacyProject(db, { teamDir });
  const cleaned = await cleanupLegacyFiles(db, teamDir, original.files);
  patch.mock.restore();
  assert.equal(cleaned[0].reason, 'unlink_failed');
  assert.equal(fs.existsSync(file('memory.jsonl')), false);
  const retry = await importLegacyProject(db, { teamDir });
  assert.equal(retry.timeline, 0);
  assert.equal(retry.files[0].mapped, 1);
  assert.equal((await cleanupLegacyFiles(db, teamDir, retry.files))[0].status, 'deleted');
});

test('unsupported versions stay on disk while readable memory entries are imported', async t => {
  const { teamDir, db, file, write } = location(t);
  const original = [JSON.stringify({ ...row, v: 8, text: 'Unknown format' }), JSON.stringify(row)].join('\n') + '\n';
  write('memory.jsonl', original);
  const imported = await importLegacyProject(db, { teamDir });
  assert.deepEqual([imported.timeline, imported.malformed, imported.files[0].mapped], [1, 1, 1]);
  assert.equal((await cleanupLegacyFiles(db, teamDir, imported.files))[0].reason, 'malformed');
  assert.equal(fs.readFileSync(file('memory.jsonl'), 'utf8'), original);
});
