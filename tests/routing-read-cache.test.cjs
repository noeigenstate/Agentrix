const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { readRouting } = require('../electron/features/routing/project-routing.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-routing-cache-'));
  const projects = [{ id: 'p1', name: 'First', path: path.join(root, 'first') }, { id: 'p2', name: 'Second', path: path.join(root, 'second') }];
  for (const project of projects) fs.mkdirSync(path.join(project.path, '.agentrix'), { recursive: true });
  const store = new RoutingStore({ dataDir: path.join(root, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => projects, getAgents: () => ({ claude: { installed: true }, codex: { installed: false } }), report: assert.fail });
  t.after(async () => {
    for (const project of projects) for (const id of ['s1', 's2']) store.endSession(project.id, id);
    store.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { store, projects };
}

const document = roles => JSON.stringify({ format: 'agentrix-routing', version: 2, roles });

test('a routing file is read once while its stat stays the same, and again once it changes', t => {
  const { store, projects: [project] } = fixture(t), file = path.join(project.path, '.agentrix', 'routing.json');
  fs.writeFileSync(file, document({ architect: { enabled: true } }));
  const { entry, catalog, defaults } = store.routingContext(project);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 10_000); // every write is older than the racy window
  const opens = t.mock.method(fs, 'openSync'), read = () => readRouting(project.path, entry, catalog, defaults);
  const routingOpens = () => opens.mock.calls.filter(call => String(call.arguments[0]).endsWith('routing.json')).length;
  const first = read(), second = read();
  assert.ok(first.digest && first.config);
  assert.deepEqual([routingOpens(), second], [1, first]);
  second.config.roles.architect.enabled = 'changed by a caller';
  assert.deepEqual(read(), first, 'a caller cannot change what the next read returns');
  fs.writeFileSync(file, document({ architect: { enabled: true }, designer: { enabled: true } }));
  const changed = read();
  assert.notEqual(changed.digest, first.digest);
  assert.deepEqual([routingOpens(), Object.keys(changed.config.roles).sort()], [2, ['architect', 'designer']]);
});

test('an in-place rewrite of the same size within one clock tick is not hidden by the cache', t => {
  const { store, projects: [project] } = fixture(t), file = path.join(project.path, '.agentrix', 'routing.json');
  const raw = enabled => `{"format":"agentrix-routing","version":2,"roles":{"architect":{"enabled":${enabled}}}}`;
  fs.writeFileSync(file, raw('true '));
  const { entry, catalog, defaults } = store.routingContext(project);
  const read = () => readRouting(project.path, entry, catalog, defaults).config.roles.architect.enabled;
  // A coarse file clock: every stat of the file reports the same recent times; the inode and size stay the same.
  const tick = BigInt(Date.now()) * 1_000_000n;
  for (const name of ['lstatSync', 'fstatSync']) {
    const real = fs[name];
    t.mock.method(fs, name, (...args) => {
      const info = real(...args);
      for (const key of info ? ['mtime', 'ctime'] : []) {
        if (typeof info[key + 'Ns'] === 'bigint') info[key + 'Ns'] = tick;
        info[key + 'Ms'] = typeof info[key + 'Ms'] === 'bigint' ? tick / 1_000_000n : Number(tick / 1_000_000n);
      }
      return info;
    });
  }
  assert.equal(read(), true);
  fs.writeFileSync(file, raw('false'));
  assert.equal(read(), false);
  const opens = t.mock.method(fs, 'openSync'), now = Date.now();
  t.mock.method(Date, 'now', () => now + 3_000);
  read(); read();
  assert.equal(opens.mock.callCount(), 1, 'a file older than the racy window is read once');
});

test('launches a store keeps are bounded, keyed by digest, and ended with their session', t => {
  const { store, projects: [project] } = fixture(t);
  for (let index = 0; index < 40; index++) store.launch(project, false, 'session-' + index, { agent: 'claude' });
  assert.equal(store.launches.size, 32);
  assert.ok([...store.launches.keys()].every(key => /^[a-f\d]{64}$/.test(key)));
  store.endSession(project.id, 'session-39');
  assert.equal([...store.launches.values()].some(launch => launch.sessionId === 'session-39'), false);
  assert.equal(store.launches.size, 31);
});

test('removing a project drops its frozen sessions and keeps the other projects’ sessions', t => {
  const { store, projects } = fixture(t), [first, second] = projects;
  store.launch(first, false, 's1', { agent: 'claude', started: true });
  store.launch(second, false, 's2', { agent: 'claude', started: true });
  assert.ok(store.sessionSnapshot(first.id, 's1'));
  projects.shift();
  store.syncWatchers();
  assert.deepEqual([store.sessionSnapshot(first.id, 's1'), !!store.sessionSnapshot(second.id, 's2')], [undefined, true]);
});

test('routing exposes only the synchronous write path and scopes publish without re-reading unrelated projects', async t => {
  const { registerRoutingIpc } = require('../electron/features/routing/ipc.cjs');
  const projectRouting = require('../electron/features/routing/project-routing.cjs');
  const { store, projects: [first, second] } = fixture(t);
  for (const name of ['setRoutingAsync', 'resolveRoutingAsync', 'publishAsync', 'persistOptionsAsync']) {
    assert.equal(store[name], undefined, `RoutingStore should not expose ${name}`);
  }
  for (const name of ['writeRoutingAsync', 'readRoutingAsync', 'routingWatchAsync']) {
    assert.equal(projectRouting[name], undefined, `project-routing should not expose ${name}`);
  }
  const handlers = new Map(), ipcCalls = [];
  registerRoutingIpc({
    handle: (name, fn) => handlers.set(name, fn),
    routing: {
      setRouting: (...args) => { ipcCalls.push(['set', args]); return { ok: true }; },
      resolveRouting: (...args) => { ipcCalls.push(['resolve', args]); return { ok: true }; },
      setRoutingAsync: () => assert.fail('IPC must not call setRoutingAsync'),
      resolveRoutingAsync: () => assert.fail('IPC must not call resolveRoutingAsync'),
    },
  });
  await handlers.get('routing:save')('project', first.id, {}, null);
  await handlers.get('routing:resolve')(first.id, 'apply', 'abc');
  assert.deepEqual(ipcCalls.map(([kind]) => kind), ['set', 'resolve']);

  const published = [], warmed = [];
  let usedReads = 0;
  store.getUsedSeats = () => { usedReads++; return []; };
  store.getUsedSeatsAsync = async project => { warmed.push(project.id); return []; };
  store.changed = (_moves, savedId) => published.push(savedId);

  store.syncWatchers();
  assert.deepEqual(warmed.sort(), [first.id, second.id], 'syncWatchers warms getUsedSeatsAsync in the background');

  const initial = store.seatsInfo(first.id);
  const cfgA = { conductor: true, roles: { orchestrator: { enabled: true }, backend: { enabled: true } } };
  const cfgB = { conductor: true, roles: { orchestrator: { enabled: true }, backend: { enabled: true }, qa: { enabled: true } } };
  assert.deepEqual(store.setRouting('project', first.id, cfgA, 'stale-digest'), { ok: false, code: 'file-changed', message: 'file-changed' });

  usedReads = 0;
  const saved = store.setRouting('project', first.id, cfgA, initial.routing.digest);
  assert.equal(saved.ok, true);
  assert.ok(saved.digest);
  assert.equal(published.at(-1), first.id, 'a project save names the project it is of');
  assert.ok(usedReads <= 2, `unrelated project was not re-read on scoped save (usedReads=${usedReads})`);

  assert.equal(store.setRouting('project', first.id, cfgB, saved.digest).ok, true);
  assert.equal(store.setRouting('project', first.id, cfgA, saved.digest).code, 'file-changed');

  const external = JSON.stringify({ format: 'agentrix-routing', version: 2, conductor: true, roles: { orchestrator: { enabled: true }, designer: { enabled: true } } }, null, 2) + '\n';
  fs.writeFileSync(path.join(first.path, '.agentrix', 'routing.json'), external);
  const pending = store.seatsInfo(first.id, null, true);
  assert.equal(pending.routing.state, 'pending');
  assert.equal(store.resolveRouting(first.id, 'apply', 'wrong').code, 'file-changed');
  assert.equal(store.resolveRouting(first.id, 'apply', pending.routing.digest).ok, true);
  assert.equal(store.seatsInfo(first.id).routing.state, 'trusted');
  assert.equal(store.seatsInfo(second.id).routing.state, 'absent');
});

test('routing directory watcher follows .agentrix synchronously without regressing to the parent root', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-watch-sync-'));
  const projDir = path.join(root, 'proj'), dataDir = path.join(root, 'profile');
  fs.mkdirSync(projDir, { recursive: true });
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

  const realAsyncNative = fs.realpath.native;
  const watched = [], closed = [];
  let pendingAsync = null;
  const hitAsync = Promise.withResolvers();
  t.mock.method(fs.realpath, 'native', (target, cb) => {
    if (String(target) === projDir && !pendingAsync) {
      pendingAsync = () => realAsyncNative.call(fs.realpath, target, cb);
      hitAsync.resolve();
      return;
    }
    return realAsyncNative.call(fs.realpath, target, cb);
  });
  t.mock.method(fs, 'watch', target => {
    watched.push(target);
    return { on() {}, close() { closed.push(target); } };
  });

  const storePath = require.resolve('../electron/features/routing/store.cjs');
  delete require.cache[storePath];
  const { RoutingStore: FreshStore } = require(storePath);
  const store = new FreshStore({
    dataDir, guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => [{ id: 'p1', kind: 'local', path: projDir }], getAgents: () => ({}), getModels: () => [],
  });
  t.after(() => { store.close(); delete require.cache[storePath]; });

  store.syncWatchers();
  await store.routingWatchers.get(projDir).poll();
  fs.mkdirSync(path.join(projDir, '.agentrix'), { recursive: true });
  await store.routingWatchers.get(projDir).poll();
  if (pendingAsync) {
    await hitAsync.promise;
    pendingAsync();
    await Promise.resolve();
  }
  const dotAgentrix = fs.realpathSync.native(path.join(projDir, '.agentrix'));
  assert.equal(watched.at(-1), dotAgentrix, 'watcher stays on .agentrix and does not regress to project root');
  assert.equal(closed.includes(dotAgentrix), false, '.agentrix watcher is not closed by a late parent follow');
});

