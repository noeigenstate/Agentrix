const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : React.isValidElement(node) ? [node, ...nodes(node.props.children)] : [];
const image = 'data:image/png;base64,aW1hZ2U=';
function fixture(t, projects) {
  const before = global.window;
  global.window = { agentrix: new Proxy({}, { get: (_target, name) => { assert.fail(`settings list unexpectedly accessed ${String(name)}`); } }) };
  t.after(() => { global.window = before; });
  let editing = null;
  const Child = () => null;
  const filename = path.join(__dirname, '../src/features/settings/ProjectImagesSettings.tsx'), mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = mod.require.bind(mod);
  mod.require = name => name === 'react' ? { useState: () => [editing, value => { editing = value; }] }
    : name.endsWith('.css') ? {} : name === '../../shared/i18n' ? { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_match, key) => values[key]) }
    : name === '../workspace/ProjectImageDialog' ? { ProjectImageDialog: Child } : original(name);
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, filename);
  const render = (current = projects) => mod.exports.ProjectImagesSettings({ projects: current });
  return { render, child: (current = projects) => nodes(render(current)).find(node => node.type === Child) };
}

const projects = [
  { id: 'remote', name: 'Remote', path: '/srv/work', kind: 'ssh', ssh: { host: 'dev' }, image, imageMode: 'auto' },
  { id: 'custom', name: 'Local image', path: 'C:/work/image', kind: 'local', image },
  { id: 'number', name: 'Local number', path: 'C:/work/number', kind: 'local', imageMode: 'number' },
  { id: 'empty', name: 'Local automatic', path: 'C:/work/empty', kind: 'local' },
];

test('thumbnail preferences list every open project in workspace order, including SSH and original numbering', t => {
  const h = fixture(t, projects), tree = nodes(h.render());
  const rows = tree.filter(node => node.props.className === 'setting-row project-image-setting-row');
  assert.deepEqual(rows.map(row => row.props['data-project-image-id']), projects.map(project => project.id));
  assert.equal(tree.filter(node => node.type === 'button').length, projects.length);
  assert.ok(tree.some(node => node.type === 'small' && node.props.children === 'dev:/srv/work'));
  assert.deepEqual(tree.filter(node => node.props.className === 'project-image-setting-mode').map(node => node.props.children), ['自动', '自选', '编号', '自动']);
  assert.deepEqual(tree.filter(node => node.props.className === 'project-image-setting-thumb').map(node => React.isValidElement(node.props.children) ? 'image' : node.props.children), ['image', 'image', '03', '04']);
  assert.equal(h.child(), undefined);
});

test('opening an editor resolves the current project and its current workspace index', t => {
  const h = fixture(t, projects);
  nodes(h.render()).find(node => node.type === 'button' && node.props['aria-label'] === '更改 Local image 的项目图片').props.onClick();
  assert.equal(h.child().props.project, projects[1]);
  assert.equal(h.child().props.index, 1);
  const updated = { ...projects[1], image: 'background-update', imageMode: 'auto' }, reordered = [updated, projects[0]];
  assert.equal(h.child(reordered).props.project, updated); assert.equal(h.child(reordered).props.index, 0);
  h.child().props.onClose(); assert.equal(h.child(), undefined);
});

test('removing an edited project unmounts its dialog and an empty workspace has no controls', t => {
  const h = fixture(t, projects);
  nodes(h.render()).find(node => node.type === 'button').props.onClick(); assert.ok(h.child());
  assert.equal(h.child(projects.slice(1)), undefined);
  const empty = nodes(h.render([]));
  assert.equal(empty.some(node => node.type === 'button'), false);
  assert.ok(empty.some(node => node.props.children === '当前没有打开的项目。'));
});

