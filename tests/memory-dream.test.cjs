const assert = require('node:assert/strict');
const test = require('node:test');
require('./fixtures/team-isolation.cjs');
const { insertRow, openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { extractOwnerBatch, retractExtraction, getState, setState } = require('../electron/features/memory/extract.cjs');
const { consolidateStep, rebuildConsolidation } = require('../electron/features/memory/consolidate.cjs');
const {
  createMemoryReader, handoffCommitments, listActiveDigests, listRelevantExtractions,
} = require('../electron/features/memory/query.cjs');
const { extractedKey } = require('../electron/features/memory/keyed-schema.cjs');
const { checkDreamDue, runDream, DREAM_JOB } = require('../electron/features/memory/dream.cjs');
const { createConsolidationScheduler } = require('../electron/features/memory/ipc.cjs');
const { queryModelConsolidationStats } = require('../scripts/collab-metrics.cjs');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 1);
const EVIDENCE_TABLES = [
  'meta', 'tasks', 'task_deps', 'task_events', 'runs', 'changes', 'change_files', 'change_links', 'change_tasks',
  'checks', 'check_files', 'bugs', 'bug_files', 'bug_events', 'bug_protections', 'bug_regressions',
  'timeline', 'timeline_aliases', 'rules', 'memory_writes', 'run_facts', 'search_keys',
];

function openFixture(t) {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  return { db, write: createMemoryWriter(db, { spoolDir: null }) };
}

const snapshot = (db, tables) => Object.fromEntries(tables.map(table => [
  table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row })),
]));

function addSessions(write, count, at, prefix = 's') {
  for (let i = 0; i < count; i++) {
    write.appendTimeline({
      id: `${prefix}-${at}-${i}`, kind: 'orchestrator_reply', speaker_kind: 'orchestrator', speaker_agent: 'claude',
      provider_session_id: `${prefix}-session-${at}-${i}`, body: `Lead reply ${i}`, provenance: 'native_event',
      occurred_at: at, recorded_at: at,
    });
  }
}

// The dream reads the owner's extractions and open commitments, so the fixtures default to an inferred owner decision.
function addExtraction(db, { id, category = 'owner_decision', authority = 'model_inferred', summary, quote, sourceAt, sourceId = 'src', sourceType = 'timeline' }) {
  insertRow(db, 'memory_extractions', {
    id, category, authority, status: 'active', scope_type: 'project', scope_paths_json: '[]', topic_key: id, title: id,
    memory_key: authority === 'owner_said' && category.startsWith('owner_') ? extractedKey(id, id) : null,
    summary, verbatim_quote: quote ?? summary, source_type: sourceType, source_id: sourceId, source_at: sourceAt,
    meta_json: '{}', created_at: sourceAt, updated_at: sourceAt,
  });
}

function addDigest(db, { id, title, body, at = T0 }) {
  insertRow(db, 'memory_digests', {
    id, kind: 'topic_summary', tier: 1, scope_key: id, status: 'active', title, body, created_at: at, updated_at: at,
  });
}

function fakeModel(answer) {
  const calls = [];
  const runModel = async request => {
    calls.push(request);
    return typeof answer === 'function' ? answer(request) : { ok: true, text: JSON.stringify(answer), receipt: { observedModel: 'model-x' } };
  };
  return { calls, runModel };
}

const rowOf = (db, table, id) => ({ ...db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) });
const lastRun = db => {
  const row = db.prepare(`SELECT * FROM consolidation_runs WHERE job_kind=? ORDER BY started_at DESC, rowid DESC LIMIT 1`).get(DREAM_JOB);
  return { ...row, detail: JSON.parse(row.detail_json) };
};

test('the gate waits for 24 hours and 5 lead sessions, scans at most every 10 minutes and ignores role runs', t => {
  const { db, write } = openFixture(t);
  setState(db, 'dream.last_completed_at', T0, T0);
  addSessions(write, 4, T0 + HOUR);
  const { task_id } = write.planTask({ title: 'Role work', description: 'role' });
  write.createRun({ run_id: 'run-role', task_id, seat: 'backend', agent: 'codex', provider_session_id: 'role-session' });
  write.appendTimeline({
    id: 'role-said', kind: 'orchestrator_reply', speaker_kind: 'orchestrator', provider_session_id: 'role-session',
    body: 'Role conversation', provenance: 'native_event', occurred_at: T0 + HOUR, recorded_at: T0 + HOUR,
  });

  assert.equal(checkDreamDue(db, { now: T0 + 23 * HOUR }).reason, 'too_soon');
  const fewer = checkDreamDue(db, { now: T0 + 25 * HOUR });
  assert.deepEqual([fewer.due, fewer.reason, fewer.sessions], [false, 'few_sessions', 4]);

  addSessions(write, 1, T0 + 25 * HOUR + 60_000, 'late');
  assert.equal(checkDreamDue(db, { now: T0 + 25 * HOUR + 9 * 60_000 }).reason, 'scan_throttled');
  const due = checkDreamDue(db, { now: T0 + 25 * HOUR + 10 * 60_000 });
  assert.deepEqual([due.due, due.sessions], [true, 5]);

  addSessions(write, 5, T0 + 2 * HOUR, 'early');
  assert.equal(checkDreamDue(db, { now: T0 + 20 * HOUR }).reason, 'too_soon', 'five sessions do not shorten the 24 hours');
});

