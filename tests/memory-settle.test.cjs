// Settling team memory: the lead's verdicts, the owner's restore, the place that makes an entry a fact, and what a brief shows of it.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
require('./fixtures/team-isolation.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { TEAM, anchors, dump, events, fixture, handBack, owner, pitfall, startRole, stateOf } = require('./helpers/team-memory.cjs');
const { exportBackupJsonl, rebuildFromBackup } = require('../electron/features/memory/backup.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');

const LEAD = { kind: 'orchestrator', agent: 'claude', model: 'opus' }, BY = { terminal_id: 'pane-1', session_id: 'session-1' };
const DAY = 24 * 60 * 60 * 1000, LINE = 'module.exports = new Map();', PLACE = { file: 'src/api/cache.js', line_text: LINE };
const settle = (writer, ...items) => writer.settleEntries({ by: BY, items });
const propose = (writer, title, extra) => writer.proposeEntry(LEAD, pitfall(title, extra)).entry_id;
const placeOf = (memory, id) => memory.reader.teamEntries({ lead: true, all: true }, { limit: 500 }).entries.find(entry => entry.id === id).place;

function database(t) {
  const base = fs.realpathSync.native(os.tmpdir()), directory = fs.mkdtempSync(path.join(base, 'agx-memory-settle-'));
  const opened = [];
  t.after(() => {
    for (const db of opened) if (db.isOpen) db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  initMemoryTestGit(directory);
  return { opened, filename: path.join(directory, 'memory.db'), backupDir: path.join(directory, 'backups') };
}

test('the lead keeps, drops and joins entries item by item, a refused one stops no other, and the same call again changes nothing', t => {
  const { memory } = fixture(t), { db, writer } = memory;
  const [kept, dropped, double, locked, bare] = ['Kept', 'Dropped', 'Double', 'Locked', 'Bare'].map(title => propose(writer, title));
  writer.confirmEntry(owner('l'), { entry_id: locked });
  writer.lockEntry(owner('l', 'lock'), { entry_id: locked });
  const items = [{ id: double, verdict: 'same_as', into: kept }, { id: locked, verdict: 'drop', reason: 'Old' }, { id: 'missing', verdict: 'keep' },
    { id: bare, verdict: 'drop' }, { id: dropped, verdict: 'drop', reason: 'A typo' }, { id: kept, verdict: 'keep', place: PLACE }];
  const first = settle(writer, ...items);
  assert.equal(first.available, true);
  assert.deepEqual(first.settled, [{ id: dropped, state: 'invalidated' }, { id: kept, state: 'verified' }, { id: double, state: 'superseded' }]);
  assert.deepEqual(first.refused.toSorted((a, b) => a.reason.localeCompare(b.reason)),
    [{ id: locked, reason: 'entry_locked' }, { id: bare, reason: 'reason_required' }, { id: 'missing', reason: 'unknown_record' }]);
  assert.deepEqual([kept, dropped, double].map(id => events(db, id).at(-1)),
    ['draft>verified:lead_keep', 'draft>invalidated:lead_drop', 'draft>superseded:lead_same']);
  const last = id => ({ ...db.prepare('SELECT actor_kind,evidence_ref,note FROM team_entry_events WHERE entry_id=? ORDER BY seq DESC LIMIT 1').get(id) });
  assert.deepEqual(last(dropped), { actor_kind: 'orchestrator', evidence_ref: 'lead:pane-1:session-1', note: 'A typo' });
  assert.deepEqual(last(double), { actor_kind: 'orchestrator', evidence_ref: kept, note: null });
  assert.deepEqual(anchors(db, kept), [['file', PLACE.file, 1, 'program']]);
  const before = dump(db, TEAM);
  assert.deepEqual(settle(writer, ...items), first);
  assert.deepEqual(dump(db, TEAM), before);

  const reasons = (...list) => settle(writer, ...list).refused.map(item => item.reason);
  assert.deepEqual(reasons({ id: bare, verdict: 'keep', place: { ...PLACE, line_text: 'not there' } }), ['place_not_found']);
  assert.deepEqual(reasons({ id: bare, verdict: 'keep', place: { ...PLACE, file: '../out.js' } }), ['invalid_place']);
  assert.deepEqual(reasons({ id: bare, verdict: 'contradicts' }, { id: bare, verdict: 'keep' }), ['unknown_verdict', 'repeated_id']);
  assert.deepEqual([undefined, bare, dropped].map(into => reasons({ id: bare, verdict: 'same_as', into })[0]), ['into_required', 'into_itself', 'into_not_live']);
  assert.deepEqual(reasons({ id: dropped, verdict: 'keep' }, { id: double, verdict: 'drop', reason: 'x' }), ['entry_superseded', 'entry_invalidated']);
  for (const input of [null, { by: BY, items: [] }, { by: BY, items: Array(201).fill(items[0]) }, { by: { terminal_id: 'pane-1' }, items }, { by: BY, items: [null] }]) {
    assert.throws(() => writer.settleEntries(input), { code: 'memory.invalid_input' });
  }
  assert.deepEqual(dump(db, TEAM), before);
  const forge = db.prepare('INSERT INTO team_entry_events(id,entry_id,from_state,to_state,actor_kind,evidence_kind,evidence_ref,occurred_at) VALUES (?,?,?,?,?,?,?,1)');
  for (const [actor, kind] of [['role', 'lead_keep'], ['orchestrator', 'lead_drop'], ['owner', 'owner_restore']]) {
    assert.throws(() => forge.run('forged-' + kind, bare, 'draft', 'verified', actor, kind, 'x'), /CHECK constraint failed/, kind);
  }
});

test('a keep never leaves two live versions of a key, and the owner alone brings a dropped entry back unless another version is live', t => {
  const { memory } = fixture(t), { db, writer } = memory;
  const [one, two, three] = ['One', 'Two', 'Three'].map(title => propose(writer, title, { key: 'cache' }));
  settle(writer, { id: one, verdict: 'keep' });
  settle(writer, { id: two, verdict: 'keep' });
  assert.deepEqual([one, two].map(id => stateOf(db, id)), ['superseded/team', 'verified/team']);
  settle(writer, { id: two, verdict: 'drop', reason: 'Wrong' });
  assert.throws(() => writer.restoreEntry(owner('r'), { entry_id: two }), { code: 'memory.owner_confirmation_required' });
  assert.equal(writer.restoreEntry(owner('r1', 'restore'), { entry_id: two }).state, 'verified');
  assert.equal(writer.restoreEntry(owner('r1', 'restore'), { entry_id: two }).state, 'verified', 'the same proof is the same restore');
  assert.throws(() => writer.restoreEntry(owner('r2', 'restore'), { entry_id: two }), { code: 'memory.entry_not_invalidated' });
  assert.equal(events(db, two).at(-1), 'invalidated>verified:owner_restore');
  // What the owner brought back is the owner's: the lead neither drops nor joins it, and the owner still can drop it.
  const other = propose(writer, 'Other');
  settle(writer, { id: other, verdict: 'keep' });
  assert.deepEqual(settle(writer, { id: two, verdict: 'drop', reason: 'Wrong' }).refused, [{ id: two, reason: 'owner_kept' }]);
  assert.deepEqual(settle(writer, { id: two, verdict: 'same_as', into: other }).refused, [{ id: two, reason: 'owner_kept' }]);
  assert.equal(stateOf(db, two), 'verified/team');
  // A double joined to another entry comes back too; an older version of the key does not.
  settle(writer, { id: other, verdict: 'same_as', into: two });
  assert.equal(writer.restoreEntry(owner('r4', 'restore'), { entry_id: other }).state, 'verified');
  assert.throws(() => writer.restoreEntry(owner('r5', 'restore'), { entry_id: one }), { code: 'memory.entry_not_invalidated' });
  writer.invalidateEntry(owner('d', 'invalidate'), { entry_id: two, reason: 'Wrong' });
  settle(writer, { id: three, verdict: 'keep' });
  assert.throws(() => writer.restoreEntry(owner('r3', 'restore'), { entry_id: two }), { code: 'memory.another_version_live' });
  writer.lockEntry(owner('k', 'lock'), { entry_id: three });
  const four = propose(writer, 'Four', { key: 'cache' });
  assert.deepEqual(settle(writer, { id: four, verdict: 'keep' }).refused, [{ id: four, reason: 'entry_locked' }]);
});

test('verdicts the database cannot take wait in the queue in order and are settled once, a refused one leaving nothing behind', t => {
  const { filename, opened } = database(t), open = openMemoryDb(filename), writer = createMemoryWriter(open);
  const [kept, double, locked] = ['Kept', 'Double', 'Locked'].map(title => propose(writer, title));
  open.close();
  const closed = openMemoryDb(filename, { env: { AGENTRIX_REMOTE_ROLE_TOOLS: '1' } });
  const answer = settle(createMemoryWriter(closed), { id: double, verdict: 'same_as', into: kept }, { id: kept, verdict: 'keep' }, { id: locked, verdict: 'same_as', into: 'gone' },
    { id: 'x', verdict: 'drop' });
  assert.deepEqual([answer.available, answer.spooled, answer.settled, answer.refused], [false, true, [], [{ id: 'x', reason: 'reason_required' }]]);
  const db = openMemoryDb(filename);
  opened.push(db);
  assert.deepEqual(db.spoolResult, { applied: 3, failed: 0 });
  assert.deepEqual([kept, double, locked].map(id => stateOf(db, id)), ['verified/team', 'superseded/team', 'draft/team']);
  // A database another process holds takes the verdicts later too.
  const holder = new DatabaseSync(filename), busy = openMemoryDb(filename, { waitForLock: false, drain: false });
  opened.push(holder, busy);
  holder.exec('BEGIN IMMEDIATE');
  assert.equal(settle(createMemoryWriter(busy), { id: locked, verdict: 'keep' }).spooled, true);
  holder.exec('ROLLBACK');
  openMemoryDb(filename).close();
  assert.equal(stateOf(db, locked), 'verified/team');
});

test('a place is valid only while a text file inside the project holds the line, and every entry a reader returns says so', t => {
  const { memory, cwd, root } = fixture(t), { writer, reader } = memory, file = path.join(cwd, 'src', 'api', 'cache.js');
  const anchored = (ref, detail) => propose(writer, 'Placeword ' + ref + detail, { anchors: [{ type: 'file', ref, detail }] });
  const id = anchored('src/api/cache.js:1', LINE), claimed = anchored('src/api/cache.js', 'no such line');
  assert.deepEqual([placeOf(memory, id), placeOf(memory, claimed), anchors(memory.db, claimed)[0][2]], ['valid', 'none', 0]);
  const found = reader.search({ query: 'placeword', kinds: ['entry'] }, { lead: true }).items;
  assert.deepEqual(new Map(found.map(item => [item.entity_id, item.place])), new Map([[claimed, 'none'], [id, 'valid']]));
  assert.equal(reader.getEntry({ entity_type: 'entry', entity_id: id }, { lead: true }).data.place, 'valid');
  const states = [`// moved\r\n  ${LINE}\r\n`, 'changed();\n', LINE + '\n\0', LINE + '\n' + 'x'.repeat(1024 ** 2), null].map(text => {
    if (text === null) fs.rmSync(file); else fs.writeFileSync(file, text);
    return placeOf(memory, id);
  });
  assert.deepEqual(states, ['valid', 'changed', 'changed', 'changed', 'changed']);
  // A folder link that leaves the project proves nothing.
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'a.js'), LINE + '\n');
  fs.symlinkSync(outside, path.join(cwd, 'linked'), 'junction');
  assert.deepEqual(settle(writer, { id, verdict: 'keep', place: { file: 'linked/a.js', line_text: LINE } }).refused, [{ id, reason: 'place_not_found' }]);
  // The lead settles a kept entry again with where the line is now.
  settle(writer, { id, verdict: 'keep' });
  fs.writeFileSync(path.join(cwd, 'src', 'api', 'store.js'), LINE + '\n');
  assert.equal(settle(writer, { id, verdict: 'keep', place: { file: 'src/api/store.js', line_text: LINE } }).settled[0].state, 'verified');
  assert.equal(placeOf(memory, id), 'valid');
});

test('a role reads at most three entries beside rules and locked ones, a valid place first, and the lead only the count of its drafts', t => {
  const f = fixture(t), { memory } = f, { writer, reader } = memory, clock = t.mock.method(Date, 'now');
  const start = Date.now(), at = days => clock.mock.mockImplementation(() => start + days * DAY);
  at(0);
  const role = startRole(f, { title: 'Fix the cache', allow: ['src/api/**'] });
  const named = ['Proven oldest', 'Kept second', 'Kept third', 'Kept last', 'Locked one'].map(title => propose(writer, title));
  named.forEach((id, index) => { at(1 + index / 10); settle(writer, { id, verdict: 'keep', ...(!index && { place: PLACE }) }); });
  writer.lockEntry(owner('l', 'lock'), { entry_id: named[4] });
  const rules = ['Rule A', 'Rule B'].map(title => writer.proposeEntry(LEAD, { kind: 'constraint', title, rule: 'Keep it', paths: ['src/api/**'] }).entry_id);
  settle(writer, ...rules.map(id => ({ id, verdict: 'keep' })));
  propose(writer, 'Waiting');
  const lines = reader.teamBrief({ runId: role.runId }, { maxBytes: 9000 }).lines.map(line => line.replace(/\[(\w+) \S+ v1\]/, '[$1]').split(' — ')[0]);
  assert.deepEqual([lines[0], lines.slice(1, 3).sort(), lines.slice(3)], ['- LOCKED 已锁定 [pitfall] Locked one',
    ['- CHECK FIRST 先核对 [constraint] Rule A', '- CHECK FIRST 先核对 [constraint] Rule B'],
    ['- [pitfall] Proven oldest', '- CHECK FIRST 先核对 [pitfall] Kept last', '- CHECK FIRST 先核对 [pitfall] Kept third']]);
  const waiting = () => reader.teamBrief({ lead: true }, { maxBytes: 9000 }).lines.filter(line => /not settled|Waiting/.test(line));
  assert.deepEqual(waiting(), ['- 1 draft not settled yet: memory_search with kinds ["entry"], status "draft"']);
  // Past 14 days a draft reaches no model. It stays stored, in the owner's list, and can still be settled.
  at(15.6);
  assert.deepEqual([waiting(), reader.search({ query: 'Waiting', kinds: ['entry'] }, { lead: true }).items], [[], []]);
  const old = reader.teamEntries({ lead: true, all: true }).entries.find(entry => entry.title === 'Waiting');
  assert.equal(old.state, 'draft');
  assert.equal(settle(writer, { id: old.id, verdict: 'keep' }).settled[0].state, 'verified');
});

test('a dead end that is only a refused command or repeats one of another task is reported and not stored, and its place is kept', t => {
  const f = fixture(t), { memory } = f, { db } = memory;
  const end = (tried, failedBecause, extra) => ({ tried, failedBecause, constraint: 'Do it otherwise', paths: ['src/api/**'], ...extra });
  const real = end('Cache by URL', 'The API answers permission denied for a tenant', { anchors: [{ type: 'file', ref: PLACE.file, detail: LINE }] });
  const refused = [end('Remove the folder', '自动审批拒绝清理命令，提示 blocked by policy，目录仍在。'), end('Clean up', 'The command was blocked by policy.'),
    end('Write a file', 'Permission denied by the tool; nothing was run.')];
  const mixed = end('Bundle it', 'Blocked by policy. The native module does not load either.');
  const unverified = role => JSON.parse(db.prepare('SELECT unverified_json AS list FROM runs WHERE id=?').get(role.runId).list ?? '[]');
  const first = startRole(f, { title: 'First', allow: ['src/**'] }), second = startRole(f, { title: 'Second', allow: ['src/**'] });
  handBack(memory, first, 'exit', { dead_ends: [real, ...refused, mixed] });
  const stored = () => db.prepare("SELECT id,json_extract(fields_json,'$.tried') AS tried,entry_key AS key FROM team_entries ORDER BY rowid").all();
  assert.deepEqual(stored().map(row => row.tried), ['Cache by URL', 'Bundle it']);
  assert.equal(unverified(first).filter(line => line.startsWith('A dead end was not stored: only a refused command or tool')).length, 3);
  assert.equal(placeOf(memory, stored()[0].id), 'valid');
  handBack(memory, second, 'exit', { dead_ends: [{ ...real, tried: 'cache  by url', paths: ['./src/api/**'] }, { ...real, paths: ['src/ui/**'] }] });
  assert.deepEqual(unverified(second), ['A dead end was not stored: it repeats ' + stored()[0].key]);
  assert.equal(stored().length, 3);
});

// The events table of the release before settling, with the kinds and checks it had.
const PREVIOUS_EVENTS = `CREATE TABLE team_entry_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, entry_id TEXT NOT NULL REFERENCES team_entries(id), from_state TEXT, to_state TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('owner','orchestrator','role','system','ci')),
  evidence_kind TEXT NOT NULL CHECK (evidence_kind IN ('proposed','check_pass','review_pass','owner_confirm','superseded',
    'owner_lock','owner_unlock','reverted','contract_changed','owner_invalidate','owner_replace')),
  evidence_ref TEXT, occurred_at INTEGER NOT NULL, note TEXT)`;

test('a database of the previous release is upgraded once with every row unchanged, also after a build cut short or a lock, and both backups carry the new kinds', async t => {
  const { filename, backupDir } = database(t), old = openMemoryDb(filename), writer = createMemoryWriter(old);
  const id = propose(writer, 'Kept', { anchors: [{ type: 'check', ref: 'none', detail: 'claimed' }] }), gone = propose(writer, 'Gone');
  writer.confirmEntry(owner('o'), { entry_id: id });
  writer.invalidateEntry(owner('o', 'invalidate'), { entry_id: gone, reason: 'The owner said so' });
  const rows = dump(old, TEAM), guards = old.prepare("SELECT sql,name,type FROM sqlite_schema WHERE sql LIKE '%team_entry_events%' AND type<>'table'").all();
  for (const guard of guards) old.exec(`DROP ${guard.type} ${guard.name}`);
  old.exec('DROP TABLE team_entry_events;' + PREVIOUS_EVENTS);
  for (const row of rows.team_entry_events) old.prepare(`INSERT INTO team_entry_events(${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
  for (const guard of guards) old.exec(guard.sql);
  old.close();
  const shape = () => { using db = new DatabaseSync(filename); return db.prepare("SELECT sql FROM sqlite_schema WHERE name='team_entry_events'").get().sql; };
  const { exec } = DatabaseSync.prototype;
  const cut = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (!sql.includes('team_entry_events_next')) return exec.call(this, sql);
    exec.call(this, sql.slice(0, sql.indexOf('ALTER TABLE team_entry_events_next')));
    throw Object.assign(new Error('disk full'), { errcode: 13 });
  });
  assert.equal(openMemoryDb(filename).available, false);
  cut.mock.restore();
  assert.equal(shape(), PREVIOUS_EVENTS);
  const holder = new DatabaseSync(filename);
  holder.exec('BEGIN IMMEDIATE');
  assert.equal(openMemoryDb(filename, { waitForLock: false }).available, false);
  holder.exec('ROLLBACK');
  holder.close();
  let db = openMemoryDb(filename);
  assert.deepEqual(dump(db, TEAM), rows);
  // An older app looks for this kind to tell whether the table is current: it finds it and rebuilds nothing.
  assert.match(shape(), /'owner_replace'/);
  const next = createMemoryWriter(db);
  next.invalidateEntry(owner('i', 'invalidate'), { entry_id: id, reason: 'Wrong' });
  next.restoreEntry(owner('r', 'restore'), { entry_id: id });
  await exportBackupJsonl(db);
  settle(next, { id: gone, verdict: 'drop', reason: 'Already gone' }, { id: propose(next, 'Third'), verdict: 'same_as', into: id });
  await exportBackupJsonl(db);
  const saved = dump(db, TEAM);
  db.close();
  for (const [name, dropCurrent] of [['current', false], ['previous', true]]) {
    if (dropCurrent) fs.rmSync(path.join(backupDir, 'memory-backup.jsonl'));
    fs.writeFileSync(filename, 'damaged database');
    assert.equal((await rebuildFromBackup(filename, backupDir)).invalidBackups, 0, name);
    db = openMemoryDb(filename);
    assert.deepEqual(dump(db, TEAM), saved, name);
    db.close();
  }
});