function settingsDialogFixture(t, props = {}) {
  const before = global.window, slots = [], updates = [], failures = [];
  global.window = { agentrix: new Proxy({}, { get: (_target, name) => { assert.fail(`settings navigation unexpectedly accessed ${String(name)}`); } }) };
  t.after(() => { global.window = before; });
  let cursor = 0;
  const hooks = {
    useState(value) { const index = cursor++; if (!(index in slots)) slots[index] = value; return [slots[index], next => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; }]; },
    useRef(value) { const index = cursor++; return slots[index] ??= { current: value }; },
    useEffect(callback) { const index = cursor++; if (!(index in slots)) { slots[index] = true; callback(); } },
    useLayoutEffect(run, deps) {
      const index = cursor++, last = slots[index];
      if (last && deps.every((value, at) => Object.is(value, last.deps[at]))) return;
      last?.stop?.(); slots[index] = { deps, stop: run() };
    },
    useMemo(build, deps) {
      const index = cursor++, last = slots[index];
      if (!last || deps.some((value, at) => !Object.is(value, last.deps[at]))) slots[index] = { value: build(), deps };
      return slots[index].value;
    },
    useCallback: (callback, deps) => hooks.useMemo(() => callback, deps),
  };
  const List = () => null, Avatar = () => null;
  const filename = path.join(__dirname, '../src/features/settings/SettingsDialog.tsx'), mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = mod.require.bind(mod), empty = () => null;
  const components = {
    './AgentRuntimeSettings': { AgentRuntimeSettings: empty },
    '../voice/VoiceSettings': { VoiceSettings: empty }, '../shortcuts/ShortcutSettings': { ShortcutSettings: empty },
    '../agents/AgentsSettings': { AgentsSettings: empty }, './TerminalFontSettings': { TerminalFontSettings: empty },
    './UserAvatarSetting': { UserAvatarSetting: Avatar },
    './ProjectImagesSettings': { ProjectImagesSettings: List }, './AboutSettings': { AboutSettings: empty },
    '../../shared/cli-names': { cliNames: () => 'Claude Code、Antigravity 和 Codex' },
  };
  mod.require = name => name === 'react' ? hooks : name === '@phosphor-icons/react' ? new Proxy({}, { get: () => empty })
    : name === '../../shared/i18n' ? { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_match, key) => values[key]), currentLanguage: () => 'zh' }
    : name === '../../shared/Select' ? { Select: empty }
    : name === '../../shared/platform' ? { isMac: false, isLinux: false, commandShortcut: key => 'Ctrl+' + key }
    : name === '../shortcuts/shortcuts' ? { shortcut: () => 'Ctrl+Shift+V' } : components[name] || original(name);
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, filename);
  const settings = { language: 'zh', uiZoom: null, terminalFontWeight: 400, userAvatar: '', shortcuts: {} };
  const update = (patch, failed) => { updates.push(patch); failures.push(failed); };
  const render = () => { cursor = 0; return mod.exports.SettingsDialog({ settings, initialSection: 'appearance', localShell: null, agents: null, updates: null, update,
    close: empty, quit: empty, onGuide: empty, onAgents: empty, onCheckUpdate: empty, onInstallUpdate: empty, onDownloadPage: empty, projects, ...props }); };
  const find = predicate => nodes(render()).find(predicate);
  const section = id => find(node => node.props.id === `settings-${id}`);
  return { render, updates, failures, List, Avatar, find, section,
    open: () => find(node => node.props['data-project-images-open'] === true).props.onClick(),
    tab: id => find(node => node.props['data-settings-tab'] === id),
    // A page's rows, inside the fragment its kept rows come in.
    rows: id => React.Children.toArray(section(id).props.children.props.children),
    title: () => find(node => node.props.className === 'settings-main-head').props.children[0].props.children,
  };
}

test('project thumbnails enter from one appearance row and keep the original sidebar categories', t => {
  const h = settingsDialogFixture(t), tree = nodes(h.render());
  const tabs = tree.filter(node => node.props['data-settings-tab']).map(node => node.props['data-settings-tab']);
  assert.deepEqual(tabs, ['appearance', 'terminal', 'agents', 'runtime', 'shortcuts', 'about']);
  const children = h.rows('appearance');
  const avatar = children.findIndex(node => node.type === h.Avatar), entry = children.findIndex(node => node.props['data-project-images-setting'] === true);
  assert.equal(entry, avatar + 1); assert.equal(children[entry].props.className, 'setting-row');
  assert.equal(h.section('project-images').props.hidden, true);
  assert.equal(tree.some(node => node.type === h.List), false);
  h.open();
  assert.equal(h.title(), '项目缩略图'); assert.equal(h.tab('appearance').props['aria-current'], 'page');
  assert.equal(h.tab('appearance').props['aria-controls'], 'settings-project-images');
  assert.equal(h.section('appearance').props.hidden, true); assert.equal(h.section('project-images').props.hidden, false);
  assert.equal(h.find(node => node.type === h.List).props.projects, projects);
  assert.equal(nodes(h.render()).filter(node => node.type === 'dialog').length, 1); assert.deepEqual(h.updates, []);
});