test('a live recent lock makes a second caller yield, and a lock older than an hour or of a dead process is reclaimed', async t => {
  const { db, write } = openFixture(t);
  addSessions(write, 5, T0);
  addExtraction(db, { id: 'ext-a', summary: 'Fact A', sourceAt: T0 });
  const now = T0 + DAY;
  const model = fakeModel({ operations: [] });

  setState(db, 'dream.lock', { token: 'other', pid: 4242, acquiredAt: now - 10 * 60_000 }, now);
  const yielded = await runDream(db, { now, runModel: model.runModel, isAlive: () => true });
  assert.deepEqual([yielded.skipped, yielded.reason, model.calls.length], [true, 'locked', 0]);

  const dead = await runDream(db, { now, runModel: model.runModel, isAlive: () => false });
  assert.equal(dead.ok, true);
  assert.equal(model.calls.length, 1);

  setState(db, 'dream.last_completed_at', now - 2 * DAY, now);
  setState(db, 'dream.lock', { token: 'other', pid: 4242, acquiredAt: now - HOUR - 1 }, now);
  const stale = await runDream(db, { now, runModel: model.runModel, isAlive: () => true });
  assert.equal(stale.ok, true);
  assert.equal(model.calls.length, 2);
  assert.equal(getState(db, 'dream.lock'), null);
  assert.equal(getState(db, 'dream.last_completed_at'), now);
});

test('a failed or skipped model call releases the lock without postponing the next attempt by a full period', async t => {
  const { db, write } = openFixture(t);
  setState(db, 'dream.last_completed_at', T0, T0);
  addSessions(write, 5, T0 + HOUR);
  addExtraction(db, { id: 'ext-a', summary: 'Fact A', sourceAt: T0 });
  const now = T0 + 25 * HOUR;
  assert.equal(checkDreamDue(db, { now }).due, true);

  const failing = await runDream(db, { now, runModel: async () => { throw new Error('boom'); } });
  assert.deepEqual([failing.ok, failing.reason], [false, 'model_error']);
  assert.equal(getState(db, 'dream.last_completed_at'), T0);
  assert.equal(getState(db, 'dream.lock'), null);
  assert.equal(lastRun(db).status, 'failed');

  const cooled = await runDream(db, { now, runModel: async () => ({ ok: false, skipped: true, reason: 'cooldown' }) });
  assert.deepEqual([cooled.skipped, cooled.reason], [true, 'cooldown']);
  assert.equal(getState(db, 'dream.last_completed_at'), T0);

  assert.equal(checkDreamDue(db, { now: now + 10 * 60_000 }).due, true, 'due again after the scan interval, not a day later');
});

function seedOperationsFixture(db, write) {
  write.appendTimeline({
    id: 'rec-fix', kind: 'owner_ask', speaker_kind: 'owner', body: 'The memory database now lives under the Git folder.',
    provenance: 'ipc_send', occurred_at: T0 + 2 * HOUR, recorded_at: T0 + 2 * HOUR,
  });
  const { task_id } = write.planTask({ title: 'Ship it', description: 'ship' });
  write.createRun({ run_id: 'run-done', task_id, seat: 'backend', agent: 'codex' });
  write.finalizeRun({ run_id: 'run-done', end_reason: 'exit', ended_at: T0 + 3 * HOUR, answer_text: 'Release notes written and published.' });
  addExtraction(db, { id: 'dup-old', summary: 'Backups run hourly', sourceAt: T0 - 2 * HOUR });
  addExtraction(db, { id: 'dup-new', summary: 'Backups run every hour', sourceAt: T0 - HOUR });
  addExtraction(db, { id: 'stale-fact', summary: 'The memory database lives in the project folder', sourceAt: T0 - HOUR });
  addExtraction(db, { id: 'rel-date', summary: 'The beta ships tomorrow', sourceAt: T0 });
  addExtraction(db, { id: 'promise', category: 'open_commitment', summary: 'Write the release notes', sourceAt: T0 + HOUR });
  addExtraction(db, { id: 'old-news', summary: 'A temporary workaround is in place', sourceAt: T0 - DAY });
  addExtraction(db, { id: 'owner-old', category: 'owner_requirement', authority: 'owner_said', summary: 'Use plain words', quote: '用大白话', sourceAt: T0 - DAY });
  addExtraction(db, { id: 'owner-new', category: 'owner_requirement', authority: 'owner_said', summary: 'Plain words only', quote: '只用大白话', sourceAt: T0 });
  addDigest(db, { id: 'dig-a', title: 'Backup cadence', body: 'Backups are hourly.' });
  addDigest(db, { id: 'dig-b', title: 'Backup cadence (2)', body: 'Backups are hourly, merged.' });
  addDigest(db, { id: 'dig-c', title: 'Old workaround', body: 'Temporary workaround notes.' });
}

