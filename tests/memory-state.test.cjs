const assert = require('node:assert/strict');
const test = require('node:test');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');

const lead = { kind: 'orchestrator' };
const checkCommand = 'node --test tests/a.test.cjs';

function fixture(t) {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const write = createMemoryWriter(db);
  const plan = (input = {}) => write.planTask({ title: 'Example task', description: 'Check this change', ...input }).task_id;
  const start = (task_id, input = {}) => write.createRun({ task_id, started_at: 100, ...input }).run_id;
  const end = (run_id, input = {}) => write.finalizeRun({ run_id, reason: 'exit', ended_at: 200, ...input });
  const state = id => ({ ...db.prepare('SELECT status, realized_state FROM tasks WHERE id=?').get(id) });
  const set = (task_id, status, evidence_kind, evidence_ref, input = {}) =>
    write.transitionTask(lead, { task_id, status, evidence_kind, evidence_ref, ...input });
  return { db, write, plan, start, end, state, set };
}

function protect(write, id = 'protected-bug') {
  write.reportBug(lead, { id, title: 'A fixed defect', description: 'Keep the command passing' });
  write.updateBug(lead, { bug_id: id, status: 'fixed', protection_commands: [checkCommand] });
  return id;
}

const check = (status, id = 'check', command = checkCommand) => ({ id, command, status });

function ownerProof(write, input = {}) {
  return write.appendTimeline({
    kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Accept this work', occurred_at: 201, ...input,
  }).id;
}

test('a second admission cannot displace an active run or hide its failed protection', t => {
  const { db, write, plan, start, end, state } = fixture(t);
  const task = plan(), run = start(task, { run_id: 'first-run' });
  write.confirmRun(run, { confirmed_at: 101 });
  protect(write);
  assert.deepEqual(write.createRun({ task_id: task, run_id: run }), { task_id: task, run_id: run });
  assert.throws(() => start(task, { started_at: 110 }), { code: 'memory.task_already_running' });
  assert.throws(() => db.prepare("INSERT INTO runs(id,task_id,role_type,agent,started_at) VALUES('bypass',?,'role','codex',110)").run(task),
    /UNIQUE constraint failed/);
  assert.equal(state(task).status, 'running');
  end(run, { checks: [check('fail')] });
  assert.deepEqual(state(task), { status: 'changes_requested', realized_state: 'regressed' });
  assert.ok(start(task, { started_at: 210 }));
});

test('an active run owns its handback even when its start timestamp sorts before history', t => {
  const { write, plan, start, end, state, set } = fixture(t);
  const task = plan();
  end(start(task), { checks: [check('pass', 'outdated')] });
  const run = start(task, { started_at: 99 });
  assert.equal(state(task).status, 'queued');
  protect(write);
  end(run, { ended_at: 300, checks: [check('fail')] });
  assert.deepEqual(state(task), { status: 'changes_requested', realized_state: 'regressed' });
  assert.throws(() => set(task, 'verified', 'check_pass', 'outdated'), { code: 'memory.unverified_task' });
});

for (const command of ['node --test tests\\a.test.cjs', 'node --test .\\tests\\a.test.cjs']) {
  test(`a failed Windows protection matches ${command}`, t => {
    const { db, write, plan, start, end, state } = fixture(t);
    const task = plan(), run = start(task);
    protect(write);
    end(run, { checks: [check('fail', 'windows', command)] });
    assert.equal(db.prepare('SELECT check_id FROM bug_regressions WHERE run_id=?').get(run)?.check_id, 'windows');
    assert.deepEqual(state(task), { status: 'changes_requested', realized_state: 'regressed' });
  });
}

test('protection matching keeps shell escapes and test name patterns distinct', t => {
  const { db, write, plan, start, end } = fixture(t);
  const bug = protect(write);
  write.protectBug({ bug_id: bug, command: 'node --test --test-name-pattern="tests/a" "tests/a.test.cjs"' });
  end(start(plan()), { checks: [check('fail', 'pattern', 'node --test --test-name-pattern="tests\\a" "tests\\a.test.cjs"')] });
  assert.equal(db.prepare('SELECT count(*) AS n FROM bug_regressions').get().n, 0);
  end(start(plan()), { checks: [check('fail', 'path', 'node --test --test-name-pattern="tests/a" ".\\tests\\a.test.cjs"')] });
  assert.equal(db.prepare('SELECT check_id FROM bug_regressions').get()?.check_id, 'path');
});

