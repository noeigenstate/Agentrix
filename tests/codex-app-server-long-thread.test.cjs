const { test, resources } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createRpc, MAX_FRAME } = require('../electron/features/codex-app-server/codex-rpc.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');

function runtimeFixture(t, mode, owner = 'gui', extraSpec = {}) {
  const lifetime = resources(t), directory = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-codex-long-'));
  const log = path.join(directory, 'rpc.jsonl'), emitted = [], spec = { owner, agent: 'codex', projectId: 'p', terminalId: 't',
    providerSessionId: 'same-thread', runtimeSessionId: path.basename(directory), cwd: directory,
    env: { PATH: '', CODEX_HOME: directory, SYNTHETIC_CODEX_MODE: mode, SYNTHETIC_CODEX_LOG: log }, ...extraSpec };
  const stream = createEventStream(spec, event => emitted.push(event));
  const runtime = createCodexRuntime({ resolveExecutable: async () => 'synthetic-only', spawnProcess: (_file, _args, options) =>
    lifetime.child(spawn(process.execPath, [path.join(__dirname, 'fixtures/codex-app-server.cjs')], options)) }).create(spec, event => {
    stream.provider(event.providerSessionId); stream.turn(event.turnId);
    stream.publish(event.type, event.payload, { replay: event.replay, itemId: event.itemId });
  });
  lifetime.defer('remove synthetic profile', () => fs.rmSync(directory, { recursive: true, force: true }));
  lifetime.defer('close runtime', () => runtime.close());
  return { runtime, stream, emitted, calls: () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) };
}

for (const mode of ['long-many', 'long-large', 'long-huge']) test(`long thread ${mode} resumes with bounded replay, no input and no completion`, async t => {
  const f = runtimeFixture(t, mode); await f.runtime.resume();
  assert.equal(f.runtime.snapshot().state, 'idle');
  assert.equal(f.runtime.threadResponse.thread.id, 'same-thread'); assert.deepEqual(f.runtime.threadResponse.thread.turns, []);
  assert.equal(f.calls().find(call => call.method === 'thread/resume' && call.params.threadId).params.excludeTurns, true);
  const replay = f.emitted.filter(event => event.type === 'item.upsert');
  assert.ok(replay.length > 0 && replay.length <= 1000); assert.ok(replay.every(event => event.replay));
  assert.ok(Buffer.byteLength(JSON.stringify(f.stream.snapshot())) <= MAX_FRAME);
  assert.ok(Buffer.byteLength(JSON.stringify(replay)) <= MAX_FRAME);
  assert.equal(f.emitted.some(event => event.type === 'turn.started' || event.type === 'turn.completed' || event.type === 'input.receipt'), false);
  const pages = f.calls().filter(call => call.method === 'thread/turns/list');
  if (mode === 'long-many') { assert.equal(replay.length, 1000); assert.equal(pages.length, 20); assert.equal(replay[0].itemId, 'item-201'); assert.equal(replay.at(-1).itemId, 'item-1200'); }
  if (mode === 'long-large') { assert.equal(replay.at(-1).itemId, 'item-60'); }
  if (mode === 'long-huge') { assert.ok(pages.some(call => call.params.itemsView === 'notLoaded')); assert.equal(replay[0].itemId, 'item-1'); }
  assert.equal((await f.runtime.send({ clientMessageId: 'new-message', text: 'Only this new input' })).status, 'delivered');
});

test('dispatch resumes context without requesting or retaining history', async t => {
  const historyModule = require.resolve('../electron/features/codex-app-server/history-pages.cjs');
  const liveTurnsModule = require.resolve('../electron/features/codex-app-server/live-turns.cjs');
  delete require.cache[historyModule]; delete require.cache[liveTurnsModule];
  const f = runtimeFixture(t, 'long-large', 'dispatch'); await f.runtime.resume();
  assert.equal(f.calls().some(call => call.method === 'thread/turns/list' || call.method === 'thread/items/list'), false);
  assert.equal(f.emitted.some(event => event.type === 'item.upsert'), false);
  assert.equal(f.runtime.historyCursor(), null);
  assert.equal(require.cache[historyModule], undefined, 'dispatch resume must not load desktop history-pages.cjs');
  assert.equal(require.cache[liveTurnsModule], undefined, 'dispatch resume must not load desktop live-turns.cjs');
  assert.ok(Buffer.byteLength(JSON.stringify(f.runtime.threadResponse)) < 4096);
  assert.equal((await f.runtime.send({ clientMessageId: 'worker-new', text: 'Continue' })).status, 'delivered');
});

test('B9 a single huge turn does not leave the remaining six hundred short turns on one-item pages', async t => {
  const f = runtimeFixture(t, 'long-mixed'); await f.runtime.resume();
  const pages = f.calls().filter(call => call.method === 'thread/turns/list');
  assert.equal(f.emitted.filter(event => event.type === 'item.upsert').length, 599);
  assert.ok(pages.length < 60, `history requests: ${pages.length}`);
  assert.equal(pages.at(-1).params.limit, 50);
});

test('image-only Codex input contains the image without an invented text prompt', async t => {
  const f = runtimeFixture(t, 'long-many', 'dispatch'); await f.runtime.resume();
  await f.runtime.send({ clientMessageId: 'picture', text: '', images: ['data:image/png;base64,AAAA'] });
  const request = f.calls().find(call => call.method === 'turn/start' && call.params.input);
  assert.deepEqual(request.params.input.map(item => item.type), ['image']);
  await assert.rejects(f.runtime.send({ clientMessageId: 'empty', text: '', images: [] }), /invalid_input/);
});

function rpcFixture() {
  const child = new EventEmitter(), writes = [], notices = [], failures = [];
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin = new Writable({ write(chunk, _encoding, done) { writes.push(JSON.parse(chunk)); done(); } });
  return { child, writes, notices, failures, rpc: createRpc(child, { timeout: 2000, onNotification: (...args) => notices.push(args), onDisconnect: code => failures.push(code) }) };
}
test('history frames have a finite larger byte budget; UTF-8 is decoded once across chunk and line boundaries', async () => {
  const f = rpcFixture();
  try {
    const history = f.rpc.request('thread/turns/list', {});
    const text = '汉🙂'.repeat(700000), frame = Buffer.from(JSON.stringify({ id: '1', result: { text } }) + '\n');
    assert.ok(frame.length > 4 * 1024 * 1024 && frame.length < MAX_FRAME);
    for (let offset = 0; offset < frame.length; offset += 65533) f.child.stdout.write(frame.subarray(offset, offset + 65533));
    assert.equal((await history).text, text); assert.deepEqual(f.failures, []);
  } finally { f.rpc.close(); }
});
test('oversized history is drained without disconnect, replay or losing another response', async () => {
  const f = rpcFixture();
  try {
    const history = assert.rejects(f.rpc.request('thread/turns/list', {}), error => error.code === 'history_frame_limit' && !error.uncertain);
    const read = f.rpc.request('account/read', {});
    const header = Buffer.from('{"id":"1","result":{"text":"');
    for (const byte of header) f.child.stdout.write(Buffer.from([byte]));
    for (let i = 0; i < 65; i++) f.child.stdout.write(Buffer.alloc(1024 * 1024, 120));
    f.child.stdout.write('"}}\n{"id":"2","result":{"ok":true}}\n{"method":"notice","params":{}}\n');
    await history; assert.deepEqual(await read, { ok: true }); assert.deepEqual(f.failures, []); assert.equal(f.notices.length, 1); assert.equal(f.writes.length, 2);
  } finally { f.rpc.close(); }
});
for (const envelope of ['{"id":"1","result":{"text":"', '{"id":"unknown","result":{"text":"', '{"method":"notice","params":{"text":"'])
  test('unbound oversized frames drain without disconnect: ' + envelope, async () => {
    const f = rpcFixture();
    try {
      f.child.stdout.write(envelope); f.child.stdout.write(Buffer.alloc(MAX_FRAME + 1, 120));
      f.child.stdout.write('"}}\n{"method":"alive","params":{}}\n');
      assert.deepEqual(f.failures, []); assert.equal(f.notices.at(-1)[0], 'alive');
    } finally { f.rpc.close(); }
  });