const VALID_OPERATIONS = [
  { op: 'merge', target: 'extraction', keep: 'dup-new', merge: ['dup-old'], summary: 'Backups run every hour (merged)', reason: 'same fact' },
  { op: 'supersede', target: 'digest', id: 'dig-a', by: 'dig-b' },
  { op: 'correct', id: 'stale-fact', summary: 'The memory database lives under the Git folder', source: { type: 'timeline', id: 'rec-fix' } },
  { op: 'absolute_date', id: 'rel-date', summary: 'The beta ships on 2026-11-02' },
  { op: 'close_commitment', id: 'promise', source: { type: 'run', id: 'run-done' } },
  { op: 'drop', target: 'extraction', id: 'old-news' },
  { op: 'drop', target: 'digest', id: 'dig-c' },
  { op: 'merge', target: 'extraction', keep: 'owner-new', merge: ['owner-old'] },
];

test('each operation kind is applied to the layer only, recorded, and the item leaves handoff, brief notes and search', async t => {
  const { db, write } = openFixture(t);
  seedOperationsFixture(db, write);
  const evidence = snapshot(db, EVIDENCE_TABLES);
  const model = fakeModel({ operations: VALID_OPERATIONS });
  const res = await runDream(db, { now: T0 + DAY, runModel: model.runModel });
  assert.equal(res.ok, true);
  assert.equal(res.applied, VALID_OPERATIONS.length);
  assert.deepEqual(res.rejected, {});

  assert.deepEqual([rowOf(db, 'memory_extractions', 'dup-old').status, rowOf(db, 'memory_extractions', 'dup-old').superseded_by], ['superseded', 'dup-new']);
  assert.equal(rowOf(db, 'memory_extractions', 'dup-new').summary, 'Backups run every hour (merged)');
  assert.equal(JSON.parse(rowOf(db, 'memory_extractions', 'dup-new').meta_json).dream[0].previous_summary, 'Backups run every hour');
  assert.deepEqual([rowOf(db, 'memory_digests', 'dig-a').status, rowOf(db, 'memory_digests', 'dig-a').superseded_by], ['superseded', 'dig-b']);
  assert.equal(rowOf(db, 'memory_extractions', 'stale-fact').summary, 'The memory database lives under the Git folder');
  assert.ok(db.prepare("SELECT 1 FROM memory_extraction_sources WHERE extraction_id='stale-fact' AND role='corroborates' AND source_id='rec-fix'").get());
  assert.equal(rowOf(db, 'memory_extractions', 'rel-date').summary, 'The beta ships on 2026-11-02');
  assert.equal(rowOf(db, 'memory_extractions', 'promise').status, 'fulfilled');
  assert.ok(db.prepare("SELECT 1 FROM memory_extraction_sources WHERE extraction_id='promise' AND role='fulfilled_by' AND source_id='run-done'").get());
  assert.equal(rowOf(db, 'memory_extractions', 'old-news').status, 'stale');
  assert.equal(rowOf(db, 'memory_digests', 'dig-c').status, 'stale');
  assert.equal(rowOf(db, 'memory_extractions', 'owner-old').status, 'superseded');
  assert.deepEqual([rowOf(db, 'memory_extractions', 'owner-new').summary, rowOf(db, 'memory_extractions', 'owner-new').verbatim_quote],
    ['Plain words only', '只用大白话']);
  assert.deepEqual(snapshot(db, EVIDENCE_TABLES), evidence, 'evidence and rules stay untouched');

  const run = lastRun(db);
  assert.equal(run.status, 'succeeded');
  assert.equal(run.detail.applied.merge, 2);
  assert.equal(run.detail.before.extractions - run.detail.after.extractions, 4);
  assert.equal(run.detail.before.digests - run.detail.after.digests, 2);
  assert.equal(run.detail.operations.length, VALID_OPERATIONS.length);
  assert.deepEqual(queryModelConsolidationStats(db, 0, Number.MAX_SAFE_INTEGER), {
    runs: 1, succeeded: 1, failed: 0, skipped: 0, items_before: 11, items_after: 5,
    merges: 2, supersessions: 1, corrections: 2, closed_commitments: 1, drops: 2, rejected_operations: 0,
  });

  const gone = ['dup-old', 'old-news', 'promise', 'owner-old'];
  const now = T0 + DAY;
  const brief = listRelevantExtractions(db, { limit: 50, now }).map(row => row.id);
  assert.ok(gone.every(id => !brief.includes(id)) && brief.includes('dup-new'));
  assert.ok(!handoffCommitments(db, { now }).lines.join('\n').includes('release notes'));
  assert.deepEqual(createMemoryReader(db).catalog({ now }).items.map(item => item.summary), ['Plain words only']);
  assert.deepEqual(listActiveDigests(db, { kinds: ['topic_summary'] }).map(row => row.id), ['dig-b']);
  const search = createMemoryReader(db).search({ query: 'Backup' });
  assert.deepEqual((search.digests ?? []).map(row => row.id), ['dig-b']);
  assert.ok(!(createMemoryReader(db).search({ query: 'Backups', kinds: ['extraction'] }).extractions ?? []).some(row => row.id === 'dup-old'));
});

