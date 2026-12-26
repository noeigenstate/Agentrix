// Dialogs and cards of the workbench: what a second Escape, a file picker given up, a late answer, a hidden card or a scrolled overview must not break.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, icons = new Proxy({}, { get: () => noop }), i18n = { t: text => text, currentLanguage: () => 'zh' };
const deferred = () => { let resolve; return { promise: new Promise(done => { resolve = done; }), resolve: value => resolve(value) }; };

// A dialog on stub hooks; draw() is its <dialog> with what it holds.
function dialog(t, file, name, props, agentrix = {}) {
  stubGlobals(t, { window: { agentrix } });
  const view = hookHarness(file, { '@phosphor-icons/react': icons, './i18n': i18n, './cli-names': { cliNames: () => '' }, './held-turns.ts': { showModalHeld: noop },
    './avatar-image': { AVATAR_TYPES: [], AVATAR_MAX_BYTES: 0 }, './beta-agreement': { betaAgreementClauses: () => [] } });
  return { view, draw: () => elements(view.render(name, props).result) };
}
const addDialog = (t, props, add) => dialog(t, 'src/features/workspace/AddProjectDialog.tsx', 'AddProjectDialog', { onClose: noop, onAdded: noop, onError: noop, ...props },
  { getSSHInfo: async () => ({ ok: false }), addProjects: add });
const imageDialog = (t, props, save) => dialog(t, 'src/features/workspace/ProjectImageDialog.tsx', 'ProjectImageDialog', { index: 0, onClose: noop, ...props },
  { listProjectImageCandidates: async () => ({ ok: true, value: { candidates: [] } }), setProjectImage: save });
const submit = drawn => drawn.find(node => node.type === 'form').props.onSubmit({ preventDefault: noop });

test('a busy dialog the browser closes at a second Escape tells its parent, so it can open again', t => {
  let closed = 0;
  const onClose = () => { closed++; };
  const beta = dialog(t, 'src/features/settings/BetaAgreementDialog.tsx', 'BetaAgreementDialog', { busy: true, error: '', onAgree: noop, onCancel: onClose });
  const add = addDialog(t, { onClose }, () => new Promise(noop));
  submit(add.draw());
  const image = imageDialog(t, { project: { id: 'p', name: 'P', image: 'data:x' }, onClose }, () => new Promise(noop));
  image.draw().find(node => node.props.children === '恢复原样').props.onClick();
  submit(image.draw());
  for (const [index, { draw }] of [beta, add, image].entries()) {
    const event = { preventDefault: noop, stopPropagation: noop }, [root] = draw();
    root.props.onCancel(event); assert.equal(closed, index, 'the first Escape waits');
    root.props.onClose(event); assert.equal(closed, index + 1);
  }
});

test('a file picker given up keeps the image dialog and its unsaved choice', t => {
  let closed = 0, stopped = 0;
  const [root] = imageDialog(t, { project: { id: 'p', name: 'P' }, onClose: () => { closed++; } }).draw(), self = {};
  const cancel = target => root.props.onCancel({ target, currentTarget: self, preventDefault: noop, stopPropagation: () => { stopped++; } });
  cancel({}); assert.deepEqual([closed, stopped], [0, 1], 'and the settings above hear nothing of it');
  cancel(self); assert.deepEqual([closed, stopped], [1, 2]);
});

test('what a dialog closed meanwhile still waited for closes no newer dialog, and its failure is told by the window', async t => {
  let closed = 0, added = 0, answer = deferred();
  const errors = [], props = { onClose: () => { closed++; }, onAdded: () => { added++; }, onError: message => errors.push(message) };
  for (const value of [{ ok: true, value: ['p'] }, { ok: false, error: '连不上' }]) {
    const { view, draw } = addDialog(t, props, () => answer.promise);
    submit(draw()); view.dispose(); answer.resolve(value);
    // The dialog awaits the same answer, and did so first: it has taken it once this goes on.
    await answer.promise; answer = deferred();
  }
  assert.deepEqual([closed, added, errors], [0, 1, ['连不上']]);
  const image = imageDialog(t, { project: { id: 'p', name: 'P', image: 'data:x' }, onClose: props.onClose }, () => answer.promise);
  image.draw().find(node => node.props.children === '恢复原样').props.onClick();
  submit(image.draw()); image.view.dispose(); answer.resolve({ ok: true }); await answer.promise;
  assert.equal(closed, 0);
});

test('a VS Code remote address fills the host and the folder, with a user name and in VS Code’s own encoding', t => {
  const { draw } = addDialog(t);
  draw().filter(node => node.type === 'button' && node.props['aria-pressed'] === false).at(-1).props.onClick();
  const field = label => draw().find(node => node.type === 'input' && node.props['aria-label'] === label).props;
  const paste = value => { field('远程项目目录').onChange({ target: { value } }); return [field('SSH 主机').value, field('远程项目目录').value]; };
  assert.deepEqual(paste('vscode-remote://ssh-remote+box/srv/a%20b'), ['box', '/srv/a b']);
  assert.deepEqual(paste('vscode-remote://ssh-remote+me@box/srv'), ['me@box', '/srv']);
  assert.deepEqual(paste('vscode-remote://ssh-remote%2Byou%40host/home'), ['you@host', '/home']);
  assert.deepEqual(paste('~/project'), ['you@host', '~/project']);
  assert.deepEqual(paste('vscode-remote://wsl+Ubuntu/home'), ['you@host', 'vscode-remote://wsl+Ubuntu/home'], 'another kind of address is left as typed');
});

