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