test('a rendered card changed or removed by another program is whole again the next time it is asked for', t => {
  const { store } = fixture(t);
  const file = store.writeRendered('card-test', '# Role Card\n'), { atime, mtime } = fs.statSync(file);
  fs.chmodSync(file, 0o600); fs.writeFileSync(file, '# Bole Card\n'); fs.utimesSync(file, atime, mtime);
  assert.equal(store.writeRendered('card-test', '# Role Card\n'), file);
  assert.equal(fs.readFileSync(file, 'utf8'), '# Role Card\n', 'of the same size and time');
  fs.chmodSync(file, 0o600); fs.rmSync(file);
  assert.equal(store.writeRendered('card-test', '# Role Card\n'), file);
  assert.equal(fs.readFileSync(file, 'utf8'), '# Role Card\n', 'deleted file is rewritten');
});

test('dashboard routingNote caches across unchanged file stats and invalidates on updates', t => {
  const { routingNote } = require('../electron/features/dashboard/decisions.cjs');
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-note-cache-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const dashDir = path.join(userData, 'dashboard');
  fs.mkdirSync(dashDir, { recursive: true });
  const file = path.join(dashDir, 'decisions.jsonl');
  const row = (id, to) => JSON.stringify({ v: 1, at: 1000, id, state: 'adopted', weight: { model: 'claude-sonnet-4-6', kind: 'core', from: 1, to } }) + '\n';
  fs.writeFileSync(file, row('d1', 1.2));
  // An old time of its own: the rewrite of the same size below may fall into the same tick of a coarse file clock.
  fs.utimesSync(file, 1, 1);
  // The clock runs ahead of what was just written, so that it counts as settled; the last rewrite below is read by the real one.
  const clock = Date.now, now = clock();
  let ahead = true;
  t.mock.method(Date, 'now', () => ahead ? now + 10_000 : clock());
  const opens = t.mock.method(fs, 'openSync');
  const first = routingNote(userData), second = routingNote(userData);
  assert.equal(first, second);
  assert.match(first, /1\.2/);
  const countAfterTwo = opens.mock.calls.filter(c => String(c.arguments[0]) === file).length;
  assert.equal(countAfterTwo, 1, 'second call with identical settled stats hits cache');
  ahead = false;
  fs.writeFileSync(file, row('d1', 1.4));
  const third = routingNote(userData);
  assert.match(third, /1\.4/, 'updated file invalidates cached routing note');
  // Same-size rewrite inside the racy window and deletion are both visible immediately.
  fs.writeFileSync(file, row('d1', 1.5));
  assert.match(routingNote(userData), /1\.5/);
  fs.rmSync(file);
  assert.equal(routingNote(userData), '');
});
