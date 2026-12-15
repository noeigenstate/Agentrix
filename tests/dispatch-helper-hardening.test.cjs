const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { startDetached, runDetached } = require('../integration/dispatch.cjs');
const { DispatchOutbox, DetachedRuns, eventSink } = require('../integration/dispatch-outbox.cjs');

function folder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-hardening-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('progress frames skip fsync, a failed write takes no number, and the restore copy keeps at most 256 frames', t => {
  const root = folder(t), id = randomUUID(), real = fs.fsyncSync;
  let syncs = 0;
  fs.fsyncSync = fd => { syncs++; return real(fd); };
  t.after(() => { fs.fsyncSync = real; });
  const outbox = new DispatchOutbox({ directory: root, id, projectId: 'terminal', sessionKey: 'key', recover: true });
  outbox.append({ type: 'dispatch-declared', id, agent: 'claude', title: 'Fixture' });
  outbox.append({ type: 'dispatch-rate', id, outputTokens: 1, activeMs: 1 });
  assert.equal(syncs, 1);
  fs.writeFileSync(path.join(outbox.directory, '3.tmp'), '');
  assert.throws(() => outbox.append({ type: 'dispatch-rate', id, outputTokens: 2, activeMs: 2 }));
  assert.equal(outbox.seq, 2);
  fs.rmSync(path.join(outbox.directory, '3.tmp'));
  for (let i = 0; i < 300; i++) outbox.append({ type: 'dispatch-rate', id, outputTokens: i, activeMs: i });
  assert.equal(outbox.pending().map(frame => frame.seq).join(), Array.from({ length: 302 }, (_, i) => i + 1).join());
  // Past the limit the oldest progress frames shrink and none is dropped, so a rebuilt folder keeps an unbroken sequence;
  // the lifecycle frame stays whole.
  const kept = [...outbox.replay.keys()].filter(name => /^\d+\.json$/.test(name));
  assert.equal(kept.length, 302);
  assert.ok(Buffer.byteLength(outbox.replay.get('2.json')) < Buffer.byteLength(outbox.replay.get('302.json')));
  assert.match(String(outbox.replay.get('1.json')), /dispatch-declared/);
  assert.match(String(outbox.replay.get('1.json')), /Fixture/);
});

test('each event sink tells its own run once that events were not delivered', t => {
  const bootstrap = path.join(folder(t), 'bootstrap.json'), notices = [];
  fs.writeFileSync(bootstrap, '{');
  for (const sink of [eventSink(bootstrap, code => notices.push(code)), eventSink(bootstrap, code => notices.push(code))]) {
    sink({ type: 'dispatch-rate', id: randomUUID() }); sink({ type: 'dispatch-rate', id: randomUUID() });
  }
  assert.deepEqual(notices, ['events_undelivered', 'events_undelivered']);
});

test('prune clears old receipts whose helper is gone, settled or not, and caches none of them', t => {
  const root = folder(t), old = Date.now() - 8 * 86400000, live = 111;
  const writer = new DetachedRuns(root), ids = {};
  for (const [name, fields] of Object.entries({ dead: { helperPid: 222 }, alive: { helperPid: live }, recent: { createdAt: Date.now() }, settled: { settled: true } })) {
    ids[name] = randomUUID();
    writer.create({ id: ids[name], createdAt: old, ...fields });
  }
  fs.writeFileSync(writer.file(ids.dead) + '.log', 'log');
  const store = new DetachedRuns(root);
  store.prune(Date.now(), pid => pid === live);
  const left = name => fs.existsSync(store.file(ids[name]));
  assert.deepEqual([left('dead'), left('alive'), left('recent'), left('settled')], [false, true, true, false]);
  assert.equal(fs.existsSync(store.file(ids.dead) + '.log'), false);
  assert.equal(store.cache.size, 0);
});