test('initialReplayLimit stops Codex resume after two recent pages and loadOlderHistory pages back to item-1', async t => {
  const f = runtimeFixture(t, 'long-many', 'gui', { initialReplayLimit: 40 });
  await f.runtime.resume();
  assert.equal(f.runtime.snapshot().state, 'idle');
  const initialCalls = f.calls().filter(call => call.method === 'thread/turns/list');
  assert.equal(initialCalls.length, 2);
  const initialItems = f.emitted.filter(event => event.type === 'item.upsert');
  assert.equal(initialItems.length, 40);
  assert.equal(initialItems[0].itemId, 'item-1161');
  assert.equal(initialItems.at(-1).itemId, 'item-1200');
  let cursor = f.runtime.historyCursor();
  assert.ok(cursor);
  const allIds = initialItems.map(event => event.itemId);
  while (cursor) {
    const page = await f.runtime.loadOlderHistory({ cursor, limit: 100 });
    allIds.unshift(...page.events.map(event => event.itemId));
    cursor = page.nextCursor;
  }
  assert.equal(allIds.length, 1200);
  assert.equal(new Set(allIds).size, 1200);
  assert.equal(allIds[0], 'item-1');
  assert.equal(allIds.at(-1), 'item-1200');
});

test('initialReplayLimit with oversized turn drops the huge turn and loadOlderHistory reaches the start', async t => {
  const f = runtimeFixture(t, 'long-mixed', 'gui', { initialReplayLimit: 40 });
  await f.runtime.resume();
  assert.equal(f.runtime.snapshot().state, 'idle');
  assert.ok(f.emitted.some(event => event.type === 'item.dropped' && event.payload.reason === 'too_large' && event.replay));
  let cursor = f.runtime.historyCursor();
  assert.ok(cursor);
  const seen = f.emitted.filter(event => event.type === 'item.upsert').map(event => event.itemId);
  while (cursor) {
    const page = await f.runtime.loadOlderHistory({ cursor, limit: 100 });
    seen.unshift(...page.events.filter(event => event.type === 'item.upsert').map(event => event.itemId));
    cursor = page.nextCursor;
  }
  assert.equal(seen.length, 599);
  assert.equal(seen[0], 'item-1');
});