test('back to appearance restores its existing controls without saving settings', t => {
  const h = settingsDialogFixture(t);
  h.open(); h.find(node => node.props['data-project-images-back'] === true).props.onClick();
  assert.equal(h.title(), '外观'); assert.equal(h.section('appearance').props.hidden, false);
  assert.equal(h.section('project-images').props.hidden, true); assert.equal(h.find(node => node.type === h.List), undefined);
  assert.ok(h.find(node => node.type === h.Avatar)); assert.ok(h.find(node => node.props['data-project-images-setting'] === true));
  assert.equal(h.tab('appearance').props['aria-controls'], 'settings-appearance'); assert.deepEqual(h.updates, []);
});

test('choosing any sidebar category exits thumbnail management, including choosing appearance again', t => {
  const h = settingsDialogFixture(t);
  for (const id of ['terminal', 'agents', 'shortcuts', 'about', 'appearance']) {
    h.tab('appearance').props.onClick(); h.open(); h.tab(id).props.onClick();
    assert.equal(h.section('project-images').props.hidden, true); assert.equal(h.find(node => node.type === h.List), undefined);
    h.tab('appearance').props.onClick(); assert.equal(h.title(), '外观'); assert.equal(h.section('appearance').props.hidden, false);
  }
  assert.deepEqual(h.updates, []);
});

test('sidebar arrow navigation leaves thumbnail management and returns to the ordinary appearance page', t => {
  const h = settingsDialogFixture(t); let prevented = 0;
  h.open();
  h.find(node => node.type === 'nav').props.onKeyDown({ key: 'ArrowDown', preventDefault() { prevented++; } });
  assert.equal(h.tab('terminal').props['aria-current'], 'page'); assert.equal(h.section('project-images').props.hidden, true);
  h.find(node => node.type === 'nav').props.onKeyDown({ key: 'ArrowUp', preventDefault() { prevented++; } });
  assert.equal(h.title(), '外观'); assert.equal(h.section('appearance').props.hidden, false); assert.equal(prevented, 2); assert.deepEqual(h.updates, []);
});

test('Home and End go to the first and the last category, and any other key is left alone', t => {
  const h = settingsDialogFixture(t); let prevented = 0;
  const press = key => { h.find(node => node.type === 'nav').props.onKeyDown({ key, preventDefault() { prevented++; } }); return h.title(); };
  assert.deepEqual([press('End'), press('ArrowDown'), press('ArrowUp'), press('Home'), press('a')], ['更新与关于', '外观', '更新与关于', '外观', '外观']);
  assert.equal(prevented, 4);
});

test('the first look at a page shows its first row at once and the others, long ones here, one in each frame; left early it starts over, and seen whole it stays whole', t => {
  let frames = [];
  stubGlobals(t, { requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: () => { frames = []; } });
  const h = settingsDialogFixture(t), tick = () => { const due = frames; frames = []; due.forEach(run => run()); };
  const row = () => ({ style: { removeProperty(name) { delete this[name]; } }, getElementsByTagName: () => ({ length: 120 }) });
  const pages = Object.fromEntries(['appearance', 'terminal', 'about'].map(id => [`#settings-${id}`, { children: [row(), row(), row()] }]));
  h.find(node => node.props.className === 'settings-pane').props.ref.current = { scrollTo() {}, querySelector: id => pages[id] };
  const look = id => { h.tab(id).props.onClick(); h.render(); }, shown = id => pages[`#settings-${id}`].children.map(({ style }) => style.display !== 'none');
  look('terminal'); assert.deepEqual(shown('terminal'), [true, false, false], 'the click lays out one row');
  tick(); tick(); assert.deepEqual(shown('terminal'), [true, true, false]);
  look('about'); assert.deepEqual([shown('terminal'), shown('about')], [[true, true, true], [true, false, false]], 'left early, no row stays hidden');
  look('terminal'); assert.deepEqual(shown('terminal'), [true, false, false], 'and its rows were not all laid out yet');
  tick(); tick(); tick(); assert.deepEqual(shown('terminal'), [true, true, true]);
  look('appearance'); assert.deepEqual(shown('appearance'), [true, true, true], 'the page the dialog opened on was seen');
  look('terminal'); assert.deepEqual([shown('terminal'), frames.length], [[true, true, true], 0]);
});