test('missing parent tasks are reported before creating tasks or runs', t => {
  const { db, write, plan } = fixture(t);
  assert.throws(() => plan({ parent_task_id: 'missing' }), { code: 'memory.unknown_record' });
  assert.throws(() => write.createRun({ title: 'Unknown parent', parent_task_id: 'missing' }), { code: 'memory.unknown_record' });
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 0);
});

test('missing dependencies are reported before any admission or plan is saved', t => {
  const { db, write, plan, start, state } = fixture(t);
  const task = plan();
  assert.throws(() => plan({ depends_on: ['missing'] }), { code: 'memory.unknown_record' });
  assert.throws(() => write.createRun({ title: 'Unknown dependency', depends_on: ['missing'] }), { code: 'memory.unknown_record' });
  assert.throws(() => start(task, { depends_on: ['missing'] }), { code: 'memory.unknown_record' });
  assert.equal(state(task).status, 'planned');
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM runs').get().n, 0);
});

test('only completed blocking dependencies permit admission, including for a brand-new task', t => {
  const { db, write, plan, start } = fixture(t);
  const upstream = plan(), follow = plan();
  const downstream = plan({ depends_on: [upstream, { id: follow, kind: 'follows' }] });
  const patch = db.prepare('UPDATE tasks SET status=? WHERE id=?');
  for (const status of ['planned', 'queued', 'running', 'waiting', 'blocked', 'failed', 'changes_requested', 'cancelled']) {
    patch.run(status, upstream);
    assert.throws(() => start(downstream), { code: 'memory.unmet_dependency' }, status);
  }
  assert.throws(() => write.createRun({ title: 'Blocked on entry', depends_on: [upstream] }), { code: 'memory.unmet_dependency' });
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 3);
  for (const status of ['handed_back', 'verified', 'accepted']) {
    patch.run(status, upstream);
    assert.ok(start(plan({ depends_on: [upstream] })));
  }
  assert.ok(start(downstream));
});

test('an owner intervention is not an acceptance, even if it arrives after handback', t => {
  const { write, plan, start, end, set } = fixture(t);
  const task = plan();
  const run = start(task);
  const intervention = ownerProof(write, { task_id: task, run_id: run, kind: 'owner_intervention', provenance: 'intervention_ipc' });
  assert.throws(() => set(task, 'accepted', 'owner_action', intervention), { code: 'memory.owner_acceptance_required' });
  end(run);
  assert.throws(() => set(task, 'accepted', 'owner_action', intervention), { code: 'memory.owner_acceptance_required' });
});

test('unattributed session input cannot prove owner acceptance or a request for changes', t => {
  const { write, plan, start, end, set } = fixture(t);
  const task = plan();
  end(start(task));
  const entry = { kind: 'session_input', task_id: task, provenance: 'transcript_backfill', body: 'Accept this work', occurred_at: 201 };
  const { id } = write.appendTimeline(entry);
  assert.throws(() => set(task, 'accepted', 'owner_action', id), { code: 'memory.owner_acceptance_required' });
  assert.throws(() => write.transitionTask({ kind: 'owner' }, {
    task_id: task, status: 'changes_requested', evidence_kind: 'owner_grade', evidence_ref: id,
  }), { code: 'memory.owner_acceptance_required' });
  assert.throws(() => write.appendTimeline({ ...entry, speaker_kind: 'owner' }), { code: 'memory.invalid_input' });
});

test('progress can be recorded for a bound running task with no seat', t => {
  const { db, write, plan, start, end } = fixture(t);
  const task_id = plan(), other = plan(), run_id = start(task_id);
  write.confirmRun(run_id, { confirmed_at: 101 });
  const progress = { status: 'waiting', note: 'Waiting for evidence' };
  assert.throws(() => write.updateMyTask({ task_id: other, run_id }, progress), { code: 'memory.unbound_task' });
  assert.deepEqual(write.updateMyTask({ task_id, run_id }, progress), { task_id, status: 'waiting' });
  const event = db.prepare("SELECT run_id,actor_seat FROM task_events WHERE evidence_kind='role_progress'").get();
  assert.deepEqual({ ...event }, { run_id, actor_seat: null });
  assert.throws(() => write.updateMyTask({ task_id, run_id, seat: 'other' }, progress), { code: 'memory.unbound_task' });
  end(run_id);
  assert.throws(() => write.updateMyTask({ task_id, run_id }, progress), { code: 'memory.unbound_task' });
  const seated = plan({ seat: 'developer' }), seatedRun = start(seated);
  write.confirmRun(seatedRun, { confirmed_at: 101 });
  assert.throws(() => write.updateMyTask({ task_id: seated, run_id: seatedRun }, progress), { code: 'memory.unbound_task' });
});