test('operations with unknown ids, missing sources, evidence or rule targets, or owner wording changes are rejected', async t => {
  const { db, write } = openFixture(t);
  seedOperationsFixture(db, write);
  const layerBefore = snapshot(db, ['memory_extractions', 'memory_digests', 'memory_extraction_sources']);
  const evidence = snapshot(db, EVIDENCE_TABLES);
  const operations = [
    { op: 'merge', target: 'extraction', keep: 'dup-new', merge: ['no-such-id'] },
    { op: 'correct', id: 'stale-fact', summary: 'Invented without a source' },
    { op: 'correct', id: 'stale-fact', summary: 'Cites a missing record', source: { type: 'timeline', id: 'ghost' } },
    { op: 'drop', target: 'task', id: 'anything' },
    { op: 'supersede', target: 'rule', id: 'rule-1', by: 'rule-2' },
    { op: 'correct', id: 'owner-new', summary: 'Reworded owner statement', source: { type: 'timeline', id: 'rec-fix' } },
    { op: 'merge', target: 'extraction', keep: 'owner-old', merge: ['owner-new'] },
    { op: 'merge', target: 'extraction', keep: 'owner-new', merge: ['owner-old'], summary: 'Merged owner wording' },
    { op: 'drop', target: 'extraction', id: 'owner-new' },
    { op: 'close_commitment', id: 'promise', source: { type: 'timeline', id: 'rec-fix-missing' } },
    { op: 'absolute_date', id: 'rel-date', summary: 'The beta ships on 2031-01-01' },
    { op: 'rewrite_everything' },
  ];
  const res = await runDream(db, { now: T0 + DAY, runModel: fakeModel({ operations }).runModel });
  assert.equal(res.applied, 0);
  assert.deepEqual(res.rejected, {
    unknown_id: 1, missing_source: 1, unknown_source: 2, touches_evidence: 1, touches_rules: 1,
    owner_said_wording: 2, owner_said_protected: 2, date_unsupported: 1, unknown_op: 1,
  });
  assert.deepEqual(snapshot(db, ['memory_extractions', 'memory_digests', 'memory_extraction_sources']), layerBefore);
  assert.deepEqual(snapshot(db, EVIDENCE_TABLES), evidence);
  assert.equal(lastRun(db).detail.operations.every(entry => entry.status === 'rejected'), true);
});

test('a commitment is not closed by its own source, an earlier source or a record that was not sent', async t => {
  const { db, write } = openFixture(t);
  const now = T0 + 10 * DAY;
  addOwnerRecord(write, 'promise-said', now - 3 * DAY, 'I will write the notes');
  addOwnerRecord(write, 'before', now - 4 * DAY, 'Earlier message');
  addOwnerRecord(write, 'unsent', now - 9 * DAY, 'Outside the period');
  addRoleRun(write, 'run-done', now - DAY, 'Notes written');
  addExtraction(db, { id: 'promise', category: 'open_commitment', summary: 'Write the notes', sourceAt: now - 3 * DAY, sourceId: 'promise-said' });
  addExtraction(db, { id: 'fact', summary: 'Notes live in docs', sourceAt: now - 3 * DAY });
  const operations = [
    { op: 'close_commitment', id: 'promise', source: { type: 'timeline', id: 'promise-said' } },
    { op: 'close_commitment', id: 'promise', source: { type: 'timeline', id: 'before' } },
    { op: 'close_commitment', id: 'promise', source: { type: 'timeline', id: 'unsent' } },
    { op: 'correct', id: 'fact', summary: 'Notes live in the wiki', source: { type: 'timeline', id: 'unsent' } },
    { op: 'close_commitment', id: 'promise', source: { type: 'run', id: 'run-done' } },
  ];
  const res = await runDream(db, { now, runModel: fakeModel({ operations }).runModel });
  assert.deepEqual(res.rejected, { own_source: 1, source_not_later: 1, source_not_sent: 2 });
  assert.equal(res.applied, 1);
  assert.equal(rowOf(db, 'memory_extractions', 'promise').status, 'fulfilled');
  assert.equal(rowOf(db, 'memory_extractions', 'fact').summary, 'Notes live in docs');
});

