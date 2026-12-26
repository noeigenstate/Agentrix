const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const storage = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createMemoryOperations } = require('../electron/features/memory/ipc.cjs');
const { ROOM_INDEX_SQL, hasRoomIndex, roomRecord, roomRunRecord, roomTargetRecord, readRoomRecords } = require('../electron/features/memory/room-records.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');

const RUNS = 120, pad = 'x'.repeat(6000);
const lead = { kind: 'agent', role: 'lead', runId: null }, uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const entry = (id, segmentId, at, speaker, blocks, more) => ({ id, roomId: 'pane', segmentId, turnId: null, at, speaker, blocks, ...more });

// The database closes before its folder goes.
function tempDir(t, close) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix-room-cost-'));
  t.after(async () => { await close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

function fillRoom(db) {
  db.exec('PRAGMA synchronous = OFF');
  const writer = createMemoryWriter(db);
  const { task_id } = writer.planTask({ title: 'Task' });
  const put = (item, source) => writer.appendTimeline(roomRecord('pane', item, source));
  for (let n = 0; n < RUNS; n++) {
    const id = uuid(n), segment = n % 3 ? 'seg-a' : 'seg-b', run = { id, title: 'Run ' + n, segmentId: segment };
    if (n < 3) {
      writer.createRun({ task_id, run_id: id, started_at: 100 + n });
      writer.finalizeRun({ run_id: id, reason: 'killed', ended_at: 101 + n });
    }
    const card = state => [{ kind: 'dispatch', runId: id, state, pad }];
    put(entry(`${segment}:room:dispatch:${id}`, segment, n, lead, card('running')), { run: { ...run, state: 'running' } });
    put(entry(`${segment}:room:dispatch:${id}`, segment, n, lead, card('done')), { run: { ...run, state: 'done', endedAt: n + 1 } });
    put(entry(`${segment}:room:${n < 3 ? 'stop' : 'handback'}:${id}`, segment, n + 1, lead, [{ kind: n < 3 ? 'run-stop' : 'handback', runId: id, pad }]),
      { run: { ...run, state: 'done', endedAt: n + 1 } });
  }
  const owner = (id, at, status) => put(entry(id, 'seg-b', at, { kind: 'owner' }, [{ kind: 'text', text: 'hello' }],
    { deliveries: [{ runId: uuid(1), status }] }));
  owner('ABCDEF00-0000-4000-8000-000000000001', 500, 'waiting');
  owner('abcdef00-0000-4000-8000-000000000001', 501, 'failed');
  put(entry('SEG:Lead', 'seg-b', 502, lead, [{ kind: 'text', text: 'capitals' }]));
  put(entry('seg:lead', 'seg-b', 503, lead, [{ kind: 'text', text: 'small' }]));
  put(entry(`seg-b:room:talk:old`, 'seg-b', 504, { ...lead, runId: uuid(1) }, [{ kind: 'text', text: 'reply' }], { replyTo: { entryId: 'ASK' } }));
  writer.appendTimeline({ ...roomRunRecord('pane', { id: 'owner-run', segmentId: 'seg-a', title: 'Own', startedAt: 5 }), run_id: null });
  writer.appendTimeline({ ...roomTargetRecord('pane', 'seg-b', 'abcdef00-0000-4000-8000-000000000001', uuid(1), 501), run_id: null });
}

const lookups = {
  page: { segmentId: 'seg-a', limit: 5, earlierSegments: ['seg-b'] },
  olderPage: { segmentId: 'seg-b', limit: 50, before: { at: 504, seq: 1e9 } },
  stops: { key: `stop:${uuid(1)}` },
  missingKey: { key: 'handback:none' },
  ownerKey: { key: 'ABCDEF00-0000-4000-8000-000000000001', owner: true },
  reply: { key: 'none', replyTo: 'ask', runId: uuid(1) },
  sent: { sentId: 'ABCDEF00-0000-4000-8000-000000000001' },
  notSent: { sentId: uuid(999) },
  observed: { observedRunId: uuid(7) },
  observedOwnerRun: { observedRunId: 'owner-run' },
  notObserved: { observedRunId: 'none' },
  runs: { runSegments: ['seg-b'] },
  budget: { askBudget: { pair: 'pair', round: 'round' } },
  deferred: { deferredAsk: 'ask' },
  target: { segmentId: 'seg-b', target: { messageId: 'ABCDEF00-0000-4000-8000-000000000001', runId: uuid(1), at: 501 } },
};
// How many reads this process asked the system for. macOS does not say.
const countReads = { win32: () => process.resourceUsage().fsRead,
  linux: () => Number(/syscr: (\d+)/.exec(fs.readFileSync('/proc/self/io', 'utf8'))[1]) }[process.platform];

test('every room lookup answers the same from the room index and loads only the rows of its answer', t => {
  const db = storage.openMemoryDb(path.join(tempDir(t, () => db.close()), 'memory.db'));
  fillRoom(db);
  storage.checkpointMemoryWal(db);
  const ask = (query, prepare = sql => db.prepare(sql)) => JSON.stringify(readRoomRecords({ prepare }, { terminalId: 'pane', ...query }));
  const before = Object.fromEntries(Object.entries(lookups).map(([name, query]) => [name, ask(query)]));
  const answer = name => JSON.parse(before[name]);
  assert.deepEqual(answer('olderPage').rows.slice(1, 4).map(row => row.entry.id), ['seg:lead', 'SEG:Lead', 'abcdef00-0000-4000-8000-000000000001']);
  assert.equal(answer('page').earlier.length, 1);
  assert.deepEqual(answer('stops').entries[0].blocks[0].next, { runId: uuid(2), title: 'Run 2' });
  assert.equal(answer('reply').entries.length, 1);
  assert.deepEqual([answer('sent').exists, answer('notSent').exists], [true, false]);
  assert.deepEqual([answer('observed').segmentId, answer('observedOwnerRun').segmentId, answer('notObserved').segmentId], ['seg-a', 'seg-a', undefined]);
  assert.deepEqual(answer('runs').runs.map(run => run.state), Array(RUNS / 3).fill('done'));

  assert.equal(hasRoomIndex(db), false);
  db.exec(ROOM_INDEX_SQL);
  const rows = RUNS * 3;
  for (const [name, query] of Object.entries(lookups)) {
    const queries = [];
    db.exec('PRAGMA shrink_memory');
    const start = countReads?.();
    assert.equal(ask(query), before[name], name);
    // Every row's metadata needs a page of its own here, so a lookup that parsed them all would read more pages than there are rows.
    if (countReads) assert.ok(countReads() - start < rows * (name === 'runs' ? 0.8 : 0.4), `${name}: ${countReads() - start} reads`);
    ask(query, sql => { queries.push(sql); return db.prepare(sql); });
    const plans = queries.flatMap(sql => db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail))
      .filter(detail => /\b(SEARCH|SCAN) timeline\b/.test(detail) && !/\((id|rowid)=\?\)|id>\? AND id<\?.*COVERING/.test(detail));
    const wide = plans.filter(plan => !plan.includes('idx_timeline_room') && !plan.includes('COVERING INDEX'));
    assert.ok(plans.some(plan => plan.includes('idx_timeline_room')) && !wide.length, `${name}: ${plans.join('; ')}`);
  }
});

function fakeClock() {
  const timers = new Map();
  let now = 1_000_000, last = 0;
  return { timers, now: () => now, setTimeout(run, ms) { timers.set(++last, { run, at: now + ms }); return last; }, clearTimeout: id => timers.delete(id),
    advance(ms) {
      now += ms;
      for (const [id, { run, at }] of [...timers]) if (at <= now && timers.delete(id)) run();
    } };
}

function project(t, options = {}) {
  const cwd = tempDir(t, async () => {
    await operate('flush', 1000);
    for (const { db } of opened) if (db.isOpen) db.close();
  });
  const clock = fakeClock(), opened = [];
  initMemoryTestGit(cwd);
  const { dbPath } = storage.resolveDbPath(cwd, { create: true });
  const modules = ['write', 'query', 'backup', 'import-legacy', 'legacy-files', 'legacy-cleanup'].map(name => require(`../electron/features/memory/${name}.cjs`));
  const operate = createMemoryOperations(path.join(cwd, 'app'), Object.assign({}, ...modules, { storage: { ...storage,
    openMemoryDb(file, how) {
      const db = storage.openMemoryDb(file, how), statements = [];
      const { exec } = db;
      if (db.available) db.exec = sql => { statements.push(sql); return exec.call(db, sql); };
      opened.push({ db, statements, readOnly: how?.readOnly === true });
      return db;
    } } }), () => {}, { clock, idleMs: 60_000, roomIndexDelayMs: 10_000, ...options });
  const inspect = read => { const db = new DatabaseSync(dbPath, { readOnly: true }); try { return read(db); } finally { db.close(); } };
  return { operate: (op, data) => operate(op, data, { cwd, folder: cwd, remote: false }), clock, opened, dbPath, inspect };
}

test('the room index is added after the project opened, waits for requests and locks, and keeps the schema version', async t => {
  let incoming = false;
  const { operate, clock, dbPath, inspect } = project(t, { hasIncoming: () => incoming });
  const write = id => operate('write', { entries: [roomRecord('pane', entry(id, 'seg', 1, lead, [{ kind: 'text', text: id }]))] });
  const found = async () => (await operate('room-records', { terminalId: 'pane', segmentId: 'seg' })).rows.length;
  assert.equal((await write('seg:room:one')).available, true);
  assert.equal(inspect(hasRoomIndex), false, 'an opening does not wait for the index');
  assert.equal(await found(), 1);

  incoming = true;
  clock.advance(10_000);
  assert.equal(inspect(hasRoomIndex), false, 'a waiting request goes first');
  incoming = false;
  const other = new DatabaseSync(dbPath);
  other.exec('BEGIN IMMEDIATE');
  clock.advance(10_000);
  assert.equal(await found(), 1, 'a locked database is read as before');
  other.exec('ROLLBACK');
  other.close();
  assert.equal(inspect(hasRoomIndex), false);

  clock.advance(10_000);
  assert.equal(inspect(hasRoomIndex), true);
  assert.equal(inspect(db => db.prepare('PRAGMA user_version').get().user_version), storage.SCHEMA_VERSION);
  await write('seg:room:two');
  assert.equal(await found(), 2, 'the open read connection takes the index up');
});

test('the shared read connection keeps a bounded page cache and gives it back once the project is idle', async t => {
  const { operate, clock, opened } = project(t);
  await operate('write', { entries: [roomRecord('pane', entry('seg:room:one', 'seg', 1, lead, [{ kind: 'text', text: 'one' }]))] });
  const read = () => operate('room-records', { terminalId: 'pane', segmentId: 'seg' });
  await read();
  const readers = opened.filter(item => item.readOnly);
  assert.equal(readers.length, 1);
  const [{ db, statements }] = readers, released = () => statements.filter(sql => /shrink_memory/.test(sql)).length;
  assert.equal(db.prepare('PRAGMA cache_size').get().cache_size, -8192);
  clock.advance(50_000);
  await read();
  clock.advance(50_000);
  assert.equal(released(), 0, 'a project still read keeps its pages');
  clock.advance(10_000);
  assert.equal(released(), 1);
  clock.advance(600_000);
  assert.equal(released(), 1, 'an idle project is left alone');
  await read();
  assert.equal(opened.filter(item => item.readOnly).length, 1, 'the connection itself stays open');
});
