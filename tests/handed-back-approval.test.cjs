const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { roleOutcome, ROLE_OUTCOMES } = require('../electron/features/agents/dispatch-events.cjs');
const { isNoticeText, roleEndText } = require('../electron/features/agents/lead-runs.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { readRoomTimeline } = require('../electron/features/memory/room-timeline.cjs');
const { outcomeOf } = require('../electron/features/dashboard/summary.cjs');

// A role that handed back and left one refused step open ends with the same reason, permission, as one refused without a result.
const HANDED = 'handed back, a step needs a decision';
const needsApproval = [{ action: 'git push', reason: 'Not allowed for roles' }];
const refused = [{ action: 'git push', reason: 'git_forbidden' }];
const result = (runId, extra = {}) => ({ format: 'agentrix.role-result', version: 1, runId, source: 'finish-role', answer: 'All done.', needsDecision: [],
  needsApproval, findings: [], calls: 1, at: 1500, ...extra });

function endedItem(t, { local = true, saved, event = {} } = {}) {
  const id = randomUUID(), folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-handed-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const brief = path.join(folder, 'brief.md'), out = path.join(folder, 'answer.md'), told = [];
  fs.writeFileSync(brief, 'Brief');
  if (saved) fs.writeFileSync(path.join(folder, 'result.json'), typeof saved === 'string' ? saved : JSON.stringify({ ...saved, runId: saved.runId ?? id }));
  const calls = new AgentCalls({ local, terminalId: 'pane', dispatchAlive: () => false, finished: (_call, end) => told.push(end) });
  t.after(() => calls.dispose());
  const route = { model: 'claude-sonnet-5-5', effort: 'high', fast: false };
  calls.dispatch({ type: 'dispatch-start', id, agent: 'claude', role: '执行', title: 'Task', cwd: folder, brief, out, log: `${out}.log`, sessionId: 's', startedAt: 1000, ...route });
  calls.dispatch({ type: 'dispatch-end', id, ...route, reason: 'permission', refusal: 'git_forbidden', refused, exitCode: 0, endedAt: 2000,
    outputTokens: null, activeMs: null, ...event });
  const item = calls.snapshot().flatMap(group => group.items).find(entry => entry.id === `dispatch:${id}`);
  return { item, told };
}
const facts = item => [item.state, item.failure, item.openStep];
const failure = { reason: 'permission', exitCode: 0, refusal: 'git_forbidden' };

test('a live row with a saved handback is done with one step open; one refused without a handback stays a failure', t => {
  const handed = endedItem(t, { saved: result() });
  assert.deepEqual(facts(handed.item), ['done', null, true]);
  assert.deepEqual([handed.told.length, handed.told[0].reason], [1, 'permission'], 'accounting still gets the end as it was sent, once');
  assert.equal(outcomeOf({ ...handed.told[0], source: 'dispatch' }), 'unfinished', 'the pass rate does not move');
  const refusedRun = { 'no file': {}, 'text only': { saved: result(undefined, { source: 'final-text', needsApproval: [] }) },
    'another run': { saved: result(randomUUID()) }, damaged: { saved: '{' } };
  for (const [name, options] of Object.entries(refusedRun)) assert.deepEqual(facts(endedItem(t, options).item), ['reviewing', failure, undefined], name);
  const clean = endedItem(t, { saved: result(undefined, { needsApproval: [] }), event: { reason: 'exit', refusal: undefined } });
  assert.deepEqual(facts(clean.item), ['done', null, undefined], 'an ordinary handback has no open step');
});

test('over SSH the answer in the end event says it was handed back', t => {
  assert.deepEqual(facts(endedItem(t, { local: false, event: { answer: 'All done.' } }).item), ['done', null, true]);
  assert.deepEqual(facts(endedItem(t, { local: false }).item), ['reviewing', failure, undefined]);
});

test('the lead’s notice says handed back with an open step and still carries the approval', () => {
  const id = randomUUID(), event = { id, reason: 'permission', exitCode: 0, refused };
  const text = roleEndText(event, { seat: 'qa', ...result(id) });
  assert.equal(text.split('\n')[0], `[Agentrix] qa (${id}) · ${HANDED}`);
  assert.match(text, /Approval: git push\nNot allowed for roles/);
  assert.match(roleEndText({ ...event, answer: 'All done.' }, null), new RegExp(`Outcome: ${HANDED}\\.$`), 'over SSH');
  assert.match(roleEndText(event, null), /Outcome: failed\.$/);
  assert.equal(roleEndText(event, { seat: 'qa', source: 'final-text', answer: 'I could not.', needsApproval: [] }).split('\n')[0], `[Agentrix] qa (${id}) · failed`);
  for (const reason of ['error', 'scope', 'killed']) assert.notEqual(roleOutcome({ ...result(id), reason }), HANDED, reason);
});

test('every outcome a notice can state is recognised as Agentrix’s own, live and stored', () => {
  using db = openMemoryDb(':memory:');
  const insert = db.prepare(`INSERT INTO timeline (id,kind,speaker_kind,speaker_agent,provider_session_id,body,provenance,occurred_at,recorded_at,
    metadata_json) VALUES (?,'session_input','unknown','claude','thread',?,'transcript_backfill',?,?,'{"terminalId":"pane"}')`);
  assert.ok(ROLE_OUTCOMES.includes(HANDED));
  ROLE_OUTCOMES.forEach((outcome, index) => {
    const text = `[Agentrix] qa (${randomUUID()}) · ${outcome}\n\nDone.`;
    assert.equal(isNoticeText(text), true, outcome);
    insert.run(outcome, text, 1000 + index, 1000 + index);
  });
  assert.equal(isNoticeText(roleEndText({ id: randomUUID(), reason: 'permission', exitCode: 0, answer: 'Done.' }, null)), true);
  const segment = { providerSessionId: 'thread', agent: 'claude', runIds: [], startedAt: 0, endedAt: 9999 };
  const { rows } = readRoomTimeline(db, { segment, terminalId: 'pane', limit: 50 });
  assert.deepEqual(rows.filter(row => !row.is_internal).map(row => row.id), []);
  assert.equal(rows.length, ROLE_OUTCOMES.length);
});

test('a saved run reads as handed back with an open step, also one saved before this change; role_result’s stored outcome says so', () => {
  using db = openMemoryDb(':memory:');
  const writer = createMemoryWriter(db, { spoolDir: null }), reader = createMemoryReader(db), leadId = 'a'.repeat(64);
  const save = fields => {
    const id = randomUUID();
    writer.createRun({ run_id: id, title: 'Task', description: 'Brief', agent: 'claude', seat: 'qa', requested_model: 'm', started_at: 1000, lead_id: leadId });
    writer.finalizeRun({ run_id: id, reason: 'permission', exit_code: 0, ended_at: 2000, refused, ...fields });
    const view = reader.runView(id);
    return [view.state, view.failure?.reason, view.openStep, view.report, roleOutcome(reader.leadRoleResult({ id, leadId }))];
  };
  assert.deepEqual(save({ answer_text: 'All done.', answer_source: 'finish-role', needs_approval: needsApproval }), ['done', undefined, true, 'All done.', HANDED]);
  assert.deepEqual(save({ answer_text: '', answer_source: 'none' }).slice(0, 3), ['failed', 'permission', undefined]);
  assert.deepEqual(save({ answer_text: 'No.', answer_source: 'final-text' }), ['failed', 'permission', undefined, 'No.', 'failed']);
});