test('replayHistory and loadOlderHistory keep the prior cursor when a page truncates at the 4 MiB or 1000-item limit', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cursor-cap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const openPaged = (threadId, pages) => {
    const child = new EventEmitter(), emitted = [];
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
    child.stdin = new Writable({ write(chunk, _enc, done) {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.170.0', platformFamily: 'unix' } });
        else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
          send({ id, error: { code: -32602, message: 'missing threadId' } });
        } else if (method === 'thread/resume') {
          send({ id, result: { thread: { id: threadId, status: { type: 'idle' } }, cwd: dir,
            sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
        } else if (method === 'thread/turns/list') send({ id, result: pages[params.cursor || ''] });
        else if (id !== undefined) send({ id, result: {} });
      }
      done();
    } });
    const runtime = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} })
      .create({ owner: 'gui', cwd: dir, providerSessionId: threadId, initialReplayLimit: 1000, env: { CODEX_HOME: dir } },
        event => emitted.push(event));
    t.after(() => runtime.close());
    return { runtime, emitted };
  };

  // 1. 4 MiB byte cap: page 1 (~2.4 MiB) fits, page 2 truncates -> cursor stays at p2, then p3.
  const huge = '汉'.repeat(200000);
  const mkHuge = (offset, nextCursor) => ({
    data: Array.from({ length: 4 }, (_, i) => ({ id: `t-${offset - i}`, status: 'completed',
      items: [{ id: `i-${offset - i}`, type: 'agentMessage', text: huge }] })),
    nextCursor,
  });
  const byBytes = openPaged('bytes-thread', { '': mkHuge(12, 'p2'), p2: mkHuge(8, 'p3'), p3: mkHuge(4, null) });
  await byBytes.runtime.resume();
  assert.deepEqual(byBytes.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId), ['i-9', 'i-10', 'i-11', 'i-12']);
  assert.equal(byBytes.runtime.historyCursor(), 'p2');
  const older1 = await byBytes.runtime.loadOlderHistory({ cursor: 'p2', limit: 20 });
  assert.deepEqual(older1.events.map(e => e.itemId), ['i-5', 'i-6', 'i-7', 'i-8']);
  assert.equal(older1.nextCursor, 'p3');
  const older2 = await byBytes.runtime.loadOlderHistory({ cursor: older1.nextCursor, limit: 20 });
  assert.deepEqual(older2.events.map(e => e.itemId), ['i-1', 'i-2', 'i-3', 'i-4']);
  assert.equal(older2.nextCursor, null);

  // 2. 1000-item cap in both replayHistory and loadOlderHistory: cursor stays at truncated page without skipping.
  const mkBatch = (prefix, count, type, nextCursor) => ({
    data: [{ id: `turn-${prefix}`, status: 'completed',
      items: Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}`, type, text: 'x' })) }],
    nextCursor,
  });
  const byCount = openPaged('count-thread', {
    '': mkBatch('a', 600, 'agentMessage', 'c2'),
    c2: mkBatch('b', 300, 'reasoning', 'c3'),
    c3: mkBatch('c', 800, 'reasoning', 'c4'),
    c4: mkBatch('d', 10, 'agentMessage', null),
  });
  await byCount.runtime.resume();
  // Replay fits page '' (600) + page c2 (300) = 900, truncates on c3 (900 + 800 > 1000) -> cursor stays at c3.
  assert.equal(byCount.emitted.filter(e => e.type === 'item.upsert').length, 900);
  assert.equal(byCount.runtime.historyCursor(), 'c3');
  // loadOlderHistory from c2 fits c2 (300 < maxRaw 400), truncates on c3 (300 + 800 > 1000) -> nextCursor stays at c3.
  const countOlder = await byCount.runtime.loadOlderHistory({ cursor: 'c2', limit: 100 });
  assert.equal(countOlder.events.length, 300);
  assert.equal(countOlder.nextCursor, 'c3');
  const countPage3 = await byCount.runtime.loadOlderHistory({ cursor: countOlder.nextCursor, limit: 100 });
  assert.equal(countPage3.events.length, 800);
  assert.equal(countPage3.nextCursor, 'c4');
  const countFinal = await byCount.runtime.loadOlderHistory({ cursor: countPage3.nextCursor, limit: 100 });
  assert.equal(countFinal.events.length, 10);
  assert.equal(countFinal.nextCursor, null);
});

test('single page exceeding 1000 items or 4 MiB paginates intra-page cleanly in replayHistory and loadOlderHistory without loss, duplicates or loops', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-intrapage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const openPaged = (threadId, pages, initialReplayLimit = 1000) => {
    const child = new EventEmitter(), emitted = [], requests = [];
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
    child.stdin = new Writable({ write(chunk, _enc, done) {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.170.0', platformFamily: 'unix' } });
        else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
          send({ id, error: { code: -32602, message: 'missing threadId' } });
        } else if (method === 'thread/resume') {
          send({ id, result: { thread: { id: threadId, status: { type: 'idle' } }, cwd: dir,
            sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
        } else if (method === 'thread/turns/list') {
          requests.push(params);
          send({ id, result: typeof pages === 'function' ? pages(params) : pages[params.cursor || ''] });
        } else if (id !== undefined) send({ id, result: {} });
      }
      done();
    } });
    const runtime = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} })
      .create({ owner: 'gui', cwd: dir, providerSessionId: threadId, initialReplayLimit, env: { CODEX_HOME: dir } },
        event => emitted.push(event));
    t.after(() => runtime.close());
    return { runtime, emitted, requests };
  };
  const drainAll = async (runtime, initialIds, maxSteps = 20) => {
    const all = [...initialIds];
    let cursor = runtime.historyCursor(), steps = 0;
    while (cursor) {
      assert.ok(++steps <= maxSteps, `pagination exceeded ${maxSteps} steps (possible loop)`);
      const page = await runtime.loadOlderHistory({ cursor, limit: 100 });
      all.unshift(...page.events.filter(e => e.type === 'item.upsert').map(e => e.itemId));
      cursor = page.nextCursor;
    }
    return { all, steps };
  };

  // 1. replayHistory: first page itself has 2350 items across 4 turns (>1000 items) + older page with 50 items.
  // Chronological order: older 0..49, then page0 turns oldest->newest (turn3: 50..349, turn2: 350..949, turn1: 950..1549, turn0: 1550..2399).
  const mkItems = (from, count, text = 'x') => Array.from({ length: count }, (_, i) => ({ id: `item-${from + i}`, type: 'agentMessage', text }));
  const expectedCount = Array.from({ length: 2400 }, (_, i) => `item-${i}`);
  const countCase = openPaged('single-page-count', {
    '': {
      data: [
        { id: 't0', status: 'completed', items: mkItems(1550, 850) },
        { id: 't1', status: 'completed', items: mkItems(950, 600) },
        { id: 't2', status: 'completed', items: mkItems(350, 600) },
        { id: 't3', status: 'completed', items: mkItems(50, 300) },
      ],
      nextCursor: 'older',
    },
    older: { data: [{ id: 't-old', status: 'completed', items: mkItems(0, 50) }], nextCursor: null },
  });
  await countCase.runtime.resume();
  const initialCount = countCase.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
  assert.equal(initialCount.length, 1000);
  assert.ok(countCase.runtime.historyCursor(), 'first truncated page must return a resumable cursor');
  const drainedCount = await drainAll(countCase.runtime, initialCount);
  assert.equal(drainedCount.all.length, 2400);
  assert.equal(new Set(drainedCount.all).size, 2400);
  assert.deepEqual(drainedCount.all, expectedCount);

  // 2. replayHistory: first page itself exceeds 4 MiB (10 turns x ~600 KiB) + older page with 3 turns.
  const huge = '汉'.repeat(200000);
  const expectedBytes = Array.from({ length: 13 }, (_, i) => `b-${i}`);
  const bytesCase = openPaged('single-page-bytes', {
    '': {
      data: Array.from({ length: 10 }, (_, idx) => ({ id: `tb-${12 - idx}`, status: 'completed',
        items: [{ id: `b-${12 - idx}`, type: 'agentMessage', text: huge }] })),
      nextCursor: 'b-old',
    },
    'b-old': {
      data: Array.from({ length: 3 }, (_, idx) => ({ id: `tb-${2 - idx}`, status: 'completed',
        items: [{ id: `b-${2 - idx}`, type: 'agentMessage', text: huge }] })),
      nextCursor: null,
    },
  });
  await bytesCase.runtime.resume();
  const initialBytes = bytesCase.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
  assert.ok(initialBytes.length > 0 && initialBytes.length < 10);
  assert.ok(bytesCase.runtime.historyCursor(), 'first byte-truncated page must return a resumable cursor');
  const drainedBytes = await drainAll(bytesCase.runtime, initialBytes);
  assert.deepEqual(drainedBytes.all, expectedBytes);

  // 3. loadOlderHistory: page 0 small -> page c1 (>1000 items, hits before>0 rollback then before===0 split) -> c2 (>4 MiB) -> c3 final.
  const mixedCase = openPaged('load-older-oversized', {
    '': { data: [{ id: 'tm-top', status: 'completed', items: mkItems(2225, 200) }], nextCursor: 'c1' },
    c1: { data: [{ id: 'tm-c1', status: 'completed', items: mkItems(25, 2200) }], nextCursor: 'c2' },
    c2: {
      data: Array.from({ length: 10 }, (_, idx) => ({ id: `tm-c2-${24 - idx}`, status: 'completed',
        items: [{ id: `item-${24 - idx}`, type: 'agentMessage', text: huge }] })),
      nextCursor: 'c3',
    },
    c3: { data: [{ id: 'tm-c3', status: 'completed', items: mkItems(0, 15) }], nextCursor: null },
  });
  await mixedCase.runtime.resume();
  const mixedInitial = mixedCase.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
  assert.equal(mixedInitial.length, 200);
  assert.equal(mixedCase.runtime.historyCursor(), 'c1');
  const drainedMixed = await drainAll(mixedCase.runtime, mixedInitial);
  const expectedMixed = Array.from({ length: 2425 }, (_, i) => `item-${i}`);
  assert.equal(drainedMixed.all.length, 2425);
  assert.equal(new Set(drainedMixed.all).size, 2425);
  assert.deepEqual(drainedMixed.all, expectedMixed);

  // 4. Single item > 4 MiB (fileChange with many large diffs) never loops forever and preserves surrounding items.
  const bigChanges = Array.from({ length: 20 }, (_, i) => ({ path: `f${i}.txt`, kind: 'update', diff: 'a'.repeat(250000) }));
  const giantCase = openPaged('single-giant-item', {
    '': {
      data: [{
        id: 'tg', status: 'completed',
        items: [
          { id: 'before-giant', type: 'agentMessage', text: 'older' },
          { id: 'giant-fc', type: 'fileChange', changes: bigChanges },
          { id: 'after-giant', type: 'agentMessage', text: 'newer' },
        ],
      }],
      nextCursor: null,
    },
  });
  await giantCase.runtime.resume();
  const giantInitial = giantCase.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
  const drainedGiant = await drainAll(giantCase.runtime, giantInitial);
  assert.deepEqual(drainedGiant.all, ['before-giant', 'after-giant']);

  // 5. Limit-honoring server: replayHistory uses limit=50 while loadOlderHistory asks limit=10; intra-page resume preserves usedLimit=50.
  const turnsDesc = Array.from({ length: 65 }, (_, idx) => {
    const turnNum = 64 - idx;
    return { id: `lt-${turnNum}`, status: 'completed', items: mkItems(turnNum * 30, 30) };
  });
  const limitCase = openPaged('limit-honoring', params => {
    const offset = params.cursor ? Number(params.cursor.slice(2)) : 0;
    const slice = turnsDesc.slice(offset, offset + params.limit);
    const next = offset + slice.length < turnsDesc.length ? `o:${offset + slice.length}` : null;
    return { data: slice, nextCursor: next };
  }, undefined);
  await limitCase.runtime.resume();
  const limitAll = limitCase.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
  let limCursor = limitCase.runtime.historyCursor(), limSteps = 0;
  while (limCursor) {
    assert.ok(++limSteps <= 20);
    const page = await limitCase.runtime.loadOlderHistory({ cursor: limCursor, limit: 10 });
    limitAll.unshift(...page.events.filter(e => e.type === 'item.upsert').map(e => e.itemId));
    limCursor = page.nextCursor;
  }
  assert.equal(limitAll.length, 65 * 30);
  assert.equal(new Set(limitAll).size, 65 * 30);
  assert.deepEqual(limitAll, Array.from({ length: 65 * 30 }, (_, i) => `item-${i}`));
});

test('identity-based intra-page cursors survive head inserts, deletes, mid-turn edits and halved limit retries without loss or duplicates', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-id-cursor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mkItems = (prefix, count, text = 'x') => Array.from({ length: count }, (_, i) => ({ id: `${prefix}-i${i}`, type: 'agentMessage', text }));
  const openDynamic = (threadId, handler, initialReplayLimit) => {
    const child = new EventEmitter(), emitted = [], requests = [];
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
    child.stdin = new Writable({ write(chunk, _enc, done) {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.170.0', platformFamily: 'unix' } });
        else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
          send({ id, error: { code: -32602, message: 'missing threadId' } });
        } else if (method === 'thread/resume') {
          send({ id, result: { thread: { id: threadId, status: { type: 'idle' } }, cwd: dir,
            sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
        } else if (method === 'thread/turns/list') {
          requests.push(params);
          const reply = handler(params, requests.length);
          if (reply.oversized) {
            // Emit a >64 MiB frame to trigger history_frame_limit and halved-limit retry (H7).
            child.stdout.write(`{"id":${JSON.stringify(id)},"result":{"text":"`);
            const chunkBuf = Buffer.alloc(1024 * 1024, 120);
            for (let k = 0; k < 65; k++) child.stdout.write(chunkBuf);
            child.stdout.write('"}}\n');
          } else send({ id, result: reply });
        } else if (id !== undefined) send({ id, result: {} });
      }
      done();
    } });
    const runtime = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} })
      .create({ owner: 'gui', cwd: dir, providerSessionId: threadId, initialReplayLimit, env: { CODEX_HOME: dir } },
        event => emitted.push(event));
    t.after(() => runtime.close());
    return { runtime, emitted, requests };
  };
  const drain = async (runtime, initialIds, limit = 100, maxSteps = 30) => {
    const all = [...initialIds], pages = [];
    let cursor = runtime.historyCursor(), steps = 0;
    while (cursor) {
      assert.ok(++steps <= maxSteps, `pagination exceeded ${maxSteps} steps`);
      const page = await runtime.loadOlderHistory({ cursor, limit });
      const ids = page.events.filter(e => e.type === 'item.upsert').map(e => e.itemId);
      pages.push(ids);
      all.unshift(...ids);
      cursor = page.nextCursor;
    }
    return { all, pages, steps };
  };
  const sliceDesc = (turns, params) => {
    const offset = params.cursor ? Number(params.cursor.slice(2)) : 0;
    const data = turns.slice(offset, offset + params.limit);
    const nextCursor = offset + data.length < turns.length ? `o:${offset + data.length}` : null;
    return { data, nextCursor };
  };

  // H4 + H4b: New turns inserted at head (first mildly within page, then 60 turns pushing anchor to next page).
  {
    const turns = Array.from({ length: 12 }, (_, idx) => {
      const n = 11 - idx;
      return { id: `t-${n}`, status: 'completed', items: mkItems(`t-${n}`, 150) };
    });
    const expectedOld = turns.slice().reverse().flatMap(turn => turn.items.map(item => item.id));
    let phase = 0;
    const f = openDynamic('h4-h4b', params => {
      if (phase === 1) {
        phase = 2;
        turns.unshift({ id: 't-new-0', status: 'completed', items: mkItems('t-new-0', 5) });
      } else if (phase === 2 && !params.cursor) {
        // Already shifted once; next test inserts 60 turns before second load.
      }
      return sliceDesc(turns, params);
    });
    await f.runtime.resume();
    const initial = f.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
    assert.equal(initial.length, 1000);
    assert.ok(f.runtime.historyCursor()?.startsWith('page:'));
    phase = 1;
    const firstOlder = await f.runtime.loadOlderHistory({ cursor: f.runtime.historyCursor(), limit: 100 });
    const firstOlderIds = firstOlder.events.map(e => e.itemId);
    assert.equal(firstOlderIds.some(id => initial.includes(id)), false, 'H4: must not re-emit already shown items');
    assert.equal(firstOlderIds.some(id => id.startsWith('t-new-')), false, 'H4: must not emit newly inserted head turns as older history');
    const combined = [...firstOlderIds, ...initial];
    assert.deepEqual(combined, expectedOld);
    assert.equal(firstOlder.nextCursor, null);

    // H4b: 60 new turns inserted at head push anchor onto a subsequent page (>50 limit).
    const turnsB = Array.from({ length: 8 }, (_, idx) => {
      const n = 7 - idx;
      return { id: `b-${n}`, status: 'completed', items: mkItems(`b-${n}`, 200) };
    });
    const expectedB = turnsB.slice().reverse().flatMap(turn => turn.items.map(item => item.id));
    const fb = openDynamic('h4b-many-inserts', params => sliceDesc(turnsB, params));
    await fb.runtime.resume();
    const initB = fb.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
    assert.equal(initB.length, 1000);
    for (let k = 0; k < 60; k++) turnsB.unshift({ id: `new-${k}`, status: 'completed', items: [{ id: `new-item-${k}`, type: 'agentMessage', text: 'n' }] });
    const drainedB = await drain(fb.runtime, initB);
    assert.deepEqual(drainedB.all, expectedB);
  }

  // H4c: Head turns deleted (both anchor survives at lower index AND anchor itself deleted -> fallback to remainingTurnIds).
  {
    const turns = Array.from({ length: 10 }, (_, idx) => {
      const n = 9 - idx;
      return { id: `d-${n}`, status: 'completed', items: mkItems(`d-${n}`, 150) };
    });
    const f = openDynamic('h4c-head-delete', params => sliceDesc(turns, params));
    await f.runtime.resume();
    const init = f.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
    assert.equal(init.length, 1000); // d-9..d-4 (900) + newest 100 of d-3
    // Delete d-9 (head turn before anchor d-3): remaining 50 items of d-3 + d-2..d-0 must all arrive.
    turns.shift();
    const drained = await drain(f.runtime, init);
    const expected = ['d-0', 'd-1', 'd-2', 'd-3', 'd-4', 'd-5', 'd-6', 'd-7', 'd-8', 'd-9']
      .flatMap(id => mkItems(id, 150).map(item => item.id));
    assert.deepEqual(drained.all, expected);

    // Anchor turn itself deleted -> resume from first surviving turn in remainingTurnIds.
    const turns2 = Array.from({ length: 6 }, (_, idx) => {
      const n = 5 - idx;
      return { id: `a-${n}`, status: 'completed', items: mkItems(`a-${n}`, 300) };
    });
    const f2 = openDynamic('h4c-anchor-delete', params => sliceDesc(turns2, params));
    await f2.runtime.resume();
    const init2 = f2.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
    assert.equal(init2.length, 1000); // a-5, a-4, a-3 (900) + newest 100 of a-2 (anchor is a-2)
    // Delete a-2 (the anchor turn itself!). Surviving older turns are a-1, a-0.
    turns2.splice(turns2.findIndex(turn => turn.id === 'a-2'), 1);
    const drained2 = await drain(f2.runtime, init2);
    const older2 = drained2.all.slice(0, drained2.all.length - init2.length);
    const expectedOlder2 = ['a-0', 'a-1'].flatMap(id => mkItems(id, 300).map(item => item.id));
    assert.deepEqual(older2, expectedOlder2);

    // Anchor + all remaining turns on that page deleted -> falls back to that page's nextCursor.
    const pages3 = {
      '': {
        data: [
          { id: 'x-top', status: 'completed', items: mkItems('x-top', 1100) },
          { id: 'x-rem', status: 'completed', items: mkItems('x-rem', 10) },
        ],
        nextCursor: 'older-page',
      },
      'older-page': { data: [{ id: 'x-old', status: 'completed', items: mkItems('x-old', 5) }], nextCursor: null },
    };
    const f3 = openDynamic('h4c-all-page-deleted', params => pages3[params.cursor || '']);
    await f3.runtime.resume();
    const init3 = f3.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
    assert.equal(init3.length, 1000);
    // Wipe both x-top and x-rem from page ''.
    pages3[''] = { data: [{ id: 'x-brand-new', status: 'completed', items: [{ id: 'bn-0', type: 'agentMessage', text: 'n' }] }], nextCursor: 'older-page' };
    const drained3 = await drain(f3.runtime, init3);
    const older3 = drained3.all.slice(0, drained3.all.length - init3.length);
    assert.deepEqual(older3, mkItems('x-old', 5).map(item => item.id));
  }

  // H5 + H6: Anchor turn has a newer item inserted (H5) or its latest/anchor item deleted (H6).
  {
    const bigText = '汉'.repeat(200000); // ~600 KiB per item -> 6 items fit in 4 MiB (~3.6 MiB), 7th truncates
    const mkTurn = (id, count) => ({ id, status: 'completed', items: Array.from({ length: count }, (_, i) => ({ id: `item-${i}`, type: 'agentMessage', text: bigText })) });
    // H5: insert newer item-10 into anchor turn before paging -> must not duplicate item-4.
    const pageH5 = { data: [mkTurn('t-h5', 10)], nextCursor: null };
    const f5 = openDynamic('h5-item-insert', () => pageH5);
    await f5.runtime.resume();
    const init5 = f5.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
    assert.equal(init5.length, 6); // item-4..item-9 (anchor item is item-4)
    pageH5.data[0].items.push({ id: 'item-10', type: 'agentMessage', text: bigText });
    const drained5 = await drain(f5.runtime, init5);
    assert.deepEqual(drained5.all, Array.from({ length: 10 }, (_, i) => `item-${i}`));

    // H6a: delete newest item-9 (before anchor item-4) -> must not miss item-3.
    const pageH6a = { data: [mkTurn('t-h6a', 10)], nextCursor: null };
    const f6a = openDynamic('h6a-item-delete', () => pageH6a);
    await f6a.runtime.resume();
    const init6a = f6a.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
    assert.equal(init6a.length, 6); // item-4..item-9
    pageH6a.data[0].items.pop(); // remove item-9
    const drained6a = await drain(f6a.runtime, init6a);
    assert.deepEqual(drained6a.all, Array.from({ length: 10 }, (_, i) => `item-${i}`));

    // H6b: delete the anchor item-4 itself -> must resume at item-3 via remainingItemIds without skipping!
    const pageH6b = { data: [mkTurn('t-h6b', 10)], nextCursor: null };
    const f6b = openDynamic('h6b-anchor-item-delete', () => pageH6b);
    await f6b.runtime.resume();
    const init6b = f6b.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
    assert.equal(init6b.length, 6); // item-4..item-9, anchor is item-4
    pageH6b.data[0].items.splice(4, 1); // delete item-4 itself
    const drained6b = await drain(f6b.runtime, init6b);
    assert.deepEqual(drained6b.all, Array.from({ length: 10 }, (_, i) => `item-${i}`));
  }

  // H7: Retry hits history_frame_limit and halves usedLimit 50 -> 25; must continue by turn/item ID with zero skips or dupes.
  {
    const turns = Array.from({ length: 55 }, (_, idx) => {
      const n = 54 - idx;
      return { id: `h7-t${n}`, status: 'completed', items: mkItems(`h7-t${n}`, 30) };
    });
    const expected = turns.slice().reverse().flatMap(turn => turn.items.map(item => item.id));
    let failOver25 = false;
    const f7 = openDynamic('h7-halved-limit', params => {
      if (failOver25 && params.limit > 25) return { oversized: true };
      return sliceDesc(turns, params);
    });
    await f7.runtime.resume();
    const init7 = f7.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
    assert.equal(init7.length, 1000);
    failOver25 = true;
    const drained7 = await drain(f7.runtime, init7);
    assert.equal(drained7.all.length, expected.length);
    assert.equal(new Set(drained7.all).size, expected.length);
    assert.deepEqual(drained7.all, expected);
  }
});

