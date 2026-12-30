// A start whose workspace.json cannot be read has an empty project list, which proves no project removed: unsent words, refused messages, pictures and team settings are all there at the next good start.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { isWorkspaceLoaded } = require('../electron/app/room-history.cjs');
const { createTypedDrafts } = require('../electron/app/typed-drafts.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');

const guideFile = path.join(__dirname, '../resources/routing/model-routing.md');
const uuid = digit => `${digit}`.repeat(8) + `-${`${digit}`.repeat(4)}`.repeat(3) + `-${`${digit}`.repeat(12)}`;
const picture = digit => ({ name: uuid(digit), data: 'data:image/png;base64,AAAA' });
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-unread-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'profile'), folder = path.join(root, 'project'), file = path.join(data, 'workspace.json');
  for (const dir of [data, folder]) fs.mkdirSync(dir);
  const open = () => new WorkspaceStore(file, { report() {} });
  const drafts = (store, loaded = () => isWorkspaceLoaded(store)) => createTypedDrafts({ file: path.join(data, 'typed-drafts.json'), has: id => !!store.findTerminal(id), loaded, report: assert.fail });
  const team = store => {
    const routing = new RoutingStore({ dataDir: data, guideFile, getProjects: () => store.projects, loaded: () => isWorkspaceLoaded(store), report: assert.fail });
    t.after(() => routing.close());
    return routing;
  };
  const pictures = () => fs.readdirSync(path.join(data, 'typed-draft-pictures')).sort();
  return { data, folder, file, open, drafts, team, pictures, settings: path.join(data, 'routing-settings.json') };
}

// Each opens the store while its file is unusable and has the good file back afterwards.
const UNREAD = {
  damaged: (t, { file, open }) => whileHolding(file, good => good.subarray(0, 40), open),
  newer: (t, { file, open }) => whileHolding(file, good => JSON.stringify({ ...JSON.parse(good), version: 3 }), open),
  locked(t, { file, open }) {
    const real = fs.readFileSync;
    const mocked = t.mock.method(fs, 'readFileSync', (name, ...rest) => {
      if (name === file) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return real(name, ...rest);
    });
    try { return open(); } finally { mocked.mock.restore(); }
  },
};
function whileHolding(file, change, open) {
  const good = fs.readFileSync(file);
  fs.writeFileSync(file, change(good));
  try { return open(); } finally { fs.writeFileSync(file, good); }
}
function openUnread(t, app, how) {
  const store = UNREAD[how](t, app);
  assert.deepEqual([store.readOnly, store.projects], [true, []]);
  return store;
}

for (const how of Object.keys(UNREAD)) {
  test(`unsent words, refused messages and pictures outlive a start with a ${how} workspace, whatever is typed in it`, t => {
    const app = fixture(t), first = app.open(), { project } = first.add(app.folder);
    app.drafts(first).keep(project.id, { text: 'half-written', quote: null, pictures: [picture(1)], returned: [{ id: 'r1', text: 'refused', quote: null, pictures: [picture(2)] }] });
    const [, before] = app.drafts(app.open()).all().kept[0];

    const unread = openUnread(t, app, how), drafts = app.drafts(unread), { project: again } = unread.add(app.folder);
    assert.deepEqual(drafts.all().kept, []);
    drafts.keep(project.id, null);
    drafts.keep(again.id, { text: 'typed meanwhile', quote: null });
    assert.deepEqual(drafts.all().kept.map(([id, { text }]) => [id, text]), [[again.id, 'typed meanwhile']]);
    drafts.keep(again.id, null);
    assert.deepEqual([read(path.join(app.data, 'typed-drafts.json')).map(([id]) => id), app.pictures()], [[project.id], [uuid(1), uuid(2)]]);

    assert.deepEqual(app.drafts(app.open()).all().kept, [[project.id, before]]);
  });

  test(`team settings and trust outlive a start with a ${how} workspace`, async t => {
    const app = fixture(t), first = app.open(), { project: remote } = first.addSSH({ host: 'made-up-host', path: '/srv/app' }), { project: local } = first.add(app.folder);
    const { role } = await saveTeams(app.team(first), remote, local), before = read(app.settings).routing;
    assert.deepEqual([Object.keys(before.local), Object.keys(before.trust)], [[remote.id], [local.id]]);

    const unread = openUnread(t, app, how), routing = app.team(unread);
    unread.add(app.folder);
    routing.syncWatchers();
    const { local: kept, trust } = read(app.settings).routing;
    assert.deepEqual([kept[remote.id], trust[local.id]], [before.local[remote.id], before.trust[local.id]]);

    const reopened = app.team(app.open());
    assert.equal(reopened.seatsInfo(remote.id).roles.find(({ id }) => id === role).enabled, false);
    assert.equal(reopened.seatsInfo(local.id).routing.state, 'trusted');
  });
}

