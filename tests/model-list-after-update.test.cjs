// A CLI's model list is read again once after its version changed, without Refresh and without the wait for its age.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { createModelProbes } = require('../electron/features/agents/usage-host.cjs');

const OLD = [{ model: 'claude-opus-5-5' }], NEW = [...OLD, { model: 'claude-opus-6' }];

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-list-update-')), stores = [];
  const f = { version: '2.1.0', reads: [], live: 0, roleStarting: false, answer: async () => NEW };
  f.open = () => {
    const store = new RoutingStore({ dataDir: dir, guideFile: path.join(__dirname, '../resources/routing/model-routing.md'), report: assert.fail,
      getAgents: () => ({ claude: { installed: true, version: f.version }, codex: { installed: true, version: '1.0.0' } }), roleStarting: () => f.roleStarting,
      // A session opened before the update answers with the list of the program it still runs.
      modelProbes: { claude: async () => { f.live++; return OLD; }, codex: () => assert.fail('codex did not change') },
      freshProbes: { claude: () => { f.reads.push(f.version); return f.answer(); }, codex: () => assert.fail('codex did not change') } });
    stores.push(store);
    return store;
  };
  f.update = (store, version) => { f.version = version; store.agentsChanged(); return store.modelCatalog.pending.get('claude'); };
  t.after(() => { for (const store of stores) store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return f;
}
const listed = store => store.modelCatalog.rows().filter(row => row.listed).map(row => row.model);

test('an update reads the list of the new version once, whatever is told of the CLI afterwards', async t => {
  const f = fixture(t), store = f.open();
  store.observeModels('claude', OLD);
  store.agentsChanged();
  assert.deepEqual(f.reads, [], 'the same version asks nothing');
  await f.update(store, '2.2.0');
  assert.deepEqual([f.reads, f.live, listed(store)], [['2.2.0'], 0, ['claude-opus-5-5', 'claude-opus-6']]);
  store.agentsChanged();
  store.readNewLists();
  await f.update(store, '2.1.0');
  await f.update(store, '2.2.0');
  assert.deepEqual(f.reads, ['2.2.0', '2.1.0'], 'one read per version');
});

test('a failed read is not repeated for the version, and is made up for after a restart', async t => {
  const f = fixture(t), store = f.open();
  f.answer = async () => { throw new Error('no answer'); };
  await f.update(store, '2.2.0');
  store.agentsChanged();
  assert.deepEqual([f.reads, store.modelCatalog.errors().claude], [['2.2.0'], 'probe_failed']);
  store.close();
  f.answer = async () => NEW;
  const reopened = f.open();
  reopened.readNewLists();
  await reopened.modelCatalog.pending.get('claude');
  assert.deepEqual(f.reads, ['2.2.0', '2.2.0']);
  reopened.close();
  f.open().readNewLists();
  assert.deepEqual(f.reads.length, 2);
});

test('an update while the app was closed is seen at the next start, and a read for another reason is that one read', async t => {
  const f = fixture(t);
  f.open().close();
  f.version = '2.2.0';
  const store = f.open();
  await store.refreshSeats();
  store.readNewLists();
  assert.deepEqual([f.reads, f.live, listed(store).includes('claude-opus-6')], [['2.2.0'], 0, true]);
});

test('the list waits while a role starts and while a read of the version before is still open', async t => {
  const f = fixture(t), store = f.open();
  f.roleStarting = true;
  assert.equal(f.update(store, '2.2.0'), undefined);
  assert.deepEqual(f.reads, []);
  f.roleStarting = false;
  const hold = Promise.withResolvers();
  f.answer = () => hold.promise;
  store.readNewLists();
  const first = store.modelCatalog.pending.get('claude');
  await Promise.resolve();
  assert.deepEqual(f.reads, ['2.2.0']);
  f.update(store, '2.3.0');
  assert.deepEqual(f.reads, ['2.2.0']);
  hold.resolve(OLD);
  await first;
  store.readNewLists();
  await store.modelCatalog.pending.get('claude');
  assert.deepEqual(f.reads, ['2.2.0', '2.3.0']);
});

// The store on main's own probes, with a conversation that answers as its program did when it opened, and short processes that are counted.
const BEFORE = { claude: OLD, codex: [{ model: 'gpt-6.1-sol' }] }, AFTER = { claude: NEW, codex: [{ model: 'gpt-6.3-sol' }, ...BEFORE.codex] };
function openConversation(t, id) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-list-refresh-'));
  const f = { version: '1.0.0', at: 1e12, live: 0, processes: 0, open: 0, peak: 0, answer: async () => AFTER[id], hears: async () => BEFORE[id] };
  const getState = () => ({ [id]: { installed: true, version: f.version } }), running = new Set();
  const modelProbe = async () => {
    f.processes++; f.peak = Math.max(f.peak, ++f.open);
    try { return await f.answer(); } finally { f.open--; }
  };
  const probes = runtimes => createModelProbes({ app: { getPath: () => dir }, path, fs, seatModelRuntimes: { [id]: runtimes }, agents: { getState },
    adapters: () => [{ manifest: { id, install: {} }, modelProbe }] });
  const store = f.store = new RoutingStore({ dataDir: dir, guideFile: path.join(__dirname, '../resources/routing/model-routing.md'), report: assert.fail,
    now: () => f.at, getAgents: getState, modelProbes: probes(running), freshProbes: probes(new Set()) });
  const read = () => { f.live++; return f.hears(); };
  f.runtime = store.trackModelRuntime({ models: read, ...(id === 'claude' && { reportedModels: read }), close: async () => {} },
    { family: id, local: true, runtimes: running });
  f.dialog = () => { f.at += 48 * 3600000; return store.refreshSeats(null, null, 'dialog'); };
  f.refresh = () => store.refreshSeats(null, null, 'manual');
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return f;
}