test('stale or evicted page: cursors recover from newest page, skip delivered pages, refresh LRU and propagate real errors', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cursor-lru-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const requests = [], emitted = [];
  let failRpc = null;
  const mkPage = (idx) => ({
    data: [{
      id: `p${idx}-t0`, status: 'completed',
      items: Array.from({ length: 1005 }, (_, j) => ({ id: `p${idx}-i${j}`, type: 'agentMessage', text: 'x' })),
    }],
    nextCursor: idx < 300 ? `rpc-${idx + 1}` : null,
  });
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
  child.stdin = new Writable({ write(chunk, _enc, done) {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.170.0', platformFamily: 'unix' } });
      else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
        send({ id, error: { code: -32602, message: 'missing threadId' } });
      } else if (method === 'thread/resume') {
        send({ id, result: { thread: { id: 'lru-thread', status: { type: 'idle' } }, cwd: dir,
          sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
      } else if (method === 'thread/turns/list') {
        requests.push(params.cursor ?? null);
        if (failRpc) { send({ id, error: failRpc }); continue; }
        const idx = params.cursor ? Number(params.cursor.replace('rpc-', '')) : 0;
        send({ id, result: mkPage(idx) });
      } else if (id !== undefined) send({ id, result: {} });
    }
    done();
  } });
  const runtime = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} })
    .create({ owner: 'gui', cwd: dir, providerSessionId: 'lru-thread', env: { CODEX_HOME: dir } }, event => emitted.push(event));
  t.after(() => runtime.close());
  await runtime.resume();

  // H1: Unknown page: token is never sent to RPC; recovers from newest page and returns a valid resumable cursor.
  const firstToken = runtime.historyCursor();
  assert.ok(firstToken?.startsWith('page:'));
  const beforeUnknown = requests.length;
  const recovered = await runtime.loadOlderHistory({ cursor: 'page:stale-unknown-uuid', limit: 20 });
  assert.ok(requests.length > beforeUnknown, 'recovery must fetch from newest page');
  assert.equal(requests[beforeUnknown], null, 'recovery starts from cursor null');
  assert.equal(requests.some(c => typeof c === 'string' && c.startsWith('page:')), false, 'H1: never send page: to RPC');
  assert.ok(recovered.events.some(e => e.itemId === 'p0-i0'), 'recovery reaches undelivered items of page 0');
  assert.ok(recovered.nextCursor && !recovered.nextCursor.includes('stale-unknown-uuid'));

  // Real RPC error propagates during stale-cursor recovery instead of being swallowed.
  failRpc = { code: -32000, message: 'connection broken' };
  await assert.rejects(runtime.loadOlderHistory({ cursor: 'page:stale-unknown-uuid', limit: 20 }), error => error.code === -32000);
  failRpc = null;

  // H2: Create 255 more page: tokens (total 256), reuse firstToken, then add 1 more -> tokens[1] evicted, firstToken survives!
  const tokens = [firstToken];
  for (let i = 1; i <= 255; i++) {
    const page = await runtime.loadOlderHistory({ cursor: `rpc-${i}`, limit: 20 });
    assert.ok(page.nextCursor?.startsWith('page:'));
    tokens.push(page.nextCursor);
  }
  const reused = await runtime.loadOlderHistory({ cursor: firstToken, limit: 20 });
  assert.equal(reused.events.length, 5);
  const extra = await runtime.loadOlderHistory({ cursor: 'rpc-256', limit: 20 });
  assert.ok(extra.nextCursor?.startsWith('page:'));
  const beforeHit = requests.length;
  const stillWorks = await runtime.loadOlderHistory({ cursor: firstToken, limit: 5 });
  assert.equal(stillWorks.events.length, 5, 'H2: reused token must remain valid after 256+ allocations');
  assert.equal(requests.length - beforeHit, 1, 'H2: valid cached token resolves directly without restarting');
  const beforeEvicted = requests.length;
  const evictedRecovery = await runtime.loadOlderHistory({ cursor: tokens[1], limit: 20 });
  assert.equal(requests[beforeEvicted], null, 'evicted page: token recovers from newest page');
  assert.equal(requests.some(c => typeof c === 'string' && c.startsWith('page:')), false, 'never send evicted page: to RPC');
  assert.ok(evictedRecovery.nextCursor, 'evicted recovery returns a fresh valid cursor');
});