function card(t) {
  stubGlobals(t, { window: { agentrix: { restartProject: noop } }, document: { addEventListener: noop, removeEventListener: noop } });
  const ProjectImageDialog = () => null, shell = {}, log = [];
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', { '@phosphor-icons/react': icons, './i18n': i18n,
    'react-dom': { createPortal: (child, host) => ({ child, host }) }, './native-store.ts': { useNativeValue: select => select(new Map()) }, './ProjectTerminals': { ProjectTerminals: noop },
    './active-terminal': { useActiveTerminal: noop }, './ActivityPane': {}, './SubagentChip': { SubagentChip: noop }, './voice-input': { useVoice: () => ({}) },
    './time': {}, './shortcuts': { shortcut: noop }, './ProjectImageDialog': { ProjectImageDialog }, './IconButton': { IconButton: noop }, './card-tab.ts': { skipUnseenInCard: () => noop } });
  stubGlobals(t, {}, () => view.dispose());
  const project = { id: 'p', name: 'P', path: '/p', kind: 'local', status: 'shell', terminals: [{ id: 't', status: 'shell' }], lastCompletedAt: null };
  const render = props => view.render('ProjectPanel', { project, index: 0, hidden: false, focused: false, activityOpen: true, onFocus: noop, onAction: () => log.push('act'), ...props }).result;
  // The portal is no element, so the card's own children are looked through without it.
  const find = (tree, test) => tree.props.children.flat().flatMap(child => child?.host ? [] : elements(child)).find(node => test(node.props));
  const anchor = tree => find(tree, props => props.className === 'panel-menu-anchor'), menu = tree => find(tree, props => props.role === 'menu');
  const button = { focus: () => log.push('button') };
  const open = () => {
    const tree = render();
    tree.props.ref.current = { closest: () => shell, querySelectorAll: () => [] };
    anchor(tree).props.ref.current = { contains: () => true, querySelector: () => button };
    find(tree, props => props.label === '{name} 的更多操作').props.onClick();
  };
  const choose = text => elements(menu(render())).find(node => node.props.role === 'menuitem' && [node.props.children].flat().includes(text)).props.onClick();
  return { render, open, choose, anchor, menu, button, shell, log, ProjectImageDialog };
}

test('the image dialog stands in the shell, so a card hidden under it does not leave the window blocked by an unseen dialog', t => {
  const { render, open, choose, shell, ProjectImageDialog } = card(t);
  open(); choose('项目图片…');
  const portal = render({ hidden: true }).props.children.flat().find(node => node?.host);
  assert.deepEqual([portal?.child.type === ProjectImageDialog, portal?.host === shell], [true, true]);
});

test('a card’s menu closes with a Tab, and as its card expands or hides; a chosen row leaves the focus on the menu’s button', t => {
  const { render, open, choose, anchor, menu, button, log } = card(t);
  open();
  anchor(render()).props.onKeyDown({ key: 'Tab', currentTarget: { querySelector: () => button }, preventDefault: () => assert.fail('Tab goes on') });
  assert.deepEqual([menu(render()), log], [undefined, ['button']]);
  for (const props of [{ focused: true }, { hidden: true }]) {
    open(); assert.ok(menu(render()));
    render(props); assert.equal(menu(render()), undefined, JSON.stringify(props));
  }
  log.length = 0; open(); choose('重启当前项目');
  assert.deepEqual(log, ['button', 'act']);
});

test('the overview keeps its scroll as a card flies back to it, and shows the card of a project switched to meanwhile', t => {
  const css = readCss('src/features/workspace/workspace.css'), shown = [];
  let view;
  stubGlobals(t, { CSS: { escape: value => value } }, () => view?.dispose());
  view = hookHarness('src/features/workspace/useProjectFocusMotion.ts', { './motion': {}, './held-turns.ts': { holdTurns: () => noop, spread: () => noop } });
  const render = () => view.render('useProjectFocusMotion', 'off').result;
  render().root.current = { querySelector: selector => {
    const id = /data-project-id="(.*)"/.exec(selector)?.[1];
    return id ? { getBoundingClientRect: () => ({}), scrollIntoView: () => shown.push(id) } : selector === '.grid-area' ? { scrollTop: 0, scrollLeft: 0 } : null;
  } };
  const go = (...ids) => { for (const id of ids) { render().focus(id); render(); } };
  go('a', null); assert.deepEqual(shown, [], 'back from the project that was opened, the place it was left at is the right one');
  go('a', 'b', null); assert.deepEqual(shown, ['b']);
  assertRule(css, '.app-shell[data-focus-motion="opening"] .grid-area', { overflow: 'visible' });
  assert.equal(css.blocks.some(block => block.selectors.includes('.app-shell[data-focus-motion] .grid-area')), false, 'a grid that stops scrolling shows its first rows');
});