test('an unparsable answer changes nothing, spends the period and is never resent', async t => {
  const { db, write } = openFixture(t);
  seedOperationsFixture(db, write);
  addSessions(write, 5, T0 + HOUR);
  const layerBefore = snapshot(db, ['memory_extractions', 'memory_digests']);
  const model = fakeModel(() => ({ ok: true, text: 'Sure! Here are some thoughts: merge the backups.' }));
  const now = T0 + DAY;
  const first = await runDream(db, { now, runModel: model.runModel });
  assert.deepEqual([first.ok, first.reason], [false, 'invalid_json']);
  assert.deepEqual(snapshot(db, ['memory_extractions', 'memory_digests']), layerBefore);
  assert.equal(lastRun(db).skip_reason, 'invalid_json');
  assert.equal(getState(db, 'dream.last_completed_at'), now);

  const again = await runDream(db, { now: now + HOUR, runModel: model.runModel });
  assert.deepEqual([again.skipped, again.reason], [true, 'not_due']);
  assert.equal(checkDreamDue(db, { now: now + HOUR }).reason, 'too_soon');
  assert.equal(model.calls.length, 1);
});

function addOwnerRecord(write, id, at, body = `Owner record ${id} ` + 'x'.repeat(300)) {
  write.appendTimeline({ id, kind: 'owner_ask', speaker_kind: 'owner', body, provenance: 'ipc_send', occurred_at: at, recorded_at: at });
}

function addRoleRun(write, id, endedAt, answer) {
  const { task_id } = write.planTask({ title: 'Task ' + id, description: id });
  write.createRun({ run_id: id, task_id, seat: 'backend', agent: 'codex', started_at: endedAt - 1000 });
  write.finalizeRun({ run_id: id, end_reason: 'exit', ended_at: endedAt, ...(answer == null ? {} : { answer_text: answer }) });
}

test('the input is scrubbed and bounded: newest records of the period first, and what does not fit is not carried over', async t => {
  const { db, write } = openFixture(t);
  addExtraction(db, { id: 'ext-a', summary: 'Contact alice@example.com for keys', sourceAt: T0 });
  for (let i = 0; i < 40; i++) addOwnerRecord(write, `rec-${String(i).padStart(2, '0')}`, T0 + i);
  const model = fakeModel({ operations: [] });
  const now = T0 + DAY;
  await runDream(db, { now, runModel: model.runModel, budget: 6000 });
  const first = JSON.parse(model.calls[0].prompt);
  assert.ok(model.calls[0].prompt.length <= 6000);
  assert.ok(!model.calls[0].prompt.includes('alice@example.com'));
  assert.ok(first.records.length > 0 && first.records.length < 40);
  assert.equal(first.records[0].id, 'rec-39', 'newest first');
  assert.deepEqual(getState(db, 'dream.cursor'), { periodEnd: now }, 'the cursor ends at the period end');

  const again = await runDream(db, { now: now + HOUR, runModel: model.runModel, budget: 6000 });
  assert.equal(again.reason, 'not_due', 'no second pass inside the same due period');

  addOwnerRecord(write, 'rec-late', now + HOUR);
  const second = await runDream(db, { now: now + DAY + HOUR, runModel: model.runModel, budget: 6000 });
  assert.equal(second.ok, true);
  assert.deepEqual(JSON.parse(model.calls[1].prompt).records.map(r => r.id), ['rec-late'], 'older records that did not fit are not resent');
});

test('the first run covers the last 7 days and later runs cover what is new since the last completed run', async t => {
  const { db, write } = openFixture(t);
  const now = T0 + 10 * DAY;
  addOwnerRecord(write, 'too-old', now - 8 * DAY, 'Eight days old');
  addOwnerRecord(write, 'in-week', now - 6 * DAY, 'Six days old');
  addRoleRun(write, 'run-old', now - 8 * DAY, 'Old report');
  addRoleRun(write, 'run-week', now - 2 * DAY, 'Recent report');
  const model = fakeModel({ operations: [] });
  await runDream(db, { now, runModel: model.runModel });
  const first = JSON.parse(model.calls[0].prompt);
  assert.deepEqual(first.records.map(r => r.id), ['run-week', 'in-week']);
  assert.equal(first.period.from, new Date(now - 7 * DAY).toISOString().slice(0, 10));
  assert.equal(lastRun(db).detail.period.until, now);

  addOwnerRecord(write, 'after', now + HOUR, 'New since the last run');
  await runDream(db, { now: now + DAY, runModel: model.runModel });
  assert.deepEqual(JSON.parse(model.calls[1].prompt).records.map(r => r.id), ['after']);
  assert.deepEqual(getState(db, 'dream.cursor'), { periodEnd: now + DAY });
});

