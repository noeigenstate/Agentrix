const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { importLegacyProject } = require('../electron/features/memory/import-legacy.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');

function location(t) {
  const base = fs.realpathSync(os.tmpdir()), directory = fs.mkdtempSync(path.join(base, 'agentrix-memory-legacy-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), base);
    const objects = path.join(directory, 'repo', '.git', 'objects');
    if (process.platform === 'win32' && fs.existsSync(objects)) {
      // Git marks loose objects read-only. Electron's Node refuses to remove them recursively.
      for (const entry of fs.readdirSync(objects, { withFileTypes: true, recursive: true })) {
        if (entry.isFile()) fs.chmodSync(path.join(entry.parentPath, entry.name), 0o600);
      }
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const teamDir = path.join(directory, 'team');
  fs.mkdirSync(path.join(teamDir, 'detached'), { recursive: true });
  return { directory, teamDir };
}

function writeRows(file, rows) {
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

test('legacy sources join only proven IDs and sessions, preserve old records and replay idempotently', async t => {
  const { directory, teamDir } = location(t);
  const finished = 1_790_000_000_000;
  const uniqueSession = '11111111-1111-4111-8111-111111111111';
  const sharedSession = '22222222-2222-4222-8222-222222222222';
  const journal = [
    { type: 'end', id: 'old-run', title: 'Completed task', time: finished, session: uniqueSession, reason: 'exit', outputTokens: 30 },
    { type: 'review', id: 'other-run', title: 'Other old run', time: finished, session: sharedSession, model: 'observed-review', reason: 'permission' },
    { type: 'end', id: 'shared-run', title: 'Same session reused', time: finished + 50, session: sharedSession },
    { type: 'finding', title: 'A known fixed issue', time: finished, severity: 'high', fixed: true },
    { type: 'stop', id: 'old-run', at: finished - 5, messageId: 'stop-command' },
    { type: 'control-receipt', id: 'old-run', at: finished, messageId: 'stop-command', status: 'delivered' },
    { type: 'meeting', id: 'retired', time: finished },
  ];
  writeRows(path.join(teamDir, 'journal.jsonl'), journal);
  fs.appendFileSync(path.join(teamDir, 'journal.jsonl'), '{unterminated\n');
  const detached = {
    id: 'old-run', format: 'agentrix.detached-run', version: 2, createdAt: finished - 4000,
    argv: ['--seat', 'developer/core', '--allow', 'src/**', '--allow=tests/example.cjs', '--agent', 'codex', '--model', 'requested-model'],
    startedAt: finished - 3000, confirmedAt: finished - 2800,
    started: { type: 'dispatch.started', id: 'old-run', session: uniqueSession, model: 'observed-model', fast: false },
    ended: { type: 'dispatch.ended', id: 'old-run', reason: 'exit', at: finished, exitCode: 0, refused: [{ action: 'Example' }] },
  };
  fs.writeFileSync(path.join(teamDir, 'detached', 'old-run.json'), JSON.stringify(detached));
  fs.writeFileSync(path.join(teamDir, 'detached', 'detached-alone.json'), JSON.stringify({
    id: 'detached-alone', argv: ['--seat', 'developer/other', '--title', 'Pending role'], createdAt: finished,
  }));
  const memory = [
    { source: 'findings', runId: 'old-run', at: finished, title: 'Found a detail', text: '- A full record' },
    { source: 'legacy-markdown', at: finished, title: '### Archive · session ' + uniqueSession, text: 'Can link uniquely' },
    { source: 'legacy-markdown', at: finished, title: '### Archive · session ' + sharedSession, text: 'Ambiguous link' },
    { source: 'legacy-markdown', at: finished + 400_000, title: '### Archive · session ' + uniqueSession, text: 'Outside the time window' },
    { source: 'stop', at: finished - 5, runId: 'old-run', text: { messageId: 'stop-command' } },
    { source: 'control-receipt', at: finished, runId: 'old-run', text: { messageId: 'stop-command', status: 'delivered' } },
    { source: 'legacy-preface', at: 0, text: 'A preface with no date' },
  ];
  writeRows(path.join(teamDir, 'memory.jsonl'), memory);
  writeRows(path.join(teamDir, 'memory.jsonl.001.archive'), [memory[0]]);
  const archiveFile = path.join(directory, 'archive.jsonl');
  const reply = '字'.repeat(4000);
  writeRows(archiveFile, [{ key: 'archive-round', at: finished, agent: 'claude', ask: 'Owner or system', reply,
    files: ['src/main.cjs'], checks: ['运行测试', '构建项目（失败）'] }]);
  const originals = ['journal.jsonl', 'memory.jsonl'].map(file => fs.readFileSync(path.join(teamDir, file), 'utf8'));
  const db = openMemoryDb(path.join(directory, 'memory.db'));
  try {
    const options = { teamDir, archiveFile }, first = await importLegacyProject(db, options);
    assert.deepEqual([first.tasks, first.runs, first.bugs, first.checks, first.change_files, first.detached_matched, first.skipped, first.malformed],
      [4, 4, 1, 2, 1, 1, 1, 1]);
    const second = await importLegacyProject(db, options);
    assert.deepEqual([second.tasks, second.runs, second.bugs, second.timeline, second.changes, second.checks], [0, 0, 0, 0, 0, 0]);
    assert.deepEqual(['journal.jsonl', 'memory.jsonl'].map(file => fs.readFileSync(path.join(teamDir, file), 'utf8')), originals);
    const known = db.prepare("SELECT * FROM runs WHERE id='old-run'").get();
    assert.equal(known.seat, 'developer/core');
    assert.equal(known.observed_model, 'observed-model');
    assert.equal(known.requested_model, 'requested-model');
    assert.equal(known.exit_code, 0);
    assert.equal(known.fast, 0);
    assert.deepEqual(JSON.parse(known.findings_json), ['- A full record']);
    assert.deepEqual(JSON.parse(known.allow_globs_json), ['src/**', 'tests/example.cjs']);
    const unknown = db.prepare("SELECT * FROM runs WHERE id='shared-run'").get();
    assert.deepEqual([unknown.seat, unknown.agent, unknown.observed_model, unknown.end_reason, unknown.started_at, unknown.exit_code],
      ['unknown', 'unknown', 'unreported', 'unknown', null, null]);
    const entry = db.prepare("SELECT run_id,provenance,speaker_kind FROM timeline WHERE body=?");
    assert.deepEqual({ ...entry.get('Can link uniquely') }, { run_id: 'old-run', provenance: 'legacy_session_join', speaker_kind: 'unknown' });
    for (const text of ['Ambiguous link', 'Outside the time window', 'Owner or system']) {
      assert.equal(entry.get(text).run_id, null);
      assert.equal(entry.get(text).speaker_kind, 'unknown');
    }
    assert.equal(db.prepare("SELECT count(*) AS n FROM timeline WHERE kind='owner_stop'").get().n, 1);
    assert.equal(db.prepare('SELECT occurred_at FROM timeline WHERE body=?').get('A preface with no date').occurred_at, null);
    const savedReply = db.prepare('SELECT metadata_json FROM timeline WHERE body=?').get(reply);
    assert.equal(JSON.parse(savedReply.metadata_json).possiblyTruncatedAt4000, true);
    assert.equal(db.prepare('SELECT lines_added FROM change_files').get().lines_added, null);
    assert.equal(createMemoryReader(db).taskBoard().tasks.length, 0);
    assert.equal(createMemoryReader(db).taskBoard({ include_archived: true }).tasks.length, 4);
  } finally { db.close(); }
});

test('Git history imports actual operations, both sides of a rename and null binary line counts', async t => {
  const { directory } = location(t), repoRoot = path.join(directory, 'repo');
  fs.mkdirSync(repoRoot);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], {
    cwd: repoRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
  }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(repoRoot, 'old.txt'), 'line 1\nline 2\n');
  fs.writeFileSync(path.join(repoRoot, 'binary.dat'), Buffer.from([0, 255, 1, 2]));
  git('add', '.');
  git('commit', '-qm', 'Add files');
  git('mv', 'old.txt', 'new name.txt');
  git('commit', '-qm', 'Rename');
  const db = openMemoryDb(path.join(directory, 'memory.db'));
  try {
    const first = await importLegacyProject(db, { repoRoot });
    assert.deepEqual([first.git_commits, first.change_files], [2, 3]);
    const changed = db.prepare("SELECT * FROM change_files WHERE op='R'").get();
    assert.deepEqual([changed.file_path, changed.old_path, changed.lines_added, changed.lines_deleted], ['new name.txt', 'old.txt', 0, 0]);
    const binary = db.prepare("SELECT * FROM change_files WHERE file_path='binary.dat'").get();
    assert.deepEqual([binary.op, binary.lines_added, binary.lines_deleted], ['A', null, null]);
    assert.deepEqual(createMemoryReader(db).fileHistory({ path: 'old.txt' }).entries.map(change => change.commit_subject), ['Rename', 'Add files']);
    fs.writeFileSync(path.join(repoRoot, 'new name.txt'), 'line 1\nline 2\nadded\n');
    git('commit', '-qam', 'Edit renamed file');
    const second = await importLegacyProject(db, { repoRoot });
    assert.deepEqual([second.git_commits, second.change_files], [1, 1]);
    const edit = db.prepare("SELECT * FROM change_files WHERE op='M'").get();
    assert.deepEqual([edit.lines_added, edit.lines_deleted], [1, 0]);
    const commit = db.prepare("SELECT seat,model,task_id,parent_sha FROM changes WHERE commit_sha=?").get(git('rev-parse', 'HEAD'));
    assert.deepEqual({ ...commit }, { seat: 'unknown', model: 'unknown', task_id: null, parent_sha: git('rev-parse', 'HEAD^') });
  } finally { db.close(); }
});
