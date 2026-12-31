// The rules the program holds on team memory: the owner's lock, the dead ends of a handback, and memory that follows the code.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
require('./fixtures/team-isolation.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { EVIDENCE, TEAM, anchors, dump, events, fixture, handBack, owner, pitfall, startRole, stateOf, verify } = require('./helpers/team-memory.cjs');
const { briefOf: dispatchBrief } = require('../integration/dispatch.cjs');
const { createRoleMemoryTools } = require('../integration/role-tools.cjs');
const { createRoleArtifacts, createRoleResultTools, readRoleResultFile } = require('../integration/role-artifacts.cjs');
const { checkRoleHandback, createCheckObserver, dispatchMemoryContext, memoryFinalInput } = require('../electron/features/agents/dispatch-memory.cjs');
const { createEvents: agyEvents, turnItems } = require('../electron/features/agy-acp/events.cjs');
const { createNormalizer } = require('../electron/features/claude-sdk/normalize.cjs');
const { itemPayload } = require('../electron/features/codex-app-server/events.cjs');
const { exportBackupJsonl, rebuildFromBackup } = require('../electron/features/memory/backup.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { proposalFields } = require('../electron/features/memory/entry-shape.cjs');
const { syncNewCommits } = require('../electron/features/memory/git-ci-sync.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { commandKey } = require('../electron/features/memory/path-scopes.cjs');
const { storeDeadEnds } = require('../electron/features/memory/team-entries.cjs');

const STATE = 'sha256-v1:' + 'a'.repeat(64), EARLIER = 'sha256-v1:' + 'b'.repeat(64);
// A command the helper saw the role run, with its result and the code state read when it finished.
const seen = (command, status = 'pass', state = STATE) => ({ command, status, exit_code: status === 'pass' ? 0 : 1, code_fingerprint: state });
// A Codex commandExecution item as the app-server sends it on Windows: the line the role ran, inside the shell Codex starts.
const codexItem = (id, line, exitCode, actions = [{ type: 'unknown', command: line }]) => ({ id, type: 'commandExecution', commandActions: actions,
  command: `"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command '${line}'`, cwd: 'C:\\work\\project',
  status: exitCode === 0 ? 'completed' : 'failed', aggregatedOutput: '', exitCode });
const contract = (key, terms, provider = 'src/api/**') => ({ kind: 'contract', key, title: 'Cache API', subject: 'get(key)', provider_paths: [provider], terms });
const teamSection = card => card.includes('## Team memory\n') ? card.split('## Team memory\n')[1].split('\n\n')[0].split('\n') : [];
const briefOf = (memory, role, options = {}, brief = '', record) => dispatchMemoryContext(memory, role.runId, role.taskId, { allow: [], small: false, ...options },
  Buffer.from(brief), () => {}, null, record);
const taskStatus = (db, id) => db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status;
const ownerList = memory => memory.reader.teamEntries({ lead: true, all: true }, { history: true }).entries;
const commitFile = ({ cwd, git }, file, text, ...message) => {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), text);
  git('add', '--', file);
  git('commit', '-q', ...message.flatMap(line => ['-m', line]));
  return git('rev-parse', 'HEAD');
};

async function confirmed(f, entry, nonce) {
  const saved = await f.lead.tools.propose_memory(entry);
  f.memory.writer.confirmEntry(owner(nonce), { entry_id: saved.entry_id });
  return saved.entry_id;
}

test('the owner alone locks, unlocks and invalidates an entry with the proof of that action, and no role, lead, other proof or SQL statement does', async t => {
  const f = fixture(t), { memory, lead } = f, { db } = memory;
  const role = startRole(f, { title: 'Fix the cache', allow: ['src/api/**'] });
  const draft = await role.tools.propose_memory(pitfall('Cache key misses the tenant'));
  const id = await confirmed(f, contract('api-shape', ['Returns null on a miss']), 'confirm');
  const evidence = dump(db, EVIDENCE), team = dump(db, TEAM);
  // Each action opens only with the owner's proof that names it; a proof of another action, of a rule or from a model opens none.
  const actions = { lock: 'lockEntry', unlock: 'unlockEntry', invalidate: 'invalidateEntry' };
  for (const [action, operation] of Object.entries(actions)) {
    const other = Object.keys(actions).find(name => name !== action);
    for (const proof of [null, { kind: 'owner' }, { kind: 'orchestrator', evidence: owner('x', action).evidence }, { kind: 'role', evidence: owner('x', action).evidence },
      owner('x'), owner('x', other), { kind: 'owner', evidence: 'ipc:memory:rule-confirm:x' }, { kind: 'owner', evidence: 'tool:' + action }]) {
      assert.throws(() => memory.writer[operation](proof, { entry_id: id, reason: 'Because' }), { code: 'memory.owner_confirmation_required' }, action);
    }
  }
  for (const tool of [...createRoleMemoryTools({ binding: role.binding, env: f.env }).list(), ...lead.list()]) assert.doesNotMatch(tool.name, /lock|invalid|confirm/);
  // The tables refuse the same: no state reaches or leaves locked without the owner's lock event, and no owner event without an IPC proof.
  const forge = db.prepare('INSERT INTO team_entry_events(id,entry_id,from_state,to_state,actor_kind,evidence_kind,evidence_ref,occurred_at) VALUES (?,?,?,?,?,?,?,1)');
  assert.throws(() => db.exec("UPDATE team_entries SET state='locked'"), /a team memory state changes only with its evidence event/);
  for (const [actor, kind, ref] of [['orchestrator', 'owner_lock', owner('f', 'lock').evidence], ['owner', 'owner_lock', 'tool:lock'], ['owner', 'owner_lock', null],
    ['role', 'owner_invalidate', owner('f', 'invalidate').evidence], ['orchestrator', 'owner_replace', owner('f').evidence], ['orchestrator', 'reverted', 'abc']]) {
    assert.throws(() => forge.run(`forged-${actor}-${kind}-${ref}`, id, 'verified', 'locked', actor, kind, ref), /CHECK constraint failed/, `${actor} ${kind} ${ref}`);
  }
  assert.deepEqual(dump(db, TEAM), team);

  assert.throws(() => memory.writer.lockEntry(owner('early', 'lock'), { entry_id: draft.entry_id }), { code: 'memory.entry_not_verified' });
  const locked = memory.writer.lockEntry(owner('one', 'lock'), { entry_id: id });
  assert.deepEqual([locked.available, locked.state, locked.layer], [true, 'locked', 'team']);
  // The same proof again is the same lock; a second proof finds nothing to lock.
  assert.equal(memory.writer.lockEntry(owner('one', 'lock'), { entry_id: id }).state, 'locked');
  assert.throws(() => memory.writer.lockEntry(owner('two', 'lock'), { entry_id: id }), { code: 'memory.entry_not_verified' });
  assert.throws(() => memory.writer.invalidateEntry(owner('i', 'invalidate'), { entry_id: id, reason: 'Wrong' }), { code: 'memory.entry_locked' });
  // An event that is not the owner's lock, unlock or replacement moves nothing into or out of locked, whoever wrote it.
  forge.run('forged-supersede', id, 'locked', 'superseded', 'orchestrator', 'superseded', draft.entry_id);
  assert.throws(() => db.exec(`UPDATE team_entries SET state='superseded' WHERE id='${id}'`), /a team memory state changes only with its evidence event/);
  assert.equal(stateOf(db, id), 'locked/team');

  assert.throws(() => memory.writer.unlockEntry(owner('u0', 'unlock'), { entry_id: draft.entry_id }), { code: 'memory.entry_not_locked' });
  assert.equal(memory.writer.unlockEntry(owner('u1', 'unlock'), { entry_id: id }).state, 'verified');
  assert.throws(() => memory.writer.invalidateEntry(owner('i0', 'invalidate'), { entry_id: id }), { code: 'memory.invalid_input' });
  assert.equal(memory.writer.invalidateEntry(owner('i1', 'invalidate'), { entry_id: id, reason: 'The API was removed' }).state, 'invalidated');
  assert.equal(memory.writer.invalidateEntry(owner('i2', 'invalidate'), { entry_id: draft.entry_id, reason: 'A wrong guess' }).state, 'invalidated');
  assert.throws(() => memory.writer.invalidateEntry(owner('i3', 'invalidate'), { entry_id: id, reason: 'Again' }), { code: 'memory.entry_invalidated' });
  assert.deepEqual(events(db, id).slice(2), ['verified>locked:owner_lock', 'locked>superseded:superseded', 'locked>verified:owner_unlock', 'verified>invalidated:owner_invalidate']);
  const reason = db.prepare("SELECT actor_kind,evidence_ref,note FROM team_entry_events WHERE entry_id=? AND evidence_kind='owner_invalidate'").get(id);
  assert.deepEqual({ ...reason }, { actor_kind: 'owner', evidence_ref: owner('i1', 'invalidate').evidence, note: 'The API was removed' });
  // An invalidated entry is the owner's record only: no model reads it.
  assert.deepEqual(ownerList(memory).map(entry => entry.state), ['invalidated', 'invalidated']);
  assert.deepEqual(memory.reader.teamEntries({ lead: true }).entries, []);
  assert.equal(await lead.tools.memory_get({ entity_type: 'entry', entity_id: id }), null);
  assert.deepEqual(dump(db, EVIDENCE), evidence);
});

test('a locked entry stays the fact when a newer version gains evidence, and only the confirmation of the owner that names the replacement supersedes it', async t => {
  const f = fixture(t), { memory, lead } = f, { db } = memory;
  const first = await confirmed(f, contract('api-shape', ['Returns null on a miss']), 'v1');
  memory.writer.lockEntry(owner('lock', 'lock'), { entry_id: first });
  const role = startRole(f, { title: 'Change the cache API', allow: ['src/api/**'] });
  const next = await role.tools.propose_memory({ ...contract('api-shape', ['Throws on a miss']), anchors: [{ type: 'check', ref: 'node --test tests/cache.test.cjs' }] });
  const third = await role.tools.propose_memory({ ...contract('api-shape', ['Returns false on a miss']), anchors: [{ type: 'check', ref: 'node --test tests/cache.test.cjs' }] });
  const check = handBack(memory, role, 'exit', { code_state: STATE, observed_checks: [seen('node --test tests/cache.test.cjs')] });
  // The proof a check needs is there, and so is another family's review: the newer versions stay drafts all the same.
  assert.deepEqual(anchors(db, next.entry_id).at(-1).slice(2), [1, 'program']);
  verify(memory, role.taskId, 'check_pass', check);
  const reviewer = startRole(f, { title: 'Review the API', role: '审查', readOnly: true, seat: 'reviewer', agent: 'codex', model: 'gpt-5.2', dependsOn: [role.taskId] });
  handBack(memory, reviewer);
  verify(memory, role.taskId, 'review_pass', reviewer.runId);
  assert.deepEqual([first, next.entry_id, third.entry_id].map(id => stateOf(db, id)), ['locked/team', 'draft/task', 'draft/task']);
  assert.deepEqual(events(db, third.entry_id), ['null>draft:proposed']);
  // The owner's plain confirmation answers which entry is locked and changes nothing.
  const before = dump(db, TEAM);
  assert.deepEqual(memory.writer.confirmEntry(owner('plain'), { entry_id: third.entry_id }),
    { available: false, reason: 'entry_locked', locked: { entry_id: first, key: 'api-shape', version: 1, title: 'Cache API' } });
  assert.deepEqual(dump(db, TEAM), before);
  const evidence = dump(db, EVIDENCE);
  const replaced = memory.writer.confirmEntry(owner('replace'), { entry_id: third.entry_id, replace_locked: true });
  assert.deepEqual([replaced.available, replaced.state], [true, 'locked']);
  assert.deepEqual([first, next.entry_id, third.entry_id].map(id => stateOf(db, id)), ['superseded/team', 'draft/task', 'locked/team']);
  assert.deepEqual(events(db, first).at(-1), 'locked>superseded:owner_replace');
  assert.deepEqual(events(db, third.entry_id), ['null>draft:proposed', 'draft>verified:owner_confirm', 'verified>locked:owner_lock']);
  const record = db.prepare("SELECT actor_kind,evidence_ref,note FROM team_entry_events WHERE entry_id=? AND evidence_kind='owner_replace'").get(first);
  assert.deepEqual({ ...record }, { actor_kind: 'owner', evidence_ref: owner('replace').evidence, note: 'replaced by ' + third.entry_id });
  // The replacement took the lock: the draft between the two is older than it and is superseded the moment it is confirmed.
  memory.writer.confirmEntry(owner('late'), { entry_id: next.entry_id, replace_locked: true });
  assert.deepEqual([next.entry_id, third.entry_id].map(id => stateOf(db, id)), ['superseded/task', 'locked/team']);
  assert.deepEqual(dump(db, EVIDENCE), evidence);
  assert.equal(await lead.tools.memory_get({ entity_type: 'entry', entity_id: first }).then(entry => entry.data.state), 'superseded');
});

test('locked entries lead every brief that may see them and no budget drops one: beyond the share of the section each is still listed by key and title', async t => {
  const f = fixture(t), { memory, lead } = f;
  const rule = (title, text = 'Keep the API pure. '.repeat(12)) => ({ kind: 'constraint', title, rule: text, paths: ['src/api/**'] });
  for (let i = 0; i < 30; i++) await confirmed(f, rule(`Constraint ${i} on the API`), 'bulk-' + i);
  const redLine = await confirmed(f, { ...rule('Never log a token', 'No secret reaches a log line.'), key: 'no-token-logs' }, 'red');
  memory.writer.lockEntry(owner('red', 'lock'), { entry_id: redLine });
  const role = startRole(f, { title: 'Fix the cache', brief: 'Fix the cache in src/api/cache.js', allow: ['src/api/**'] });
  const first = /^- LOCKED 已锁定 \[constraint no-token-logs v1\] Never log a token — No secret reaches a log line\. \| gate: review or owner {2}\(locked by owner_lock;/;
  for (const small of [false, true]) {
    const lines = teamSection(briefOf(memory, role, { allow: ['src/api/**'], small }, 'Fix the cache in src/api/cache.js'));
    assert.match(lines[0], first, 'the locked entry is first under ' + (small ? 'a small' : 'the full') + ' budget');
    assert.match(lines.at(-2), /^- \(\d+ more: memory_search with kinds \["entry"\]\)$/);
  }
  assert.match(memory.reader.teamBrief({ lead: true }, { maxBytes: 600 }).lines[0], first);
  // Twelve more locked entries cannot fit a role's share in full. Not one is left out: each is named with where to read it.
  const lockedIds = [redLine];
  for (let i = 0; i < 12; i++) {
    lockedIds.push(await confirmed(f, { ...rule(`Red line ${i} of the owner`), key: 'red-line-' + i }, 'lock-' + i));
    memory.writer.lockEntry(owner('lock-' + i, 'lock'), { entry_id: lockedIds.at(-1) });
  }
  for (const small of [false, true]) {
    const card = briefOf(memory, role, { allow: ['src/api/**'], small }, 'Fix the cache in src/api/cache.js'), lines = teamSection(card);
    const pinned = lines.filter(line => line.startsWith('- LOCKED 已锁定 '));
    assert.equal(pinned.length, 13);
    assert.deepEqual(lines.slice(0, 13), pinned, 'locked entries come before every other line');
    for (const id of lockedIds) assert.ok(pinned.some(line => line.endsWith(`(locked by the owner; read it with memory_get entity_type entry, entity_id ${id})`)), id);
    assert.match(pinned.find(line => line.includes('no-token-logs')), /^- LOCKED 已锁定 \[constraint no-token-logs v1\] Never log a token {2}\(locked by the owner;/);
    assert.match(card, /## Your task\n/);
  }
  assert.equal((await role.tools.memory_get({ entity_type: 'entry', entity_id: redLine })).data.fields.rule, 'No secret reaches a log line.');
  // The lead's own context keeps them the same way under its cap.
  const handoff = memory.reader.buildHandoffContext({ folderLabel: 'repo' }).markdown;
  assert.equal(handoff.split('\n').filter(line => line.startsWith('- LOCKED 已锁定 ')).length, 13);
  const { readLeadProjectContext } = require('../electron/features/memory/owner-inputs.cjs');
  const section = readLeadProjectContext(memory.db, memory.reader, { folderLabel: 'repo' }).sections.find(item => item.title === 'Team memory');
  assert.equal(section.items.filter(line => line.startsWith('- LOCKED 已锁定 ')).length, 13);
  assert.equal(await lead.tools.memory_get({ entity_type: 'entry', entity_id: redLine }).then(entry => entry.data.state), 'locked');

  // A role card that leaves the memory context no room takes the task, the rules and every other entry, never the locked ones.
  for (const [small, size] of [[false, 3900], [false, 5000], [true, 1400], [true, 2000]]) {
    const roleCard = 'R'.repeat(size), options = { allow: ['src/api/**'], small, roleCard };
    const context = briefOf(memory, role, options, 'Fix the cache in src/api/cache.js');
    assert.deepEqual(context.split('\n').map(line => line.slice(0, 13)), ['## Locked by ', ...Array(13).fill('- LOCKED 已锁定 ')], `role card of ${size} bytes`);
    const brief = dispatchBrief({ cwd: f.cwd, ...options }, Buffer.from('Fix the cache.'), null, { memoryContext: context }).toString();
    for (const id of lockedIds) assert.ok(brief.includes('entity_id ' + id), id);
    const other = dispatchBrief({ cwd: f.cwd, ...options }, Buffer.from('Fix the cache.'), null, { memoryContext: '## Your task\n' + 'x'.repeat(4096) }).toString();
    assert.doesNotMatch(other, /## Your task/, 'any other context that outgrows the card still yields whole');
  }
});

test('finish_role without deadEnds is refused with what to pass, and its dead end fields have the sizes of the dead_end entry', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-dead-ends-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const { folder } = await createRoleArtifacts(root), runId = '00000000-0000-4000-8000-000000000001';
  const roles = createRoleResultTools({ folder, runId }), { tools } = roles, deadEnd = { tried: 'Bundle the helper', failedBecause: 'The native module does not load',
    constraint: 'Keep the helper unbundled', paths: ['tools/**'] };
  const handback = { answer: 'Done', risks: [] };
  for (const input of [{}, { deadEnds: null }, { deadEnds: 'none' }, { deadEnds: {} }]) {
    await assert.rejects(tools.finish_role({ ...handback, ...input }), /^Error: Handback refused: finish_role needs deadEnds\..*\{ tried, failedBecause, constraint, paths \}.*deadEnds: \[\]/);
  }
  const { failedBecause: _reason, ...noReason } = deadEnd;
  for (const item of [noReason, { ...deadEnd, paths: [] }, { ...deadEnd, tried: '' }, { ...deadEnd, tried: 'x'.repeat(601) }, { ...deadEnd, state: 'verified' },
    { ...deadEnd, check: 'c'.repeat(301) }, 'a dead end']) {
    await assert.rejects(tools.finish_role({ ...handback, deadEnds: [item] }), /Invalid finish_role arguments/);
  }
  await assert.rejects(tools.finish_role({ ...handback, deadEnds: Array(11).fill(deadEnd) }), /Invalid finish_role arguments/);
  for (const outside of ['/etc/passwd', 'C:\\Windows', '../other/repo.js']) {
    await assert.rejects(tools.finish_role({ ...handback, deadEnds: [{ ...deadEnd, paths: [outside] }] }), /Handback refused: deadEnds paths are repository-relative/);
  }
  assert.equal(await readRoleResultFile(folder, runId), null, 'a refused handback saves nothing');
  assert.deepEqual(await tools.finish_role({ ...handback, deadEnds: [] }), { saved: true, calls: 1 });
  await tools.finish_role({ ...handback, deadEnds: [{ ...deadEnd, check: 'node --test tests/bundle.test.cjs' }] });
  assert.deepEqual((await readRoleResultFile(folder, runId)).deadEnds, [{ ...deadEnd, check: 'node --test tests/bundle.test.cjs' }]);

  // The helper is carried to SSH without the memory module, so its written-out schema is held equal to the entry shape here.
  const tool = roles.list().find(item => item.name === 'finish_role'), item = tool.inputSchema.properties.deadEnds.items, entry = proposalFields();
  assert.deepEqual(tool.inputSchema.required, ['answer', 'deadEnds', 'risks']);
  assert.deepEqual([item.properties.tried, item.properties.failedBecause, item.properties.constraint], [entry.tried, entry.failed_because, entry.constraint]);
  assert.deepEqual([item.properties.paths.items, item.properties.paths.maxItems, item.properties.paths.minItems], [entry.paths.items, entry.paths.maxItems, 1]);
  assert.deepEqual(item.properties.check, entry.anchors.items.properties.ref);
  assert.deepEqual(item.required, ['tried', 'failedBecause', 'constraint', 'paths']);
  assert.match(tool.description, /a missing deadEnds, or a team contract that changed while you worked, is refused/);
  assert.match(tool.inputSchema.properties.deadEnds.description, /^Required\. Every approach you tried and abandoned.*\[\] states that you abandoned none/);
});

test('the dead ends of a handback are stored once as drafts of the task of the run under its author, reach other roles as UNVERIFIED, and are verified like any draft', async t => {
  const f = fixture(t), { memory } = f, { db } = memory;
  const { task_id: parent } = memory.writer.planTask({ title: 'Cache epic', description: 'Parent' });
  const role = startRole(f, { title: 'Fix the cache', allow: ['src/api/**'], parent });
  const sibling = startRole(f, { title: 'Show the cache', seat: 'frontend', allow: ['src/api/**'], parent });
  const stranger = startRole(f, { title: 'Tune the API', seat: 'backend', allow: ['src/api/**'] });
  const bundle = { tried: 'Bundle the helper with esbuild', failedBecause: 'The native module does not load', constraint: 'Keep the helper unbundled',
    paths: ['src/api/**'], check: 'node --test tests/bundle.test.cjs' };
  const byUrl = { tried: 'Cache by URL only', failedBecause: 'Tenants share rows', constraint: 'Key the cache by tenant', paths: ['src/api/cache.js'] };
  const deadEnds = [bundle, byUrl, { ...bundle, tried: 'Bundle the  helper with ESBUILD', failedBecause: 'Said a second time' },
    { ...byUrl, tried: 'Read the host file', paths: ['/etc/hosts'] }, { ...byUrl, tried: 'Two\nlines', constraint: '' }];
  const evidence = dump(db, EVIDENCE);
  // The failure was observed on the code as it was then; the role moved on, so it does not count against what was handed back.
  const check = handBack(memory, role, 'exit', { dead_ends: deadEnds, code_state: STATE, observed_checks: [seen('node --test tests/bundle.test.cjs', 'fail', EARLIER)] });
  const stored = db.prepare("SELECT * FROM team_entries WHERE kind='dead_end' ORDER BY rowid").all();
  assert.deepEqual(stored.map(row => [row.title, row.state, row.layer, row.task_id, row.author_kind, row.author_seat, row.author_model, row.author_run]),
    [bundle, byUrl].map(item => [item.tried, 'draft', 'task', role.taskId, 'role', 'developer', 'claude-sonnet-5-5', role.runId]));
  assert.deepEqual(JSON.parse(stored[0].fields_json), { tried: bundle.tried, failed_because: bundle.failedBecause, constraint: bundle.constraint });
  // The owner's list names the task of each beside its id.
  assert.deepEqual(ownerList(memory).filter(entry => entry.kind === 'dead_end').map(entry => entry.task), Array(2).fill({ id: role.taskId, title: 'Fix the cache' }));
  const observed = db.prepare("SELECT id,status FROM checks WHERE run_id=? AND source='tool_observation'").get(role.runId);
  assert.deepEqual(anchors(db, stored[0].id), [['run', role.runId, 1, 'proposal'], ['check', observed.id, 1, 'proposal']]);
  assert.deepEqual(anchors(db, stored[1].id), [['run', role.runId, 1, 'proposal']]);
  // What the write gate refused is told to the lead as unverified, never stored.
  const unverified = JSON.parse(db.prepare('SELECT unverified_json AS list FROM runs WHERE id=?').get(role.runId).list);
  assert.deepEqual(unverified.map(line => /^A dead end was not stored: (paths\[0\] must be a repo|constraint must be text)/.test(line)), [true, true]);
  // Nothing but the run's own records, the checks the program saw and its handback is added to the evidence.
  const after = dump(db, EVIDENCE);
  for (const table of EVIDENCE.filter(name => !['runs', 'tasks', 'task_events', 'checks', 'timeline'].includes(name))) assert.deepEqual(after[table], evidence[table], table);

  // The same dead end handed in again, by a replayed write or a later run of the task, is the entry already stored.
  memory.writer.finalizeRun({ run_id: role.runId, reason: 'exit', answer_text: 'Done', dead_ends: deadEnds });
  const again = startRole(f, { taskId: role.taskId, title: 'Fix the cache', allow: ['src/api/**'], parent });
  const lines = teamSection(briefOf(memory, sibling, { allow: ['src/api/**'] }));
  const shown = lines.find(line => line.includes(bundle.tried));
  assert.match(shown, /^- UNVERIFIED 待核实 \[dead_end dead-end-de[0-9a-f]{8} v1\] Bundle the helper with esbuild — Tried: .* Failed because: .* So: Keep the helper unbundled /);
  assert.match(shown, / {2}\(draft; by developer\/claude-sonnet-5-5; proven: run /);
  assert.equal(teamSection(briefOf(memory, stranger, { allow: ['src/api/**'] })).some(line => line.includes(bundle.tried)), false, 'a draft reaches no unrelated task');
  const passing = handBack(memory, again, 'exit', { dead_ends: [byUrl, bundle], code_state: STATE, observed_checks: [seen('node --test tests/cache.test.cjs')] });
  assert.equal(db.prepare("SELECT count(*) AS n FROM team_entries WHERE kind='dead_end'").get().n, 2);
  assert.ok(check && passing);
  // A check verifies the dead end whose failure the program observed; the one that only names its run waits for a review or the owner.
  verify(memory, role.taskId, 'check_pass', passing);
  assert.deepEqual(stored.map(row => stateOf(db, row.id)), ['verified/team', 'draft/task']);
  assert.match(teamSection(briefOf(memory, stranger, { allow: ['src/api/**'] })).find(line => line.includes(bundle.tried)), /^- CHECK FIRST 先核对 \[dead_end .*\(verified by check_pass;/);
  // A handback written before dead ends existed carries none: it is read and stores nothing.
  const legacy = startRole(f, { title: 'An older helper', allow: ['docs/**'] });
  handBack(memory, legacy);
  assert.equal(db.prepare('SELECT count(*) AS n FROM team_entries WHERE author_run=?').get(legacy.runId).n, 0);
});

test('dead ends of one handback that differ only after the length of a title are all stored', t => {
  const { memory } = fixture(t), role = startRole({ memory }, { title: 'Compare settings', allow: ['src/**'] });
  const ends = ['cache on', 'cache off', 'CACHE  off'].map(end => ({ tried: 'Ran the flow '.padEnd(170, 'x') + ' with the ' + end, failedBecause: 'Too slow', constraint: 'Keep it',
    paths: ['src/a.js'] }));
  handBack(memory, role, 'exit', { dead_ends: ends });
  const stored = memory.db.prepare('SELECT title,fields_json FROM team_entries ORDER BY rowid').all();
  assert.deepEqual(stored.map(row => JSON.parse(row.fields_json).tried), ends.slice(0, 2).map(end => end.tried));
  assert.ok(stored.every(row => row.title.length === 160));
});

test('finish_role and team memory apply identical path validation to deadEnds.paths', async t => {
  const f = fixture(t), { memory } = f, { db } = memory;
  const role = startRole(f, { title: 'Validate dead end paths', allow: ['src/**'] });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-path-parity-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const { folder } = await createRoleArtifacts(root);
  const { tools } = createRoleResultTools({ folder, runId: role.runId });
  const run = { id: role.runId, task_id: role.taskId, cwd: f.cwd };
  const cases = [
    ['src/api/**', true], ['tests/a.test.cjs', true], ['./src/api/cache.js', true], ['.\\src\\api\\cache.js', true],
    ['src\\api\\cache.js', true], [' src/a.js ', true], ['.github/workflows/ci.yml', true],
    ['/etc/passwd', false], ['\\etc\\passwd', false], ['C:\\Windows', false], ['C:/temp/repro.js', false],
    ['../other/repo.js', false], ['src/../other.js', false], ['.', false], ['./', false], ['./.', false],
    ['././src/a.js', false], ['src/./a.js', false], ['src/.', false], ['src/api/', false], ['src\\api\\', false],
    ['src//a.js', false], ['   ', false], [' /tmp/a.js ', false], [' ../a.js ', false],
  ];
  for (const [index, [candidate, expected]] of cases.entries()) {
    const item = { tried: `Approach ${index}`, failedBecause: 'Failed', constraint: 'Avoid', paths: [candidate] };
    let finishAccepted = true;
    try { await tools.finish_role({ answer: 'Done', deadEnds: [item], risks: [] }); } catch { finishAccepted = false; }
    const memoryAccepted = storeDeadEnds(db, { at: 1000 + index }, run, [item]).length === 0;
    assert.equal(finishAccepted, expected, `finish_role mismatch for ${JSON.stringify(candidate)}`);
    assert.equal(memoryAccepted, expected, `storeDeadEnds mismatch for ${JSON.stringify(candidate)}`);
    assert.equal(finishAccepted, memoryAccepted, `parity mismatch for ${JSON.stringify(candidate)}`);
  }
});

test('a passing check promotes a draft only on a check the program observed pass on the handed-back code or on a commit recorded for its task', async t => {
  const f = fixture(t), { memory } = f, { db } = memory;
  const role = startRole(f, { title: 'Fix the cache', allow: ['src/api/**'] });
  const sha = commitFile(f, 'src/api/ttl.js', 'module.exports = 60;\n', 'Add the TTL');
  const cite = (title, ...list) => role.tools.propose_memory(pitfall(title, { anchors: list.map(([type, ref]) => ({ type, ref })) }));
  const drafts = {
    file: await cite('Only a file', ['file', 'src/api/cache.js']), run: await cite('Only its run', ['run', role.runId]),
    reported: await cite('A check the role reported', ['check', 'node --test']),
    stale: await cite('A check that passed before the last edit', ['check', 'node --test tests/old.test.cjs']),
    failed: await cite('A check that failed', ['check', 'node --test tests/red.test.cjs']),
    foreign: await cite('A commit of no task', ['commit', f.head]),
    observed: await cite('A check the program saw pass', ['check', 'node --test tests/cache.test.cjs']), commit: await cite('A commit of the task', ['commit', sha]),
  };
  const ids = Object.fromEntries(Object.entries(drafts).map(([name, saved]) => [name, saved.entry_id]));
  // A file that exists, a recorded run and a commit in Git are proven anchors, and still no proof of the entry.
  assert.deepEqual(['file', 'run', 'foreign', 'commit'].map(name => drafts[name].anchors), Array(4).fill({ proven: 1, unproven: 0 }));
  memory.writer.linkCommit({ commit_sha: sha, task_ids: [role.taskId] });
  const check = handBack(memory, role, 'exit', { code_state: STATE, observed_checks: [seen('node --test tests/old.test.cjs', 'pass', EARLIER),
    seen('node --test tests/red.test.cjs', 'fail', EARLIER), seen('node --test tests/cache.test.cjs', 'fail', EARLIER), seen('node --test tests/cache.test.cjs')] });
  // At handback the program resolves the commands the drafts named against what it saw; the role's own anchor is never changed.
  const seenPass = db.prepare("SELECT id FROM checks WHERE run_id=? AND source='tool_observation' AND status='pass' AND code_fingerprint=?").get(role.runId, STATE).id;
  assert.deepEqual(anchors(db, ids.observed), [['check', 'node --test tests/cache.test.cjs', 0, 'proposal'], ['check', seenPass, 1, 'program']]);
  assert.deepEqual(anchors(db, ids.reported), [['check', 'node --test', 0, 'proposal']]);
  assert.deepEqual(anchors(db, ids.failed), [['check', 'node --test tests/red.test.cjs', 0, 'proposal']]);
  // Citing the id of the check the role reported in finish_role proves nothing either: a report is a claim.
  const later = startRole(f, { taskId: role.taskId, title: 'Fix the cache', allow: ['src/api/**'] });
  const byId = await later.tools.propose_memory(pitfall('The reported check by its id', { anchors: [{ type: 'check', ref: check }] }));
  assert.deepEqual(anchors(db, byId.entry_id), [['check', check, 0, 'proposal']]);
  const passing = handBack(memory, later, 'exit', { code_state: STATE });
  verify(memory, role.taskId, 'check_pass', passing);
  assert.deepEqual(Object.fromEntries([...Object.entries(ids), ['byId', byId.entry_id]].map(([name, id]) => [name, stateOf(db, id)])), {
    file: 'draft/task', run: 'draft/task', reported: 'draft/task', stale: 'draft/task', failed: 'draft/task', foreign: 'draft/task',
    observed: 'verified/team', commit: 'verified/team', byId: 'draft/task' });
  // A promoted entry is tied by the program to every commit recorded for its task, then and whenever one is recorded later.
  assert.deepEqual(anchors(db, ids.observed).at(-1), ['commit', sha, 1, 'program']);
  assert.deepEqual(anchors(db, ids.commit), [['commit', sha, 1, 'proposal']]);
  const more = commitFile(f, 'src/api/ttl.js', 'module.exports = 120;\n', 'Double the TTL');
  memory.writer.linkCommit({ commit_sha: more, task_ids: [role.taskId] });
  memory.writer.linkCommit({ commit_sha: more, task_ids: [role.taskId] });
  assert.deepEqual([ids.observed, ids.commit].map(id => anchors(db, id).slice(-1)[0]), Array(2).fill(['commit', more, 1, 'program']));
  assert.deepEqual(anchors(db, ids.file), [['file', 'src/api/cache.js', 1, 'proposal']], 'a draft gains no anchor');
});

test('a revert Git proves invalidates the verified entries tied only to reverted commits in the same write and only flags a locked one', async t => {
  const f = fixture(t), { memory, lead, git } = f, { db } = memory, sync = () => syncNewCommits(db, f.cwd, { writer: memory.writer });
  const ttl = startRole(f, { title: 'Cache TTL', allow: ['src/api/**'] }), keys = startRole(f, { title: 'Cache keys', allow: ['src/api/**'] });
  const first = commitFile(f, 'src/api/ttl.js', 'module.exports = 60;\n', 'Add the TTL');
  const second = commitFile(f, 'src/api/keys.js', 'module.exports = [];\n', 'Add the keys');
  const third = commitFile(f, 'src/api/tenant.js', 'module.exports = "t";\n', 'Key by tenant');
  await sync();
  memory.writer.linkCommit({ commit_sha: first, task_ids: [ttl.taskId] });
  for (const sha of [second, third]) memory.writer.linkCommit({ commit_sha: sha, task_ids: [keys.taskId] });
  const tied = (await ttl.tools.propose_memory(pitfall('TTL is in seconds', { anchors: [{ type: 'commit', ref: first }] }))).entry_id;
  const kept = (await ttl.tools.propose_memory({ kind: 'constraint', title: 'TTL stays under a day', rule: 'Never above 86400', paths: ['src/api/**'] })).entry_id;
  const partial = (await keys.tools.propose_memory(pitfall('Keys need the tenant'))).entry_id;
  const free = (await lead.tools.propose_memory({ kind: 'decision', title: 'SQLite holds the cache', statement: 'One local file', reason: 'No server' })).entry_id;
  handBack(memory, ttl);
  handBack(memory, keys);
  for (const [index, id] of [tied, kept, partial, free].entries()) memory.writer.confirmEntry(owner('c' + index), { entry_id: id });
  memory.writer.lockEntry(owner('keep', 'lock'), { entry_id: kept });
  assert.deepEqual([kept, partial, free].map(id => anchors(db, id).map(anchor => anchor[1])), [[first], [second, third], []]);
  const flags = () => Object.fromEntries(ownerList(memory).map(entry => [entry.id, entry.flags]));
  const states = () => [tied, kept, partial, free].map(id => stateOf(db, id));

  // A commit that only says it reverts another, and a link the program could not prove, change nothing.
  commitFile(f, 'src/api/other.js', 'module.exports = 1;\n', 'Revert "Add the keys"', `This reverts commit ${second}.`);
  await sync();
  memory.writer.linkCommit({ commit_sha: third, change_ids: ['commit:' + first], link_kind: 'reverts', confidence: 'inferred', evidence: 'the lead says so' });
  await lead.tools.record_commit({ sha: third, task_ids: [keys.taskId], link_kind: 'reverts', change_ids: ['commit:' + first] }).catch(() => null);
  assert.equal(db.prepare("SELECT count(*) AS n FROM change_links WHERE link_kind='reverts' AND confidence='proven'").get().n, 0);
  assert.deepEqual(states(), ['verified/team', 'locked/team', 'verified/team', 'verified/team']);

  const evidence = dump(db, EVIDENCE);
  git('revert', '--no-edit', first);
  const revert = git('rev-parse', 'HEAD');
  assert.equal((await sync()).added, 1);
  assert.deepEqual(db.prepare("SELECT commit_change_id AS id,target_change_id AS target,confidence FROM change_links WHERE link_kind='reverts' AND confidence='proven'")
    .all().map(Object.values), [['commit:' + revert, 'commit:' + first, 'proven']]);
  assert.deepEqual(states(), ['invalidated/team', 'locked/team', 'verified/team', 'verified/team']);
  assert.deepEqual(events(db, tied).at(-1), 'verified>invalidated:reverted');
  const event = db.prepare("SELECT actor_kind,evidence_ref FROM team_entry_events WHERE entry_id=? AND evidence_kind='reverted'").get(tied);
  assert.deepEqual({ ...event }, { actor_kind: 'system', evidence_ref: revert });
  // The locked entry is the owner's to judge: it is flagged for the owner and every brief says its commits are gone.
  assert.deepEqual(flags(), { [tied]: [], [kept]: ['anchor_reverted'], [partial]: [], [free]: [] });
  assert.deepEqual(events(db, kept).at(-1), 'verified>locked:owner_lock');
  const reader = startRole(f, { title: 'Read the cache', allow: ['src/api/**'] });
  const lines = teamSection(briefOf(memory, reader, { allow: ['src/api/**'] }));
  assert.match(lines[0], /^- LOCKED 已锁定 \[constraint .* {2}\(locked by owner_lock, its commits were reverted; /);
  // The invalidated entry left every projection a model reads; the owner still lists it.
  assert.equal(lines.some(line => line.includes('TTL is in seconds')), false);
  assert.equal(await reader.tools.memory_get({ entity_type: 'entry', entity_id: tied }), null);
  assert.equal(await lead.tools.memory_get({ entity_type: 'entry', entity_id: tied }), null);
  assert.equal(memory.reader.teamEntries({ lead: true }).entries.some(entry => entry.id === tied), false);
  assert.equal(ownerList(memory).find(entry => entry.id === tied).state, 'invalidated');
  // Only the commits Git sync read and the link it proved were added to the evidence.
  const after = dump(db, EVIDENCE);
  for (const table of EVIDENCE.filter(name => !['changes', 'change_files', 'change_links', 'tasks', 'runs', 'task_events'].includes(name))) {
    assert.deepEqual(after[table], evidence[table], table);
  }

  // An entry tied to two commits stands while one of them does; when the last is reverted it goes too.
  git('revert', '--no-edit', second);
  await sync();
  assert.deepEqual([stateOf(db, partial), flags()[partial]], ['verified/team', []]);
  git('revert', '--no-edit', third);
  await sync();
  assert.deepEqual(states(), ['invalidated/team', 'locked/team', 'invalidated/team', 'verified/team']);
  // Reverting the revert restores the commit: the locked entry loses its flag, and what was invalidated stays so.
  git('revert', '--no-edit', revert);
  await sync();
  assert.deepEqual([flags()[kept], stateOf(db, tied)], [[], 'invalidated/team']);
});

test('a handback under an outdated contract is refused once with the new terms and accepted the next time', async t => {
  const f = fixture(t), { memory, env } = f, { db } = memory;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-contract-gate-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await confirmed(f, contract('api-shape', ['Returns undefined on a miss']), 'v1');
  const role = startRole(f, { title: 'Use the cache', brief: 'Read src/api/cache.js from the panel', allow: ['src/ui/**'] });
  // The brief lists the contract with its version, says it is checked at handback, and the program records what it delivered.
  const lines = teamSection(briefOf(memory, role, { allow: ['src/ui/**'] }, 'Read src/api/cache.js from the panel', fact => memory.writer.run_fact(fact)));
  assert.match(lines[0], /^- CHECK FIRST 先核对 \[contract api-shape v1\] Cache API — get\(key\): Returns undefined on a miss/);
  assert.match(lines.at(-1), / A contract version is checked at handback: an outdated one is refused once\.$/);
  const delivered = () => db.prepare("SELECT fact_json FROM run_facts WHERE run_id=? AND type='contracts-delivered' ORDER BY rowid").all(role.runId)
    .map(row => JSON.parse(row.fact_json)).map(fact => [fact.source, fact.contracts]);
  assert.deepEqual(delivered(), [['brief', [{ key: 'api-shape', version: 1 }]]]);
  assert.deepEqual(memory.reader.listRunFacts({ runId: role.runId }).items ?? [], [], 'the gate\'s bookkeeping is no fact a model reads');

  const { folder } = await createRoleArtifacts(root);
  const { tools } = createRoleResultTools({ folder, runId: role.runId, checkHandback: () => checkRoleHandback(role.binding, env) });
  const finish = () => tools.finish_role({ answer: 'Done', deadEnds: [], risks: [] });
  const refusal = async () => { const error = await finish().then(() => null, failure => failure); return error?.message ?? null; };
  const second = await confirmed(f, contract('api-shape', ['Returns null on a miss', 'Never throws']), 'v2');
  // The owner's list names the run that still holds the old version.
  assert.deepEqual(ownerList(memory).find(entry => entry.id === second).outdated_runs, [{ run_id: role.runId, seat: 'developer', version: 1 }]);
  assert.deepEqual(ownerList(memory).find(entry => entry.id === second).flags, ['contract_outdated']);
  assert.equal(await refusal(), 'Handback refused once: team contracts changed while you worked. Re-check your work against the terms below, fix what no longer '
    + 'holds, then call finish_role again.\n- contract api-shape: v1 -> v2 (verified) Cache API | get(key): Returns null on a miss; Never throws | provided by src/api/**');
  assert.equal(await readRoleResultFile(folder, role.runId), null, 'the refused handback saved nothing');
  assert.deepEqual(delivered().at(-1), ['refresh', [{ key: 'api-shape', version: 2 }]]);
  assert.deepEqual(ownerList(memory).find(entry => entry.id === second).flags, []);
  assert.deepEqual(await finish(), { saved: true, calls: 1 });

  // A version that changes again after the refresh is refused again; a withdrawn contract is named as such.
  const third = await confirmed(f, contract('api-shape', ['Throws on a miss']), 'v3');
  assert.match(await refusal(), /\n- contract api-shape: v2 -> v3 \(verified\) Cache API \| get\(key\): Throws on a miss \| provided by src\/api\/\*\*$/);
  memory.writer.invalidateEntry(owner('gone', 'invalidate'), { entry_id: third, reason: 'The API was removed' });
  assert.match(await refusal(), /\n- contract api-shape: v3 -> withdrawn\. No verified version remains: do not rely on it\.$/);
  assert.deepEqual(await finish(), { saved: true, calls: 2 });

  // A contract on a file the run changed that its brief never carried is shown before the handback is accepted; one on
  // files changed outside the run's scope, by someone else in the shared folder, is not its concern.
  await confirmed(f, contract('panel-props', ['Takes a cache prop'], 'src/ui/**'), 'ui');
  await confirmed(f, contract('docs-layout', ['One page per module'], 'docs/**'), 'docs');
  assert.deepEqual(await finish(), { saved: true, calls: 3 }, 'the run changed no file');
  for (const file of ['src/ui/panel.js', 'docs/cache.md']) {
    fs.mkdirSync(path.dirname(path.join(f.cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(f.cwd, file), 'changed\n');
  }
  const shown = await refusal();
  assert.match(shown, /\n- contract panel-props: not shown to you -> v1 \(verified\) Cache API \| get\(key\): Takes a cache prop \| provided by src\/ui\/\*\*$/);
  assert.doesNotMatch(shown, /docs-layout/);
  assert.deepEqual(await finish(), { saved: true, calls: 4 });
  // A role whose project record is another file is not judged against this one.
  assert.equal(checkRoleHandback({ ...role.binding, dbPath: path.join(root, 'other.db') }, env), null);
});

test('a task that changed files under a constraint with a check is not verified until the program saw that command pass on the handed-back code', async t => {
  const f = fixture(t), { memory } = f, { db } = memory, command = 'node scripts/no-sync.mjs';
  const change = { files: ['src/api/cache.js'] }, refused = new RegExp('^No observed passing run on the handed-back code of: "node scripts/no-sync\\.mjs" \\(constraint api-no-sync-io v1\\)\\. '
    + 'Agentrix takes no report for this and sees only the commands of Claude and Codex roles\\. Such a role runs each command on this code: the author '
    + 'after its last edit, handing back again, or another role the lead starts for it\\. Otherwise the owner accepts the task\\.$');
  // A task handed back before the rule existed is held to it all the same, whatever evidence then offers to verify it.
  const early = startRole(f, { title: 'Tune the cache', allow: ['src/api/**'] });
  handBack(memory, early, 'exit', { change, code_state: STATE });
  await confirmed(f, { kind: 'constraint', key: 'api-no-sync-io', title: 'No sync IO in the API', rule: 'No fs.*Sync under src/api', check: { command },
    paths: ['src/api/**'] }, 'checked');
  const reviewer = startRole(f, { title: 'Review the cache', role: '审查', readOnly: true, seat: 'reviewer', agent: 'codex', model: 'gpt-5.2', dependsOn: [early.taskId] });
  handBack(memory, reviewer);
  assert.throws(() => verify(memory, early.taskId, 'review_pass', reviewer.runId), error => error.code === 'memory.unverified_task' && refused.test(error.message));
  assert.equal(taskStatus(db, early.taskId), 'handed_back');
  await confirmed(f, { kind: 'constraint', key: 'docs-style', title: 'Docs use sentence case', rule: 'Sentence case headings', paths: ['docs/**'] }, 'unchecked');
  const role = startRole(f, { title: 'Fix the cache', allow: ['src/api/**'] });
  // The brief names how each rule is held.
  const lines = teamSection(briefOf(memory, role, { allow: ['src/api/**'] }));
  assert.match(lines[0], /^- CHECK FIRST 先核对 \[constraint api-no-sync-io v1\] No sync IO in the API — No fs\.\*Sync under src\/api \| check: node scripts\/no-sync\.mjs {2}\(/);
  assert.match(lines.at(-1), / Agentrix must see a "check:" command pass after your last edit; it sees only Claude and Codex roles\.$/);
  // The helper watches for that command, however its words are spaced, and for no other.
  assert.deepEqual(['node  scripts/no-sync.mjs', command + ' || true', 'node scripts/other.mjs'].map(line => memory.reader.isConstraintCheck(line)), [true, false, false]);
  const last = () => db.prepare('SELECT to_status,evidence_kind,note FROM task_events WHERE task_id=? ORDER BY seq DESC LIMIT 1').get(role.taskId);
  const attempts = [
    // The role's own word that it ran the command, a pass before its last edit, and a command line that is not the check.
    { checks: [{ command, status: 'pass' }], observed_checks: [] }, { observed_checks: [seen(command, 'pass', EARLIER)] },
    { observed_checks: [seen(command + ' || true')] }, { observed_checks: [seen(command, 'fail')] }, { observed_checks: [seen(command)], code_state: null },
  ];
  let run = role;
  for (const [index, attempt] of attempts.entries()) {
    if (index) run = startRole(f, { taskId: role.taskId, title: 'Fix the cache', allow: ['src/api/**'] });
    const check = handBack(memory, run, 'exit', { change, code_state: STATE, ...attempt });
    assert.deepEqual([taskStatus(db, role.taskId), last().evidence_kind], ['changes_requested', 'check_fail'], 'attempt ' + index);
    assert.match(last().note, refused);
    assert.throws(() => verify(memory, role.taskId, 'check_pass', check), { code: 'memory.unverified_task' }, 'attempt ' + index);
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM checks WHERE source='tool_observation' AND command=?").get(command).n, 3);

  run = startRole(f, { taskId: role.taskId, title: 'Fix the cache', allow: ['src/api/**'] });
  const passing = handBack(memory, run, 'exit', { change, code_state: STATE, observed_checks: [seen(command, 'fail', EARLIER), seen('node  scripts/no-sync.mjs ')] });
  assert.equal(taskStatus(db, role.taskId), 'handed_back');
  verify(memory, role.taskId, 'check_pass', passing);
  assert.equal(taskStatus(db, role.taskId), 'verified');
  // A constraint without a command is held by a review or the owner: the program gates nothing on it.
  const writer = startRole(f, { title: 'Write the docs', allow: ['docs/**'] });
  const written = handBack(memory, writer, 'exit', { change: { files: ['docs/cache.md'] }, code_state: STATE });
  assert.equal(taskStatus(db, writer.taskId), 'handed_back');
  verify(memory, writer.taskId, 'check_pass', written);
  assert.equal(taskStatus(db, writer.taskId), 'verified');
});

test('the helper records as observed only a finished check whose exit status is its own, with the code state read then, and never runs one', () => {
  let state = STATE;
  const observer = createCheckObserver({ fingerprint: () => state, watched: command => command.replace(/\s+/g, ' ') === 'node scripts/no-sync.mjs' });
  const item = (itemId, command, { status = 'completed', exitCode = 0, phrase = '运行测试', input, ...event } = {}) => observer.accept({ type: 'item.upsert', itemId,
    payload: { kind: 'command', status, content: { command, phrase, exitCode, input } }, ...event });
  item('a', 'node --test tests/a.test.cjs', { status: 'running', exitCode: null });
  item('a', 'node --test tests/a.test.cjs');
  item('a', 'node --test tests/a.test.cjs');
  item('b', 'npx tsc --noEmit', { status: 'failed', exitCode: 2, phrase: '检查类型' });
  item('b2', 'npm run build', { exitCode: 1, phrase: '构建项目' });
  // A command a live constraint names is watched whatever it is called; any other command is not a check.
  item('c', 'node  scripts/no-sync.mjs', { phrase: '运行命令' });
  item('d', 'node scripts/other.mjs', { phrase: '运行命令' });
  item('e', 'cd app && npm test');
  // No stated exit status, no observation, whatever the item status says; and an exit 0 of a command that did not complete is no pass.
  for (const [index, status] of ['completed', 'failed'].entries()) item('u' + index, 'npm test', { status, exitCode: null });
  for (const [index, exitCode] of ['0', 0.5, NaN].entries()) item('v' + index, 'npm test', { exitCode });
  item('w', 'npm test', { status: 'failed' });
  for (const [index, masked] of ['npm test || true', 'npm test | tail -n 3', 'npm test; echo done', 'npm test & wait', 'echo $(npm test)', 'echo `npm test`',
    'npm test\nexit 0'].entries()) item('m' + index, masked);
  item('g', 'npm test', { status: 'interrupted' });
  item('h', 'npm test', { replay: true });
  observer.accept({ type: 'item.upsert', itemId: 'i', payload: { kind: 'tool', status: 'completed', content: { command: 'npm test', phrase: '运行测试' } } });
  state = null;
  item('j', 'npm run lint', { phrase: '检查代码格式' });
  assert.deepEqual(observer.checks().map(check => [check.command, check.status, check.exit_code, check.code_fingerprint]), [
    ['node --test tests/a.test.cjs', 'pass', 0, STATE], ['npx tsc --noEmit', 'fail', 2, STATE], ['npm run build', 'fail', 1, STATE],
    ['node  scripts/no-sync.mjs', 'pass', 0, STATE], ['cd app && npm test', 'pass', 0, STATE]]);
  assert.ok(observer.checks().every(check => Number.isSafeInteger(check.finished_at)));
  const many = createCheckObserver({ fingerprint: () => STATE });
  for (let index = 0; index < 70; index++) many.accept({ type: 'item.upsert', itemId: 'n' + index,
    payload: { kind: 'command', status: 'completed', content: { command: 'npm test -- ' + index, phrase: '运行测试', exitCode: 0 } } });
  assert.deepEqual([many.checks().length, many.checks()[0].command], [64, 'npm test -- 6']);
});

test('an observation rests on the exit status the adapter states: a declined Codex command, every agy command and a Claude command denied, timed out or sent to the background leave none', () => {
  const observer = createCheckObserver({ fingerprint: () => STATE }), seenNow = () => observer.checks().map(check => [check.command, check.status, check.exit_code]);
  // Codex: the app-server item carries the exit status of a command it ran, and none for one the role was refused.
  const codex = (itemId, command, status, exitCode) => observer.accept({ type: 'item.upsert', itemId,
    payload: itemPayload({ ...codexItem(itemId, command, exitCode), status }, true) });
  codex('c1', 'npm test -- declined', 'declined');
  codex('c2', 'npm test -- interrupted', 'interrupted');
  codex('c3', 'npm test -- red', 'failed', 1);
  codex('c4', 'npm test -- green', 'completed', 0);
  assert.deepEqual(seenNow(), [['npm test -- red', 'fail', 1], ['npm test -- green', 'pass', 0]]);
  // agy: a tool call says completed or failed and no exit status, so neither is an observation.
  const turn = turnItems(agyEvents({ agent: 'agy', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => observer.accept(event), () => 1), 'turn');
  for (const [toolCallId, status] of [['a1', 'completed'], ['a2', 'failed']]) {
    const call = { toolCallId, name: 'run_command', rawInput: { CommandLine: 'npm test -- agy ' + status, Cwd: '/w/proj' } };
    turn.update({ sessionUpdate: 'tool_call', ...call, status: 'pending' });
    turn.update({ sessionUpdate: 'tool_call_update', ...call, status, rawOutput: 'ℹ pass 3\nℹ fail 0' });
  }
  assert.equal(observer.checks().length, 2);
  // Claude: the Bash result states exit 0 or "Exit code N"; a denial, a timeout and a command in the background state none.
  const claude = createNormalizer((type, payload, extra) => observer.accept({ type, payload, ...extra }));
  const bash = (id, input, result, record = {}) => {
    claude({ type: 'assistant', uuid: 'use-' + id, message: { id: 'use-' + id, content: [{ type: 'tool_use', id, name: 'Bash', input }] } });
    claude({ type: 'user', uuid: 'end-' + id, ...record, message: { content: [{ type: 'tool_result', tool_use_id: id, ...result }] } });
  };
  bash('b1', { command: 'npm test -- denied' }, { is_error: true, content: 'Permission to use Bash has been denied.' });
  bash('b2', { command: 'npm test -- slow' }, { is_error: true, content: 'Command timed out after 2m 0s\nℹ pass 1' });
  bash('b3', { command: 'npm test -- asked', run_in_background: true }, { content: 'Command running in background with ID: bash_1' });
  bash('b4', { command: 'npm test -- moved' }, { content: 'ℹ pass 1' }, { tool_use_result: { stdout: 'ℹ pass 1', stderr: '', interrupted: false, backgroundTaskId: 'bash_2' } });
  bash('b5', { command: 'npm test -- stopped' }, { is_error: true, content: 'Exit code 130' }, { tool_use_result: { interrupted: true } });
  assert.equal(observer.checks().length, 2);
  bash('b6', { command: 'npm test -- claude red' }, { is_error: true, content: 'Exit code 1\nℹ fail 1' });
  bash('b7', { command: 'npm test -- claude green' }, { content: 'ℹ pass 3\nℹ fail 0' }, { tool_use_result: { stdout: 'ℹ pass 3', stderr: '', interrupted: false } });
  assert.deepEqual(seenNow().slice(2), [['npm test -- claude red', 'fail', 1], ['npm test -- claude green', 'pass', 0]]);
});

test('a Codex check is judged by the line the role ran inside the shell: a masked exit status or an unknown line leaves no observation', () => {
  const observer = createCheckObserver({ fingerprint: () => STATE }), green = 'node --test test/pass.test.js';
  const both = [{ type: 'unknown', command: green }, { type: 'unknown', command: 'node --test test/red.test.js' }];
  for (const [index, [line, exitCode, actions]] of [[green, 0], ['node --test test/red.test.js', 1], ['node --test test/red.test.js; exit 0', 0],
    [green + ' | Select-Object -Last 3', 0], [green, 0, []], [green + ' && node --test test/red.test.js', 0, both]].entries()) {
    const item = codexItem('c' + index, line, exitCode, actions);
    observer.accept({ type: 'item.upsert', itemId: item.id, payload: itemPayload(item, true) });
  }
  assert.deepEqual(observer.checks().map(check => [check.command, check.status, check.exit_code]),
    [[green, 'pass', 0], ['node --test test/red.test.js', 'fail', 1]]);
  // The kept command is the one a draft cites or a constraint names.
  assert.equal(commandKey(observer.checks()[0].command), commandKey('node  --test test/pass.test.js'));
  // The pane still shows the command as Codex ran it, shell included.
  assert.equal(itemPayload(codexItem('s', green, 0), true).content.command, codexItem('s', green, 0).command);
});

test('in a shared checkout a run that changed a file under a checked constraint goes back until the program saw that check pass', async t => {
  const f = fixture(t), { memory } = f, { db } = memory, command = 'node --test test/switch.test.js';
  await confirmed(f, { kind: 'constraint', key: 'switch-tested', title: 'The switch keeps its test green', rule: 'Run the switch test after a change',
    check: { command }, paths: ['src/switch.js'] }, 'switch');
  // What dispatch hands the record when the checkout is shared: no change row, only the files that changed during the run.
  const end = (role, observed = []) => memory.writer.finalizeRun(memoryFinalInput(role.runId, role.taskId, { reason: 'exit', exitCode: 0,
    result: { source: 'finish-role', answer: 'Done', deadEnds: [], risks: [] }, codeState: STATE, observed, changed: ['src/switch.js'], measured: {} }));
  const note = taskId => db.prepare('SELECT note FROM task_events WHERE task_id=? ORDER BY seq DESC LIMIT 1').get(taskId).note;
  const role = startRole(f, { title: 'Flip the switch', allow: ['src/**'] });
  end(role);
  const files = db.prepare('SELECT count(*) AS n FROM change_files f JOIN changes c ON c.id=f.change_id WHERE c.run_id=?').get(role.runId).n;
  assert.deepEqual([taskStatus(db, role.taskId), files], ['changes_requested', 0]);
  assert.match(note(role.taskId), /^No observed passing run on the handed-back code of: "node --test test\/switch\.test\.js" \(constraint switch-tested v1\)/);
  const again = startRole(f, { taskId: role.taskId, title: 'Flip the switch', allow: ['src/**'] });
  end(again, [seen(command)]);
  assert.equal(taskStatus(db, role.taskId), 'handed_back');
  // A read-only run and a run whose changes lie outside its own globs changed nothing of theirs: the gate does not hold them.
  for (const scope of [{ readOnly: true, role: '审查', seat: 'reviewer' }, { allow: ['docs/**'] }]) {
    const other = startRole(f, { title: 'Look at the switch', ...scope });
    end(other);
    assert.equal(taskStatus(db, other.taskId), 'handed_back', JSON.stringify(scope));
  }
});

// The two tables as the release before this one created them: no origin on an anchor, no note and fewer kinds on an event.
const EARLIER_TABLES = `
DROP TRIGGER gate_team_entries_state;
DROP TABLE team_entry_anchors;
DROP TABLE team_entry_events;
CREATE TABLE team_entry_anchors (
  entry_id TEXT NOT NULL REFERENCES team_entries(id), seq INTEGER NOT NULL,
  anchor_type TEXT NOT NULL CHECK (anchor_type IN ('commit','check','file','run')), ref TEXT NOT NULL, detail TEXT,
  proven INTEGER NOT NULL DEFAULT 0 CHECK (proven IN (0, 1)), PRIMARY KEY (entry_id, seq)
);
CREATE TABLE team_entry_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, entry_id TEXT NOT NULL REFERENCES team_entries(id), from_state TEXT, to_state TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('owner','orchestrator','role','system','ci')),
  evidence_kind TEXT NOT NULL CHECK (evidence_kind IN ('proposed','check_pass','review_pass','owner_confirm','superseded',
    'owner_lock','owner_unlock','reverted','contract_changed')),
  evidence_ref TEXT, occurred_at INTEGER NOT NULL
);
CREATE TRIGGER gate_team_entries_state BEFORE UPDATE OF state, layer ON team_entries
  WHEN NOT EXISTS (SELECT 1 FROM team_entry_events e WHERE e.entry_id = old.id AND e.from_state IS old.state AND e.to_state = new.state
      AND e.seq = (SELECT max(seq) FROM team_entry_events WHERE entry_id = old.id))
  BEGIN SELECT raise(ABORT, 'a team memory state changes only with its evidence event'); END;
`;

test('a database of the earlier shape is upgraded in place with every row kept, and both backup generations round-trip locks, reasons and program anchors', async t => {
  const base = fs.realpathSync.native(os.tmpdir()), directory = fs.mkdtempSync(path.join(base, 'agx-team-upgrade-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  initMemoryTestGit(directory);
  const filename = path.join(directory, 'memory.db'), backupDir = path.join(directory, 'backups'), lead = { kind: 'orchestrator', agent: 'claude', model: 'opus' };
  const sha = 'c'.repeat(40);
  let saved, evidence, ids;
  const old = openMemoryDb(filename);
  try {
    const writer = createMemoryWriter(old);
    const run = writer.createRun({ title: 'Fix the cache', description: 'Cache work', seat: 'developer', agent: 'claude' });
    const draft = writer.proposeEntry({ kind: 'role', run_id: run.run_id, task_id: run.task_id }, pitfall('Cache serves stale rows', { key: 'cache-stale',
      anchors: [{ type: 'run', ref: run.run_id }, { type: 'check', ref: 'none', detail: 'claimed' }] }));
    writer.confirmEntry(owner('old'), { entry_id: draft.entry_id });
    const rows = dump(old, TEAM);
    old.exec(EARLIER_TABLES);
    const insert = (table, row) => old.prepare(`INSERT INTO ${table}(${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
    for (const { origin: _origin, ...row } of rows.team_entry_anchors) insert('team_entry_anchors', row);
    for (const { note: _note, ...row } of rows.team_entry_events) insert('team_entry_events', row);
    saved = rows;
    evidence = dump(old, EVIDENCE);
    ids = { first: draft.entry_id, task: run.task_id, run: run.run_id };
  } finally { old.close(); }

  const db = openMemoryDb(filename);
  try {
    assert.deepEqual(dump(db, TEAM), saved);
    assert.deepEqual(dump(db, EVIDENCE), evidence);
    const writer = createMemoryWriter(db);
    // The upgraded tables hold the new rules: the lock, the owner's replacement and reason, a revert and the program's anchors.
    assert.throws(() => db.exec("UPDATE team_entries SET state='locked'"), /only with its evidence event/);
    writer.lockEntry(owner('lock', 'lock'), { entry_id: ids.first });
    const next = writer.proposeEntry(lead, { ...pitfall('Cache serves stale rows and counts'), key: 'cache-stale', task_id: ids.task });
    writer.linkCommit({ commit_sha: sha, task_ids: [ids.task] });
    writer.confirmEntry(owner('replace'), { entry_id: next.entry_id, replace_locked: true });
    writer.unlockEntry(owner('unlock', 'unlock'), { entry_id: next.entry_id });
    const gone = writer.proposeEntry(lead, { kind: 'decision', title: 'Cache in memory only', statement: 'No file', reason: 'Speed' });
    writer.invalidateEntry(owner('drop', 'invalidate'), { entry_id: gone.entry_id, reason: 'The owner chose SQLite' });
    await exportBackupJsonl(db);
    writer.linkCommit({ commit_sha: 'd'.repeat(40), change_ids: ['commit:' + sha], link_kind: 'reverts', confidence: 'proven', evidence: 'git diff-tree' });
    await exportBackupJsonl(db);
    saved = dump(db, TEAM);
    assert.deepEqual(saved.team_entries.map(row => row.state), ['superseded', 'invalidated', 'invalidated']);
    assert.deepEqual(saved.team_entry_anchors.map(row => [row.origin, row.ref === sha]), [['proposal', false], ['proposal', false], ['program', true], ['program', true]]);
    assert.deepEqual(saved.team_entry_events.map(row => row.evidence_kind), ['proposed', 'owner_confirm', 'owner_lock', 'proposed', 'owner_confirm', 'owner_replace',
      'owner_lock', 'owner_unlock', 'proposed', 'owner_invalidate', 'reverted']);
    assert.deepEqual(saved.team_entry_events.map(row => row.note).filter(Boolean), ['replaced by ' + next.entry_id, 'The owner chose SQLite']);
  } finally { db.close(); }

  // The earlier generation ends before the revert; the later one carries every column and kind.
  const rowsOf = table => fs.readFileSync(path.join(backupDir, 'memory-backup.1.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
    .filter(record => record.table === table).map(record => record.row);
  assert.deepEqual(rowsOf('team_entry_events'), saved.team_entry_events.slice(0, -1));
  assert.deepEqual(rowsOf('team_entry_anchors'), saved.team_entry_anchors);
  fs.writeFileSync(filename, 'damaged database');
  assert.equal((await rebuildFromBackup(filename, backupDir)).invalidBackups, 0);
  const rebuilt = openMemoryDb(filename);
  try {
    assert.deepEqual(dump(rebuilt, TEAM), saved);
    assert.throws(() => rebuilt.exec("UPDATE team_entries SET state='locked' WHERE state='superseded'"), /only with its evidence event/);
  } finally { rebuilt.close(); }
});
