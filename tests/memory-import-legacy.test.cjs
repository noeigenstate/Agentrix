const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { importLegacyProject } = require('../electron/features/memory/import-legacy.cjs');
const { createMemoryReader, listRunFacts, listWorkerSessions } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { assertLatency } = require('./helpers/latency-budget.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');

function location(t) {
  const base = fs.realpathSync.native(os.tmpdir()), directory = fs.mkdtempSync(path.join(base, 'agentrix-memory-legacy-'));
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
  initMemoryTestGit(directory);
  const teamDir = path.join(directory, 'team');
  fs.mkdirSync(path.join(teamDir, 'detached'), { recursive: true });
  return { directory, teamDir };
}

function writeRows(file, rows) {
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

test('legacy journal imports active and rotated facts without adding them to timeline search', async t => {
  const { teamDir } = location(t), db = openMemoryDb(':memory:');
  const input = { v: 1, type: 'dispatch-input', id: 'role', entryId: 'first', sessionId: 'session', inputId: null, origin: 'planner', ownerMessageIds: [], at: 1 };
  const control = { type: 'stop', id: 'role', messageId: 'msg', at: 2, extra: { raw: 'PrivateStopFixture' } };
  const receipt = { type: 'control-receipt', id: 'role', messageId: 'msg', status: 'consumed', at: 3 };
  const withdrawn = { type: 'withdrawn', id: 'role', messageId: 'msg', at: 4 };
  try {
    writeRows(path.join(teamDir, 'journal.jsonl.001.archive'), [input, control]);
    writeRows(path.join(teamDir, 'journal.jsonl.002.archive.pending'), [receipt]);
    writeRows(path.join(teamDir, 'journal.jsonl'), [receipt, withdrawn]);
    assert.equal((await importLegacyProject(db, { teamDir })).run_facts, 4);
    assert.equal((await importLegacyProject(db, { teamDir })).run_facts, 0);
    assert.deepEqual(listRunFacts(db, { runId: 'role' }), [input, control, receipt, withdrawn]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM timeline').get().n, 0);
    assert.deepEqual(createMemoryReader(db).search({ query: 'PrivateStopFixture' }).items, []);
  } finally { db.close(); }
});

test('old end rows recover only a proven provider from matching skip or meeting rows', async t => {
  const { teamDir } = location(t), db = openMemoryDb(':memory:'), file = path.join(teamDir, 'journal.jsonl');
  try {
    writeRows(file, ['earlier', 'same', 'ambiguous'].map(id => ({ type: 'end', id, session: id + '-session', time: 100 })));
    await importLegacyProject(db, { teamDir });
    fs.appendFileSync(file, [
      { type: 'skip', id: 'earlier', agent: 'claude' }, { type: 'meeting', id: 'same', agent: 'claude' },
      { type: 'skip', id: 'ambiguous', agent: 'claude' }, { type: 'meeting', id: 'ambiguous', agent: 'codex' },
      { type: 'end', id: 'new', session: 'new-session', time: 200 }, { type: 'skip', id: 'new', agent: 'claude' },
    ].map(row => JSON.stringify(row) + '\n').join(''));
    await importLegacyProject(db, { teamDir });
    assert.deepEqual(listWorkerSessions(db, { agent: 'claude' }).sort(), ['earlier-session', 'new-session', 'same-session']);
    assert.deepEqual(listWorkerSessions(db, { agent: 'codex' }), []);
    assert.equal(db.prepare("SELECT agent FROM runs WHERE id='ambiguous'").get().agent, 'unknown');
  } finally { db.close(); }
});

test('both legacy Markdown files are imported when JSONL has never been created', async t => {
  const { teamDir } = location(t), db = openMemoryDb(':memory:');
  const text = '\uFEFFProject preface\r\n\r\n## Round 1 · Storage\r\n\r\n    Indented body\r\n\r\n### 2026-01-02 12:34 · First finding\r\n\r\n- Keep this.\r\n';
  try {
    fs.writeFileSync(path.join(teamDir, 'memory.legacy.md'), text);
    fs.writeFileSync(path.join(teamDir, 'memory.md'), text + '\r\n### 2026-01-03\r\n\r\n- A newer finding.\r\n');
    assert.equal((await importLegacyProject(db, { teamDir })).timeline, 4);
    assert.equal((await importLegacyProject(db, { teamDir })).timeline, 0);
    const get = db.prepare('SELECT title,occurred_at FROM timeline WHERE body=?');
    assert.equal(get.get('Project preface').occurred_at, null);
    assert.equal(get.get('    Indented body').title, '## Round 1 · Storage');
    assert.equal(get.get('- Keep this.').occurred_at, Date.UTC(2026, 0, 2, 12, 34));
    assert.equal(get.get('- A newer finding.').title, '### 2026-01-03');
  } finally { db.close(); }
});

test('both arrival orders keep one live reply for each round with repeated text and preserve distinct rounds', async t => {
  const { directory } = location(t), archiveFile = path.join(directory, 'archive.jsonl');
  const session = 'repeated-session', at = 1_790_000_000_000;
  const reply = 'A repeated reply ' + '长'.repeat(4200);
  const round = (time, ask) => ({ key: 'claude:' + session + ':' + createHash('sha1').update(time + '\n' + ask).digest('hex').slice(0, 16),
    agent: 'claude', session, at: time, ask, reply: reply.slice(0, 4000), files: ['src/result.cjs'] });
  const rounds = [round(at, 'First prompt'), round(at + 40, 'Second prompt'), round(at + 80, 'Archive-only prompt')];
  writeRows(archiveFile, rounds);
  for (const importFirst of [false, true]) {
    const db = openMemoryDb(':memory:');
    try {
      const writer = createMemoryWriter(db), read = createMemoryReader(db);
      if (importFirst) await importLegacyProject(db, { archiveFile });
      for (const [index, row] of rounds.slice(0, 2).entries()) {
        const turn_id = 'turn-' + index, fields = { speaker_agent: 'claude', provider_session_id: session, turn_id, provenance: 'transcript_backfill' };
        writer.appendTimeline({ ...fields, id: `terminal-in:claude:${session}:prompt-${index}`, kind: 'system_notice', body: row.ask, occurred_at: row.at });
        const entry = { ...fields, id: `terminal:claude:${session}:${turn_id}:reply`, kind: 'orchestrator_reply', speaker_kind: 'orchestrator',
          body: reply, occurred_at: row.at + 20 };
        assert.equal(writer.appendTimeline(entry).inserted, true);
        assert.equal(writer.appendTimeline(entry).inserted, false);
      }
      await importLegacyProject(db, { archiveFile });
      assert.equal((await importLegacyProject(db, { archiveFile })).timeline, 0);
      const found = read.search({ query: 'repeated reply', kinds: ['timeline'] }).items;
      assert.equal(found.length, 3);
      assert.equal(found.filter(row => row.entity_id.startsWith('terminal:')).length, 2);
      const live = read.getEntry({ entity_type: 'timeline', entity_id: `terminal:claude:${session}:turn-0:reply` });
      assert.equal(live.data.body, reply);
      assert.deepEqual(JSON.parse(live.data.files_json), ['src/result.cjs']);
    } finally { db.close(); }
  }
});

test('bulk legacy import reclaims WAL space without waiting for an active reader', async t => {
  const { directory } = location(t), archiveFile = path.join(directory, 'archive.jsonl'), filename = path.join(directory, 'memory.db');
  const db = openMemoryDb(filename), reader = openMemoryDb(filename, { readOnly: true });
  try {
    const bulk = '0123456789 Example text. '.repeat(167);
    writeRows(archiveFile, Array.from({ length: 2500 }, (_, i) => ({ key: 'old-round-' + i, reply: bulk + i })));
    reader.exec('BEGIN');
    assert.equal(reader.prepare('SELECT count(*) AS n FROM timeline').get().n, 0);
    assert.equal((await importLegacyProject(db, { archiveFile })).timeline, 2500);
    assert.equal(reader.prepare('SELECT count(*) AS n FROM timeline').get().n, 0);
    assert.ok(fs.statSync(filename + '-wal').size > 8 * 1024 ** 2);
    const start = performance.now();
    await importLegacyProject(db, { archiveFile: path.join(directory, 'missing.jsonl') });
    const checkpointMs = performance.now() - start;
    assertLatency(t, 'Checkpoint attempt with a reader holding the WAL', checkpointMs, 250);
    reader.exec('COMMIT');
    assert.equal((await importLegacyProject(db, { archiveFile })).timeline, 0);
    assert.equal(fs.statSync(filename + '-wal').size, 0);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  } finally { reader.close(); db.close(); }
});

test('legacy reply updates preserve one searchable record for the same archive key', async t => {
  const { directory } = location(t), archiveFile = path.join(directory, 'archive.jsonl');
  const db = openMemoryDb(':memory:'), read = createMemoryReader(db);
  const round = { key: 'claude:example:abcd1234abcd1234', agent: 'claude', session: 'example', at: 100 };
  try {
    writeRows(archiveFile, [{ ...round, reply: 'An earlier reply' }]);
    await importLegacyProject(db, { archiveFile });
    const [first] = read.search({ query: 'earlier reply' }).items;
    writeRows(archiveFile, [{ ...round, reply: 'A completed reply' }]);
    await importLegacyProject(db, { archiveFile });
    assert.deepEqual(read.search({ query: 'reply' }).items.map(row => row.entity_id), [first.entity_id]);
    assert.equal(read.getEntry(first).data.body, 'A completed reply');
    assert.equal((await importLegacyProject(db, { archiveFile })).timeline, 0);
  } finally { db.close(); }
});

test('an observed different prompt prevents merging a later turn with the same reply text', async t => {
  const { directory } = location(t), archiveFile = path.join(directory, 'archive.jsonl');
  const db = openMemoryDb(':memory:'), writer = createMemoryWriter(db), read = createMemoryReader(db);
  const reply = 'The same reply to different prompts', session = 'example', at = 100;
  const key = 'claude:example:' + createHash('sha1').update(at + '\nEarlier prompt').digest('hex').slice(0, 16);
  try {
    writeRows(archiveFile, [{ key, agent: 'claude', session, at, ask: 'Earlier prompt', reply }]);
    await importLegacyProject(db, { archiveFile });
    const fields = { speaker_agent: 'claude', provider_session_id: session, turn_id: 'later', provenance: 'transcript_backfill' };
    writer.appendTimeline({ ...fields, id: 'session-prompt-later', kind: 'session_input', body: 'Later prompt', occurred_at: 110 });
    writer.appendTimeline({ ...fields, id: 'terminal:claude:example:later:reply', kind: 'orchestrator_reply', body: reply, occurred_at: 120 });
    assert.equal(read.search({ query: 'same reply' }).items.length, 2);
  } finally { db.close(); }
});

test('a blank terminal reply cannot consume an archive copy of a later full reply', async t => {
  const { directory } = location(t), archiveFile = path.join(directory, 'archive.jsonl');
  const session = 'example', at = 100, ask = 'The matching prompt', reply = 'The complete reply worth keeping';
  const key = 'claude:example:' + createHash('sha1').update(at + '\n' + ask).digest('hex').slice(0, 16);
  writeRows(archiveFile, [{ key, agent: 'claude', session, at, ask, reply }]);
  for (const importFirst of [true, false]) {
    const db = openMemoryDb(':memory:'), writer = createMemoryWriter(db), read = createMemoryReader(db);
    try {
      if (importFirst) await importLegacyProject(db, { archiveFile });
      const fields = { speaker_agent: 'claude', provider_session_id: session, provenance: 'transcript_backfill' };
      writer.appendTimeline({ ...fields, turn_id: 'blank', id: 'terminal-in:claude:example:prompt', kind: 'system_notice', body: ask, occurred_at: at });
      writer.appendTimeline({ ...fields, turn_id: 'blank', id: 'terminal:claude:example:blank:reply', kind: 'orchestrator_reply', body: '', occurred_at: 110 });
      const full = 'terminal:claude:example:full:reply';
      writer.appendTimeline({ ...fields, turn_id: 'full', id: full, kind: 'orchestrator_reply', body: reply, occurred_at: 120 });
      if (!importFirst) await importLegacyProject(db, { archiveFile });
      assert.deepEqual(read.search({ query: 'reply worth keeping' }).items.map(row => row.entity_id), [full]);
    } finally { db.close(); }
  }
});

test('the shared native turn key matches without a provider session or a common timestamp', async t => {
  const { directory } = location(t), archiveFile = path.join(directory, 'archive.jsonl');
  const db = openMemoryDb(':memory:'), writer = createMemoryWriter(db), read = createMemoryReader(db);
  const key = 'native:codex:runtime:turn';
  try {
    writer.appendTimeline({ id: key + ':reply', speaker_agent: 'codex', kind: 'orchestrator_reply', body: 'A full native reply', provenance: 'native_event', occurred_at: 200 });
    writeRows(archiveFile, [{ key, agent: 'codex', at: 100, reply: 'A cached native reply' }]);
    await importLegacyProject(db, { archiveFile });
    assert.deepEqual(read.search({ query: 'native reply' }).items.map(row => row.entity_id), [key + ':reply']);
    const entry = read.getEntry({ entity_type: 'timeline', entity_id: key + ':reply' }).data;
    assert.equal(entry.body, 'A full native reply');
    assert.equal(JSON.parse(entry.metadata_json).archivedReplies[0].body, 'A cached native reply');
  } finally { db.close(); }
});

test('legacy import resumes a detached run when its finish evidence arrives later', async t => {
  const { teamDir } = location(t), db = openMemoryDb(':memory:');
  const started = 1_790_000_000_000, ended = started + 3000;
  const receipt = { id: 'delayed-run', argv: ['--title', 'Previously started'], createdAt: started, confirmedAt: started };
  try {
    fs.writeFileSync(path.join(teamDir, 'detached', receipt.id + '.json'), JSON.stringify(receipt));
    await importLegacyProject(db, { teamDir });
    assert.equal(db.prepare('SELECT status FROM tasks').get().status, 'running');
    writeRows(path.join(teamDir, 'journal.jsonl'),
      [{ type: 'end', id: receipt.id, time: ended, reason: 'error', session: 'proved-session', outputTokens: 3 }]);
    await importLegacyProject(db, { teamDir });
    await importLegacyProject(db, { teamDir });
    const run = db.prepare('SELECT * FROM runs').get();
    assert.deepEqual([run.ended_at, run.end_reason, run.provider_session_id, run.output_tokens], [ended, 'error', 'proved-session', 3]);
    assert.equal(db.prepare('SELECT status FROM tasks').get().status, 'failed');
    assert.deepEqual(db.prepare('SELECT to_status FROM task_events ORDER BY seq').all().map(row => row.to_status), ['running', 'failed']);
  } finally { db.close(); }
});

test('a receipt read after its journal line is gone describes the run, settled or not, and ends one whose line had no time', async t => {
  const { teamDir } = location(t), db = openMemoryDb(':memory:'), journal = path.join(teamDir, 'journal.jsonl');
  const receipt = { format: 'agentrix.detached-run', version: 2, argv: ['--seat', 'fixture-seat'], createdAt: 10, startedAt: 10 };
  const save = row => fs.writeFileSync(path.join(teamDir, 'detached', row.id + '.json'), JSON.stringify({ ...receipt, ...row }));
  try {
    writeRows(journal, [{ type: 'end', id: 'unsettled', time: 30, reason: 'exit' }, { type: 'end', id: 'untimed', reason: 'exit' }]);
    await importLegacyProject(db, { teamDir });
    fs.rmSync(journal);
    save({ id: 'unsettled' });
    save({ id: 'untimed', settled: true, endedAt: 40, endReason: 'exit' });
    for (let i = 0; i < 2; i++) await importLegacyProject(db, { teamDir });
    assert.deepEqual(db.prepare('SELECT id,seat,started_at,ended_at FROM runs ORDER BY id').all().map(Object.values),
      [['unsettled', 'fixture-seat', 10, 30], ['untimed', 'fixture-seat', 10, 40]]);
  } finally { db.close(); }
});

test('a finished detached receipt closes an already recorded live run on its original task', async t => {
  const { teamDir } = location(t);
  using db = openMemoryDb(':memory:');
  const writer = createMemoryWriter(db), id = 'already-running', taskId = 'original-task';
  const started = 1_790_000_000_000, ended = started + 3000;
  writer.planTask({ task_id: taskId, title: 'Live task', description: 'Created before restart' });
  writer.createRun({ run_id: id, task_id: taskId, seat: 'original-seat', agent: 'codex', started_at: started });
  writer.confirmRun(id, { confirmed_at: started, provider_session_id: 'original-session' });
  writeRows(path.join(teamDir, 'journal.jsonl'), [{ type: 'end', id, time: ended - 1, reason: 'exit' }]);
  await importLegacyProject(db, { teamDir });
  assert.equal(db.prepare('SELECT ended_at FROM runs WHERE id=?').get(id).ended_at, null);
  fs.writeFileSync(path.join(teamDir, 'detached', id + '.json'), JSON.stringify({ id, argv: [],
    format: 'agentrix.detached-run', version: 2, ended: { type: 'dispatch.ended', id, at: ended, reason: 'exit', exitCode: 0 } }));
  await importLegacyProject(db, { teamDir });
  await importLegacyProject(db, { teamDir });
  const run = db.prepare('SELECT * FROM runs').get();
  assert.deepEqual([run.task_id, run.seat, run.provider_session_id, run.ended_at, run.end_reason, run.exit_code],
    [taskId, 'original-seat', 'original-session', ended, 'exit', 0]);
  assert.deepEqual(db.prepare('SELECT id,status,archived FROM tasks').all().map(row => [row.id, row.status, row.archived]), [[taskId, 'handed_back', 0]]);
  const events = db.prepare("SELECT from_status,to_status,occurred_at FROM task_events WHERE evidence_kind='legacy_import'").all();
  assert.deepEqual(events.map(row => [row.from_status, row.to_status, row.occurred_at]), [['running', 'handed_back', ended]]);
});

test('only a settled failed start ends its original task on import, including when there is no endedAt', async t => {
  const { teamDir } = location(t);
  using db = openMemoryDb(':memory:');
  const writer = createMemoryWriter(db), id = 'failed-launch';
  const { task_id } = writer.createRun({ run_id: id, title: id, started_at: 10 });
  const startFailed = { id, type: 'dispatch.start-failed', at: 20, code: 'spawn', message: 'Cannot start' };
  const save = settled => writeRows(path.join(teamDir, 'detached', id + '.json'), [{ id, format: 'agentrix.detached-run', version: 2, argv: [], settled, startFailed }]);
  save(false);
  await importLegacyProject(db, { teamDir });
  assert.throws(() => writer.createRun({ task_id }), { code: 'memory.task_already_running' });
  save(true);
  await importLegacyProject(db, { teamDir });
  await importLegacyProject(db, { teamDir });
  const row = db.prepare('SELECT status,ended_at,end_reason,end_detail,exit_code FROM runs JOIN tasks ON tasks.id=runs.task_id').get();
  assert.deepEqual(Object.values(row), ['failed', 20, 'error', 'Cannot start', 1]);
  assert.equal(writer.createRun({ task_id }).task_id, task_id);
});

test('a current receipt whose run has not ended is left to its helper, which registers the run on a real task', async t => {
  const { teamDir } = location(t), db = openMemoryDb(':memory:');
  const writer = createMemoryWriter(db), id = '6a1f0c2e-1b2d-4c3e-8f4a-5b6c7d8e9f01', started = 1_790_000_000_000;
  const receipt = { id, argv: ['--seat', 'reviewer', '--title', 'Starting role'], format: 'agentrix.detached-run', version: 2, createdAt: started };
  const file = path.join(teamDir, 'detached', id + '.json');
  try {
    fs.writeFileSync(file, JSON.stringify(receipt));
    await importLegacyProject(db, { teamDir });
    assert.equal(db.prepare('SELECT count(*) AS n FROM runs').get().n, 0);
    const { task_id: taskId } = writer.createRun({ run_id: id, title: 'Starting role', seat: 'reviewer', agent: 'codex', started_at: started });
    writer.saveRunHandback({ run_id: id, task_id: taskId, calls: 1, answer: 'Handback before receipt', needsApproval: [{ action: 'Ship', reason: 'Ready' }] });
    assert.match(taskId, /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i);
    fs.writeFileSync(file, JSON.stringify({ ...receipt, settled: true, endedAt: started + 5,
      ended: { type: 'dispatch.ended', id, at: started + 5, reason: 'killed', stoppedBy: 'owner', detail: 'Last words', exitCode: 1 } }));
    await importLegacyProject(db, { teamDir });
    const run = db.prepare('SELECT * FROM runs WHERE id=?').get(id);
    assert.deepEqual([run.task_id, run.ended_at], [taskId, started + 5]);
    assert.deepEqual([run.answer_text, run.stopped_by, run.end_detail, JSON.parse(run.needs_approval_json)],
      ['Handback before receipt', 'owner', 'Last words', [{ action: 'Ship', reason: 'Ready' }]]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM tasks WHERE id LIKE 'legacy:%'").get().n, 0);
  } finally { db.close(); }
});

test('a queued handback fills in a detached completion once and leaves a newer run in charge of the task', async t => {
  const { directory, teamDir } = location(t), filename = path.join(directory, 'memory.db');
  const runId = 'run-with-detached-end', taskId = 'shared-task';
  const handback = { run_id: runId, ended_at: 30, reason: 'exit', answer_text: 'Full handback arrived later',
    findings: ['A finding from the live run'], checks: [{ id: 'late-check', command: 'node --test fixture', status: 'pass' }] };
  {
    using db = openMemoryDb(filename);
    const write = createMemoryWriter(db, { spoolDir: null });
    write.planTask({ task_id: taskId, title: 'Live task', description: 'Same task has two runs' });
    write.createRun({ run_id: runId, task_id: taskId, started_at: 10 });
    write.confirmRun(runId, { confirmed_at: 10 });
    fs.writeFileSync(path.join(teamDir, 'detached', runId + '.json'), JSON.stringify({ id: runId, argv: [], endedAt: 31, endReason: 'exit' }));
    await importLegacyProject(db, { teamDir });
    assert.equal(db.prepare('SELECT ended_at FROM runs WHERE id=?').get(runId).ended_at, 31);
    write.createRun({ run_id: 'newer-run', task_id: taskId, started_at: 40 });
    write.confirmRun('newer-run', { confirmed_at: 40 });
    assert.equal(createMemoryWriter(null, { spoolDir: directory }).finalizeRun(handback).spooled, true);
  }
  using db = openMemoryDb(filename);
  assert.deepEqual(db.spoolResult, { applied: 1, failed: 0 });
  assert.deepEqual({ ...db.prepare('SELECT ended_at,answer_text FROM runs WHERE id=?').get(runId) }, { ended_at: 30, answer_text: handback.answer_text });
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(taskId).status, 'running');
  createMemoryWriter(db, { spoolDir: null }).finalizeRun(handback);
  assert.equal(db.prepare("SELECT count(*) AS n FROM task_events WHERE run_id=? AND evidence_kind='worker_exit'").get(runId).n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM checks WHERE id=?').get('late-check').n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM timeline WHERE run_id=? AND kind='role_finding'").get(runId).n, 1);
});

test('legacy import leaves placeholder descriptions and empty run text out of both search indexes', async t => {
  const { teamDir } = location(t), db = openMemoryDb(':memory:');
  const reader = createMemoryReader(db), writer = createMemoryWriter(db);
  try {
    db.prepare("INSERT INTO tasks(id,title,description,status,created_by,origin_source,updated_at) VALUES(?,?,?,'handed_back','legacy','legacy_journal',1)")
      .run('prior-task', 'Prior archived task', 'unknown');
    db.exec("INSERT INTO runs(id,task_id,role_type,agent,origin_source) VALUES ('prior-run','prior-task','test','codex','legacy_journal')");
    const { task_id } = writer.planTask({ title: 'Live task', description: 'unknown' });
    writeRows(path.join(teamDir, 'journal.jsonl'), [
      { type: 'end', id: 'new-archive', title: 'New archived task', time: 20 },
      { type: 'end', id: 'no-title', time: 21 },
    ]);
    writeRows(path.join(teamDir, 'memory.jsonl'), [{ source: 'findings', runId: 'no-title', at: 22, text: 'A real finding' }]);
    await importLegacyProject(db, { teamDir });
    const search = query => reader.search({ query, kinds: ['task', 'run'] }).items;
    assert.deepEqual(search('unknown').map(row => row.entity_id), [task_id]);
    assert.deepEqual(search('un').map(row => row.entity_id), [task_id]);
    const archived = search('archived task');
    assert.deepEqual(archived.map(row => row.entity_id).sort(), ['legacy:jrn:new-archive', 'new-archive', 'prior-run', 'prior-task']);
    assert.ok(archived.every(row => row.snippet === ''));
    assert.equal(search('real finding')[0].entity_id, 'no-title');
    assert.equal(reader.getEntry({ entity_type: 'task', entity_id: 'prior-task' }).data.description, 'unknown');
  } finally { db.close(); }
});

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

test('legacy incident import derives real titles, marks entries with fix text as fixed and skips contentless rows', async t => {
  const { teamDir } = location(t), db = openMemoryDb(':memory:');
  const longCause = '长原因说明\n'.repeat(40);
  try {
    writeRows(path.join(teamDir, 'journal.jsonl'), [
      { type: 'incident', cause: 'WAL file stayed large', fix: 'Added truncation checkpoint', time: 100 },
      { type: 'incident', title: 'unknown', cause: 'Socket dropped on reload', fix: '', time: 101 },
      { type: 'incident', summary: 'Startup race on Windows', fix: 'Serialized init lock', time: 102 },
      { type: 'incident', category: 'terminal-resize', time: 103 },
      { type: 'incident', fix: 'Guarded empty metadata payload', time: 104 },
      { type: 'incident', cause: longCause, fix: 'Bounded buffer size', time: 105 },
      { type: 'incident', time: 106 },
      { type: 'finding', title: 'unknown', time: 107 },
      { type: 'incident', cause: 'x', fix: '   ', time: 108 },
    ]);
    const first = await importLegacyProject(db, { teamDir });
    assert.equal(first.bugs, 6);
    assert.equal(first.skipped, 3);
    assert.equal(first.unprojected, 0);
    assert.equal((await importLegacyProject(db, { teamDir })).bugs, 0);
    const rows = db.prepare('SELECT title,status FROM bugs ORDER BY created_at').all().map(row => [row.title, row.status]);
    assert.deepEqual(rows.slice(0, 5), [
      ['WAL file stayed large', 'fixed'],
      ['Socket dropped on reload', 'open'],
      ['Startup race on Windows', 'fixed'],
      ['terminal-resize', 'open'],
      ['Guarded empty metadata payload', 'fixed'],
    ]);
    const [clippedTitle, clippedStatus] = rows[5];
    assert.equal(clippedStatus, 'fixed');
    assert.ok(Buffer.byteLength(clippedTitle) <= 200 && clippedTitle.endsWith('…') && !clippedTitle.includes('\n') && !clippedTitle.includes('\uFFFD'));
  } finally { db.close(); }
});