test('appearance thumbnail management accepts existing SettingsDialog callers without a projects prop', t => {
  const h = settingsDialogFixture(t, { projects: undefined }); h.open();
  assert.deepEqual(h.find(node => node.type === h.List).props.projects, []); assert.deepEqual(h.updates, []);
});

test('switching category builds no hidden page again, and the agents page is built again when it shows', t => {
  const h = settingsDialogFixture(t), pages = () => ['appearance', 'terminal', 'agents', 'about'].map(id => h.section(id).props.children);
  const before = pages();
  h.tab('terminal').props.onClick(); h.tab('about').props.onClick();
  assert.deepEqual(pages().map((page, index) => page === before[index]), [true, true, true, true]);
  h.tab('agents').props.onClick();
  assert.equal(h.section('agents').props.children.props.visible, true, 'so it reads the saved key again');
});

test('interface zoom row follows the language row and offers automatic plus 80-150 percent', t => {
  const h = settingsDialogFixture(t, { uiZoom: 90 }), children = h.rows('appearance');
  const row = children.findIndex(node => nodes(node).some(inner => inner.props.label === '界面缩放')), language = children.findIndex(node => nodes(node).some(inner => inner.props.label === '语言'));
  assert.equal(row, language + 1);
  const select = h.find(node => node.props.label === '界面缩放').props;
  assert.deepEqual(select.options.map(option => option.label), ['自动（当前 90%）', '80%', '90%', '100%', '110%', '125%', '150%']);
  assert.equal(select.value, 'auto');
  select.onChange('125'); select.onChange('auto');
  assert.deepEqual(h.updates, [{ uiZoom: 125 }, { uiZoom: null }]);
});

test('interface zoom shows the current-percent hint only for automatic zoom and defaults to 100 before a snapshot', t => {
  for (const uiZoom of [90, 150]) {
    const explicit = settingsDialogFixture(t, { uiZoom, settings: { language: 'zh', uiZoom, userAvatar: '', shortcuts: {} } });
    const select = explicit.find(node => node.props.label === '界面缩放').props;
    assert.equal(select.value, String(uiZoom));
    assert.equal(select.options[0].label, '自动');
  }
  assert.equal(settingsDialogFixture(t).find(node => node.props.label === '界面缩放').props.options[0].label, '自动（当前 100%）');
});

test('a setting shows its new value before it is saved, goes back when the save fails, and an older failure leaves a newer choice', t => {
  const h = settingsDialogFixture(t), shown = () => h.find(node => node.type === h.Avatar).props;
  shown().update('a');
  assert.equal(shown().avatar, 'a', 'at once, with the saved settings still the old ones');
  shown().update('b');
  assert.deepEqual(h.updates, [{ userAvatar: 'a' }, { userAvatar: 'b' }]);
  assert.equal(h.failures[0]('denied'), 'denied', 'the reason is passed on');
  assert.equal(shown().avatar, 'b');
  h.failures[1]('denied');
  assert.equal(shown().avatar, '');
});

test('Escape on the thumbnails page closes the top layer only: an open image editor first, Settings with nothing over it', t => {
  let closed = 0;
  const h = settingsDialogFixture(t, { close: () => { closed++; } });
  h.open();
  const { onCancel } = h.find(node => node.type === 'dialog').props, dialog = {}, editor = {};
  onCancel({ target: editor, currentTarget: dialog });
  assert.equal(closed, 0, 'the editor over the page closes alone');
  assert.equal(h.title(), '项目缩略图');
  onCancel({ target: dialog, currentTarget: dialog });
  assert.equal(closed, 1);
});