function addKindDigest(db, id, kind) {
  insertRow(db, 'memory_digests', { id, kind, tier: 1, scope_key: id, status: 'active', title: id, body: 'body', created_at: T0, updated_at: T0 });
}

test('the budget goes to owner extractions and commitments, then project facts, then handoff digests, then reports and owner records', async t => {
  const { db, write } = openFixture(t);
  const now = T0 + DAY;
  addExtraction(db, { id: 'owner-1', summary: 'Owner decision one', sourceAt: T0 });
  addExtraction(db, { id: 'promise-1', category: 'open_commitment', summary: 'Promised work', sourceAt: T0 });
  addExtraction(db, { id: 'fact-1', category: 'project_fact', summary: 'A role fact', sourceAt: T0 });
  addKindDigest(db, 'topic-1', 'topic_summary');
  addKindDigest(db, 'issue-1', 'issue_cluster');
  addKindDigest(db, 'hot-1', 'module_hotspot');
  insertRow(db, 'memory_annotations', {
    entity_type: 'task', entity_id: 'task-x', annotation_kind: 'stale_waiting', status: 'active', updated_at: T0,
  });
  addRoleRun(write, 'run-empty', T0 + HOUR, null);
  addRoleRun(write, 'run-full', T0 + 2 * HOUR, 'Report with content');
  addOwnerRecord(write, 'owner-said', T0 + 3 * HOUR, 'Owner message');
  write.appendTimeline({
    id: 'lead-said', kind: 'orchestrator_reply', speaker_kind: 'orchestrator', body: 'Lead reply', provenance: 'native_event',
    occurred_at: T0 + 4 * HOUR, recorded_at: T0 + 4 * HOUR,
  });
  const model = fakeModel({ operations: [] });
  await runDream(db, { now, runModel: model.runModel });
  const input = JSON.parse(model.calls[0].prompt);
  assert.deepEqual(input.layer.extractions.map(e => e.id).slice(0, 2).sort(), ['owner-1', 'promise-1']);
  assert.equal(input.layer.extractions[2].id, 'fact-1', 'project facts come after the owner layer');
  assert.deepEqual(input.layer.digests.map(d => d.id).sort(), ['issue-1', 'topic-1']);
  assert.equal(Object.hasOwn(input.layer, 'annotations'), false, 'annotations are not sent');
  assert.ok(!model.calls[0].prompt.includes('task-x'));
  assert.deepEqual(input.records.map(r => r.id), ['owner-said', 'run-full'], 'no empty run and no lead reply');

  const small = fakeModel({ operations: [] });
  setState(db, 'dream.last_completed_at', null, now);
  setState(db, 'dream.cursor', null, now);
  await runDream(db, { now: now + 1, runModel: small.runModel, budget: 420 });
  const bounded = JSON.parse(small.calls[0].prompt);
  assert.deepEqual([bounded.layer.extractions.length, bounded.layer.digests.length, bounded.records.length], [2, 0, 0], 'the owner layer goes first');

  const layerSize = input.layer.extractions.reduce((sum, item) => sum + JSON.stringify(item).length + 1, 0);
  const facts = fakeModel({ operations: [] });
  setState(db, 'dream.last_completed_at', null, now);
  setState(db, 'dream.cursor', null, now);
  await runDream(db, { now: now + 2, runModel: facts.runModel, budget: layerSize + 5 });
  const withFacts = JSON.parse(facts.calls[0].prompt);
  assert.deepEqual([withFacts.layer.extractions.length, withFacts.layer.digests.length, withFacts.records.length], [3, 0, 0],
    'project facts go before digests and records');
});

test('the default budget takes about 200k characters, and a tight budget still reaches every day of the period', async t => {
  const { db, write } = openFixture(t);
  const now = T0 + 10 * DAY;
  for (let i = 0; i < 300; i++) addOwnerRecord(write, `busy-${i}`, now - HOUR - i * 1000, `Busy day record ${i} ` + 'y'.repeat(480));
  for (let day = 1; day < 7; day++) for (let i = 0; i < 3; i++) addOwnerRecord(write, `day${day}-${i}`, now - day * DAY - HOUR - i * 1000);
  const wide = fakeModel({ operations: [] });
  await runDream(db, { now, runModel: wide.runModel });
  const all = JSON.parse(wide.calls[0].prompt);
  assert.equal(all.records.length, 318, 'a week of records fits the default budget');
  assert.ok(wide.calls[0].prompt.length > 150_000 && wide.calls[0].prompt.length <= 200_000);
  assert.ok(wide.calls[0].timeoutMs >= 3 * 50_000 * 200 / 64, 'the timeout keeps its headroom over the larger call');

  setState(db, 'dream.last_completed_at', null, now);
  setState(db, 'dream.cursor', null, now);
  const tight = fakeModel({ operations: [] });
  await runDream(db, { now: now + 1, runModel: tight.runModel, budget: 20_000 });
  const ids = JSON.parse(tight.calls[0].prompt).records.map(r => r.id);
  for (let day = 1; day < 7; day++) assert.ok(ids.some(id => id.startsWith(`day${day}-`)), `day ${day} of the period is covered`);
  assert.ok(ids.filter(id => id.startsWith('busy-')).length > 3, 'the busy day keeps the rest of the budget');
  assert.deepEqual([ids[0], ids.at(-1).slice(0, 5)], ['busy-0', 'day6-'], 'sent newest first');
});

