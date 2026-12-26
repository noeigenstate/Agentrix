const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { createRoomPending } = require('../electron/app/room-pending.cjs');

function tempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'room-lookups-'));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return directory;
}

// A room whose only role is offline, over a project memory that answers with what was written before each read was asked.
function offlineRoom(t) {
  const userData = tempDirectory(t), project = { id: 'project', kind: 'local', path: userData }, terminalId = 'pane';
  const session = { terminalId, agent: 'claude', nativeRuntimeSessionId: 'segment', cliProviderId: 'thread', calls: { calls: new Map() } };
  const reads = [], rows = [];
  let gate;
  const memory = { async openProjectMemory(_project, op, data) {
    if (op === 'write') {
      for (const { metadata: { roomEntry: entry } } of data.entries) {
        const old = rows.findIndex(row => row.entry.id === entry?.id);
        if (old >= 0) rows[old] = { ...rows[old], entry };
        else if (entry) rows.unshift({ entry, at: entry.at, seq: rows.length + 1 });
      }
      return { available: true };
    }
    if (op !== 'room-records') return { available: true };
    reads.push(data);
    const answer = { available: true, runs: [], registered: [], entries: [], rows: data.segmentId ? rows.slice(0, data.limit ?? 100) : [], earlier: [] };
    if (data.segmentId) await gate;
    return answer;
  } };
  const history = createRoomHistory({ userData, memory, findTerminal: id => id === terminalId ? { project } : null, getSession: () => session, report: assert.fail,
    readRoomRecords: (owner, filter, cwd) => memory.openProjectMemory(owner, 'room-records', filter, cwd) });
  history.observe({ owner: 'gui', agent: 'claude', projectId: project.id, terminalId, runtimeSessionId: 'segment', providerSessionId: 'thread', cwd: userData }, 1);
  const roles = [{ id: 'lead', name: '总指挥', enabled: true }, { id: 'backend', name: '后端', enabled: true, presence: { state: 'offline' } }];
  const host = createRoomHost({ history, memory, report: assert.fail, send() {}, intervene: assert.fail,
    routing: () => ({ seatsInfo: () => ({ roles, lead: 'lead', conductor: true, effective: { backend: { model: 'sonnet' } } }) }) });
  t.after(async () => { await host.dispose(); await history.flush(); });
  return { host, project, session, reads, hold(until) { gate = until; },
    send: text => host.send(project.id, terminalId, { text, targets: [{ seat: 'backend' }] }),
    refresh: () => host.refreshRoom(project.id, terminalId),
    entries: () => host.entries(project.id, terminalId), history: () => history.history(project.id, terminalId),
    pages: () => reads.filter(query => query.segmentId).length };
}

test('a finished role reads the run list once for all waiting messages, and once more before each delivery', async t => {
  const f = offlineRoom(t), waiting = 4;
  for (let i = 0; i < waiting; i++) assert.equal((await f.send('留言 ' + i)).deliveries[0].status, 'waiting');
  f.reads.length = 0;
  const call = { key: randomUUID(), dispatch: true, seat: 'other', sourceAgent: 'claude', title: '完成', startedAt: 1, finishedAt: 2, done: true };
  f.session.calls.calls.set(call.key, call);
  const observed = f.host.observe(f.project, f.session, call, { type: 'dispatch-end', id: call.key });
  await f.refresh(); // The same refresh, which the finished role has already begun.
  await observed;
  assert.equal(f.reads.filter(query => query.runSegments).length, 1 + waiting);
});

test('a message held back in a refresh reads the pane again and sees what was written meanwhile', async t => {
  const seen = [], publishing = Promise.withResolvers(), release = Promise.withResolvers(), firstRetried = Promise.withResolvers();
  let runs = [], scopes = 0, held = false;
  const room = { project: { id: 'p' }, terminalId: 'pane', segmentId: 's', segmentIds: ['s'] };
  const pending = createRoomPending({ directory: tempDirectory(t), scope: async () => { scopes++; return { ...room, runs }; },
    recipientOf: (_room, target) => target.seat, validate() {}, report: assert.fail, scheduleTimer: () => ({}), cancelTimer() {},
    async publish() { if (held) { publishing.resolve(); await release.promise; } },
    async retry(current, _item, { entry }) { seen.push([entry.id, current.runs]); firstRetried.resolve(); return null; } });
  t.after(() => pending.dispose());
  const add = async (id, seats) => {
    const targets = seats.map(seat => ({ seat }));
    await pending.add(room, { id, roomId: 'pane', segmentId: 's', at: Date.now(), speaker: { kind: 'owner' }, targets, blocks: [{ kind: 'text', text: '留言' }] },
      targets.map(target => ({ target, runId: null, status: 'waiting' })), [], seats.map(seat => 'seat:' + seat));
  };
  const first = randomUUID(), second = randomUUID();
  await add(first, ['docs']);
  await add(second, ['docs', 'qa']);
  held = true;
  const withdrawn = pending.withdraw('p', 'pane', second, { seat: 'qa' });
  await publishing.promise;
  scopes = 0;
  const refreshing = pending.refreshRoom('p', 'pane');
  await firstRetried.promise;
  runs = ['started meanwhile'];
  release.resolve();
  await Promise.all([withdrawn, refreshing]);
  assert.deepEqual([seen, scopes], [[[first, []], [second, ['started meanwhile']]], 2]);
});

test('opening a pane reads its newest page once, and again after a message sent in between', async t => {
  const f = offlineRoom(t);
  await f.send('先前的留言');
  const text = page => (page.activeEntries ?? page.entries).map(entry => entry.blocks[0].text);
  f.reads.length = 0;
  assert.deepEqual((await Promise.all([f.entries(), f.history()])).map(text), [['先前的留言'], ['先前的留言']]);
  assert.equal(f.pages(), 1);
  await f.history();
  assert.equal(f.pages(), 2, 'an answered page is not kept');

  f.reads.length = 0;
  const gate = Promise.withResolvers();
  f.hold(gate.promise);
  const live = f.entries();
  await f.send('刚发的留言');
  const page = f.history();
  gate.resolve();
  assert.ok(text(await page).includes('刚发的留言'));
  assert.ok(text(await live).includes('刚发的留言'));
  assert.equal(f.pages(), 2);
});
