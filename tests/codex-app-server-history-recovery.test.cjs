const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');

const mkItems = (prefix, count, text = 'x') => Array.from({ length: count }, (_, i) => ({
  id: `${prefix}-i${i}`, type: 'agentMessage', text,
}));
const userItem = (id, text, clientId) => ({
  id, type: 'userMessage', ...(clientId ? { clientId } : {}), content: [{ type: 'text', text }],
});

function createHarness(t, { threadId, turns, onRequest, initialReplayLimit } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hist-rec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const child = new EventEmitter(), emitted = [], listRequests = [];
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
  const sendOversized = id => {
    child.stdout.write(`{"id":${JSON.stringify(id)},"result":{"text":"`);
    const chunk = Buffer.alloc(1024 * 1024, 120);
    for (let i = 0; i < 65; i++) child.stdout.write(chunk);
    child.stdout.write('"}}\n');
  };
  const sliceTurns = params => {
    const offset = params.cursor ? Number(params.cursor.slice(2)) : 0;
    const data = turns.slice(offset, offset + params.limit);
    return { data, nextCursor: offset + data.length < turns.length ? `o:${offset + data.length}` : null };
  };
  child.stdin = new Writable({ write(chunk, _enc, done) {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const msg = JSON.parse(line);
      const { id, method, params } = msg;
      if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.170.0', platformFamily: 'unix' } });
      else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
        send({ id, error: { code: -32602, message: 'missing threadId' } });
      } else if (method === 'thread/resume') {
        send({ id, result: { thread: { id: threadId, status: { type: 'idle' } }, cwd: dir,
          sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
      } else if (onRequest && onRequest(msg, { send, sendOversized, sliceTurns, listRequests }) !== false) {
        // Handled by custom hook.
      } else if (method === 'thread/turns/list') {
        listRequests.push(params);
        send({ id, result: sliceTurns(params) });
      } else if (id !== undefined) send({ id, result: {} });
    }
    done();
  } });
  const runtime = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} })
    .create({ owner: 'gui', cwd: dir, providerSessionId: threadId, initialReplayLimit, env: { CODEX_HOME: dir } },
      event => emitted.push(event));
  t.after(() => runtime.close());
  return { runtime, emitted, listRequests, send, notify: (method, params) => send({ method, params }) };
}

async function drainHistory(runtime, startCursor, { limit = 20, maxSteps = 50, listRequests } = {}) {
  const events = [], pages = [];
  let cursor = startCursor, steps = 0;
  while (cursor) {
    assert.ok(++steps <= maxSteps, `pagination exceeded ${maxSteps} steps`);
    const before = listRequests ? listRequests.length : 0;
    const page = await runtime.loadOlderHistory({ cursor, limit });
    const rpcCount = listRequests ? listRequests.length - before : 0;
    if (listRequests) assert.ok(rpcCount <= 32, `single loadOlderHistory used ${rpcCount} RPCs (> 32)`);
    pages.push({ events: page.events, nextCursor: page.nextCursor, rpcCount });
    events.unshift(...page.events);
    cursor = page.nextCursor;
  }
  return { events, pages };
}