test('linked and unlinked owner approvals must follow the latest handback with no active run', t => {
  const { write, plan, start, end, state, set } = fixture(t);
  const task = plan();
  end(start(task));
  const linked = ownerProof(write, { task_id: task }), unlinked = ownerProof(write);
  const next = start(task, { started_at: 210 });
  for (const proof of [linked, unlinked]) {
    assert.throws(() => set(task, 'accepted', 'owner_action', proof), { code: 'memory.owner_acceptance_required' });
  }
  end(next, { ended_at: 220 });
  const simultaneous = ownerProof(write, { task_id: task, occurred_at: 220 });
  for (const proof of [linked, unlinked, simultaneous]) {
    assert.throws(() => set(task, 'accepted', 'owner_action', proof), { code: 'memory.owner_acceptance_required' });
  }
  set(task, 'accepted', 'owner_action', ownerProof(write, { task_id: task, occurred_at: 221 }));
  assert.equal(state(task).status, 'accepted');
});

test('queued, running and cancelled tasks cannot be verified or accepted directly', t => {
  const { write, plan, start, end, state, set } = fixture(t);
  const task = plan(), run = start(task);
  write.recordChecks([{ ...check('pass'), run_id: run }]);
  const verify = () => set(task, 'verified', 'check_pass', 'check');
  const accept = () => set(task, 'accepted', 'owner_action', ownerProof(write, { task_id: task }));
  for (const status of ['queued', 'running', 'cancelled']) {
    if (status === 'running') write.confirmRun(run, { confirmed_at: 101 });
    if (status === 'cancelled') end(run, { reason: 'killed' });
    assert.equal(state(task).status, status);
    assert.throws(verify, { code: 'memory.unverified_task' });
    assert.throws(accept, { code: 'memory.owner_acceptance_required' });
  }
});

test('a new run clears a previous acceptance immediately and keeps it cleared after failure', t => {
  const { write, plan, start, end, state, set } = fixture(t);
  const task = plan();
  end(start(task));
  set(task, 'accepted', 'owner_action', ownerProof(write, { task_id: task }));
  const rerun = start(task, { started_at: 210 });
  assert.deepEqual(state(task), { status: 'queued', realized_state: 'unverified' });
  end(rerun, { ended_at: 220, reason: 'error' });
  assert.deepEqual(state(task), { status: 'failed', realized_state: 'unverified' });
});

for (const previous of ['verified', 'accepted']) {
  test(`requesting changes clears the previous ${previous} result`, t => {
    const { write, plan, start, end, state, set } = fixture(t);
    const task = plan();
    end(start(task), { checks: [check('pass')] });
    if (previous === 'verified') set(task, previous, 'check_pass', 'check');
    else set(task, previous, 'owner_action', ownerProof(write));
    write.recordChecks([{ ...check('fail', 'later-failure'), task_id: task, finished_at: 202 }]);
    set(task, 'changes_requested', 'check_fail', 'later-failure');
    assert.deepEqual(state(task), { status: 'changes_requested', realized_state: 'regressed' });
  });
}

test('an independent review can prove verification when the review depends on the implementation', t => {
  const { plan, start, end, state, set } = fixture(t);
  const task = plan();
  end(start(task));
  const review = start(plan({ depends_on: [task] }), { role_type: 'review', started_at: 210 });
  end(review, { ended_at: 220 });
  set(task, 'verified', 'review_pass', review);
  assert.deepEqual(state(task), { status: 'verified', realized_state: 'verified_local' });
});