test('stale page: recovery skips already-delivered whole pages in one call and caps requests with a resumable cursor', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stale-skip-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const requests = [], emitted = [];
  // 45 pages of 20 items each (900 items total).
  const totalPages = 45, pageSize = 20;
  const turns = Array.from({ length: totalPages * pageSize }, (_, idx) => {
    const n = totalPages * pageSize - 1 - idx;
    return { id: `t-${n}`, status: 'completed', items: [{ id: `m-${n}`, type: 'agentMessage', text: `msg ${n}` }] };
  });
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
  child.stdin = new Writable({ write(chunk, _enc, done) {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.170.0', platformFamily: 'unix' } });
      else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
        send({ id, error: { code: -32602, message: 'missing threadId' } });
      } else if (method === 'thread/resume') {
        send({ id, result: { thread: { id: 'skip-thread', status: { type: 'idle' } }, cwd: dir,
          sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
      } else if (method === 'thread/turns/list') {
        requests.push(params);
        const offset = params.cursor ? Number(params.cursor.slice(2)) : 0;
        const data = turns.slice(offset, offset + params.limit);
        const nextCursor = offset + data.length < turns.length ? `o:${offset + data.length}` : null;
        send({ id, result: { data, nextCursor } });
      } else if (id !== undefined) send({ id, result: {} });
    }
    done();
  } });
  const runtime = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} })
    .create({ owner: 'gui', cwd: dir, providerSessionId: 'skip-thread', initialReplayLimit: 40, env: { CODEX_HOME: dir } },
      event => emitted.push(event));
  t.after(() => runtime.close());
  await runtime.resume();
  assert.equal(emitted.filter(e => e.type === 'item.upsert').length, 40); // pages 0..1 (m-860..m-899)
  // Deliver page 2 (m-840..m-859) normally.
  const p2 = await runtime.loadOlderHistory({ cursor: runtime.historyCursor(), limit: 20 });
  assert.equal(p2.events[0].itemId, 'm-840');
  // Now pass an unknown page: cursor -> skips pages 0, 1, 2 in one call and immediately returns page 3 (m-820..m-839)!
  const before = requests.length;
  const recovered = await runtime.loadOlderHistory({ cursor: 'page:evicted-mid-session', limit: 20 });
  assert.equal(requests.length - before, 4, 'reads pages 0..2 (skipped) + page 3 (returned)');
  assert.deepEqual(recovered.events.map(e => e.itemId), Array.from({ length: 20 }, (_, i) => `m-${820 + i}`));
  assert.equal(recovered.nextCursor, 'o:80');

  // Deliver pages 4..39 so 40 pages total are delivered, then test stale recovery respects request cap and still reaches m-0!
  let cur = recovered.nextCursor;
  for (let p = 4; p < 40; p++) {
    const res = await runtime.loadOlderHistory({ cursor: cur, limit: 20 });
    cur = res.nextCursor;
  }
  const beforeCap = requests.length;
  const capped = await runtime.loadOlderHistory({ cursor: 'page:evicted-deep', limit: 20 });
  assert.ok(requests.length - beforeCap <= 32, `stale recovery exceeded request cap: ${requests.length - beforeCap}`);
  assert.ok(capped.nextCursor, 'must return resumable cursor when hitting request cap');
  const seen = new Set(capped.events.map(e => e.itemId));
  let next = capped.nextCursor;
  while (next) {
    const res = await runtime.loadOlderHistory({ cursor: next, limit: 20 });
    for (const ev of res.events) seen.add(ev.itemId);
    next = res.nextCursor;
  }
  assert.equal(seen.has('m-0'), true, 'continuing from capped cursor must reach oldest message m-0');
});