for (const id of ['claude', 'codex']) {
  const before = BEFORE[id].map(row => row.model).sort(), after = AFTER[id].map(row => row.model).sort();
  const names = f => listed(f.store).sort();

  test(`${id}: a conversation of the installed version answers the window, and Refresh starts the CLI`, async t => {
    const f = openConversation(t, id);
    await f.dialog();
    assert.deepEqual([f.live, f.processes, names(f)], [1, 0, before]);
    await f.refresh();
    assert.deepEqual([f.live, f.processes, names(f)], [1, 1, after]);
  });

  test(`${id}: a conversation from before an update neither answers nor feeds the list, whatever became of the first read`, async t => {
    const f = openConversation(t, id);
    f.answer = async () => { throw new Error('no answer'); };
    f.version = '2.0.0';
    f.store.agentsChanged();
    await f.store.modelCatalog.pending.get(id);
    f.answer = async () => AFTER[id];
    await f.dialog();
    assert.deepEqual([f.live, f.processes, names(f)], [0, 2, after]);
    await f.runtime.models();
    await f.dialog();
    assert.deepEqual([f.processes, names(f)], [3, after]);
  });

  test(`${id}: Refresh waits for a conversation's answer, then all who asked share one process`, async t => {
    const f = openConversation(t, id), asked = Promise.withResolvers(), hold = Promise.withResolvers(), order = [];
    f.hears = () => { order.push('asked'); asked.resolve(); return hold.promise; };
    f.answer = async () => { order.push('process'); return AFTER[id]; };
    const reads = [f.dialog(), f.refresh(), f.refresh()];
    await asked.promise;
    order.push('answered');
    hold.resolve(BEFORE[id]);
    await Promise.all(reads);
    assert.deepEqual([order, names(f)], [['asked', 'answered', 'process'], after]);
  });

  test(`${id}: Refresh shares a process of the installed version and follows one of the version before`, async t => {
    const f = openConversation(t, id);
    await f.runtime.close();
    for (const [version, processes] of [['1.0.0', 1], ['2.0.0', 3]]) {
      const started = Promise.withResolvers(), hold = Promise.withResolvers();
      f.answer = () => { started.resolve(); return hold.promise; };
      const reads = [f.dialog()];
      await started.promise;
      f.version = version;
      reads.push(f.refresh(), f.refresh());
      f.answer = async () => AFTER[id];
      hold.resolve(BEFORE[id]);
      await Promise.all(reads);
      assert.deepEqual([f.processes, f.peak], [processes, 1], version);
    }
    assert.deepEqual(names(f), after);
  });

  test(`${id}: a failed Refresh keeps the last good list and says so`, async t => {
    const f = openConversation(t, id);
    await f.refresh();
    f.answer = async () => { throw new Error('no answer'); };
    const info = await f.refresh();
    assert.deepEqual([names(f), info.catalogErrors[id], f.live, f.processes], [after, 'probe_failed', 0, 2]);
  });
}