test('D/2b: stale page: recovery while live reply is streaming never returns live items or unknown status', async t => {
  const huge = '汉'.repeat(200000); // ~600 KiB -> 6 items fit in 4 MiB, truncates mid-turn
  const turns = [
    { id: 't-old', status: 'completed', items: Array.from({ length: 10 }, (_, i) => ({ id: `old-i${i}`, type: 'agentMessage', text: huge })) },
    { id: 't-prev', status: 'completed', items: Array.from({ length: 3 }, (_, i) => ({ id: `prev-i${i}`, type: 'agentMessage', text: `p${i}` })) },
  ];
  let liveStarted;
  const liveReady = new Promise(resolve => { liveStarted = resolve; });
  const h = createHarness(t, {
    threadId: 'd2b-thread', turns,
    onRequest(msg, { send }) {
      if (msg.method !== 'turn/start') return false;
      const liveTurn = {
        id: 't-live-1', status: 'inProgress',
        items: [
          userItem('live-u1', 'question 1', msg.params.clientUserMessageId),
          { id: 'live-a1', type: 'agentMessage', status: 'inProgress', text: 'partial reply' },
        ],
      };
      turns.unshift(liveTurn);
      send({ id: msg.id, result: { turn: { id: 't-live-1', status: 'inProgress' } } });
      send({ method: 'turn/started', params: { threadId: 'd2b-thread', turn: { id: 't-live-1', status: 'inProgress' } } });
      send({ method: 'item/started', params: { threadId: 'd2b-thread', turnId: 't-live-1', item: liveTurn.items[0] } });
      send({ method: 'item/completed', params: { threadId: 'd2b-thread', turnId: 't-live-1', item: { ...liveTurn.items[0], status: 'completed' } } });
      // Empty item/started is skipped by events.cjs; delta is still in progress.
      send({ method: 'item/started', params: { threadId: 'd2b-thread', turnId: 't-live-1', item: { id: 'live-a1', type: 'agentMessage', text: '' } } });
      liveStarted();
      return true;
    },
  });
  await h.runtime.resume();
  const initialIds = h.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
  assert.deepEqual(initialIds, ['old-i4', 'old-i5', 'old-i6', 'old-i7', 'old-i8', 'old-i9']);
  assert.ok(h.runtime.historyCursor()?.startsWith('page:'));

  const sendPromise = h.runtime.send({ clientMessageId: 'c-live-1', text: 'question 1' });
  await liveReady;
  await sendPromise;

  const { events } = await drainHistory(h.runtime, 'page:stale-d2b', { limit: 20, listRequests: h.listRequests });
  const ids = events.filter(e => e.type === 'item.upsert').map(e => e.itemId);
  assert.equal(ids.some(id => id.startsWith('live-')), false, `live turn items leaked: ${JSON.stringify(ids)}`);
  assert.equal(events.some(e => e.payload?.status === 'unknown'), false, 'must not return in-progress reply as unknown');
  assert.deepEqual(ids, ['prev-i0', 'prev-i1', 'prev-i2', 'old-i0', 'old-i1', 'old-i2', 'old-i3']);
});

test('E/2c: stale page: recovery skips in-flight starting turn before turn/started or echo (even if delivered history was deleted)', async t => {
  for (const deleteDelivered of [false, true]) {
    const huge = '汉'.repeat(200000);
    const turns = [
      { id: 't-old', status: 'completed', items: Array.from({ length: 10 }, (_, i) => ({ id: `old-i${i}`, type: 'agentMessage', text: huge })) },
      { id: 't-prev', status: 'completed', items: Array.from({ length: 3 }, (_, i) => ({ id: `prev-i${i}`, type: 'agentMessage', text: `p${i}` })) },
    ];
    let heldReply = null, seenStart;
    const startReceived = new Promise(resolve => { seenStart = resolve; });
    const h = createHarness(t, {
      threadId: `e2c-${deleteDelivered}`, turns,
      onRequest(msg, { send }) {
        if (msg.method !== 'turn/start') return false;
        // Intentionally omit clientId on userMessage and hold turn/start reply + turn/started notification.
        turns.unshift({
          id: 't-live-starting', status: 'inProgress',
          items: [userItem('live-u2', 'un-echoed message')],
        });
        heldReply = () => send({ id: msg.id, result: { turn: { id: 't-live-starting', status: 'inProgress' } } });
        seenStart();
        return true;
      },
    });
    await h.runtime.resume();
    assert.deepEqual(h.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId),
      ['old-i4', 'old-i5', 'old-i6', 'old-i7', 'old-i8', 'old-i9']);
    if (deleteDelivered) turns[0].items = turns[0].items.slice(0, 4);

    const sendPromise = h.runtime.send({ clientMessageId: 'c-live-u2', text: 'un-echoed message' });
    await startReceived;

    const { events } = await drainHistory(h.runtime, 'page:stale-e2c', { limit: 20, listRequests: h.listRequests });
    const ids = events.filter(e => e.type === 'item.upsert').map(e => e.itemId);
    assert.equal(ids.includes('live-u2'), false, `deleteDelivered=${deleteDelivered}: leaked un-echoed live message`);
    assert.deepEqual(ids, ['prev-i0', 'prev-i1', 'prev-i2', 'old-i0', 'old-i1', 'old-i2', 'old-i3']);

    heldReply();
    assert.equal((await sendPromise).status, 'delivered');
  }
});