test('anchor turn with id-less delivered items does not skip remaining items in that turn', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-noid-anchor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const huge = '汉'.repeat(200000); // ~600 KiB -> 6 items fit in 4 MiB, 7th truncates
  const openOnce = (threadId, page) => {
    const child = new EventEmitter(), emitted = [];
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
    child.stdin = new Writable({ write(chunk, _enc, done) {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.170.0', platformFamily: 'unix' } });
        else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
          send({ id, error: { code: -32602, message: 'missing threadId' } });
        } else if (method === 'thread/resume') {
          send({ id, result: { thread: { id: threadId, status: { type: 'idle' } }, cwd: dir,
            sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
        } else if (method === 'thread/turns/list') send({ id, result: page });
        else if (id !== undefined) send({ id, result: {} });
      }
      done();
    } });
    const runtime = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} })
      .create({ owner: 'gui', cwd: dir, providerSessionId: threadId, env: { CODEX_HOME: dir } }, event => emitted.push(event));
    t.after(() => runtime.close());
    return { runtime, emitted };
  };

  // Case 1 (E3): newest 6 items lack id (~3.6 MiB), 7th ('older-b', ~600 KiB) truncates at 4 MiB -> 'older-a' and 'older-b' remain.
  const page1 = {
    data: [{
      id: 'turn-noid', status: 'completed',
      items: [
        { id: 'older-a', type: 'agentMessage', text: 'first' },
        { id: 'older-b', type: 'agentMessage', text: huge },
        ...Array.from({ length: 6 }, () => ({ type: 'agentMessage', text: huge })),
      ],
    }],
    nextCursor: null,
  };
  const f1 = openOnce('noid-1', page1);
  await f1.runtime.resume();
  assert.equal(f1.emitted.filter(e => e.type === 'item.upsert').length, 6);
  assert.ok(f1.runtime.historyCursor()?.startsWith('page:'));
  const older1 = await f1.runtime.loadOlderHistory({ cursor: f1.runtime.historyCursor(), limit: 20 });
  assert.deepEqual(older1.events.map(e => e.itemId), ['older-a', 'older-b']);
  assert.equal(older1.nextCursor, null);

  // Case 2: leading unnamed item in remaining slice + all-unnamed turn both keep remaining items.
  const page2 = {
    data: [{
      id: 'turn-mixed-noid', status: 'completed',
      items: [
        { id: 'oldest-id', type: 'agentMessage', text: 'oldest' },
        { type: 'agentMessage', text: huge },
        ...Array.from({ length: 6 }, () => ({ type: 'agentMessage', text: huge })),
      ],
    }],
    nextCursor: null,
  };
  const f2 = openOnce('noid-2', page2);
  await f2.runtime.resume();
  const older2 = await f2.runtime.loadOlderHistory({ cursor: f2.runtime.historyCursor(), limit: 20 });
  assert.deepEqual(older2.events.map(e => e.payload.content.text), ['oldest', huge]);

  const page3 = {
    data: [{
      id: 'turn-all-noid', status: 'completed',
      items: [
        { type: 'agentMessage', text: 'rem-0' },
        { type: 'agentMessage', text: huge },
        ...Array.from({ length: 6 }, () => ({ type: 'agentMessage', text: huge })),
      ],
    }],
    nextCursor: null,
  };
  const f3 = openOnce('noid-3', page3);
  await f3.runtime.resume();
  const older3 = await f3.runtime.loadOlderHistory({ cursor: f3.runtime.historyCursor(), limit: 20 });
  assert.deepEqual(older3.events.map(e => e.payload.content.text), ['rem-0', huge]);
});