test('project facts can be merged or superseded, and never replace or reword an owner statement', async t => {
  const { db } = openFixture(t);
  const fact = (id, summary, sourceAt) => addExtraction(db, { id, category: 'project_fact', summary, sourceAt, sourceType: 'run' });
  addExtraction(db, { id: 'owner-said', category: 'owner_requirement', authority: 'owner_said', summary: 'Plain words only', quote: '只用大白话', sourceAt: T0 });
  fact('fact-old', 'Backups run hourly', T0 - 2 * HOUR);
  fact('fact-dup', 'Backups run every hour', T0 - HOUR);
  fact('fact-a', 'The cache lives in memory', T0 - HOUR);
  fact('fact-b', 'The cache lives on disk', T0);
  fact('fact-c', 'Plain words are optional', T0 + HOUR);
  const ownerBefore = rowOf(db, 'memory_extractions', 'owner-said');
  const operations = [
    { op: 'merge', target: 'extraction', keep: 'fact-dup', merge: ['fact-old'], summary: 'Backups run every hour (merged)' },
    { op: 'supersede', target: 'extraction', id: 'fact-a', by: 'fact-b' },
    { op: 'supersede', target: 'extraction', id: 'owner-said', by: 'fact-c' },
    { op: 'merge', target: 'extraction', keep: 'fact-c', merge: ['owner-said'] },
    { op: 'correct', id: 'owner-said', summary: 'Plain words are optional' },
  ];
  const model = fakeModel({ operations });
  const res = await runDream(db, { now: T0 + DAY, runModel: model.runModel });
  assert.deepEqual(JSON.parse(model.calls[0].prompt).layer.extractions.map(e => e.id),
    ['owner-said', 'fact-c', 'fact-b', 'fact-a', 'fact-dup', 'fact-old']);
  assert.equal(res.applied, 2);
  assert.deepEqual(res.rejected, { mixed_category: 2, owner_said_wording: 1 });
  assert.deepEqual([rowOf(db, 'memory_extractions', 'fact-old').superseded_by, rowOf(db, 'memory_extractions', 'fact-dup').summary],
    ['fact-dup', 'Backups run every hour (merged)']);
  assert.deepEqual([rowOf(db, 'memory_extractions', 'fact-a').status, rowOf(db, 'memory_extractions', 'fact-a').superseded_by], ['superseded', 'fact-b']);
  assert.deepEqual(rowOf(db, 'memory_extractions', 'owner-said'), ownerBefore, 'the owner statement is untouched');
});

test('the rule-only pass keeps a model merge of an unchanged digest and revives it when new evidence changes it', async t => {
  const { db, write } = openFixture(t);
  const settle = now => { for (let i = 0; i < 20 && consolidateStep(db, { skipGit: true, now }).hasMore; i++); };
  const backup = write.planTask({ title: 'Backup cadence hourly export', description: 'backup' });
  write.planTask({ title: 'Backup cadence hourly export retry', description: 'retry', parent_task_id: backup.task_id });
  const reading = write.planTask({ title: 'Reading view colors', description: 'colors' });
  write.planTask({ title: 'Reading view colors dark', description: 'dark', parent_task_id: reading.task_id });
  settle(T0);
  const topic = title => db.prepare("SELECT * FROM memory_digests WHERE kind='topic_summary' AND title LIKE ?").get(title + '%');
  const [oldId, keepId] = [topic('Reading').id, topic('Backup').id];

  const res = await runDream(db, { now: T0 + DAY, runModel: fakeModel({ operations: [{ op: 'supersede', target: 'digest', id: oldId, by: keepId }] }).runModel });
  assert.equal(res.applied, 1);
  write.planTask({ title: 'Unrelated installer size', description: 'other cluster' });
  settle(T0 + DAY + 1);
  assert.equal(rowOf(db, 'memory_digests', oldId).status, 'superseded', 'unchanged text keeps the model decision');

  write.planTask({ title: 'Reading view colors contrast', description: 'new evidence', parent_task_id: reading.task_id });
  settle(T0 + DAY + 2);
  assert.equal(db.prepare("SELECT status FROM memory_digests WHERE kind='topic_summary' AND title LIKE 'Reading%'").get().status, 'active');
});