test('stale page: recovery skips multiple completed live turns from this session and keeps exact older history', async t => {
  const turns = Array.from({ length: 10 }, (_, idx) => {
    const n = 9 - idx;
    return { id: `t-hist-${n}`, status: 'completed', items: mkItems(`h${n}`, 3) };
  });
  let liveSeq = 0;
  const h = createHarness(t, {
    threadId: 'multi-live-thread', turns, initialReplayLimit: 2,
    onRequest(msg, { send }) {
      if (msg.method !== 'turn/start') return false;
      const k = ++liveSeq, tid = `t-live-${k}`;
      const u = userItem(`live-${k}-u`, `q${k}`, msg.params.clientUserMessageId);
      const a = { id: `live-${k}-a`, type: 'agentMessage', status: 'completed', text: `a${k}` };
      turns.unshift({ id: tid, status: 'completed', items: [u, a] });
      send({ id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
      send({ method: 'turn/started', params: { threadId: 'multi-live-thread', turn: { id: tid, status: 'inProgress' } } });
      send({ method: 'item/completed', params: { threadId: 'multi-live-thread', turnId: tid, item: { ...u, status: 'completed' } } });
      send({ method: 'item/completed', params: { threadId: 'multi-live-thread', turnId: tid, item: a } });
      send({ method: 'turn/completed', params: { threadId: 'multi-live-thread', turn: { id: tid, status: 'completed', items: [u, a] } } });
      return true;
    },
  });
  await h.runtime.resume();
  const initialIds = h.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
  assert.deepEqual(initialIds, ['h8-i0', 'h8-i1', 'h8-i2', 'h9-i0', 'h9-i1', 'h9-i2']);

  for (let k = 1; k <= 3; k++) {
    assert.equal((await h.runtime.send({ clientMessageId: `c-live-${k}`, text: `q${k}` })).status, 'delivered');
  }
  const { events } = await drainHistory(h.runtime, 'page:stale-after-live', { limit: 20, listRequests: h.listRequests });
  const ids = events.filter(e => e.type === 'item.upsert').map(e => e.itemId);
  assert.equal(ids.some(id => id.startsWith('live-')), false, `completed live items leaked: ${JSON.stringify(ids)}`);
  const expected = ['h0', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7'].flatMap(p => [`${p}-i0`, `${p}-i1`, `${p}-i2`]);
  assert.deepEqual(ids, expected);
});

test('stale page: recovery after >8192 delivered items skips evicted newest history without duplicates or loss', async t => {
  // 86 turns x 100 items = 8600 historical items (m-0 oldest .. m-8599 newest), 1 turn per page.
  const turns = Array.from({ length: 86 }, (_, idx) => {
    const n = 85 - idx;
    return {
      id: `t-${n}`, status: 'completed',
      items: Array.from({ length: 100 }, (_, j) => ({ id: `m-${n * 100 + j}`, type: 'agentMessage', text: 'x' })),
    };
  });
  const h = createHarness(t, {
    threadId: 'over-8192-thread', turns,
    onRequest(msg, { send, listRequests }) {
      if (msg.method === 'turn/start') {
        const u = userItem('live-u', 'hi', msg.params.clientUserMessageId);
        const a = { id: 'live-a', type: 'agentMessage', status: 'completed', text: 'yo' };
        turns.unshift({ id: 't-live', status: 'completed', items: [u, a] });
        send({ id: msg.id, result: { turn: { id: 't-live', status: 'inProgress' } } });
        send({ method: 'turn/started', params: { threadId: 'over-8192-thread', turn: { id: 't-live', status: 'inProgress' } } });
        send({ method: 'turn/completed', params: { threadId: 'over-8192-thread', turn: { id: 't-live', status: 'completed', items: [u, a] } } });
        return true;
      }
      if (msg.method !== 'thread/turns/list') return false;
      listRequests.push(msg.params);
      const offset = msg.params.cursor ? Number(msg.params.cursor.slice(2)) : 0;
      const data = turns.slice(offset, offset + 1);
      send({ id: msg.id, result: { data, nextCursor: offset + 1 < turns.length ? `o:${offset + 1}` : null } });
      return true;
    },
  });
  await h.runtime.resume();
  let deliveredCount = h.emitted.filter(e => e.type === 'item.upsert').length;
  assert.equal(deliveredCount, 1000); // t-76..t-85 (m-7600..m-8599)
  let cursor = h.runtime.historyCursor();
  // Deliver 74 more turns (m-200..m-7599) -> 8400 delivered (> 8192), evicting m-8392..m-8599.
  while (deliveredCount < 8400) {
    const page = await h.runtime.loadOlderHistory({ cursor, limit: 20 });
    deliveredCount += page.events.filter(e => e.type === 'item.upsert').length;
    cursor = page.nextCursor;
  }
  assert.equal(deliveredCount, 8400);
  await h.runtime.send({ clientMessageId: 'c-live-8192', text: 'hi' });

  const { events } = await drainHistory(h.runtime, 'page:stale-over-8192', { limit: 20, maxSteps: 20, listRequests: h.listRequests });
  const ids = events.filter(e => e.type === 'item.upsert').map(e => e.itemId);
  assert.equal(ids.some(id => id.startsWith('live-')), false, 'live turn must not leak');
  assert.deepEqual(ids, Array.from({ length: 200 }, (_, i) => `m-${i}`));
});

test('recovery state persists across 32-RPC cap: continues without blank delivered pages or restarting from head', async t => {
  const total = 45 * 20;
  const turns = Array.from({ length: total }, (_, idx) => {
    const n = total - 1 - idx;
    return { id: `t-${n}`, status: 'completed', items: [{ id: `m-${n}`, type: 'agentMessage', text: `msg ${n}` }] };
  });
  const h = createHarness(t, { threadId: 'cap-persist-thread', turns, initialReplayLimit: 40 });
  await h.runtime.resume();
  let cursor = h.runtime.historyCursor();
  for (let p = 2; p < 40; p++) {
    const page = await h.runtime.loadOlderHistory({ cursor, limit: 20 });
    cursor = page.nextCursor;
  }
  // 40 pages delivered (m-100..m-899); 5 pages undelivered (m-0..m-99).
  const reqBefore1 = h.listRequests.length;
  const first = await h.runtime.loadOlderHistory({ cursor: 'page:stale-deep-cap', limit: 20 });
  assert.equal(h.listRequests[reqBefore1].cursor ?? null, null, 'first recovery call starts from head');
  assert.equal(h.listRequests.length - reqBefore1, 32, 'first call stops at 32-RPC cap');
  assert.deepEqual(first.events, []);
  assert.ok(first.nextCursor?.startsWith('page:'), 'cap checkpoint must save recovery state in a page: cursor');

  const reqBefore2 = h.listRequests.length;
  const second = await h.runtime.loadOlderHistory({ cursor: first.nextCursor, limit: 20 });
  assert.notEqual(h.listRequests[reqBefore2].cursor ?? null, null, 'second call must resume from saved cursor, not head');
  assert.equal(h.listRequests.length - reqBefore2, 9, 'skips remaining 8 delivered pages + reads 1 undelivered page');
  assert.deepEqual(second.events.map(e => e.itemId), Array.from({ length: 20 }, (_, i) => `m-${80 + i}`));

  const rest = await drainHistory(h.runtime, second.nextCursor, { limit: 20, listRequests: h.listRequests });
  const all = [...rest.events.map(e => e.itemId), ...second.events.map(e => e.itemId)];
  assert.deepEqual(all, Array.from({ length: 100 }, (_, i) => `m-${i}`));
});

test('when all delivered history is deleted, recovery falls back to surviving non-live history (including >32 pages)', async t => {
  const pageCount = 36, pageSize = 20;
  const turns = Array.from({ length: pageCount * pageSize }, (_, idx) => {
    const n = pageCount * pageSize - 1 - idx;
    return { id: `t-${n}`, status: 'completed', items: [{ id: `m-${n}`, type: 'agentMessage', text: `m${n}` }] };
  });
  const h = createHarness(t, {
    threadId: 'all-deleted-thread', turns, initialReplayLimit: 20,
    onRequest(msg, { send }) {
      if (msg.method !== 'turn/start') return false;
      const u = userItem('live-u', 'live', msg.params.clientUserMessageId);
      const a = { id: 'live-a', type: 'agentMessage', status: 'inProgress', text: 'thinking' };
      turns.unshift({ id: 't-live-active', status: 'inProgress', items: [u, a] });
      send({ id: msg.id, result: { turn: { id: 't-live-active', status: 'inProgress' } } });
      send({ method: 'turn/started', params: { threadId: 'all-deleted-thread', turn: { id: 't-live-active', status: 'inProgress' } } });
      return true;
    },
  });
  await h.runtime.resume();
  assert.equal(h.emitted.filter(e => e.type === 'item.upsert').length, 20); // m-700..m-719
  // Delete ALL delivered history (m-700..m-719) and start an active live turn.
  turns.splice(0, 20);
  await h.runtime.send({ clientMessageId: 'c-live-del', text: 'live' });

  const { events, pages } = await drainHistory(h.runtime, 'page:stale-all-deleted', { limit: 20, maxSteps: 50, listRequests: h.listRequests });
  assert.ok(pages.length >= 2, 'must cross 32-RPC cap during seek and fall back cleanly');
  const ids = events.filter(e => e.type === 'item.upsert').map(e => e.itemId);
  assert.equal(ids.some(id => id.startsWith('live-')), false, 'live turn must stay excluded during fallback');
  assert.deepEqual(ids, Array.from({ length: 700 }, (_, i) => `m-${i}`));
});

test('stale page: recovery does not repeat already-notified too_large drops, while reporting unseen older huge turns', async t => {
  const giantChanges = Array.from({ length: 20 }, (_, i) => ({ path: `f${i}.txt`, kind: 'update', diff: 'a'.repeat(250000) }));
  const pages = {
    '': { data: [{ id: 't-huge-seen', status: 'completed', items: [] }], nextCursor: 'p1', oversized: true },
    p1: {
      data: [{
        id: 't-p1', status: 'completed',
        items: [
          ...mkItems('p1', 3),
          { id: 'giant-seen', type: 'fileChange', changes: giantChanges },
        ],
      }],
      nextCursor: 'p2',
    },
    p2: { data: [{ id: 't-p2', status: 'completed', items: mkItems('p2', 3) }], nextCursor: 'p3' },
    p3: { data: [{ id: 't-huge-unseen', status: 'completed', items: [] }], nextCursor: 'p4', oversized: true },
    p4: { data: [{ id: 't-p4', status: 'completed', items: mkItems('p4', 3) }], nextCursor: null },
  };
  const h = createHarness(t, {
    threadId: 'drops-recovery-thread', turns: [], initialReplayLimit: 3,
    onRequest(msg, { send, sendOversized, listRequests }) {
      if (msg.method !== 'thread/turns/list') return false;
      listRequests.push(msg.params);
      const entry = pages[msg.params.cursor || ''];
      if (entry.oversized && msg.params.itemsView === 'full') sendOversized(msg.id);
      else send({ id: msg.id, result: { data: entry.data, nextCursor: entry.nextCursor } });
      return true;
    },
  });
  await h.runtime.resume();
  const replayDrops = h.emitted.filter(e => e.type === 'item.dropped' && e.payload.reason === 'too_large');
  assert.equal(replayDrops.length, 2, 'replay reports both t-huge-seen and giant-seen once');
  assert.deepEqual(h.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId), ['p1-i0', 'p1-i1', 'p1-i2']);

  const { events } = await drainHistory(h.runtime, 'page:stale-drops', { limit: 20, listRequests: h.listRequests });
  const recoveredDrops = events.filter(e => e.type === 'item.dropped' && e.payload.reason === 'too_large');
  assert.equal(recoveredDrops.length, 1, 'already-notified drops must not repeat; unseen t-huge-unseen still reports once');
  const ids = events.filter(e => e.type === 'item.upsert').map(e => e.itemId);
  assert.deepEqual(ids, ['p4-i0', 'p4-i1', 'p4-i2', 'p2-i0', 'p2-i1', 'p2-i2']);
});
