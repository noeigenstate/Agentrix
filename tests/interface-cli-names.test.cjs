const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { translationKeys } = require('./helpers/source-structure.cjs');
const { settingsView } = require('./helpers/settings-view.cjs');

const root = path.join(__dirname, '..');
const load = () => rendererLoader({}, /\.\/i18n$/);
const labels = async () => (await import('../electron/features/cli-adapters/registry.mjs')).adapters().map(({ manifest }) => manifest.label);

// The interface's sentences about the CLIs went stale because each one listed them by hand: Antigravity was added and
// every "Codex 或 Claude Code" stayed. They now take the names from the adapter registry, so none can leave a CLI out.
test('cliNames names every registered CLI, in Chinese and in English', async t => {
  const previous = globalThis.document;
  globalThis.document = { documentElement: {} };
  t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
  const loader = load(), i18n = loader('src/shared/i18n.ts'), { cliNames } = loader('src/shared/cli-names.ts');
  const names = await labels();
  assert.ok(names.length >= 3, 'Claude Code, Codex and Antigravity are registered');
  for (const language of ['zh', 'en']) {
    i18n.applyLanguage(language);
    for (const joiner of ['or', 'and']) {
      const text = cliNames(joiner);
      for (const name of names) assert.ok(text.includes(name), `${language}/${joiner}: ${text} names ${name}`);
    }
  }
  i18n.applyLanguage('zh');
  assert.equal(cliNames(), `${names.slice(0, -1).join('、')} 或 ${names.at(-1)}`);
  i18n.applyLanguage('en');
  assert.equal(cliNames('and'), `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
});

test('no interface phrase lists the CLIs by hand: a sentence naming two or more takes {agents} from cliNames', async () => {
  const names = await labels(), listed = [];
  for (const name of fs.readdirSync(path.join(root, 'src'), { recursive: true })) {
    if (!/\.tsx?$/.test(name)) continue;
    for (const key of translationKeys(path.join('src', name))) {
      if (names.filter(label => key.includes(label)).length >= 2) listed.push(`${name}: ${key}`);
    }
  }
  assert.deepEqual(listed, []);
});

test('the settings dialog offers no glass, material or transparency setting: the page is opaque in every theme', t => {
  const dialog = settingsView(t), noop = () => {};
  const tree = dialog.render({ settings: { language: 'zh', uiZoom: null, terminalFontWeight: 400, userAvatar: '', shortcuts: {} }, initialSection: 'appearance',
    projects: [], localShell: null, agents: null, updates: null, update: noop, close: noop, quit: noop, onGuide: noop, onAgents: noop,
    onCheckUpdate: noop, onInstallUpdate: noop, onDownloadPage: noop });
  const labelsShown = tree.map(node => node.props.label).filter(Boolean);
  assert.ok(labelsShown.includes('界面缩放'), 'the appearance section rendered');
  for (const label of ['界面材质', '玻璃背景', '玻璃透明度模式']) assert.ok(!labelsShown.includes(label), label);
  assert.equal(tree.filter(node => node.props.type === 'range').length, 0, 'no transparency slider');
});

test('adding an SSH project names the CLIs that run on the server, the ones that do not, and the ones the Agentrix view takes as orchestrator', async t => {
  const { hookHarness } = require('./helpers/hook-harness.cjs');
  const { adapters } = await import('../electron/features/cli-adapters/registry.mjs');
  const { support } = await import('../electron/features/cli-adapters/capabilities.mjs');
  const all = adapters().map(({ manifest }) => manifest.label);
  assert.ok(adapters().every(({ manifest }) => support(manifest, 'ssh.native').ok), 'every registered CLI runs in an SSH project');
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { document: { documentElement: {} }, window: { agentrix: { getSSHInfo: async () => ({ ok: false }) } } });
  const loader = load(), { cliNames } = loader('src/shared/cli-names.ts');
  loader('src/shared/i18n.ts').applyLanguage('zh');
  const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);
  t.after(() => Object.assign(globalThis, previous));
  const nodes = node => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
  const noteWith = names => {
    const harness = hookHarness('src/features/workspace/AddProjectDialog.tsx', {
      '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill, currentLanguage: () => 'zh' }, './cli-names': { cliNames: names },
    });
    try {
      const render = () => nodes(harness.render('AddProjectDialog', { onClose() {}, onAdded() {}, onError() {} }).result);
      render().find(node => node.type === 'button' && node.props['aria-pressed'] === false).props.onClick();
      return render().find(node => node.props?.className === 'project-add-note').props.children;
    } finally { harness.dispose(); }
  };
  assert.equal(noteWith(cliNames), `沿用 SSH 配置里的端口、密钥和跳板机。远端需要 Python 3、Bash；${all.slice(0, -1).join('、')} 和 ${all.at(-1)} 都在远端运行，`
    + '都可做 Agentrix 版面的总指挥。');
  // A CLI without the SSH capability (Claude Code stands for one here) is named apart, and the orchestrator choice leaves it out.
  const runs = all.filter(label => label !== 'Claude Code'), list = (labels, word) => `${labels.slice(0, -1).join('、')} ${word} ${labels.at(-1)}`;
  const withheld = (joiner, remote) => remote === false ? 'Claude Code' : list(runs, joiner === 'or' ? '或' : '和');
  assert.equal(noteWith(withheld), `沿用 SSH 配置里的端口、密钥和跳板机。远端需要 Python 3、Bash；${list(runs, '和')} 在远端运行，`
    + `Claude Code 不能在 SSH 项目里运行。Agentrix 版面需要 ${list(runs, '或')} 做总指挥。`);
});