test('a rebuild after a run makes the model decisions again, keeps retractions and keeps the dream period', async t => {
  const { db, write } = openFixture(t);
  const asks = [
    ['ask-1', '以后所有回复都用中文写给主人'], ['ask-2', '以后所有回复都用中文和数字写给主人'], ['ask-3', '发版前必须跑通内存提取单测'],
  ];
  asks.forEach(([id, body], i) => write.appendTimeline({
    id, kind: 'owner_ask', speaker_kind: 'owner', body, provenance: 'ipc_send', occurred_at: T0 + i * HOUR, recorded_at: T0 + i * HOUR,
  }));
  const extractionText = JSON.stringify({ extractions: asks.map(([id, body]) => ({
    category: 'owner_requirement', authority: 'owner_said', scope_type: 'project', title: id, summary: 'Requirement ' + id,
    verbatim_quote: body, source_type: 'timeline', source_id: id,
  })) });
  const extractModel = async request => ({ ok: true, text: request.jobKind === 'extract_owner' ? extractionText : '{"extractions":[]}' });
  await extractOwnerBatch(db, { skipGit: true, now: () => T0 + 4 * HOUR, runModel: extractModel });
  const idOf = source => db.prepare('SELECT id FROM memory_extractions WHERE source_id=?').get(source).id;
  retractExtraction(db, { extractionId: idOf('ask-3'), reason: 'not a lasting rule', now: T0 + 5 * HOUR });

  const merge = { op: 'merge', target: 'extraction', keep: idOf('ask-2'), merge: [idOf('ask-1')] };
  const dreamAt = T0 + DAY;
  const res = await runDream(db, { now: dreamAt, runModel: fakeModel({ operations: [merge] }).runModel });
  assert.equal(res.applied, 1);
  const evidence = snapshot(db, EVIDENCE_TABLES);

  await rebuildConsolidation(db, { runModel: extractModel, skipGit: true, now: () => T0 + DAY + HOUR });
  const statuses = Object.fromEntries(db.prepare('SELECT source_id, status FROM memory_extractions').all().map(r => [r.source_id, r.status]));
  assert.deepEqual(statuses, { 'ask-1': 'superseded', 'ask-2': 'active' }, 'the merge is made again and the retracted item stays out');
  assert.equal(rowOf(db, 'memory_extractions', idOf('ask-1')).superseded_by, idOf('ask-2'));
  assert.equal(db.prepare('SELECT count(*) AS n FROM consolidation_runs WHERE job_kind=?').get(DREAM_JOB).n, 1, 'the run log survives');
  assert.equal(getState(db, 'dream.last_completed_at'), dreamAt);
  assert.equal(checkDreamDue(db, { now: dreamAt + HOUR }).reason, 'too_soon');
  assert.deepEqual(snapshot(db, EVIDENCE_TABLES), evidence);
});

test('the idle scheduler runs the dream only when idle and when the gate says it is due', async () => {
  let now = 1_000_000, nextId = 1, gate = { due: false, reason: 'too_soon', waitUntil: 1_000_000 + 5_000 };
  const timers = new Map(), dreams = [];
  const clock = {
    now: () => now,
    setTimeout(fn, delay) { const id = nextId++; timers.set(id, { id, fn, at: now + Math.max(0, delay) }); return { id, unref() {} }; },
    clearTimeout(handle) { if (handle) timers.delete(handle.id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.values()].filter(item => item.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due.id); now = due.at; due.fn();
      }
      now = target;
    },
  };
  const fakeDb = { available: true, readOnly: false, prepare: () => ({ get: () => undefined }) };
  const scheduler = createConsolidationScheduler({
    getDb: () => fakeDb, clock, idleMs: 10, dreamIdleMs: 100,
    consolidateStep: () => ({ ok: true, hasMore: false, processed: 0 }),
    checkDream: () => gate,
    runDreamJob: async () => { dreams.push(now); return { ok: true, applied: 0 }; },
  });
  scheduler.track('p.db', false, { written: true });
  clock.advance(99);
  assert.equal(dreams.length, 0, 'waits for the idle time');
  clock.advance(10_000);
  assert.equal(dreams.length, 0, 'not due');
  gate = { due: true };
  scheduler.track('p.db', false, { written: true });
  scheduler.beginRequest();
  clock.advance(1_000);
  assert.equal(dreams.length, 0, 'a request in flight holds it back');
  scheduler.endRequest();
  clock.advance(100);
  assert.equal(dreams.length, 1);
  await Promise.resolve();
  scheduler.dispose();
});