test('an implementation depending on a review can cite that review only if its checks succeeded', t => {
  const { plan, start, end, state, set } = fixture(t);
  const reviewTask = plan(), anotherReviewTask = plan();
  const failedReview = start(reviewTask, { role_type: 'review' });
  end(failedReview, { checks: [check('fail')] });
  const passedReview = start(anotherReviewTask, { role_type: 'review' });
  end(passedReview);
  const task = plan({ depends_on: [reviewTask, anotherReviewTask] });
  end(start(task, { started_at: 210 }), { ended_at: 220 });
  assert.throws(() => set(task, 'verified', 'review_pass', failedReview), { code: 'memory.invalid_evidence' });
  set(task, 'verified', 'review_pass', passedReview);
  assert.equal(state(task).realized_state, 'verified_local');
});

test('a passing check from before the latest run cannot verify it', t => {
  const { write, plan, start, end, state, set } = fixture(t);
  const task = plan(), run = start(task);
  end(run, { checks: [{ ...check('pass', 'previous-run'), finished_at: 500 }] });
  end(start(task, { started_at: 210 }), { ended_at: 220, checks: [check('fail', 'failed-rerun')] });
  write.recordChecks([{ ...check('pass', 'old-unbound'), task_id: task, finished_at: 200, recorded_at: 300 }]);
  for (const ref of ['previous-run', 'old-unbound']) {
    assert.throws(() => set(task, 'verified', 'check_pass', ref), { code: 'memory.unverified_task' });
  }
  write.recordChecks([{ ...check('pass', 'fresh'), task_id: task, finished_at: 225 }]);
  set(task, 'verified', 'check_pass', 'fresh');
  assert.equal(state(task).realized_state, 'verified_local');
});

test('cancelling a run requires proof that the referenced run was actually stopped', t => {
  const { plan, start, end, state, set } = fixture(t);
  const task = plan(), first = start(task);
  assert.throws(() => set(task, 'cancelled', 'stop_signal', first), { code: 'memory.invalid_evidence' });
  end(first);
  assert.throws(() => set(task, 'cancelled', 'stop_signal', first), { code: 'memory.invalid_evidence' });
  const stopped = start(task, { started_at: 210 });
  end(stopped, { ended_at: 220, reason: 'killed' });
  set(task, 'cancelled', 'stop_signal', stopped);
  assert.equal(state(task).status, 'cancelled');
  start(task, { started_at: 230 });
  assert.throws(() => set(task, 'cancelled', 'stop_signal', stopped), { code: 'memory.invalid_evidence' });
  assert.equal(state(task).status, 'queued');
});

test('a planned task with no runs can be cancelled using its own ID', t => {
  const { db, plan, state, set } = fixture(t);
  const task = plan();
  assert.throws(() => set(task, 'cancelled', 'stop_signal', 'other-task'), { code: 'memory.invalid_evidence' });
  set(task, 'cancelled', 'stop_signal', task);
  assert.equal(state(task).status, 'cancelled');
  assert.equal(db.prepare('SELECT count(*) AS n FROM runs').get().n, 0);
});

test('a normal exit records finish_role evidence only for a finish_role answer', t => {
  const { db, plan, start, end } = fixture(t);
  const evidence = db.prepare("SELECT evidence_kind FROM task_events WHERE run_id=? AND to_status='handed_back'");
  for (const source of ['final-text', 'legacy-heading', 'none', 'finish-role']) {
    const run = start(plan());
    end(run, { answer_source: source, answer: source === 'none' ? null : 'A result' });
    assert.equal(evidence.get(run).evidence_kind, source === 'finish-role' ? 'finish_role' : 'worker_exit');
  }
});

test('ignored and superseded defects keep their history without causing a new regression', t => {
  const { db, write, plan, start, end, state } = fixture(t);
  write.updateBug(lead, { bug_id: protect(write, 'ignored'), status: 'wontfix' });
  write.updateBug(lead, { bug_id: protect(write, 'repeated'), status: 'duplicate' });
  const prior = protect(write, 'superseded');
  write.reportBug(lead, { supersedes_id: prior, title: 'Corrected defect', description: 'Replace earlier report' });
  const task = plan(), run = start(task);
  end(run, { checks: [check('fail')] });
  assert.equal(db.prepare('SELECT count(*) AS n FROM bug_protections').get().n, 3);
  assert.equal(db.prepare('SELECT count(*) AS n FROM bug_regressions').get().n, 0);
  assert.deepEqual(state(task), { status: 'handed_back', realized_state: 'unverified' });
  assert.throws(() => write.recordRegression({ bug_id: prior, run_id: run, check_id: 'check' }), { code: 'memory.invalid_evidence' });
});

