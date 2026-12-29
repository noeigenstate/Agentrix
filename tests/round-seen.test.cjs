// A round that finishes under the owner's eyes is not unread; one they could not see stays unread until they do.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { appView } = require('./helpers/app-view.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { WorkspaceStore } = require('../electron/state.cjs');
const { followFront } = require('../src/features/workspace/round-seen.ts');

// The app with project p open in the window in front. `page` is how the window stands, `view` what it shows; `change` alters project p as main's push does.
function openApp(t, { unread = 0, acknowledge } = {}) {
  const page = { focus: true, visible: 'visible', unseen: false }, view = { open: 'p', popup: null }, seen = [];
  let push, project = { id: 'p', name: 'P', terminals: [], unread, lastCompletedAt: null };
  const app = appView(t, { project,
    dom: { hasFocus: () => page.focus, get visibilityState() { return page.visible; }, documentElement: { hasAttribute: () => page.unseen } },
    bridge: { onState(fn) { push = fn; return () => {}; }, acknowledge: async id => { seen.push(id); acknowledge?.(id); return { ok: true }; } },
    './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId: view.open, focus: id => { view.open = id; } }) },
    './file-popup': { usePopup: () => view.popup },
  });
  const change = patch => {
    project = { ...project, ...patch };
    push({ projects: [project, { id: 'q', name: 'Q', terminals: [], unread: 0, lastCompletedAt: null }], settings: {} });
    app.render();
  };
  change({});
  return { app, page, view, seen, change, finish: () => change({ unread: project.unread + 1, lastCompletedAt: (project.lastCompletedAt ?? 0) + 1 }) };
}

test('a round that ends in the open project of the window in front is seen, once for each round', t => {
  const { app, seen, change, finish } = openApp(t);
  assert.deepEqual(seen, []);
  finish(); app.render(); change({ name: 'Renamed' });
  assert.deepEqual(seen, ['p']);
  finish(); assert.deepEqual(seen, ['p', 'p'], 'a second round before main answered');
  change({ unread: 0 }); app.render();
  assert.equal(seen.length, 2, 'nothing is left to mark');
});

const away = {
  'a minimized window': [({ page }) => { page.unseen = true; }, ({ page }) => { page.unseen = false; }],
  'a covered window': [({ page }) => { page.focus = false; page.visible = 'hidden'; }, ({ page }) => { page.focus = true; page.visible = 'visible'; }],
  'a window without the focus': [({ page }) => { page.focus = false; }, ({ page }) => { page.focus = true; }],
  'another project': [({ view }) => { view.open = 'q'; }, ({ view }) => { view.open = 'p'; }],
  'the overview': [({ view }) => { view.open = null; }, ({ view }) => { view.open = 'p'; }],
  'a file popup': [({ view }) => { view.popup = { kind: 'file', projectId: 'p', path: 'a.txt' }; }, ({ view }) => { view.popup = null; }],
};
for (const [name, [leave, back]] of Object.entries(away)) test(`${name} keeps a finished round unread until the owner is back at the conversation`, t => {
  const ui = openApp(t);
  leave(ui); ui.finish();
  assert.deepEqual(ui.seen, []);
  back(ui); ui.app.render();
  assert.deepEqual(ui.seen, ['p']);
});

test('a file over the conversation keeps a finished round unread, also when a link opens another one, until it closes', async t => {
  const { app, seen, finish } = openApp(t);
  await app.render().find(node => node.type === app.AgentSidebar).props.children({}).props.onSelectFile('a.txt');
  app.render(); finish();
  const card = () => app.render().find(node => node.props?.onRevealProject).props;
  await card().onFocus('p', 'b.txt'); app.render();
  assert.deepEqual(seen, []);
  await card().onFocus('p'); app.render();
  assert.deepEqual(seen, ['p']);
});

test('opening a project in a window nobody sees leaves it unread', async t => {
  const { app, page, view, seen } = openApp(t, { unread: 1 });
  seen.length = 0; view.open = null; page.unseen = true;
  await app.render().find(node => node.props?.onRevealProject).props.onFocus('p'); app.render();
  assert.deepEqual([view.open, seen], ['p', []]);
});

const lead = { id: 'p', cliActive: true, needsInput: null };
const waits = {
  'a message for the owner': { awaitingDecision: { id: 'd', at: 1, excerpt: '' } },
  'a question or permission request of the lead': { terminals: [{ ...lead, needsInput: '' }] },
  'a request of a member': { terminals: [{ ...lead, agentUsage: { calls: [{ items: [{ state: 'running', seat: 'builder', awaiting: true }] }] } }] },
};
for (const [name, waiting] of Object.entries(waits)) test(`${name} keeps the mark until it is answered`, t => {
  const { seen, change } = openApp(t);
  change({ ...waiting, unread: 1, lastCompletedAt: 1 });
  assert.deepEqual(seen, []);
  change({ awaitingDecision: null, terminals: [lead] });
  assert.deepEqual(seen, ['p']);
});

test('once seen, a mark does not come back by a repeated or background completion', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-round-seen-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new WorkspaceStore(path.join(dir, 'workspace.json')), { project } = store.add(dir);
  const { seen, change } = openApp(t, { acknowledge: () => store.acknowledge(project.id) });
  const publish = () => change({ unread: project.unread, lastCompletedAt: project.lastCompletedAt });
  store.expectCompletion(project.id);
  assert.equal(store.complete(project.id, 'thread:one', 1), true);
  publish(); assert.equal(project.unread, 0);
  for (const event of ['thread:one', 'thread:background']) assert.equal(store.complete(project.id, event, 2), false);
  publish(); assert.deepEqual([project.unread, project.completionArmed, seen], [0, false, ['p']]);
});

test('the window is asked again at each change of its focus or visibility, until let go', t => {
  const document = new EventTarget(), window = new EventTarget(); let told = 0;
  stubGlobals(t, { document, window });
  const all = () => { for (const event of ['focus', 'blur']) window.dispatchEvent(new Event(event)); document.dispatchEvent(new Event('visibilitychange')); };
  const stop = followFront(() => { told++; });
  all(); assert.equal(told, 3);
  stop(); all(); assert.equal(told, 3);
});
