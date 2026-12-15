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
