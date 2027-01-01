// The label of a project switch (number, name, position) is seen in the open view, also over a file or diff left open in the project gone to.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appView } = require('./helpers/app-view.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {};
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

test('a switch in the open view names its project, and marks the cards as covered only where a file lies over them', async t => {
  const ProjectCard = () => null, projects = ['p', 'q'].map(id => ({ id, name: id, terminals: [] }));
  let focusedId = 'p', keydown;
  stubGlobals(t, { setTimeout: () => 0, clearTimeout: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop });
  const app = appView(t, { project: projects[0], 'react-dom': { flushSync: run => run() }, './ProjectPanel': { ProjectCard },
    bridge: { onState: fn => { fn({ projects, settings: {} }); return noop; } },
    dom: { querySelector: () => null, addEventListener: (name, listener) => { if (name === 'keydown') keydown = listener; } },
    './app-commands': { handleAppShortcut: (_document, event, run) => run(event.action) },
    './grid-navigation': { gridColumns: () => 2, gridNeighbor: (_ids, current) => current === 'p' ? 'q' : 'p' },
    './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId, focus: id => { focusedId = id; } }) } });
  const nodes = () => {
    const all = app.render();
    all.find(node => node.props.className === 'workspace-layout').props.ref.current = { ownerDocument: { querySelector: () => null } };
    return all;
  };
  const press = async () => {
    nodes(); keydown({ action: 'nextProject' }); await settle();
    const all = nodes();
    return { named: all.filter(node => node.type === ProjectCard && node.props.navTarget).map(node => node.props.project.id),
      covered: all.find(node => /^grid-area/.test(node.props.className)).props.className.split(' ').includes('is-covered') };
  };
  await nodes().find(node => node.type === app.AgentSidebar).props.children({}).props.onSelectFile('a.txt');
  assert.deepEqual(await press(), { named: ['q'], covered: false });
  assert.deepEqual(await press(), { named: ['p'], covered: true }, 'its file is open again over the card');
});

test('over an open file the cards stay unseen, and the label alone is drawn above the file', () => {
  const workspace = readCss('src/features/workspace/workspace.css'), files = readCss('src/features/files/files.css');
  assertRule(workspace, '.grid-area.is-covered', { visibility: 'hidden' });
  assertRule(workspace, '.grid-area.is-covered .panel-nav-hud', { visibility: 'visible' });
  const above = Number(workspace.rule('.grid-area.is-covered')['z-index']), file = Number(files.rule('.file-preview')['z-index']);
  assert.ok(above > file, `the cards' layer ${above} lies above the file's ${file}`);
  assertRule(workspace, '.project-panel > .panel-nav-hud', { 'pointer-events': 'none' }, 'the file under it still takes the pointer');
});
