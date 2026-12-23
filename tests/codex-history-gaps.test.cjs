const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');

const userItem = (id, text, clientId) => ({
  id, type: 'userMessage', ...(clientId ? { clientId } : {}), content: [{ type: 'text', text }],
});

function createHistoryHarness(t, { threadId, turns, onRequest, initialReplayLimit } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hist-gaps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const child = new EventEmitter(), emitted = [], listRequests = [];
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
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
      if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.173.0', platformFamily: 'unix' } });
      else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
        send({ id, error: { code: -32602, message: 'missing threadId' } });
      } else if (method === 'thread/resume') {
        send({ id, result: { thread: { id: threadId, status: { type: 'idle' } }, cwd: dir,
          sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
      } else if (onRequest && onRequest(msg, { send, sendOversized, sliceTurns, listRequests }) !== false) {
        // Custom handler answered this message.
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

async function drainHistory(runtime, startCursor, limit = 20) {
  const events = [];
  let cursor = startCursor, steps = 0;
  while (cursor) {
    assert.ok(++steps <= 40, 'pagination loop exceeded bound');
    const page = await runtime.loadOlderHistory({ cursor, limit });
    events.unshift(...page.events);
    cursor = page.nextCursor;
  }
  return events;
}

test('reused live turn ID never drops an older historical turn on normal pagination or stale page: recovery', async t => {
  // History newest-first: turn '2' (replayed), turn '1', turn '0' (same ID reused by live turn).
  const turns = [
    { id: '2', status: 'completed', items: [userItem('h2-u', 'old 2'), { id: 'h2-a', type: 'agentMessage', text: 'ans 2' }] },
    { id: '1', status: 'completed', items: [userItem('h1-u', 'old 1'), { id: 'h1-a', type: 'agentMessage', text: 'ans 1' }] },
    { id: '0', status: 'completed', items: [userItem('h0-u', 'old 0'), { id: 'h0-a', type: 'agentMessage', text: 'ans 0' }] },
  ];
  const h = createHistoryHarness(t, {
    threadId: 'reuse-turn-id', turns, initialReplayLimit: 2,
    onRequest(msg, { send, listRequests }) {
      if (msg.method === 'turn/start') {
        const u = userItem('live-u0', 'fresh live prompt', msg.params.clientUserMessageId);
        const a = { id: 'live-a0', type: 'agentMessage', status: 'completed', text: 'fresh live reply' };
        turns.unshift({ id: '0', status: 'completed', items: [u, a] });
        send({ id: msg.id, result: { turn: { id: '0', status: 'inProgress' } } });
        send({ method: 'turn/started', params: { threadId: 'reuse-turn-id', turn: { id: '0', status: 'inProgress' } } });
        send({ method: 'item/completed', params: { threadId: 'reuse-turn-id', turnId: '0', item: { ...u, status: 'completed' } } });
        send({ method: 'item/completed', params: { threadId: 'reuse-turn-id', turnId: '0', item: a } });
        send({ method: 'turn/completed', params: { threadId: 'reuse-turn-id', turn: { id: '0', status: 'completed', items: [u, a] } } });
        return true;
      }
      if (msg.method === 'thread/turns/list') {
        listRequests.push(msg.params);
        // Keyset-like cursor: initial replay takes 1 turn ('2'), older cursor points to index of '1'.
        const idx = msg.params.cursor === 'after-2' ? turns.findIndex(row => row.id === '1') : 0;
        const limit = msg.params.cursor ? msg.params.limit : 1;
        const data = idx < 0 ? [] : turns.slice(idx, idx + limit);
        const nextCursor = !msg.params.cursor ? 'after-2' : null;
        send({ id: msg.id, result: { data, nextCursor } });
        return true;
      }
      return false;
    },
  });
  await h.runtime.resume();
  assert.deepEqual(h.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId), ['h2-u', 'h2-a']);
  const cursor = h.runtime.historyCursor();
  await h.runtime.send({ clientMessageId: 'live-c0', text: 'fresh live prompt' });

  // Normal older-history pagination must keep historical turn '0'.
  const normal = await drainHistory(h.runtime, cursor);
  assert.deepEqual(normal.map(e => e.itemId), ['h0-u', 'h0-a', 'h1-u', 'h1-a']);
});

test('stale page: recovery and intra-turn page: anchor survive reused live turn ID without skipping or duplicating', async t => {
  const huge = '汉'.repeat(200000); // ~600 KiB -> 6 items fit in 4 MiB, truncates mid-turn on turn '0'
  const turns = [
    { id: '0', status: 'completed', items: Array.from({ length: 10 }, (_, i) => ({ id: `old-i${i}`, type: 'agentMessage', text: huge })) },
    { id: 'prev', status: 'completed', items: [{ id: 'prev-i0', type: 'agentMessage', text: 'older' }] },
  ];
  const h = createHistoryHarness(t, {
    threadId: 'reuse-anchor', turns,
    onRequest(msg, { send }) {
      if (msg.method !== 'turn/start') return false;
      const u = userItem('live-u', 'new turn reusing id 0', msg.params.clientUserMessageId);
      const a = { id: 'live-a', type: 'agentMessage', status: 'completed', text: 'live reply' };
      turns.unshift({ id: '0', status: 'completed', items: [u, a] });
      send({ id: msg.id, result: { turn: { id: '0', status: 'inProgress' } } });
      send({ method: 'turn/started', params: { threadId: 'reuse-anchor', turn: { id: '0', status: 'inProgress' } } });
      send({ method: 'item/completed', params: { threadId: 'reuse-anchor', turnId: '0', item: { ...u, status: 'completed' } } });
      send({ method: 'item/completed', params: { threadId: 'reuse-anchor', turnId: '0', item: a } });
      send({ method: 'turn/completed', params: { threadId: 'reuse-anchor', turn: { id: '0', status: 'completed', items: [u, a] } } });
      return true;
    },
  });
  await h.runtime.resume();
  assert.deepEqual(h.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId),
    ['old-i4', 'old-i5', 'old-i6', 'old-i7', 'old-i8', 'old-i9']);
  const pageCursor = h.runtime.historyCursor();
  assert.ok(pageCursor?.startsWith('page:'));

  // Send a live turn that reuses turn ID '0', matching the saved anchorTurnId!
  await h.runtime.send({ clientMessageId: 'live-reuse', text: 'new turn reusing id 0' });
  const older = await drainHistory(h.runtime, pageCursor);
  assert.deepEqual(older.map(e => e.itemId), ['prev-i0', 'old-i0', 'old-i1', 'old-i2', 'old-i3']);

  // Also test stale page: recovery from head when both live turn '0' and historical turn '0' exist.
  const turns2 = [
    { id: '1', status: 'completed', items: [userItem('h1-u', 'h1')] },
    { id: '0', status: 'completed', items: [userItem('h0-u', 'h0'), { id: 'h0-a', type: 'agentMessage', text: 'a0' }] },
  ];
  const h2 = createHistoryHarness(t, {
    threadId: 'reuse-stale', turns: turns2, initialReplayLimit: 1,
    onRequest(msg, { send }) {
      if (msg.method !== 'turn/start') return false;
      // Live turn reuses ID '0' and completes empty (no items) — historical turn '0' has items.
      turns2.unshift({ id: '0', status: 'completed', items: [] });
      send({ id: msg.id, result: { turn: { id: '0', status: 'inProgress' } } });
      send({ method: 'turn/started', params: { threadId: 'reuse-stale', turn: { id: '0', status: 'inProgress' } } });
      send({ method: 'turn/completed', params: { threadId: 'reuse-stale', turn: { id: '0', status: 'completed', items: [] } } });
      return true;
    },
  });
  await h2.runtime.resume();
  await h2.runtime.send({ clientMessageId: 'c-empty-live', text: 'empty live' });
  const recovered = await drainHistory(h2.runtime, 'page:stale-reuse');
  assert.deepEqual(recovered.map(e => e.itemId), ['h0-u', 'h0-a']);
});

test('/compact and !shell without turn/started never leave startingPending stuck and never drop unfinished historical turns', async t => {
  for (const command of ['/compact', '!echo ok']) {
    const turns = [
      { id: 't-recent', status: 'completed', items: [userItem('r-u', 'recent'), { id: 'r-a', type: 'agentMessage', text: 'ok' }] },
      { id: 't-old-crashed', status: 'inProgress', items: [userItem('c-u', 'earlier'), { id: 'c-a', type: 'agentMessage', status: 'inProgress', text: 'partial' }] },
    ];
    const h = createHistoryHarness(t, {
      threadId: `local-cmd-${command}`, turns, initialReplayLimit: 2,
      onRequest(msg, { send, listRequests }) {
        if (msg.method === 'thread/compact/start' || msg.method === 'thread/shellCommand') {
          // Server acknowledges command without sending turn/started.
          send({ id: msg.id, result: {} });
          return true;
        }
        if (msg.method === 'thread/turns/list') {
          listRequests.push(msg.params);
          const idx = msg.params.cursor === 'page-2' ? 1 : 0;
          const data = idx === 0 ? turns.slice(0, 1) : turns.slice(1);
          send({ id: msg.id, result: { data, nextCursor: idx === 0 ? 'page-2' : null } });
          return true;
        }
        return false;
      },
    });
    await h.runtime.resume();
    assert.deepEqual(h.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId), ['r-u', 'r-a']);
    const cursor = h.runtime.historyCursor();
    const res = await h.runtime.send({ clientMessageId: 'cmd-1', text: command });
    assert.equal(res.status, 'consumed');
    const older = await drainHistory(h.runtime, cursor);
    assert.deepEqual(older.map(e => e.itemId), ['c-u', 'c-a'], `${command}: unfinished historical turn must not be dropped`);
    assert.equal(older[1].payload.status, 'unknown', `${command}: replayed unfinished item settles as unknown`);
  }
});

test('in-flight turn/start never drops an older page unfinished historical turn while still excluding head starting turn', async t => {
  const turns = [
    { id: 't-recent', status: 'completed', items: [userItem('r-u', 'recent')] },
    { id: 't-old-crashed', status: 'inProgress', items: [userItem('c-u', 'earlier'), { id: 'c-a', type: 'agentMessage', status: 'inProgress', text: 'old partial' }] },
  ];
  let releaseStart = null;
  const startSeen = Promise.withResolvers();
  const h = createHistoryHarness(t, {
    threadId: 'inflight-old-crashed', turns, initialReplayLimit: 1,
    onRequest(msg, { send, listRequests }) {
      if (msg.method === 'turn/start') {
        turns.unshift({ id: 't-new-live', status: 'inProgress', items: [userItem('live-u', 'brand new')] });
        releaseStart = () => send({ id: msg.id, result: { turn: { id: 't-new-live', status: 'inProgress' } } });
        startSeen.resolve();
        return true;
      }
      if (msg.method === 'thread/turns/list') {
        listRequests.push(msg.params);
        const idx = msg.params.cursor === 'page-2' ? turns.findIndex(r => r.id === 't-old-crashed') : 0;
        const data = msg.params.cursor ? turns.slice(idx) : turns.slice(0, 1);
        send({ id: msg.id, result: { data, nextCursor: msg.params.cursor ? null : 'page-2' } });
        return true;
      }
      return false;
    },
  });
  await h.runtime.resume();
  const cursor = h.runtime.historyCursor();
  const pending = h.runtime.send({ clientMessageId: 'c-new', text: 'brand new' });
  await startSeen.promise;
  // Load older page while turn/start is in-flight: must NOT drop t-old-crashed on page 2.
  const older = await drainHistory(h.runtime, cursor);
  assert.deepEqual(older.map(e => e.itemId), ['c-u', 'c-a']);
  releaseStart();
  assert.equal((await pending).status, 'delivered');
});

test('oversized older historical turn reusing live turn ID still emits item.dropped', async t => {
  const turns = [
    { id: '1', status: 'completed', items: [userItem('h1-u', 'recent'), { id: 'h1-a', type: 'agentMessage', text: 'ok' }] },
    { id: '0', status: 'completed', items: [userItem('h0-u', 'huge old turn')] },
  ];
  const h = createHistoryHarness(t, {
    threadId: 'reuse-oversized', turns, initialReplayLimit: 2,
    onRequest(msg, { send, sendOversized, listRequests }) {
      if (msg.method === 'turn/start') {
        const u = userItem('live-u0', 'fresh live', msg.params.clientUserMessageId);
        turns.unshift({ id: '0', status: 'completed', items: [u] });
        send({ id: msg.id, result: { turn: { id: '0', status: 'inProgress' } } });
        send({ method: 'turn/started', params: { threadId: 'reuse-oversized', turn: { id: '0', status: 'inProgress' } } });
        send({ method: 'item/completed', params: { threadId: 'reuse-oversized', turnId: '0', item: { ...u, status: 'completed' } } });
        send({ method: 'turn/completed', params: { threadId: 'reuse-oversized', turn: { id: '0', status: 'completed', items: [u] } } });
        return true;
      }
      if (msg.method === 'thread/turns/list') {
        listRequests.push(msg.params);
        if (!msg.params.cursor) {
          send({ id: msg.id, result: { data: [turns[0]], nextCursor: 'to-old-0' } });
          return true;
        }
        if (msg.params.itemsView === 'notLoaded') {
          send({ id: msg.id, result: { data: [{ id: '0', status: 'completed', items: [] }], nextCursor: null } });
          return true;
        }
        sendOversized(msg.id);
        return true;
      }
      return false;
    },
  });
  await h.runtime.resume();
  const cursor = h.runtime.historyCursor();
  await h.runtime.send({ clientMessageId: 'live-c0', text: 'fresh live' });
  const older = await drainHistory(h.runtime, cursor);
  assert.equal(older.length, 1);
  assert.equal(older[0].type, 'item.dropped');
  assert.equal(older[0].payload.reason, 'too_large');
});

test('reused turn ID without content evidence (/review, same-text live turn before item/*, or un-id item/*) keeps historical turn', async t => {
  const mkTurns = text => [
    { id: '1', status: 'completed', items: [userItem('h1-u', 'recent'), { id: 'h1-a', type: 'agentMessage', text: 'ok' }] },
    { id: '0', status: 'completed', items: [userItem('h0-u', text), { id: 'h0-a', type: 'agentMessage', text: 'old reply' }] },
  ];
  const makeCase = (threadId, text, extra) => createHistoryHarness(t, {
    threadId, turns: [], initialReplayLimit: 1,
    onRequest(msg, ctx) {
      if (extra && extra(msg, ctx) !== false) return true;
      if (msg.method !== 'thread/turns/list') return false;
      const rows = mkTurns(text);
      const data = !msg.params.cursor && msg.params.limit === 1 ? [rows[0]] : [rows[1]];
      ctx.send({ id: msg.id, result: { data, nextCursor: null } });
      return true;
    },
  });

  const rev = makeCase('reuse-review', 'old question', (msg, { send }) => {
    if (msg.method !== 'review/start') return false;
    send({ id: msg.id, result: { reviewThreadId: 'reuse-review', turn: { id: '0', status: 'inProgress' } } });
    return true;
  });
  await rev.runtime.resume();
  await rev.runtime.send({ clientMessageId: 'rev-1', text: '/review' });
  const revPage = await rev.runtime.loadOlderHistory({ cursor: 'page:stale-review', limit: 20 });
  assert.deepEqual(revPage.events.map(e => e.itemId), ['h0-u', 'h0-a']);

  const cont = makeCase('reuse-same-text', 'continue', (msg, { send }) => {
    if (msg.method !== 'turn/start') return false;
    send({ id: msg.id, result: { turn: { id: '0', status: 'inProgress' } } });
    send({ method: 'turn/started', params: { threadId: 'reuse-same-text', turn: { id: '0', status: 'inProgress' } } });
    return true;
  });
  await cont.runtime.resume();
  await cont.runtime.send({ clientMessageId: 'c-cont', text: 'continue' });
  const contPage = await cont.runtime.loadOlderHistory({ cursor: 'page:stale-cont', limit: 20 });
  assert.deepEqual(contPage.events.map(e => e.itemId), ['h0-u', 'h0-a']);

  const noId = makeCase('reuse-no-item-id', 'old');
  await noId.runtime.resume();
  noId.notify('item/started', { threadId: 'reuse-no-item-id', turnId: '0', item: { type: 'contextCompaction' } });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  const noIdPage = await noId.runtime.loadOlderHistory({ cursor: 'page:stale-no-id', limit: 20 });
  assert.deepEqual(noIdPage.events.map(e => e.itemId), ['h0-u', 'h0-a']);
});

test('oversized historical turn reusing live turn ID emits item.dropped on head recovery', async t => {
  let replayedHead = false;
  const h1 = createHistoryHarness(t, {
    threadId: 'reuse-over-head', turns: [], initialReplayLimit: 1,
    onRequest(msg, { send, sendOversized }) {
      if (msg.method === 'turn/start') {
        const u = userItem('live-u0', 'fresh live', msg.params.clientUserMessageId);
        const a = { id: 'live-a0', type: 'agentMessage', status: 'completed', text: 'reply' };
        send({ id: msg.id, result: { turn: { id: '0', status: 'inProgress' } } });
        send({ method: 'turn/started', params: { threadId: 'reuse-over-head', turn: { id: '0', status: 'inProgress' } } });
        send({ method: 'item/completed', params: { threadId: 'reuse-over-head', turnId: '0', item: { ...u, status: 'completed' } } });
        send({ method: 'item/completed', params: { threadId: 'reuse-over-head', turnId: '0', item: a } });
        send({ method: 'turn/completed', params: { threadId: 'reuse-over-head', turn: { id: '0', status: 'completed', items: [u, a] } } });
        return true;
      }
      if (msg.method !== 'thread/turns/list') return false;
      if (!replayedHead) {
        replayedHead = true;
        send({ id: msg.id, result: { data: [{ id: '1', status: 'completed', items: [userItem('h1-u', 'recent')] }], nextCursor: null } });
        return true;
      }
      if (msg.params.itemsView === 'notLoaded') {
        send({ id: msg.id, result: { data: [{ id: '0', status: 'completed', items: [] }], nextCursor: null } });
        return true;
      }
      sendOversized(msg.id);
      return true;
    },
  });
  await h1.runtime.resume();
  await h1.runtime.send({ clientMessageId: 'live-c0', text: 'fresh live' });
  const headPage = await h1.runtime.loadOlderHistory({ cursor: 'page:stale-over', limit: 20 });
  assert.deepEqual(headPage.events.map(e => e.type), ['item.dropped']);
});

test('32-RPC recovery checkpoint preserves matched live turns so oversized historical turn 0 emits item.dropped', async t => {
  let replayedBudget = false, turnNum = 0;
  const h2 = createHistoryHarness(t, {
    threadId: 'budget-live-used', turns: [], initialReplayLimit: 1,
    onRequest(msg, { send, sendOversized }) {
      if (msg.method === 'turn/start') {
        const n = turnNum++, tid = n === 0 ? '0' : `live-${n}`;
        const u = userItem(`live-u-${n}`, `fresh ${n}`, msg.params.clientUserMessageId);
        const a = { id: `live-a-${n}`, type: 'agentMessage', status: 'completed', text: 'done' };
        send({ id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
        send({ method: 'turn/started', params: { threadId: 'budget-live-used', turn: { id: tid, status: 'inProgress' } } });
        send({ method: 'item/completed', params: { threadId: 'budget-live-used', turnId: tid, item: { ...u, status: 'completed' } } });
        send({ method: 'item/completed', params: { threadId: 'budget-live-used', turnId: tid, item: a } });
        send({ method: 'turn/completed', params: { threadId: 'budget-live-used', turn: { id: tid, status: 'completed', items: [u, a] } } });
        return true;
      }
      if (msg.method !== 'thread/turns/list') return false;
      if (!replayedBudget) {
        replayedBudget = true;
        send({ id: msg.id, result: { data: [{ id: 'recent', status: 'completed', items: [userItem('r-u', 'recent')] }], nextCursor: null } });
        return true;
      }
      const idx = msg.params.cursor ? Number(msg.params.cursor.slice(2)) : 0;
      if (idx < 32) {
        const tid = idx === 0 ? '0' : `live-${idx}`;
        const items = [userItem(`live-u-${idx}`, `fresh ${idx}`), { id: `live-a-${idx}`, type: 'agentMessage', text: 'done' }];
        send({ id: msg.id, result: { data: [{ id: tid, status: 'completed', items }], nextCursor: `p:${idx + 1}` } });
        return true;
      }
      if (msg.params.itemsView === 'notLoaded') {
        send({ id: msg.id, result: { data: [{ id: '0', status: 'completed', items: [] }], nextCursor: null } });
        return true;
      }
      sendOversized(msg.id);
      return true;
    },
  });
  await h2.runtime.resume();
  for (let i = 0; i < 32; i++) await h2.runtime.send({ clientMessageId: `live-c-${i}`, text: `fresh ${i}` });
  const events = await drainHistory(h2.runtime, 'page:stale-budget', 1);
  assert.equal(events.some(e => e.type === 'item.dropped'), true);
});