test('a second out-of-scope run records its own protection failure event once', t => {
  const { db, write, plan, start, end, set } = fixture(t);
  const task = plan(), first = start(task);
  protect(write);
  end(first, { checks: [check('fail', 'first-failure')] });
  const second = start(task, { started_at: 210 });
  set(task, 'changes_requested', 'check_fail', 'first-failure', { realized_state: 'regressed' });
  const result = { reason: 'scope', ended_at: 220, checks: [check('fail', 'second-failure')] };
  end(second, result);
  end(second, result);
  const events = db.prepare("SELECT evidence_ref FROM task_events WHERE id LIKE 'role-regression:%' ORDER BY seq").all();
  assert.deepEqual(events.map(row => row.evidence_ref), ['first-failure', 'second-failure']);
});

test('a lead defect records the reporting seat and the observed model when available', t => {
  const { db, write } = fixture(t);
  const bug = { title: 'Observed defect', description: 'Reported by the supervising session' };
  const unreported = write.reportBug(lead, bug).bug_id;
  const observed = write.reportBug({ ...lead, seat: 'lead', model: 'observed-model' }, bug).bug_id;
  const row = db.prepare('SELECT found_by_seat,found_by_model FROM bugs WHERE id=?');
  assert.deepEqual({ ...row.get(unreported) }, { found_by_seat: 'orchestrator', found_by_model: 'unreported' });
  assert.deepEqual({ ...row.get(observed) }, { found_by_seat: 'lead', found_by_model: 'observed-model' });
});

const input = { id: 'terminal-in:claude:session:prompt', provider_session_id: 'session', speaker_agent: 'claude', body: 'An owner input', occurred_at: 201 };
const confirmed = { ...input, kind: 'owner_ask', speaker_kind: 'owner', provenance: 'hook_user_prompt', turn_id: null };
const transcript = { ...input, kind: 'session_input', speaker_kind: 'unknown', provenance: 'transcript_backfill', turn_id: 'turn' };

test('an unknown transcript replay keeps the confirmed owner and its original timeline sequence', t => {
  const { db, write, plan, start, end, set } = fixture(t);
  const task = plan();
  end(start(task));
  const first = write.appendTimeline(confirmed);
  assert.deepEqual(write.appendTimeline(transcript), { id: first.id, seq: first.seq, inserted: false });
  const saved = db.prepare('SELECT * FROM timeline WHERE id=?').get(first.id);
  assert.equal(saved.speaker_kind, 'owner');
  assert.equal(saved.provenance, 'hook_user_prompt');
  assert.equal(saved.turn_id, 'turn');
  assert.deepEqual(write.appendTimeline(confirmed), { id: first.id, seq: first.seq, inserted: false });
  set(task, 'accepted', 'owner_action', first.id);
  assert.throws(() => write.appendTimeline({ ...transcript, body: 'A different input' }), { code: 'memory.conflicting_record' });
});

test('later trusted owner evidence can identify an unknown transcript without adding a second input', t => {
  const { db, write } = fixture(t);
  const first = write.appendTimeline({ ...transcript, occurred_at: 205 });
  assert.deepEqual(write.appendTimeline(confirmed), { id: first.id, seq: first.seq, inserted: false });
  const row = db.prepare('SELECT speaker_kind, occurred_at FROM timeline WHERE seq=?').get(first.seq);
  assert.deepEqual({ ...row }, { speaker_kind: 'owner', occurred_at: 201 });
});

test('old input payloads replay against the new kind without adding another entry', t => {
  const { db, write } = fixture(t);
  const first = write.appendTimeline({ ...transcript, kind: 'system_notice' });
  assert.equal(db.prepare('SELECT kind FROM timeline WHERE seq=?').get(first.seq).kind, 'session_input');
  assert.deepEqual(write.appendTimeline(transcript), { id: first.id, seq: first.seq, inserted: false });
});