test('a log write error is noted, the run ends once, a heartbeat waits for 2.5 s and the stages stay', async t => {
  const store = new DetachedRuns(folder(t)), id = randomUUID();
  const bootstrap = path.join(store.directory, 'bootstrap.json'), brief = path.join(store.directory, 'brief.md'), out = path.join(store.directory, 'answer.md');
  fs.writeFileSync(brief, 'Synthetic heartbeat');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: 'synthetic', controlCapability: 'synthetic', projectId: 'fixture', sessionKey: 'fixture' }));
  const logs = [], remote = Promise.withResolvers(), turnWritten = Promise.withResolvers(), delays = [];
  let seen;
  const fsStub = { ...fs, createWriteStream(file, options) {
    const stream = fs.createWriteStream(file, options);
    if (file === out + '.log') logs.push(stream);
    return stream;
  } };
  // Records the delay of each timer the dispatch module starts while `during` runs.
  const timersDuring = during => {
    const real = globalThis.setTimeout;
    globalThis.setTimeout = (callback, ms, ...rest) => { delays.push(ms); return real(callback, ms, ...rest); };
    try { during(); } finally { globalThis.setTimeout = real; }
  };
  const dispatch = loadWithStubs(require.resolve('../integration/dispatch.cjs'), (name, load) => {
    if (name === 'node:fs') return fsStub;
    if (name.endsWith('dispatch-outbox.cjs')) {
      const outbox = load(name);
      return { ...outbox, DetachedRuns: class extends outbox.DetachedRuns {
        update(runId, changes, options) {
          const written = super.update(runId, changes, options);
          if (changes.activity?.turnStartedAt === 5) turnWritten.resolve(written);
          return written;
        }
      } };
    }
    if (!name.endsWith('dispatch-control.cjs')) return load(name);
    return { connectDispatchControl: async ({ onEvent }) => ({ close() {}, async request(method) {
      if (method === 'control.finish') { remote.resolve({ status: 'failed' }); return { status: 'queued' }; }
      const push = (type, payload) => onEvent({ type, payload, providerSessionId: randomUUID(), turnId: 'turn' });
      push('path.changed', { selected: 'subscription' });
      push('turn.started', {});
      push('worker.activity', { turnStartedAt: 5 });
      timersDuring(() => push('worker.activity', { lastMessageAt: 6 }));
      logs[0].emit('error', new Error('disk full'));
      await turnWritten.promise;
      seen = JSON.parse(fs.readFileSync(store.file(id), 'utf8')).activity;
      push('turn.completed', { status: 'failed' });
      const watchdog = setTimeout(() => remote.resolve({ status: 'failed' }), 1500);
      return remote.promise.finally(() => clearTimeout(watchdog));
    } }) };
  });
  store.create({ id, out, source: 'dispatch', createdAt: Date.now(), argv: ['claude', '--role', 'review', '--title', 'Synthetic heartbeat',
    '--model', 'sonnet', '--effort', 'high', '--permission', 'plan', '--cwd', store.directory, '--brief', brief, '--out', out] });
  const events = [];
  let helperLog = '';
  const code = await dispatch.runDetached(store.file(id), { env: { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: bootstrap }, stdout: null,
    onEvent: event => events.push(event), helperLog: { write: text => { helperLog += text; } }, resolveExecutable: () => assert.fail('no CLI') });
  assert.equal(code, 1);
  assert.deepEqual(helperLog.trim().split('\n').map(line => line.split(' ')[3]),
    ['start', 'createRun_done', 'prompt_built', 'admitted', 'control_ready', 'spawn_agent', 'session_confirmed']);
  assert.equal(seen.turnStartedAt, 5); assert.equal(seen.lastMessageAt, undefined);
  assert.deepEqual(delays, [2500], 'a message alone schedules one 2.5 s heartbeat write');
  assert.equal(store.read(id, { fresh: true }).activity.lastMessageAt, 6);
  assert.equal(events.filter(event => event.type === 'dispatch.ended').length, 1);
  assert.ok(events.some(event => event.code === 'runtime_failed' && /^log: disk full/.test(event.detail)));
});

test('a missing receipt is refused, and a launch that fails before its helper leaves no receipt', async t => {
  const root = folder(t);
  await assert.rejects(runDetached(path.join(root, randomUUID() + '.json'), { helperLog: { write() {} } }), /Invalid detached launch/);
  const store = new DetachedRuns(root);
  let id;
  await assert.rejects(startDetached(['claude', '--detach', '--role', 'review', '--title', 'Fixture', '--model', 'sonnet', '--effort', 'high',
    '--permission', 'plan', '--cwd', root, '--brief', 'brief', '--out', 'out'], { store, beforeLaunch: async runId => { id = runId; throw new Error('registry down'); },
    launch: () => assert.fail('nothing launches') }), /registry down/);
  assert.equal(fs.existsSync(store.file(id)), false);
});

test('a caller signal ends only the launch wait: the helper is not stopped and the run is reported detached', async t => {
  const root = folder(t), store = new DetachedRuns(root), events = [], controller = new AbortController();
  let killed = false;
  setTimeout(() => controller.abort(), 100);
  const code = await startDetached(['claude', '--detach', '--role', 'review', '--title', 'Fixture', '--model', 'sonnet', '--effort', 'high',
    '--permission', 'plan', '--cwd', root, '--brief', 'brief', '--out', 'out'], { store, timeout: 30000, signal: controller.signal,
    onEvent: event => events.push(event), launch: () => {
      const child = new EventEmitter();
      child.unref = () => {}; child.kill = () => { killed = true; };
      queueMicrotask(() => child.emit('spawn'));
      return child;
    } });
  assert.equal(code, 0); assert.equal(killed, false);
  assert.equal(events.at(-1).type, 'dispatch.detached');
});
