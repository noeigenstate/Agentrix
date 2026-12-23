const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { roomRecord, readRoomRecords } = require('../electron/features/memory/room-records.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');

const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent: 'codex', model: 'm', modelVerified: true, runId: null };
const entry = (segmentId, key, at, text = key) => ({
  id: `${segmentId}:room:${key}`, roomId: 'pane', segmentId, turnId: null, at,
  speaker: lead, provenance: 'runtime_event', blocks: [{ kind: 'text', text }],
});

test('readRoomRecords pages untimed, zero, negative and revised entries with one sort rule and no drops or duplicates', t => {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const writer = createMemoryWriter(db);
  const fixtures = [
    entry('seg', 'neg', -5),
    entry('seg', 'untimed-a', null),
    entry('seg', 'minus-one', -1),
    entry('seg', 'untimed-b', null),
    entry('seg', 'missing-at', undefined),
    entry('seg', 'zero', 0),
    entry('seg', 'timed-a', 1000),
    entry('seg', 'timed-b', 1002),
  ];
  for (const item of fixtures) writer.appendTimeline(roomRecord('pane', item));
  // Revise untimed-a while keeping it untimed; its first_seq stays the original insert seq.
  writer.appendTimeline(roomRecord('pane', entry('seg', 'untimed-a', null, 'revised')));

  const all = readRoomRecords(db, { terminalId: 'pane', segmentId: 'seg', limit: 20 }).rows;
  assert.deepEqual(all.map(row => row.entry.id.replace('seg:room:', '')), [
    'timed-b', 'timed-a', 'zero', 'missing-at', 'untimed-b', 'minus-one', 'untimed-a', 'neg',
  ]);
  assert.equal(all.find(row => row.entry.id === 'seg:room:untimed-a').entry.blocks[0].text, 'revised');

  // Walk page by page with limit=2, passing raw row.at (including null) directly to readRoomRecords.
  const walked = [];
  let before = null;
  for (let guard = 0; guard < 10; guard++) {
    const { rows } = readRoomRecords(db, { terminalId: 'pane', segmentId: 'seg', before, limit: 2 });
    if (!rows.length) break;
    walked.push(...rows);
    const last = rows.at(-1);
    before = { at: last.at, seq: last.seq };
  }
  assert.deepEqual(walked.map(row => row.entry.id), all.map(row => row.entry.id));
  assert.equal(new Set(walked.map(row => row.entry.id)).size, fixtures.length);
});

test('createRoomHistory keeps untimed entries across active and prior segment page boundaries', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-untimed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const writer = createMemoryWriter(db);

  // Active segment has 103 entries: 98 timed + 5 untimed so activeRows[99] itself has at === null.
  for (let i = 0; i < 5; i++) writer.appendTimeline(roomRecord('pane', entry('active-seg', `a-null-${i}`, null)));
  for (let i = 0; i < 98; i++) writer.appendTimeline(roomRecord('pane', entry('active-seg', `a-time-${i}`, 2000 + i)));

  // Prior segment has timed + untimed entries that span multiple pages.
  for (let i = 0; i < 3; i++) writer.appendTimeline(roomRecord('pane', entry('prior-seg', `p-null-${i}`, null)));
  for (let i = 0; i < 3; i++) writer.appendTimeline(roomRecord('pane', entry('prior-seg', `p-time-${i}`, 1000 + i)));

  const project = { id: 'proj' }, activeBefores = [];
  const spec = { owner: 'gui', kind: 'local', projectId: 'proj', terminalId: 'pane', agent: 'codex', cwd: root };
  const history = createRoomHistory({
    userData: root,
    findTerminal: () => ({ project }),
    getSession: () => null,
    report: assert.fail,
    memory: { openProjectMemory: () => ({ available: true, rows: [], matches: [] }) },
    readRoomRecords: (_proj, filter) => {
      if (filter.segmentId === 'active-seg' && filter.before) activeBefores.push(filter.before);
      return readRoomRecords(db, filter);
    },
  });
  history.observe({ ...spec, providerSessionId: 'p1', runtimeSessionId: 'prior-seg' }, 1000);
  history.commit(
    { spec: { ...spec, providerSessionId: 'p1', runtimeSessionId: 'prior-seg' }, record: { roomStartedAt: 1000 } },
    { ...spec, providerSessionId: 'p2', runtimeSessionId: 'active-seg' },
    1500,
    { snapshot: { entries: [] }, sourceRoles: [], targetRoles: [] },
  );

  try {
    const activeIds = [], priorIds = [];
    let cursor = null;
    for (let guard = 0; guard < 10; guard++) {
      const page = await history.history('proj', 'pane', cursor, 2);
      activeIds.push(...page.activeEntries.map(item => item.id));
      for (const group of page.segments) priorIds.push(...group.entries.map(item => item.id));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    assert.deepEqual(activeBefores.map(before => before.at), [-1]);
    assert.equal(activeIds.length, 103);
    assert.equal(new Set(activeIds).size, 103);
    for (let i = 0; i < 5; i++) assert.ok(activeIds.includes(`active-seg:room:a-null-${i}`));
    assert.equal(priorIds.length, 6);
    assert.equal(new Set(priorIds).size, 6);
    for (let i = 0; i < 3; i++) assert.ok(priorIds.includes(`prior-seg:room:p-null-${i}`));
  } finally {
    await history.flush();
  }
});

test('paginated room-records query with tens of thousands of timeline rows stays on the timeline id index', t => {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  db.exec(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<30000)
    INSERT INTO timeline(id,kind,speaker_kind,provenance,body,occurred_at,recorded_at)
    SELECT 'history:'||n,'system_notice','system','native_event','x',n,n FROM rows`);
  const writer = createMemoryWriter(db);
  for (let i = 0; i < 4; i++) writer.appendTimeline(roomRecord('pane', entry('seg', `u-${i}`, null)));
  for (let i = 0; i < 4; i++) writer.appendTimeline(roomRecord('pane', entry('seg', `t-${i}`, 5000 + i)));

  const queries = [];
  const traced = { prepare(sql) { queries.push(sql); return db.prepare(sql); } };
  const page1 = readRoomRecords(traced, { terminalId: 'pane', segmentId: 'seg', limit: 3 });
  const page2 = readRoomRecords(traced, { terminalId: 'pane', segmentId: 'seg', before: { at: page1.rows[2].at, seq: page1.rows[2].seq }, limit: 3 });
  const page3 = readRoomRecords(traced, { terminalId: 'pane', segmentId: 'seg', before: { at: page2.rows[2].at, seq: page2.rows[2].seq }, limit: 3 });
  assert.deepEqual([page1.rows.length, page2.rows.length, page3.rows.length], [3, 3, 2]);
  assert.equal(new Set([...page1.rows, ...page2.rows, ...page3.rows].map(row => row.entry.id)).size, 8);

  const plans = queries
    .flatMap(sql => db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail))
    .filter(detail => /\b(SEARCH|SCAN) timeline\b/.test(detail));
  assert.ok(plans.length >= 3);
  assert.ok(plans.every(plan => plan.startsWith('SEARCH timeline USING INDEX') && plan.includes('id>? AND id<?')), plans.join('; '));
});