test('a complete transcript updates the original partially captured reply', t => {
  const { db, write } = fixture(t);
  const reply = { id: 'terminal:claude:session:turn:reply', kind: 'orchestrator_reply', speaker_kind: 'orchestrator',
    provider_session_id: 'session', turn_id: 'turn', provenance: 'transcript_backfill', speaker_agent: 'claude' };
  const partial = { ...reply, body: 'The beginning', occurred_at: 210, metadata: { status: 'unknown', possiblyIncomplete: true } };
  const full = { ...reply, body: 'The beginning\n\nThen the final answer', occurred_at: 220, metadata: { status: 'completed' } };
  const first = write.appendTimeline(partial);
  assert.deepEqual(write.appendTimeline(full), { id: first.id, seq: first.seq, inserted: false });
  assert.deepEqual(write.appendTimeline(partial), { id: first.id, seq: first.seq, inserted: false });
  const saved = db.prepare('SELECT body, occurred_at, metadata_json FROM timeline WHERE id=?').get(first.id);
  assert.deepEqual({ ...saved }, { body: full.body, occurred_at: 220, metadata_json: JSON.stringify(full.metadata) });
  assert.throws(() => write.appendTimeline({ ...full, body: 'Unrelated answer' }), { code: 'memory.conflicting_record' });
});

for (const finalFirst of [false, true]) {
  test(`explicit provisional input uses the final transcript ID (${finalFirst ? 'transcript first' : 'receipt first'})`, t => {
    const { db, write, plan, start, end, set } = fixture(t);
    const task = plan();
    end(start(task));
    const received = { ...confirmed, id: 'received-prompt', occurred_at: 205 };
    const final = { ...transcript, occurred_at: 206, provisional_id: received.id };
    const first = write.appendTimeline(finalFirst ? final : received);
    const next = write.appendTimeline(finalFirst ? received : final);
    assert.deepEqual(next, { id: final.id, seq: first.seq, inserted: false });
    assert.deepEqual(write.appendTimeline(final), next);
    assert.deepEqual(write.appendTimeline(received), next);
    const rows = db.prepare('SELECT id, speaker_kind, turn_id, occurred_at FROM timeline').all();
    assert.deepEqual(rows.map(row => ({ ...row })), [{ id: final.id, speaker_kind: 'owner', turn_id: 'turn', occurred_at: 205 }]);
    set(task, 'accepted', 'owner_action', received.id);
    assert.throws(() => write.appendTimeline({ ...final, id: 'different-transcript' }), { code: 'memory.conflicting_record' });
  });

  test(`a system transcript replaces an unconfirmed input receipt (${finalFirst ? 'transcript first' : 'receipt first'})`, t => {
    const { db, write } = fixture(t);
    const receipt = { ...transcript, id: 'unconfirmed-prompt', turn_id: null };
    const final = { ...transcript, kind: 'system_notice', speaker_kind: 'system', occurred_at: 206, provisional_id: receipt.id };
    const first = write.appendTimeline(finalFirst ? final : receipt);
    const merged = { id: final.id, seq: first.seq, inserted: false };
    assert.deepEqual(write.appendTimeline(finalFirst ? receipt : final), merged);
    assert.deepEqual(write.appendTimeline(final), merged);
    assert.deepEqual(write.appendTimeline(receipt), merged);
    const rows = db.prepare('SELECT id, kind, speaker_kind, turn_id, body FROM timeline').all();
    assert.deepEqual(rows.map(row => ({ ...row })), [{ id: final.id, kind: final.kind, speaker_kind: 'system', turn_id: 'turn', body: final.body }]);
  });
}

test('a provisional input needs matching text and session and independent evidence for its speaker', t => {
  const { db, write } = fixture(t);
  const receipt = { ...transcript, id: 'unconfirmed-prompt', turn_id: null };
  write.appendTimeline(receipt);
  const final = { ...transcript, kind: 'system_notice', speaker_kind: 'system', provisional_id: receipt.id };
  for (const mismatch of [{ provider_session_id: 'another-session' }, { body: 'A different input' }]) {
    assert.throws(() => write.appendTimeline({ ...final, ...mismatch }), { code: 'memory.conflicting_record' });
  }
  assert.throws(() => write.appendTimeline({ ...final, kind: 'owner_ask', speaker_kind: 'owner' }), { code: 'memory.invalid_input' });
  assert.equal(db.prepare('SELECT kind FROM timeline').get().kind, 'session_input');
});
