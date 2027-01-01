const { Activity } = require('react');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appView } = require('./helpers/app-view.cjs');
const { explorerView } = require('./helpers/explorer-view.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const noop = () => {};

// The window with projects p and q, p expanded. `go` is a card's own way in, `told` main's (a notification's click).
async function twoProjects(t, page = { querySelector: () => null }, more = {}) {
  const named = id => ({ id, name: id, terminals: [], ...more }), push = {};
  let focusedId = 'p';
  const state = ids => ({ projects: ids.map(named), settings: {} });
  const app = appView(t, { project: named('p'), 'react-dom': { flushSync: run => run() },
    bridge: { onState: fn => { push.state = fn; fn(state(['p', 'q'])); return noop; }, onFocusProject: fn => { push.told = fn; return noop; } },
    './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId, focus: id => { focusedId = id; } }) } });
  await settle();
  const find = wanted => {
    const nodes = app.render(), layout = nodes.find(node => node.props.className === 'workspace-layout');
    layout.props.ref.current = { ownerDocument: page };
    return nodes.find(wanted);
  };
  const places = () => app.render().filter(node => node.type === Activity).map(({ key, props }) => ({ id: key.replace(/^.*\$/, ''), mode: props.mode, view: props.children }));
  const explorer = () => find(node => node.type === app.AgentSidebar).props.children({}).props;
  const shown = () => { const props = find(node => node.props?.registerGuard || node.props?.onOpenFile)?.props; return props ? [props.projectId, props.filePath, props.mode] : null; };
  const step = async run => { app.render(); await run(); await settle(); return shown(); };
  return { explorer, push, step, places, guard: () => find(node => node.props?.registerGuard).props.registerGuard,
    go: (id, file) => step(() => find(node => node.props?.onRevealProject).props.onFocus(id, file)), focused: () => focusedId,
    has: ids => step(() => push.state(state(ids))), close: () => find(node => node.props?.registerGuard).props.onClose() };
}

test('a file or diff left open is open again on the way back to its project, and one the owner closed is not', async t => {
  const view = await twoProjects(t);
  await view.step(() => view.explorer().onSelectFile('a.txt'));
  assert.equal(await view.go('q'), null, 'the other project has none of its own');
  await view.step(() => view.explorer().onOpenChange('b.txt', 'staged'));
  assert.deepEqual(await view.go('p'), ['p', 'a.txt', undefined]);
  assert.equal(view.explorer().selectedFile, 'a.txt');
  assert.deepEqual(await view.go('q'), ['q', 'b.txt', 'staged']);
  await view.go('p');
  assert.equal(await view.step(() => view.close()), null);
  await view.go('q');
  assert.equal(await view.go('p'), null);
});

test('what leads to the conversation closes the file over it', async t => {
  const view = await twoProjects(t);
  await view.step(() => view.explorer().onSelectFile('a.txt'));
  await view.go('q');
  assert.equal(await view.step(() => view.push.told('p')), null, 'a notification');
  await view.step(() => view.explorer().onSelectFile('a.txt'));
  await view.go('q');
  assert.equal(await view.go('p', null), null, 'a badge of the card');
});

test('the head of the column goes to a project as it was left, or to its conversation, and asks about unsaved text first', async t => {
  const view = await twoProjects(t), to = (id, talk) => view.step(() => view.explorer().onOpenProject(id, talk));
  assert.deepEqual(view.explorer().projects, [{ id: 'p', name: 'p', state: 'idle' }, { id: 'q', name: 'q', state: 'idle' }]);
  const lines = view.explorer().projects;
  await view.has(['p', 'q']); assert.equal(view.explorer().projects, lines, 'news that says the same draws nothing');
  assert.equal(view.explorer().talk, null, 'one lead has no such row');
  await view.step(() => view.explorer().onSelectFile('a.txt'));
  await to('q', false); await view.step(() => view.explorer().onSelectFile('b.txt'));
  assert.deepEqual(await to('p', false), ['p', 'a.txt', undefined]);
  assert.equal(await to('q', true), null, 'its conversation');
  await to('p', false); view.guard()(async () => false);
  assert.deepEqual([await to('q', true), view.focused()], [['p', 'a.txt', undefined], 'p'], 'the owner keeps the text');
});

test('with two positions the row shows the Researcher’s conversation, also over a file, and is current only while it is on screen', async t => {
  stubGlobals(t, { matchMedia: () => ({ matches: false }) });
  const { pick, positionShown } = require('../src/features/terminal/position-shown.ts');
  const view = await twoProjects(t, undefined, { positions: { researcher: 'r', manager: 'm' }, terminals: [{ id: 'r' }, { id: 'm' }] }), talk = () => view.explorer().talk;
  assert.equal(talk().shown, true);
  pick('p', 'm'); assert.equal(talk().shown, false, 'the manager’s is shown');
  await view.step(() => view.explorer().onSelectFile('a.txt'));
  const register = view.guard(); register(async () => false);
  assert.deepEqual(await view.step(() => talk().open()), ['p', 'a.txt', undefined]);
  assert.equal(positionShown({ id: 'p', positions: { researcher: 'r', manager: 'm' } }), 'manager', 'nothing moves while the file stays');
  register(async () => true);
  assert.equal(await view.step(() => talk().open()), null); assert.equal(talk().shown, true);
});

test('a removed project keeps its unsaved editor until the owner lets it go, and nothing of it after', async t => {
  const view = await twoProjects(t), answers = [];
  await view.step(() => view.explorer().onSelectFile('a.txt'));
  const register = view.guard();
  register(() => new Promise(resolve => answers.push(resolve)));
  assert.deepEqual(await view.has(['q']), ['p', 'a.txt', undefined], 'the question is still open');
  answers[0](true); await settle();
  assert.equal(view.focused(), null);
  register(null);
  await view.has(['p', 'q']);
  assert.equal(await view.go('p'), null);
});

test('each visited sidebar stays behind the shown one, not drawn again; a removed project’s goes, and one left under a dialog', async t => {
  let layer = null;
  const view = await twoProjects(t, { querySelector: () => layer });
  const first = view.places()[0].view;
  await view.go('q');
  assert.deepEqual(view.places().map(({ id, mode }) => [id, mode]), [['q', 'visible'], ['p', 'hidden']]);
  assert.equal(view.places()[1].view, first);
  await view.has(['q', 'p']);
  assert.equal(view.places()[1].view, first, 'news of it draws nothing');
  await view.go('p');
  assert.deepEqual(view.places().map(({ id, mode }) => [id, mode]), [['p', 'visible'], ['q', 'hidden']]);
  await view.has(['p']);
  assert.deepEqual(view.places().map(({ id }) => id), ['p']);
  await view.has(['p', 'q']);
  layer = {}; await view.go('q');
  assert.deepEqual(view.places().map(({ id }) => id), ['q'], 'hidden, the dialog would hold the whole window');
});

test('the first tab stays mounted behind the others, not drawn there, and each list goes back once to where it was left', t => {
  const { render } = explorerView(t);
  let panel = 'first';
  const draw = () => render({ agentPanel: panel }), open = label => draw().find(node => node.props['aria-label'] === label).props.onClick();
  const first = () => { const nodes = draw(), at = nodes.findIndex(node => node.props.className === 'explorer-agent'); return [nodes[at - 1].props.mode, nodes[at].props.children]; };
  const list = { isConnected: true, clientHeight: 200, scrollTop: 340 }, was = panel;
  draw().find(node => node.type === 'aside').props.onScrollCapture({ target: list });
  open('资源管理器');
  panel = 'second';
  Object.assign(list, { clientHeight: 0, scrollTop: 0 });
  draw().find(node => node.type === 'aside').props.onScrollCapture({ target: list });
  assert.deepEqual(first(), ['hidden', was]);
  list.clientHeight = 200; open('Agent');
  assert.deepEqual(first(), ['visible', panel]);
  assert.equal(list.scrollTop, 340);
  list.scrollTop = 20; draw();
  assert.equal(list.scrollTop, 20, 'put back once, never held');
});
