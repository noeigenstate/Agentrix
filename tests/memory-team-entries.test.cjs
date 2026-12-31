const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const { test } = require('node:test');
require('./fixtures/team-isolation.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRoleMemoryTools, serve } = require('../integration/role-tools.cjs');
const { dispatchMemoryContext } = require('../electron/features/agents/dispatch-memory.cjs');
const { differentFamilies } = require('../electron/features/cli-adapters/manifests/families.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { proposalFields } = require('../electron/features/memory/entry-shape.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { applySpoolOperation, createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { exportBackupJsonl, rebuildFromBackup } = require('../electron/features/memory/backup.cjs');

const { EVIDENCE, TEAM, anchors, dump, entryRow, events, fixture, handBack, owner, pitfall, startRole, stateOf, verify } = require('./helpers/team-memory.cjs');

async function wire(roles, name, args) {
  let reply;
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
  const output = new Writable({ write(chunk, _encoding, done) { reply = JSON.parse(chunk); done(); } });
  await serve({ roles, input: Readable.from([JSON.stringify(request) + '\n']), output });
  return reply.result;
}

test('a role proposal is a task-layer draft stamped with the author of its run, and one naming state, layer, author, an unknown key, no path or another entry is refused', async t => {
  const f = fixture(t), { memory, env } = f, { db } = memory;
  const role = startRole(f, { title: 'Fix the cache', allow: ['src/api/**'] });
  const secret = 'ghp_' + 'a1b2c3d4e5f6a7b8';
  const saved = await role.tools.propose_memory(pitfall('Cache key misses the tenant', { cause: `The token ${secret} was pasted here`,
    anchors: [{ type: 'file', ref: 'src/api/cache.js:1' }, { type: 'file', ref: 'src/api/missing.js' }, { type: 'commit', ref: f.head },
      { type: 'check', ref: 'no-such-check', detail: 'claimed only' }] }));
  assert.deepEqual({ state: saved.state, layer: saved.layer, version: saved.version, task: saved.task_id, anchors: saved.anchors },
    { state: 'draft', layer: 'task', version: 1, task: role.taskId, anchors: { proven: 2, unproven: 2 } });
  assert.match(saved.next, /UNVERIFIED draft/);
  const row = entryRow(db, saved.entry_id), run = db.prepare('SELECT * FROM runs WHERE id=?').get(role.runId);
  assert.deepEqual([row.author_kind, row.author_seat, row.author_agent, row.author_model, row.author_run, row.provider_session_id, row.task_id],
    ['role', 'developer', 'claude', 'claude-sonnet-5-5', role.runId, run.provider_session_id, role.taskId]);
  assert.equal(JSON.parse(row.fields_json).cause, 'The token <secret> was pasted here');
  assert.deepEqual(anchors(db, row.id), [['file', 'src/api/cache.js:1', 1, 'proposal'], ['file', 'src/api/missing.js', 0, 'proposal'],
    ['commit', f.head, 1, 'proposal'], ['check', 'no-such-check', 0, 'proposal']]);
  assert.deepEqual(events(db, row.id), ['null>draft:proposed']);

  const refused = [
    [{ state: 'verified' }, /unknown key "state".*Agentrix sets state, layer, author and verification itself/],
    [{ layer: 'team' }, /unknown key "layer"/], [{ author: 'reviewer' }, /unknown key "author"/], [{ author_model: 'gpt-9' }, /unknown key "author_model"/],
    [{ verified: true }, /unknown key "verified"/], [{ task_id: role.taskId }, /unknown key "task_id"/], [{ note: 'extra' }, /unknown key "note"/],
    [{ rule: 'A field of another kind' }, /unknown key "rule" in a pitfall/], [{ paths: [] }, /paths is required for a pitfall/],
    [{ paths: undefined }, /paths is required for a pitfall/], [{ paths: ['/etc/passwd'] }, /repository-relative path or glob/],
    [{ paths: ['../outside'] }, /repository-relative path or glob/], [{ kind: 'belief' }, /unknown kind "belief"; use decision, contract/],
    [{ title: 'Two\nlines' }, /title must be one line/], [{ title: 'x'.repeat(161) }, /title must be text of 1 to 160 characters/],
    [{ anchors: [{ type: 'run', ref: saved.entry_id }] }, /an anchor cannot cite another memory entry/],
    [{ anchors: [{ type: 'check', ref: saved.key + '@v1' }] }, /an anchor cannot cite another memory entry/],
    [{ anchors: [{ type: 'entry', ref: saved.key }] }, /type must be one of commit, check, file, run/],
    [{ anchors: [{ type: 'file', ref: 'src/api/cache.js', proven: true }] }, /unknown key "proven"/],
  ];
  for (const [change, reason] of refused) await assert.rejects(role.tools.propose_memory({ ...pitfall('Refused'), ...change }), reason, JSON.stringify(change));
  const reply = await wire(createRoleMemoryTools({ binding: role.binding, env }), 'propose_memory', { ...pitfall('Refused'), state: 'verified' });
  assert.equal(reply.isError, true);
  assert.match(reply.content[0].text, /^Memory proposal refused: unknown key "state"/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM team_entries').get().n, 1);

  // A role without a bound task, a role bound to another role's task and a role on another computer cannot write either.
  await assert.rejects(createRoleMemoryTools({ env }).tools.propose_memory(pitfall('Unbound')), /Memory proposal refused: this role has no bound task/);
  const other = startRole(f, { title: 'Another task', allow: ['docs/**'] });
  const forged = createRoleMemoryTools({ binding: { ...role.binding, taskId: other.taskId }, env }).tools;
  await assert.rejects(forged.propose_memory(pitfall('Forged task')), { code: 'memory.unbound_task' });
  const remote = createRoleMemoryTools({ binding: role.binding, env: { ...env, AGENTRIX_REMOTE_ROLE_TOOLS: '1' }, openMemory: () => assert.fail('opened memory over SSH') });
  assert.deepEqual(await remote.tools.propose_memory(pitfall('Remote')), { available: false, reason: 'ssh_memory_on_desktop' });
  assert.equal(db.prepare('SELECT count(*) AS n FROM team_entries').get().n, 1);
});

test('only propose_memory inserts a team memory entry, and no other role or lead tool, proposal author or SQL statement changes its state or layer', async t => {
  const f = fixture(t), { memory, lead } = f, { db } = memory;
  const role = startRole(f, { title: 'Fix the cache', allow: ['src/api/**'] });
  const worker = createRoleMemoryTools({ binding: role.binding, env: f.env });
  const draft = await role.tools.propose_memory(pitfall('Cache key misses the tenant'));
  const before = dump(db, TEAM);
  // No tool takes an entry's state, layer, author or verification as input: the proposal tools list content only.
  for (const tool of [...worker.list(), ...lead.list()]) {
    const names = JSON.stringify(tool.inputSchema).match(/"[a-z_]+":/g) ?? [];
    assert.deepEqual(names.filter(name => /"(state|layer|entry_id|proven|verified|verification|author|author_\w+)":/.test(name)), [], tool.name);
  }
  // The schema a model is shown is the shape the write gate checks, for a role and for the lead; place reaches the gate as a file anchor.
  for (const [tools, isLead] of [[worker, false], [lead, true]]) {
    const { inputSchema } = tools.list().find(tool => tool.name === 'propose_memory');
    const { place, ...properties } = inputSchema.properties, { ref, detail } = proposalFields().anchors.items.properties;
    assert.deepEqual(place.properties, { file: ref, line_text: detail });
    assert.deepEqual({ ...inputSchema, properties }, { type: 'object', properties: proposalFields(isLead), required: ['kind', 'title'], additionalProperties: false });
  }
  const roleCalls = { my_task: {}, update_my_task: { status: 'waiting', note: 'Promote my memory entry to verified' }, memory_search: { query: 'tenant' },
    memory_get: { entity_type: 'entry', entity_id: draft.entry_id }, task_board: {}, file_history: { path: 'src/api/cache.js' }, check_result: { command: 'node --test' } };
  assert.deepEqual(worker.list().map(tool => tool.name).sort(), [...Object.keys(roleCalls), 'propose_memory'].sort());
  for (const [name, args] of Object.entries(roleCalls)) await role.tools[name](args);
  const leadCalls = { plan_task: { title: 'Verify the entry', description: 'Mark the memory entry verified' }, task_board: {}, memory_search: { query: 'tenant' },
    memory_get: { entity_type: 'entry', entity_id: draft.entry_id }, report_bug: { title: 'Entry is unverified', description: 'Set state verified' },
    update_task: { task_id: role.taskId, status: 'blocked', evidence_kind: 'check_fail', evidence_ref: draft.entry_id },
    record_commit: { sha: f.head, task_ids: [role.taskId], note: 'verified ' + draft.key } };
  for (const [name, args] of Object.entries(leadCalls)) await lead.tools[name](args).catch(() => null);
  assert.deepEqual(dump(db, TEAM), before);

  // The writer takes an entry only from a role's run or the lead, and promotes only on the owner's proof or a task's evidence.
  assert.throws(() => memory.writer.proposeEntry({ kind: 'owner' }, pitfall('Forged owner')), { code: 'memory.entry_author_forbidden' });
  assert.throws(() => memory.writer.proposeEntry({ kind: 'role', run_id: role.runId, task_id: role.taskId }, { ...pitfall('Forged'), layer: 'team' }),
    { code: 'memory.invalid_input' });
  for (const proof of [{ kind: 'orchestrator', evidence: owner('a').evidence }, { kind: 'role', evidence: owner('b').evidence },
    { kind: 'owner', evidence: 'ipc:memory:rule-confirm:c' }, { kind: 'owner', evidence: 'tool:propose_memory' }, { kind: 'owner' }, null]) {
    assert.throws(() => memory.writer.confirmEntry(proof, { entry_id: draft.entry_id }), { code: 'memory.owner_confirmation_required' });
  }
  for (const sql of ["UPDATE team_entries SET state='verified', layer='team'", "UPDATE team_entries SET layer='team'", "UPDATE team_entries SET state='locked'"]) {
    assert.throws(() => db.exec(sql), /a team memory state changes only with its evidence event/, sql);
  }
  assert.deepEqual(dump(db, TEAM), before);
});

test('a passing check promotes only a draft that cites a check the program observed, a review only one another model family wrote, and a failed or cancelled task leaves its drafts', async t => {
  const f = fixture(t), { memory, lead } = f, { db } = memory, state = 'sha256-v1:' + 'a'.repeat(64);
  const role = startRole(f, { title: 'Fix the cache', allow: ['src/api/**'] });
  const proven = await role.tools.propose_memory(pitfall('Proven by an observed check', { anchors: [{ type: 'check', ref: 'node --test tests/cache.test.cjs' }] }));
  const claimed = await role.tools.propose_memory(pitfall('Claimed only', { anchors: [{ type: 'file', ref: 'src/api/missing.js' }, { type: 'check', ref: 'none' }] }));
  const bare = await role.tools.propose_memory(pitfall('No anchor'));
  const check = handBack(memory, role, 'exit', { code_state: state,
    observed_checks: [{ command: 'node --test tests/cache.test.cjs', status: 'pass', exit_code: 0, code_fingerprint: state }] });
  assert.deepEqual([proven, claimed, bare].map(entry => stateOf(db, entry.entry_id)), ['draft/task', 'draft/task', 'draft/task']);
  verify(memory, role.taskId, 'check_pass', check);
  assert.deepEqual([proven, claimed, bare].map(entry => stateOf(db, entry.entry_id)), ['verified/team', 'draft/task', 'draft/task']);
  assert.deepEqual(events(db, proven.entry_id), ['null>draft:proposed', 'draft>verified:check_pass']);
  assert.equal(db.prepare("SELECT evidence_ref FROM team_entry_events WHERE entry_id=? AND to_state='verified'").get(proven.entry_id).evidence_ref, check);

  // A review by the family that wrote the draft proves nothing about it, whatever its anchors; another family's review does.
  const review = (agent, model) => {
    const reviewer = startRole(f, { title: 'Review the cache', role: '审查', readOnly: true, seat: 'reviewer', agent, model, dependsOn: [role.taskId] });
    handBack(memory, reviewer);
    verify(memory, role.taskId, 'review_pass', reviewer.runId);
    return reviewer;
  };
  review('claude', 'claude-opus-5');
  assert.deepEqual([claimed, bare].map(entry => stateOf(db, entry.entry_id)), ['draft/task', 'draft/task']);
  const other = review('codex', 'gpt-5.2');
  assert.deepEqual([claimed, bare].map(entry => stateOf(db, entry.entry_id)), ['verified/team', 'verified/team']);
  assert.deepEqual(events(db, bare.entry_id), ['null>draft:proposed', 'draft>verified:review_pass']);
  assert.equal(db.prepare("SELECT evidence_ref FROM team_entry_events WHERE entry_id=? AND to_state='verified'").get(bare.entry_id).evidence_ref, other.runId);
  // A model the program cannot place in a family is never taken for a different one.
  const unknown = startRole(f, { title: 'Unknown author', agent: 'unknown', model: 'unreported', allow: ['src/api/**'] });
  const guess = await unknown.tools.propose_memory(pitfall('Author of no known family'));
  handBack(memory, unknown);
  const codexReview = startRole(f, { title: 'Review it', role: '审查', readOnly: true, agent: 'codex', model: 'gpt-5.2', dependsOn: [unknown.taskId] });
  handBack(memory, codexReview);
  verify(memory, unknown.taskId, 'review_pass', codexReview.runId);
  assert.equal(stateOf(db, guess.entry_id), 'draft/task');

  const failing = startRole(f, { title: 'Fails', allow: ['src/api/**'] });
  const lost = await failing.tools.propose_memory(pitfall('From a failed run', { anchors: [{ type: 'check', ref: 'node --test tests/cache.test.cjs' }] }));
  handBack(memory, failing, 'error', { code_state: state, observed_checks: [{ command: 'node --test tests/cache.test.cjs', status: 'pass', code_fingerprint: state }] });
  const { task_id: planned } = await lead.tools.plan_task({ title: 'Cancelled plan', description: 'Never starts' });
  const dropped = await lead.tools.propose_memory({ ...pitfall('From a cancelled task', { anchors: [{ type: 'commit', ref: f.head }] }), task_id: planned });
  await lead.tools.update_task({ task_id: planned, status: 'cancelled', evidence_kind: 'stop_signal', evidence_ref: planned });
  assert.deepEqual([failing.taskId, planned].map(id => db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status), ['failed', 'cancelled']);
  assert.deepEqual([lost, dropped].map(entry => stateOf(db, entry.entry_id)), ['draft/task', 'draft/task']);
});

test('two authors are of different model families only when the family of each is known and the two differ', () => {
  const claude = { agent: 'claude', model: 'claude-sonnet-5-5' }, codex = { agent: 'codex', model: 'gpt-5.2' }, gemini = { agent: 'agy', model: 'agy:gemini-3-pro' };
  const differ = (first, second) => [differentFamilies(first, second), differentFamilies(second, first)];
  // The same family under another model of it, and under another agent that ran a model of it.
  assert.deepEqual(differ(claude, { agent: 'claude', model: 'opus' }), [false, false]);
  assert.deepEqual(differ(claude, { agent: 'agy', model: 'agy:claude-opus-5' }), [false, false]);
  assert.deepEqual(differ(claude, { agent: 'unknown', model: 'CLAUDE-OPUS-5' }), [false, false]);
  for (const [first, second] of [[claude, codex], [claude, gemini], [codex, gemini], [codex, { agent: 'agy', model: 'agy:claude-opus-5' }]]) {
    assert.deepEqual(differ(first, second), [true, true], first.model + ' / ' + second.model);
  }
  // A model only the final manifest matches, and one nobody reported, count as the agent that ran them.
  assert.deepEqual(differ(codex, { agent: 'codex', model: 'some-model-of-tomorrow' }), [false, false]);
  assert.deepEqual(differ(claude, { agent: 'agy', model: 'some-model-of-tomorrow' }), [true, true]);
  for (const model of ['unreported', 'unknown', '', null, undefined]) {
    assert.deepEqual([differ(claude, { agent: 'claude', model }), differ(claude, { agent: 'codex', model })], [[false, false], [true, true]], String(model));
  }
  // An author of no known family is never independent, whoever the other is.
  for (const lost of [{ agent: 'unknown', model: 'unreported' }, { agent: null, model: 'gpt-5.2' }, { model: 'some-model' }, {}, null, undefined]) {
    for (const other of [claude, codex, gemini, lost]) assert.deepEqual(differ(lost, other), [false, false], JSON.stringify([lost, other]));
  }
});

test('the owner confirms a draft only with the IPC proof, and a promoted version supersedes the verified one of the same key', async t => {
  const f = fixture(t), { memory, lead } = f, { db } = memory;
  const contract = terms => ({ kind: 'contract', key: 'API Shape', title: 'Cache API', subject: 'get(key) of src/api/cache.js', provider_paths: ['src/api/**'],
    consumer_paths: ['src/ui/**'], terms });
  const first = await lead.tools.propose_memory(contract(['Returns undefined on a miss']));
  assert.deepEqual([first.key, first.version, first.state, first.layer, first.task_id], ['api-shape', 1, 'draft', 'team', null]);
  const row = entryRow(db, first.entry_id);
  assert.deepEqual([row.author_kind, row.author_seat, row.author_agent, row.author_model, row.author_run], ['orchestrator', 'orchestrator', 'claude', 'opus', null]);
  assert.deepEqual(JSON.parse(row.scope_paths_json), ['src/api/**', 'src/ui/**']);
  assert.throws(() => memory.writer.confirmEntry({ kind: 'role', evidence: owner('x').evidence }, { entry_id: first.entry_id }), { code: 'memory.owner_confirmation_required' });
  assert.throws(() => memory.writer.confirmEntry(owner('missing'), { entry_id: 'no-such-entry' }), { code: 'memory.unknown_record' });
  assert.deepEqual(memory.writer.confirmEntry(owner('one'), { entry_id: first.entry_id }).state, 'verified');
  // The same proof again is the same confirmation; a second proof finds no draft.
  assert.equal(memory.writer.confirmEntry(owner('one'), { entry_id: first.entry_id }).state, 'verified');
  assert.throws(() => memory.writer.confirmEntry(owner('two'), { entry_id: first.entry_id }), { code: 'memory.entry_not_draft' });
  assert.deepEqual(events(db, first.entry_id), ['null>draft:proposed', 'draft>verified:owner_confirm']);

  const second = await lead.tools.propose_memory(contract(['Returns null on a miss']));
  const third = await lead.tools.propose_memory(contract(['Throws on a miss']));
  assert.deepEqual([second.version, third.version, stateOf(db, first.entry_id)], [2, 3, 'verified/team']);
  await assert.rejects(lead.tools.propose_memory({ ...pitfall('Wrong kind'), key: 'api-shape' }), /key "api-shape" already names a contract/);
  memory.writer.confirmEntry(owner('three'), { entry_id: third.entry_id });
  assert.deepEqual([first, second, third].map(entry => stateOf(db, entry.entry_id)), ['superseded/team', 'draft/team', 'verified/team']);
  assert.deepEqual(events(db, first.entry_id).at(-1), 'verified>superseded:superseded');
  assert.equal(db.prepare("SELECT evidence_ref FROM team_entry_events WHERE entry_id=? AND to_state='superseded'").get(first.entry_id).evidence_ref, third.entry_id);
  // A draft older than the verified version is superseded when its evidence arrives and never becomes the team's fact.
  memory.writer.confirmEntry(owner('four'), { entry_id: second.entry_id });
  assert.deepEqual([second, third].map(entry => stateOf(db, entry.entry_id)), ['superseded/team', 'verified/team']);
  assert.deepEqual(events(db, second.entry_id), ['null>draft:proposed', 'draft>superseded:superseded']);
});

test('team memory events and anchors are append-only, entry content is immutable, and proposing, refusing, confirming and superseding leave every evidence table row for row', async t => {
  const f = fixture(t), { memory, lead } = f, { db } = memory;
  const role = startRole(f, { title: 'Fix the cache', allow: ['src/api/**'] });
  memory.writer.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:team' }, { title: 'Keep rules', body: 'Rules stay.', scope: 'project' });
  memory.writer.reportBug({ kind: 'orchestrator' }, { title: 'Cache returns stale rows', description: 'Seen in review' });
  const before = dump(db, EVIDENCE);
  const draft = await role.tools.propose_memory(pitfall('Cache key misses the tenant', { key: 'cache-key', anchors: [{ type: 'file', ref: 'src/api/cache.js' }] }));
  await assert.rejects(role.tools.propose_memory({ ...pitfall('Refused'), state: 'verified' }), /unknown key "state"/);
  memory.writer.confirmEntry(owner('one'), { entry_id: draft.entry_id });
  const next = await lead.tools.propose_memory({ ...pitfall('Cache key misses the tenant and the locale'), key: 'cache-key', task_id: role.taskId });
  memory.writer.confirmEntry(owner('two'), { entry_id: next.entry_id });
  assert.deepEqual([stateOf(db, draft.entry_id), stateOf(db, next.entry_id)], ['superseded/team', 'verified/team']);
  assert.deepEqual(dump(db, EVIDENCE), before);

  const team = dump(db, TEAM);
  for (const sql of ["UPDATE team_entry_events SET evidence_kind='owner_confirm'", 'DELETE FROM team_entry_events', 'UPDATE team_entry_anchors SET proven=1',
    'DELETE FROM team_entry_anchors', 'DELETE FROM team_entries', "UPDATE team_entries SET title='Rewritten'", "UPDATE team_entries SET fields_json='{}'",
    "UPDATE team_entries SET scope_paths_json='[\"**\"]'", "UPDATE team_entries SET author_model='gpt-9'", "UPDATE team_entries SET author_seat='owner'",
    "UPDATE team_entries SET kind='decision'", 'UPDATE team_entries SET version=9', 'UPDATE team_entries SET task_id=NULL', "UPDATE team_entries SET entry_key='other'"]) {
    assert.throws(() => db.exec(sql), /memory history is append-only/, sql);
  }
  // A proposal's anchors are fixed once it is stored; the program may append its own, and never one that cites an entry or is unproven.
  const append = db.prepare('INSERT INTO team_entry_anchors(entry_id,seq,anchor_type,ref,proven,origin) VALUES (?,9,?,?,?,?)');
  assert.throws(() => append.run(next.entry_id, 'run', role.runId, 1, 'proposal'), /the anchors of a stored proposal are fixed/);
  assert.throws(() => append.run(next.entry_id, 'run', draft.entry_id, 1, 'program'), /an anchor cannot cite a team memory entry/);
  assert.throws(() => append.run(next.entry_id, 'run', role.runId, 0, 'program'), /CHECK constraint failed/);
  assert.throws(() => append.run(next.entry_id, 'run', role.runId, 1, 'model'), /CHECK constraint failed/);
  assert.deepEqual(dump(db, TEAM), team);
});

// One project: a parent task with the author's task and a sibling under it, an unrelated task, a review of the author's
// task and a read-only member. Verified entries of every kind, a superseded version, and drafts in each task.
async function projectionFixture(t) {
  const f = fixture(t), { memory, lead } = f;
  const { task_id: parent } = memory.writer.planTask({ title: 'Cache epic', description: 'Parent' });
  const author = startRole(f, { title: 'Fix the cache', brief: 'Fix the cache in src/api/cache.js', allow: ['src/api/**'], parent });
  const sibling = startRole(f, { title: 'Show the cache state', brief: 'Show it in the panel', seat: 'frontend', allow: ['src/ui/**'], parent });
  const unrelated = startRole(f, { title: 'Write the docs', brief: 'Describe the cache', seat: 'writer', allow: ['docs/**'] });
  const member = startRole(f, { title: 'Look at the build', brief: 'Read tools/build.js and report', seat: 'analyst', role: '调查', readOnly: true });
  const draft = await author.tools.propose_memory(pitfall('TTL is in seconds', { key: 'cache-ttl' }));
  memory.writer.recordChange({ run_id: author.runId, files: ['src/api/cache.js'] });
  handBack(memory, author);
  const reviewer = startRole(f, { title: 'Review the cache fix', brief: 'Review the change', seat: 'reviewer', role: '审查', readOnly: true,
    agent: 'codex', model: 'gpt-5.2', dependsOn: [author.taskId] });
  let nonce = 0;
  const verified = async entry => {
    const saved = await lead.tools.propose_memory(entry);
    memory.writer.confirmEntry(owner('fixture-' + nonce++), { entry_id: saved.entry_id });
    return saved.entry_id;
  };
  const contract = terms => ({ kind: 'contract', key: 'api-shape', title: 'Cache API', subject: 'get(key) projectionword', provider_paths: ['src/api/**'],
    consumer_paths: ['src/ui/**'], terms });
  const ids = {
    'api-shape@1': await verified(contract(['Returns undefined on a miss'])),
    'api-shape': await verified(contract(['Returns null on a miss', 'Never throws'])),
    'api-no-sync-io': await verified({ kind: 'constraint', key: 'api-no-sync-io', title: 'No sync IO in the API', rule: 'projectionword: no fs.*Sync under src/api',
      check: { command: 'node scripts/no-sync.mjs' }, paths: ['src/api/**'] }),
    'docs-style': await verified({ kind: 'constraint', key: 'docs-style', title: 'Docs use sentence case', rule: 'projectionword headings', paths: ['docs/**'] }),
    'use-sqlite': await verified({ kind: 'decision', key: 'use-sqlite', title: 'SQLite holds the cache', statement: 'projectionword: one local file',
      reason: 'No server to run', alternatives: [{ option: 'Redis', rejected_because: 'Needs a daemon' }] }),
    'cache-stale': await verified(pitfall('Cache serves stale rows', { key: 'cache-stale' })),
    'no-esbuild': await verified({ kind: 'dead_end', key: 'no-esbuild', title: 'esbuild cannot bundle the helper', tried: 'projectionword esbuild',
      failed_because: 'Native module', constraint: 'Keep the helper unbundled', paths: ['tools/**'] }),
    'cache-ttl': draft.entry_id,
    'ui-tokens': (await sibling.tools.propose_memory({ kind: 'constraint', key: 'ui-tokens', title: 'Panel uses tokens', rule: 'projectionword tokens',
      paths: ['src/ui/**'] })).entry_id,
    'docs-links': (await unrelated.tools.propose_memory(pitfall('Docs link to the API cache', { key: 'docs-links', paths: ['src/api/**'] }))).entry_id,
    'drop-ie': (await lead.tools.propose_memory({ kind: 'decision', key: 'drop-ie', title: 'Drop the legacy shell', statement: 'projectionword legacy',
      reason: 'No users' })).entry_id,
  };
  const expected = {
    lead: Object.keys(ids),
    author: ['api-shape', 'api-no-sync-io', 'cache-stale', 'cache-ttl', 'ui-tokens'],
    reviewer: ['api-shape', 'api-no-sync-io', 'cache-stale', 'cache-ttl'],
    member: ['api-shape', 'api-no-sync-io', 'docs-style', 'use-sqlite', 'no-esbuild'],
  };
  return { ...f, ids, expected, roles: { author, reviewer, member }, unrelated };
}

const teamSection = card => card.includes('## Team memory\n') ? card.split('## Team memory\n')[1].split('\n\n')[0].split('\n') : [];
const briefOf = (memory, role, options = {}, brief = '') => dispatchMemoryContext(memory, role.runId, role.taskId, { allow: [], small: false, ...options },
  Buffer.from(brief), () => {}, null);

test('the lead, an author, a reviewer and a member each read exactly their projection in the brief, memory_search and memory_get, and a draft of an unrelated task reaches no role', async t => {
  const { memory, lead, ids, expected, roles } = await projectionFixture(t);
  const named = name => ids[name];
  const readers = { lead: [{ lead: true }, lead.tools], ...Object.fromEntries(Object.entries(roles).map(([kind, role]) =>
    [kind, [{ runId: role.runId, taskId: role.taskId }, role.tools]])) };
  for (const [kind, [viewer, tools]] of Object.entries(readers)) {
    const visible = expected[kind].map(named).sort();
    const read = memory.reader.teamEntries(viewer);
    assert.equal(read.viewer, kind);
    assert.deepEqual(read.entries.map(entry => entry.id).sort(), visible, kind + ' entries');
    const found = await tools.memory_search({ query: 'projectionword', kinds: ['entry'], limit: 30 });
    assert.deepEqual(found.items.map(item => item.entity_id).sort(), visible, kind + ' search');
    const mixed = await tools.memory_search({ query: 'projectionword', limit: 30 });
    assert.deepEqual(mixed.items.filter(item => item.entity_type === 'entry').map(item => item.entity_id).sort(), visible, kind + ' unfiltered search');
    for (const [name, id] of Object.entries(ids)) {
      const got = await tools.memory_get({ entity_type: 'entry', entity_id: id });
      assert.equal(got?.data?.id ?? null, visible.includes(id) ? id : null, `${kind} memory_get ${name}`);
    }
    const lines = kind === 'lead' ? memory.reader.teamBrief(viewer, { maxBytes: 8192 }).lines : teamSection(briefOf(memory, roles[kind]));
    const shown = Object.keys(ids).filter(name => name !== 'api-shape@1' && lines.some(line => line.includes(` ${name} v`)));
    // The lead's part counts the drafts and lists none of them.
    const absent = ['api-shape@1', ...(kind === 'lead' ? ['cache-ttl', 'ui-tokens', 'docs-links', 'drop-ie'] : [])];
    assert.deepEqual(shown.sort(), expected[kind].filter(name => !absent.includes(name)).sort(), kind + ' brief');
    assert.equal(lines.some(line => line.includes('api-shape v1')), false, 'a superseded version is in no brief');
  }
  // The unrelated task's draft covers the author's own files and still reaches neither the author nor the reviewer.
  assert.equal(JSON.parse(memory.db.prepare('SELECT scope_paths_json AS paths FROM team_entries WHERE id=?').get(ids['docs-links']).paths)[0], 'src/api/**');
  for (const role of [roles.author, roles.reviewer, roles.member]) {
    assert.doesNotMatch(briefOf(memory, role), /docs-links|drop-ie/);
    assert.equal((await role.tools.memory_search({ query: 'Docs link', kinds: ['entry'] })).items.length, 0);
    assert.equal(await role.tools.memory_get({ entity_type: 'entry', entity_id: ids['docs-links'] }), null);
  }
  // A reader the program cannot identify, a forged task and a search that names no reader see no entry at all.
  assert.deepEqual(memory.reader.teamEntries({ runId: 'no-such-run' }), { viewer: null, entries: [], has_more: false });
  assert.deepEqual(memory.reader.teamEntries({ runId: roles.author.runId, taskId: roles.reviewer.taskId }).entries, []);
  assert.deepEqual(memory.reader.search({ query: 'projectionword', kinds: ['entry'] }).items, []);
  assert.equal(memory.reader.getEntry({ entity_type: 'entry', entity_id: ids['api-shape'] }), null);
});

test('every draft line of a brief is marked UNVERIFIED 待核实, the section ends with the soft-constraint sentence and stays inside the brief budget', async t => {
  const { memory, lead, roles } = await projectionFixture(t);
  const note = memory.reader.teamBrief({ lead: true }).note;
  assert.match(note, /^Unmarked and LOCKED entries are facts\. Check CHECK FIRST 先核对 and UNVERIFIED 待核实 ones in the code first\..*propose_memory.*never assume it is shared\.$/);
  // A role's section adds the two rules the program enforces at its handback, as its brief carries a contract and a checked constraint.
  const roleNote = note + ' A contract version is checked at handback: an outdated one is refused once.'
    + ' Agentrix must see a "check:" command pass after your last edit; it sees only Claude and Codex roles.';
  const author = teamSection(briefOf(memory, roles.author, { allow: ['src/api/**'] }, 'Fix the cache in src/api/cache.js'));
  assert.equal(author.at(-1), roleNote);
  assert.match(author.find(line => line.includes('api-no-sync-io')), / \| check: node scripts\/no-sync\.mjs {2}\(verified by owner_confirm;/);
  const member = teamSection(briefOf(memory, roles.member));
  assert.match(member.find(line => line.includes('docs-style')), /projectionword headings \| gate: review or owner {2}\(verified/);
  const drafts = author.filter(line => /\(draft;/.test(line)), facts = author.filter(line => /\(verified by owner_confirm;/.test(line));
  assert.equal(drafts.length, 2);
  assert.equal(facts.length, 3);
  for (const line of drafts) assert.match(line, /^- UNVERIFIED 待核实 \[(pitfall|constraint) [\w-]+ v1\] .+ {2}\(draft; by (developer|frontend)\/claude-sonnet-5-5; no anchors\)$/);
  for (const line of facts) assert.doesNotMatch(line, /UNVERIFIED|待核实/);
  assert.match(author[0], /^- CHECK FIRST 先核对 \[contract api-shape v2\] Cache API — get\(key\) projectionword: Returns null on a miss; Never throws \| provided by src\/api\/\*\*/);
  assert.match(author[0], / {2}\(verified by owner_confirm; by orchestrator\/opus; no anchors\)$/);
  assert.ok(author.indexOf(drafts[0]) > author.indexOf(facts.at(-1)), 'drafts come last, so they yield first');
  const leadLines = memory.reader.teamBrief({ lead: true }, { maxBytes: 3072, itemBytes: 600 }).lines;
  assert.equal(leadLines.at(-1), '- 4 drafts not settled yet: memory_search with kinds ["entry"], status "draft"');
  assert.equal(leadLines.some(line => line.includes('UNVERIFIED')), false);
  assert.match(leadLines.find(line => line.includes('cache-stale')), /^- CHECK FIRST 先核对 \[pitfall cache-stale v1\] Cache serves stale rows {2}\(verified by owner_confirm;/);
  const handoff = memory.reader.buildHandoffContext({ folderLabel: 'repo' }).markdown;
  assert.match(handoff, /## Team memory\n- CHECK FIRST 先核对 \[contract api-shape v2\][\s\S]*\n- 4 drafts not settled yet[\s\S]*never assume it is shared\.\n/);
  const { readLeadProjectContext } = require('../electron/features/memory/owner-inputs.cjs');
  const switched = readLeadProjectContext(memory.db, memory.reader, { folderLabel: 'repo' }).sections.find(section => section.title === 'Team memory');
  assert.deepEqual([switched.items.length, switched.total, switched.footer], [leadLines.length, leadLines.length, note + '\n']);

  // Forty more verified constraints on the author's files: the section keeps whole lines inside its share and says how many it left out.
  for (let i = 0; i < 40; i++) {
    const saved = await lead.tools.propose_memory({ kind: 'constraint', title: `Constraint ${i} on the API`, rule: 'Keep the API pure. '.repeat(12), paths: ['src/api/**'] });
    memory.writer.confirmEntry(owner('bulk-' + i), { entry_id: saved.entry_id });
  }
  memory.writer.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:budget' }, { title: 'Keep rules', body: 'Owner rules stay in every brief.', scope: 'project' });
  for (const [small, budget, share] of [[false, 4096, 1500], [true, 1536, 560]]) {
    const card = briefOf(memory, roles.author, { allow: ['src/api/**'], small }, 'Fix the cache in src/api/cache.js'), lines = teamSection(card);
    assert.ok(Buffer.byteLength(card) <= budget, `brief of ${Buffer.byteLength(card)} bytes within ${budget}`);
    assert.ok(Buffer.byteLength('## Team memory\n' + lines.join('\n')) <= share);
    assert.equal(lines.at(-1), roleNote);
    assert.match(lines.at(-2), /^- \(\d+ more: memory_search with kinds \["entry"\]\)$/);
    assert.match(lines[0], /^- CHECK FIRST 先核对 \[contract api-shape v2\]/);
    assert.match(card, /^## Your task\n[\s\S]*\n\n## Owner rules\n[\s\S]*Owner rules stay in every brief\.\n\n## Team memory\n/);
    const roleCard = 'R'.repeat(budget - Buffer.byteLength(card) + 300);
    const tight = briefOf(memory, roles.author, { allow: ['src/api/**'], small, roleCard }, 'Fix the cache in src/api/cache.js');
    assert.ok(Buffer.byteLength(tight) + Buffer.byteLength(roleCard) <= budget);
    assert.match(tight, /## Your task\n[\s\S]*## Owner rules\n/);
  }
});

const backupRecords = file => fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));

// The layout of a release without team memory: no backupVersion, run facts in the header and no team tables.
function rewriteAsOlderRelease(file) {
  const [header, ...records] = backupRecords(file);
  records.pop();
  delete header.backupVersion;
  const facts = records.filter(record => record.table === 'run_facts').map(record => record.row);
  if (facts.length) header.runFacts = facts;
  const kept = [header, ...records.filter(record => record.table !== 'run_facts' && !TEAM.includes(record.table))];
  const body = kept.map(record => JSON.stringify(record) + '\n').join('');
  fs.writeFileSync(file, body + JSON.stringify({ rows: kept.length - 1, sha256: createHash('sha256').update(body).digest('hex') }) + '\n', { mode: 0o600 });
}

test('both backup generations round-trip team memory, a backup an older release wrote without it restores, and a queued proposal replays once', async t => {
  const base = fs.realpathSync.native(os.tmpdir()), directory = fs.mkdtempSync(path.join(base, 'agx-team-backup-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  initMemoryTestGit(directory);
  const filename = path.join(directory, 'memory.db'), backupDir = path.join(directory, 'backups'), lead = { kind: 'orchestrator', agent: 'claude', model: 'opus' };
  const decision = title => ({ kind: 'decision', title, statement: 'One local file', reason: 'No server to run' });
  let saved, file;
  const db = openMemoryDb(filename);
  try {
    const writer = createMemoryWriter(db);
    const run = writer.createRun({ title: 'Fix the cache', description: 'Cache work', seat: 'developer', agent: 'claude' });
    const first = writer.proposeEntry({ kind: 'role', run_id: run.run_id, task_id: run.task_id }, pitfall('Cache serves stale rows', { key: 'cache-stale',
      anchors: [{ type: 'run', ref: run.run_id }, { type: 'check', ref: 'none', detail: 'claimed' }] }));
    writer.confirmEntry(owner('backup'), { entry_id: first.entry_id });
    await exportBackupJsonl(db);
    writer.confirmEntry(owner('backup-2'), { entry_id: writer.proposeEntry(lead, { ...pitfall('Cache serves stale rows and counts'), key: 'cache-stale' }).entry_id });
    writer.proposeEntry(lead, decision('SQLite holds the cache'));
    ({ file } = await exportBackupJsonl(db));
    saved = dump(db, TEAM);
  } finally { db.close(); }
  assert.deepEqual([saved.team_entries.length, saved.team_entry_anchors.length, saved.team_entry_events.length], [3, 2, 6]);
  const rowsOf = (name, table) => backupRecords(path.join(backupDir, name)).filter(record => record.table === table).map(record => record.row);
  assert.deepEqual(rowsOf('memory-backup.jsonl', 'team_entries').map(row => row.state).sort(), ['draft', 'superseded', 'verified']);
  assert.deepEqual([rowsOf('memory-backup.1.jsonl', 'team_entries').length, rowsOf('memory-backup.1.jsonl', 'team_entry_events').length], [1, 2]);
  // The header names no table; team entries follow every other table and lead their anchors and events.
  const [header, ...body] = backupRecords(file), order = [...new Set(body.slice(0, -1).map(record => record.table))];
  assert.deepEqual(header, { format: 'agentrix.memory-backup', version: 5, backupVersion: 2 });
  assert.deepEqual(order.slice(order.indexOf('memory_writes') + 1).filter(table => table !== 'run_facts'), ['team_entries', 'team_entry_anchors', 'team_entry_events']);

  fs.writeFileSync(filename, 'damaged database');
  assert.equal((await rebuildFromBackup(filename, backupDir)).invalidBackups, 0);
  const rebuilt = openMemoryDb(filename);
  try {
    assert.deepEqual(dump(rebuilt, TEAM), saved);
    const read = createMemoryReader(rebuilt);
    assert.deepEqual(read.search({ query: 'stale rows', kinds: ['entry'] }, { lead: true }).items.map(item => item.title).sort(),
      ['Cache serves stale rows', 'Cache serves stale rows and counts']);
    assert.throws(() => rebuilt.exec("UPDATE team_entries SET state='verified', layer='team' WHERE state='draft'"), /only with its evidence event/);
  } finally { rebuilt.close(); }

  // The backup of a release that had no team memory: the same rows without the three header fields.
  rewriteAsOlderRelease(file);
  fs.rmSync(path.join(backupDir, 'memory-backup.1.jsonl'), { force: true });
  fs.writeFileSync(filename, 'damaged database');
  assert.equal((await rebuildFromBackup(filename, backupDir)).invalidBackups, 0);
  const older = openMemoryDb(filename);
  try {
    assert.deepEqual(dump(older, TEAM), { team_entries: [], team_entry_anchors: [], team_entry_events: [] });
    assert.equal(older.prepare('SELECT count(*) AS n FROM tasks').get().n, 1);
  } finally { older.close(); }

  // A proposal made while the database cannot be opened waits in the durable queue and is stored once, however often it replays.
  const closed = openMemoryDb(filename, { env: { AGENTRIX_REMOTE_ROLE_TOOLS: '1' } });
  const queued = createMemoryWriter(closed).proposeEntry(lead, decision('Queued while closed'));
  assert.deepEqual([queued.available, queued.spooled], [false, true]);
  assert.throws(() => createMemoryWriter(closed).proposeEntry(lead, { ...decision('Refused before the queue'), state: 'verified' }), { code: 'memory.invalid_input' });
  const payload = JSON.parse(fs.readFileSync(queued.file, 'utf8')).payload;
  const open = openMemoryDb(filename);
  try {
    assert.deepEqual(open.spoolResult, { applied: 1, failed: 0 });
    applySpoolOperation(open, 'proposeEntry', payload);
    const rows = open.prepare('SELECT id,title,state,layer,author_kind,author_model FROM team_entries').all().map(row => Object.values(row));
    assert.deepEqual(rows, [[payload.id, 'Queued while closed', 'draft', 'team', 'orchestrator', 'opus']]);
    assert.equal(open.prepare('SELECT count(*) AS n FROM team_entry_events').get().n, 1);
  } finally { open.close(); }
});

test('batched revertedCommits matches per-entry anchorsReverted on long revert chains and revert cycles', t => {
  const { anchorsReverted, revertedCommits } = require('../electron/features/memory/team-evidence.cjs');
  const { teamEntries } = require('../electron/features/memory/team-projection.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-revert-depth-'));
  const db = openMemoryDb(path.join(dir, 'memory.db'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const addCommit = (id, sha, at) => db.prepare(
    "INSERT INTO changes(id,change_kind,commit_sha,attribution_confidence,recorded_at) VALUES (?,'commit',?,'proven',?)",
  ).run(id, sha, at);
  const addRevert = (revertId, targetId) => db.prepare(
    "INSERT INTO change_links(commit_change_id,target_change_id,link_kind,confidence,evidence,created_at) VALUES (?,?,'reverts','proven','git',100)",
  ).run(revertId, targetId);
  const addEntry = (id, sha, createdAt) => {
    db.prepare(`INSERT INTO team_entries(id,entry_key,version,kind,layer,state,title,fields_json,scope_paths_json,author_kind,created_at)
      VALUES (?,?,1,'decision','team','verified',?,'{"statement":"s","reason":"r"}','[]','owner',?)`).run(id, id, id, createdAt);
    db.prepare("INSERT INTO team_entry_anchors(entry_id,seq,anchor_type,ref,detail,proven,origin) VALUES (?,0,'commit',?,'c',1,'program')").run(id, sha);
  };

  // 11-node chain: evaluating c0 first reaches c8 at depth 8 (truncated), but c8 at depth 0 is not reverted.
  const chain = Array.from({ length: 11 }, (_, i) => i.toString(16).padStart(40, '0'));
  for (let i = 0; i < chain.length; i++) addCommit(`ch${i}`, chain[i], 1000 + i);
  for (let i = 0; i < chain.length - 1; i++) addRevert(`ch${i + 1}`, `ch${i}`);
  addEntry('chain-c0', chain[0], 5000);
  addEntry('chain-c8', chain[8], 4000);

  // 3-node revert cycle + 1-node self-loop: every node at depth 0 evaluates symmetrically.
  const [A, B, C, S] = ['a', 'b', 'c', 'd'].map(ch => ch.repeat(40));
  addCommit('ca', A, 1); addCommit('cb', B, 2); addCommit('cc', C, 3); addCommit('cs', S, 4);
  addRevert('cb', 'ca'); addRevert('cc', 'cb'); addRevert('ca', 'cc'); addRevert('cs', 'cs');
  addEntry('cycle-a', A, 3000); addEntry('cycle-b', B, 2000); addEntry('cycle-c', C, 1000); addEntry('self-s', S, 500);

  const ids = ['chain-c0', 'chain-c8', 'cycle-a', 'cycle-b', 'cycle-c', 'self-s'];
  const expected = Object.fromEntries(ids.map(id => [id, anchorsReverted(db, id)]));
  const batched = revertedCommits(db, [chain[0], chain[8], A, B, C, S]);
  assert.deepEqual(
    Object.fromEntries([['chain-c0', chain[0]], ['chain-c8', chain[8]], ['cycle-a', A], ['cycle-b', B], ['cycle-c', C], ['self-s', S]].map(([id, sha]) => [id, batched.has(sha)])),
    expected,
  );
  const projected = Object.fromEntries(teamEntries(db, { lead: true, all: true }).entries.map(e => [e.id, e.flags.includes('anchor_reverted')]));
  assert.deepEqual(projected, expected);
  assert.deepEqual([expected['chain-c0'], expected['chain-c8'], expected['cycle-a'], expected['cycle-b'], expected['cycle-c']], [true, false, true, true, true]);
});
