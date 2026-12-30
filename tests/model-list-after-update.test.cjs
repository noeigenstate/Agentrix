// A CLI's model list is read again once after its version changed, without Refresh and without the wait for its age.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RoutingStore } = require('../electron/features/routing/store.cjs');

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
