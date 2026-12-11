const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { explorerView } = require('./helpers/explorer-view.cjs');

const noop = () => {};
// The words of a node in order, its own strings and numbers and its children's words.
const text = node => [].concat(node.props.children ?? []).flat(Infinity)
  .map(part => part && typeof part === 'object' ? text(part) : typeof part === 'string' || typeof part === 'number' ? String(part) : '').join('');
const ssh = { id: 'r', name: 'Remote', path: '/srv/app', kind: 'ssh', ssh: { host: '<host>', configFile: null } };

test('the title is one "Project: name" line with a folder button, and a local project opens in the file manager', async t => {
  const { render } = explorerView(t);
  const revealed = [];
  window.agentrix.revealProject = async id => { revealed.push(id); return { ok: true, value: { kind: 'external' } }; };
  const header = render({}).find(node => node.props.className === 'explorer-title');
  const title = elements(header.props.children).find(node => node.type === 'h2');
  assert.equal(text(title), '项目： Fixture');
  const parts = elements(title.props.children);
  assert.deepEqual(parts.map(node => [node.props.className, text(node)]), [['explorer-title-label', '项目：'], ['explorer-title-name', 'Fixture']],
    'the label and the name are two pieces: the label grey and regular, the name strong');
  assert.equal(header.props.title, 'Fixture\n/project');
  const inside = elements(header.props.children);
  assert.equal(inside.some(node => node.props.className === 'explorer-path'), false);
  const button = inside.find(node => node.type === 'button');
  assert.equal(button.props['aria-label'], '在文件管理器中打开项目目录');
  await button.props.onClick();
  assert.deepEqual(revealed, ['p']);
});

test('in English the title reads "Project: name"', t => {
  const english = require('../electron/locales/en.json');
  const view = hookHarness('src/features/files/ProjectExplorer.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }),
    './file-icons': {}, './entry-noise': {}, './ExplorerFileActions': { useExplorerFileActions: () => ({}) },
    './tree-reveal.ts': { useTreeReveal: noop }, './GitPanel': { GitBadge: noop, GitPanel: noop },
    './git-status': { gitDecorations: () => new Map() }, './useGitStatus': { useGitStatus: () => ({}) },
    './shortcuts': { shortcut: noop }, './i18n': { t: (value, values = {}) => (english[value] ?? value).replace(/\{(\w+)\}/g, (_, key) => values[key]) },
  });
  stubGlobals(t, { window: { addEventListener: noop, removeEventListener: noop, agentrix: { fileTreeFocus: noop } } }, () => view.dispose());
  const project = { id: 'p', name: 'Fixture', path: '/project', kind: 'local' };
  const header = elements(view.render('ProjectExplorer', { project, expandedPaths: [], onCollapse: noop }).result)
    .find(node => node.props.className === 'explorer-title');
  assert.equal(text(elements(header.props.children).find(node => node.type === 'h2')), 'Project: Fixture');
});

test('an SSH project\'s folder button opens the remote files dialog instead of the file manager', async t => {
  const { render } = explorerView(t);
  window.agentrix.revealProject = () => assert.fail('an SSH project never opens the file manager');
  const find = () => render({ project: ssh }).find(node => node.props.className === 'explorer-title');
  const button = elements(find().props.children).find(node => node.type === 'button');
  assert.equal(button.props['aria-label'], '浏览并下载远程文件');
  assert.equal(render({ project: ssh }).some(node => node.props.project === ssh && node.props.onClose), false);
  await button.props.onClick();
  const dialog = render({ project: ssh }).find(node => node.props.project === ssh && node.props.onClose);
  assert.ok(dialog, 'the remote files dialog is mounted');
});

function dialogView(t, listings, download) {
  const listed = [], downloads = [];
  // The dialog awaited the latest listing before answered does, so answered resumes after the dialog stored it.
  let listing = Promise.resolve();
  const view = hookHarness('src/features/files/RemoteFilesDialog.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }),
    './file-icons': { fileIcon: () => null, folderIcon: () => null },
    './i18n': { t: (value, values = {}) => value.replace(/\{(\w+)\}/g, (_, key) => values[key]) },
  });
  stubGlobals(t, { window: { agentrix: {
    listDirectory: (id, path, offset) => { listed.push([id, path, offset]); return listing = Promise.resolve({ ok: true, value: listings[path] }); },
    downloadRemoteFile: (id, path) => { downloads.push([id, path]); return download.promise; },
  } } }, () => view.dispose());
  const render = () => elements(view.render('RemoteFilesDialog', { project: ssh, onClose: noop }).result);
  return { listed, downloads, render, answered: () => listing.then(noop) };
}

test('the remote files dialog browses into a folder and downloads a file with its progress and saved place', async t => {
  let finish;
  const download = { promise: new Promise(resolve => { finish = resolve; }) };
  const listings = {
    '': { path: '', total: 2, nextOffset: null, entries: [{ name: 'src', path: 'src', kind: 'directory' }, { name: 'a.txt', path: 'a.txt', kind: 'file', size: 2048 }] },
    src: { path: 'src', total: 1, nextOffset: null, entries: [{ name: 'b.ts', path: 'src/b.ts', kind: 'file' }] },
  };
  const { listed, downloads, render, answered } = dialogView(t, listings, download);
  render(); await answered();
  const rows = render().filter(node => node.props.entry);
  assert.deepEqual(rows.map(node => node.props.entry.path), ['src', 'a.txt']);
  // Row is a component: call it to reach its buttons.
  const row = entry => elements(rows.find(node => node.props.entry.path === entry).type(rows.find(node => node.props.entry.path === entry).props));
  assert.equal(row('a.txt').find(node => node.props.className === 'remote-files-size').props.children, '2.0 KB');
  row('src').find(node => node.props.className === 'remote-files-name').props.onClick();
  render(); await answered();
  assert.deepEqual(listed, [['r', '', 0], ['r', 'src', 0]]);
  const inner = render().filter(node => node.props.entry);
  assert.deepEqual(inner.map(node => node.props.entry.path), ['src/b.ts']);
  const file = inner[0];
  const pressed = elements(file.type(file.props)).find(node => node.props.className === 'remote-files-download');
  assert.equal(text(pressed), '下载');
  const running = pressed.props.onClick();
  const busy = render().find(node => node.props.entry?.path === 'src/b.ts');
  const busyButton = elements(busy.type(busy.props)).find(node => node.props.className === 'remote-files-download');
  assert.equal(busyButton.props.disabled, true);
  assert.equal(text(busyButton), '下载中…');
  assert.deepEqual(downloads, [['r', 'src/b.ts']]);
  finish({ ok: true, value: { savedTo: '<home>/Downloads/b.ts', bytes: 4 } });
  await running;
  const status = render().find(node => node.props.role === 'status');
  assert.equal(text(status), '已保存到 <home>/Downloads/b.ts');
});