async function saveTeams(routing, remote, local) {
  const role = routing.seatsInfo(remote.id).roles.find(({ kind, enabled }) => kind !== 'lead' && enabled)?.id ?? 'product', config = { roles: { [role]: { enabled: false } } };
  assert.equal((await routing.setRouting('project', remote.id, config, null)).ok, true);
  assert.equal((await routing.setRouting('project', local.id, config, routing.seatsInfo(local.id).routing.digest ?? null)).ok, true);
  return { role };
}

test('twenty other terminals typed in while the list is unread push nothing out, and a list that is read later in the same run brings the words back', t => {
  const app = fixture(t), store = app.open(), { project } = store.add(app.folder);
  app.drafts(store).keep(project.id, { text: 'old', quote: null, pictures: [picture(1)] });
  let readable = false;
  const there = new Set(Array.from({ length: 20 }, (_, n) => `t${n}`)), findTerminal = id => there.has(id);
  const drafts = app.drafts({ findTerminal }, () => readable);
  for (const id of there) drafts.keep(id, { text: id, quote: null });
  assert.equal(drafts.all().kept.length, 20);
  readable = true; there.clear(); there.add(project.id);
  assert.deepEqual(drafts.all().kept.map(([id, { text, pictures }]) => [id, text, pictures]), [[project.id, 'old', [picture(1)]]]);
});

test('a write that fails while the list is unread leaves the words of the other terminals on the disk', t => {
  const app = fixture(t), store = app.open(), { project } = store.add(app.folder), errors = [], file = path.join(app.data, 'typed-drafts.json');
  app.drafts(store).keep(project.id, { text: 'old', quote: null });
  const drafts = createTypedDrafts({ file, has: id => id === 't1', loaded: () => false, report: error => errors.push(error.code) });
  drafts.all();
  const mocked = t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
  drafts.keep('t1', { text: 'new', quote: null });
  mocked.mock.restore();
  assert.deepEqual([errors, read(file).map(([, { text }]) => text)], [['ENOSPC'], ['old']]);
});

// The record's own damage and the unread list at once: the next start finds a record that is whole and names none of the pictures.
test('pictures of a damaged record are set aside also while the list is unread, and those of a row that is kept stay by their name', t => {
  for (const [record, stay] of [[() => '[["p",', []], [rows => JSON.stringify([5, ...rows]), [uuid(1)]]]) {
    const app = fixture(t), store = app.open(), { project } = store.add(app.folder), file = path.join(app.data, 'typed-drafts.json');
    app.drafts(store).keep(project.id, { text: 'old', quote: null, pictures: [picture(1)] });
    fs.writeFileSync(path.join(app.data, 'typed-draft-pictures', uuid(2)), picture(2).data);
    fs.writeFileSync(file, record(read(file)));
    const drafts = createTypedDrafts({ file, has: id => id === 't1', loaded: () => false, report() {} });
    drafts.keep('t1', { text: 'typed meanwhile', quote: null });
    createTypedDrafts({ file, has: () => true, report() {} }).all();
    const whole = [uuid(1), uuid(2)].map(name => stay.includes(name) ? name : `${name}.corrupt`);
    assert.deepEqual(app.pictures(), whole);
  }
});

test('words and pictures of a project really removed are gone at the next start', t => {
  const app = fixture(t), store = app.open(), { project } = store.add(app.folder);
  app.drafts(store).keep(project.id, { text: 'old', quote: null, pictures: [picture(1)] });
  store.remove(project.id);
  assert.deepEqual([app.drafts(app.open()).all().kept, app.pictures(), fs.existsSync(path.join(app.data, 'typed-drafts.json'))], [[], [], false]);
});

test('team settings and trust of a project really removed go, in the running app and at the next start', async t => {
  const app = fixture(t), store = app.open(), { project: remote } = store.addSSH({ host: 'made-up-host', path: '/srv/app' }), { project: local } = store.add(app.folder);
  const routing = app.team(store);
  await saveTeams(routing, remote, local);
  store.remove(remote.id); routing.syncWatchers();
  assert.deepEqual([read(app.settings).routing.local, Object.keys(read(app.settings).routing.trust)], [{}, [local.id]]);
  store.remove(local.id); app.team(app.open());
  assert.deepEqual(read(app.settings).routing.trust, {});
});

test('team settings of an earlier version are carried over whole while the project list cannot be read', t => {
  const app = fixture(t), store = app.open(), { project } = store.addSSH({ host: 'made-up-host', path: '/srv/app' });
  const seat = { model: 'claude:opus', effort: 'high' };
  fs.writeFileSync(app.settings, JSON.stringify({ team: { global: {}, projects: { [project.id]: { backend: seat }, removed: { backend: seat } } } }));
  app.team(openUnread(t, app, 'damaged'));
  assert.deepEqual(Object.keys(read(app.settings).routing.local), [project.id, 'removed']);
  app.team(app.open());
  const { local } = read(app.settings).routing;
  assert.deepEqual([Object.keys(local), local[project.id].roles.backend.model], [[project.id], seat.model]);
});