test('loadOlderHistory caps total RPCs including halved-limit retries and resumes from checkpoint without losing items', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rpc-cap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mkItems = (prefix, count) => Array.from({ length: count }, (_, i) => ({ id: `${prefix}-i${i}`, type: 'agentMessage', text: 'x' }));
  const openDynamic = (threadId, handler) => {
    const child = new EventEmitter(), emitted = [], requests = [];
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
    child.stdin = new Writable({ write(chunk, _enc, done) {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.170.0', platformFamily: 'unix' } });
        else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
          send({ id, error: { code: -32602, message: 'missing threadId' } });
        } else if (method === 'thread/resume') {
          send({ id, result: { thread: { id: threadId, status: { type: 'idle' } }, cwd: dir,
            sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
        } else if (method === 'thread/turns/list') {
          requests.push(params);
          const reply = handler(params);
          if (reply.oversized) {
            child.stdout.write(`{"id":${JSON.stringify(id)},"result":{"text":"`);
            const buf = Buffer.alloc(1024 * 1024, 120);
            for (let k = 0; k < 65; k++) child.stdout.write(buf);
            child.stdout.write('"}}\n');
          } else send({ id, result: reply });
        } else if (id !== undefined) send({ id, result: {} });
      }
      done();
    } });
    const runtime = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} })
      .create({ owner: 'gui', cwd: dir, providerSessionId: threadId, env: { CODEX_HOME: dir } }, event => emitted.push(event));
    t.after(() => runtime.close());
    return { runtime, emitted, requests };
  };

  // 1. E1b: 18 head inserts + limit > 1 always hits 65 MiB frame limit -> each call stays <= 32 RPCs and loses nothing!
  {
    const turns = [
      { id: 'orig-1', status: 'completed', items: mkItems('orig-1', 600) },
      { id: 'orig-0', status: 'completed', items: mkItems('orig-0', 600) },
    ];
    const expected = [...mkItems('orig-0', 600), ...mkItems('orig-1', 600)].map(i => i.id);
    let oversizedAfterResume = false;
    const f = openDynamic('e1b-halved-cap', params => {
      if (oversizedAfterResume && params.limit > 1) return { oversized: true };
      const offset = params.cursor ? Number(params.cursor.slice(2)) : 0;
      const data = turns.slice(offset, offset + params.limit);
      return { data, nextCursor: offset + data.length < turns.length ? `o:${offset + data.length}` : null };
    });
    await f.runtime.resume();
    const init = f.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
    assert.equal(init.length, 1000);
    for (let k = 0; k < 18; k++) turns.unshift({ id: `head-${k}`, status: 'completed', items: [{ id: `h-${k}`, type: 'agentMessage', text: 'n' }] });
    oversizedAfterResume = true;
    const all = [...init];
    let cursor = f.runtime.historyCursor(), steps = 0;
    while (cursor) {
      assert.ok(++steps <= 20, 'must terminate cleanly');
      const before = f.requests.length;
      const page = await f.runtime.loadOlderHistory({ cursor, limit: 100 });
      assert.ok(f.requests.length - before <= 32, `single loadOlderHistory exceeded 32 RPCs: ${f.requests.length - before}`);
      all.unshift(...page.events.filter(e => e.type === 'item.upsert').map(e => e.itemId));
      cursor = page.nextCursor;
    }
    assert.deepEqual(all, expected);
  }

  // 2. E1c (opaque cursors): 40 opaque head pages push anchor past 32-RPC cap -> checkpoint resumes without dropping 500 unemitted items!
  {
    const origPage = {
      data: [{ id: 'op-t0', status: 'completed', items: mkItems('op-t0', 1500) }],
      nextCursor: 'op-older',
    };
    const olderPage = {
      data: [{ id: 'op-old', status: 'completed', items: mkItems('op-old', 10) }],
      nextCursor: null,
    };
    let shifted = false;
    const pages = { '': origPage, 'op-older': olderPage };
    const f = openDynamic('e1c-opaque-cap', params => {
      const key = params.cursor || '';
      if (!shifted) return pages[key];
      if (key === '') return { data: [{ id: 'ins-0', status: 'completed', items: [{ id: 'ins-i0', type: 'agentMessage', text: 'n' }] }], nextCursor: 'ins:1' };
      if (key.startsWith('ins:')) {
        const n = Number(key.slice(4));
        if (n < 40) return { data: [{ id: `ins-${n}`, status: 'completed', items: [{ id: `ins-i${n}`, type: 'agentMessage', text: 'n' }] }], nextCursor: `ins:${n + 1}` };
        return origPage;
      }
      return pages[key];
    });
    await f.runtime.resume();
    const init = f.emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
    assert.equal(init.length, 1000);
    shifted = true;
    const all = [...init];
    let cursor = f.runtime.historyCursor(), steps = 0;
    while (cursor) {
      assert.ok(++steps <= 10);
      const before = f.requests.length;
      const page = await f.runtime.loadOlderHistory({ cursor, limit: 100 });
      assert.ok(f.requests.length - before <= 32, `single call exceeded 32 RPCs: ${f.requests.length - before}`);
      all.unshift(...page.events.filter(e => e.type === 'item.upsert').map(e => e.itemId));
      cursor = page.nextCursor;
    }
    const expected = [...mkItems('op-old', 10), ...mkItems('op-t0', 1500)].map(i => i.id);
    assert.deepEqual(all, expected);
  }
});

test('seeded randomized mutations during page: pagination never lose surviving items, never leak page: tokens and stay within RPC cap', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-sim-paging-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const giantChanges = Array.from({ length: 20 }, (_, i) => ({ path: `g${i}.txt`, kind: 'update', diff: 'a'.repeat(250000) }));
  const rngOf = seed => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

  for (let seed = 1; seed <= 40; seed++) {
    const rand = rngOf(seed * 7919);
    const turnCount = 4 + Math.floor(rand() * 4);
    const turns = Array.from({ length: turnCount }, (_, idx) => {
      const n = turnCount - 1 - idx;
      const count = idx === 0 ? 1050 : 5 + Math.floor(rand() * 20);
      const items = Array.from({ length: count }, (_, j) => ({ id: `s${seed}-t${n}-i${j}`, type: 'agentMessage', text: 'x' }));
      if (seed % 7 === 0 && idx === 1) items.splice(1, 0, { id: `s${seed}-giant`, type: 'fileChange', changes: giantChanges });
      return { id: `s${seed}-t${n}`, status: 'completed', items };
    });
    const originalIds = new Set(turns.flatMap(turn => turn.items.map(item => item.id)));
    const deletedIds = new Set(), requests = [], emitted = [];
    const pages = { '': { data: turns.slice(0, 2), nextCursor: 'older' }, older: { data: turns.slice(2), nextCursor: null } };
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
    child.stdin = new Writable({ write(chunk, _enc, done) {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.170.0', platformFamily: 'unix' } });
        else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
          send({ id, error: { code: -32602, message: 'missing threadId' } });
        } else if (method === 'thread/resume') {
          send({ id, result: { thread: { id: `sim-${seed}`, status: { type: 'idle' } }, cwd: dir,
            sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
        } else if (method === 'thread/turns/list') {
          requests.push(params.cursor ?? null);
          send({ id, result: pages[params.cursor || ''] });
        } else if (id !== undefined) send({ id, result: {} });
      }
      done();
    } });
    const runtime = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} })
      .create({ owner: 'gui', cwd: dir, providerSessionId: `sim-${seed}`, env: { CODEX_HOME: dir } }, event => emitted.push(event));
    try {
      await runtime.resume();
      const collected = emitted.filter(e => e.type === 'item.upsert').map(e => e.itemId);
      const seen = new Set(collected);
      let cursor = runtime.historyCursor(), steps = 0, mutated = false;
      while (cursor) {
        assert.ok(++steps <= 15, `seed ${seed}: exceeded max steps`);
        if (!mutated) {
          mutated = true;
          const action = Math.floor(rand() * 5);
          if (action === 0) pages[''].data.unshift({ id: `s${seed}-new`, status: 'completed', items: [{ id: `s${seed}-new-0`, type: 'agentMessage', text: 'n' }] });
          else if (action === 1 && pages[''].data.length > 1) {
            const gone = pages[''].data.shift();
            for (const item of gone.items) deletedIds.add(item.id);
          } else if (action === 2) {
            pages[''].data[0].items.push({ id: `s${seed}-mid-new`, type: 'agentMessage', text: 'm' });
          } else if (action === 3 && pages[''].data[0].items.length > 10) {
            const [gone] = pages[''].data[0].items.splice(5, 1);
            deletedIds.add(gone.id);
          } else if (action === 4) {
            cursor = `page:stale-${seed}`;
          }
        }
        const before = requests.length;
        const page = await runtime.loadOlderHistory({ cursor, limit: 20 });
        assert.ok(requests.length - before <= 32, `seed ${seed}: exceeded 32 RPCs`);
        for (const ev of page.events) if (ev.type === 'item.upsert' && !seen.has(ev.itemId)) seen.add(ev.itemId);
        cursor = page.nextCursor;
      }
      assert.equal(requests.some(c => typeof c === 'string' && c.startsWith('page:')), false, `seed ${seed}: leaked page: cursor`);
      for (const id of originalIds) {
        if (deletedIds.has(id) || id.endsWith('-giant')) continue;
        assert.ok(seen.has(id), `seed ${seed}: missed surviving item ${id}`);
      }
    } finally { await runtime.close(); }
  }
});
