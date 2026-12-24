const { test } = require('node:test');
const assert = require('node:assert/strict');
const { findConflicts, lineMarks, resolveConflict } = require('../src/features/git/editor-git.ts');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const { readGitRaw, parseDiff, gitEnvironment } = require('../electron/project-git.cjs');

const apply = (text, conflict, choice) => { const { from, to, replacement } = resolveConflict(text, conflict, choice); return text.slice(0, from) + replacement + text.slice(to); };
const middle = 'top\n<<<<<<< HEAD\nours 1\nours 2\n=======\ntheirs\n>>>>>>> feature\nbottom\n';

test('conflict regions are found with their sides; incomplete markers are ignored', () => {
  assert.deepEqual(findConflicts(middle), [{ start: 1, base: null, middle: 4, end: 6, current: 'HEAD', incoming: 'feature' }]);
  assert.deepEqual(findConflicts('<<<<<<< HEAD\nonly the start\n'), []);
  assert.deepEqual(findConflicts('a ======= b\n>>>>>>> not a conflict\n'), []);
  const diff3 = '<<<<<<< ours\nmine\n||||||| base\nold\n=======\nyours\n>>>>>>> theirs';
  assert.deepEqual(findConflicts(diff3), [{ start: 0, base: 2, middle: 4, end: 6, current: 'ours', incoming: 'theirs' }]);
});

test('each choice keeps exactly what the user picked and nothing else changes', () => {
  const [conflict] = findConflicts(middle);
  assert.equal(apply(middle, conflict, 'current'), 'top\nours 1\nours 2\nbottom\n');
  assert.equal(apply(middle, conflict, 'incoming'), 'top\ntheirs\nbottom\n');
  assert.equal(apply(middle, conflict, 'both'), 'top\nours 1\nours 2\ntheirs\nbottom\n');
  // At the end of a file without a final newline, none is added.
  const last = 'x\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> other';
  assert.equal(apply(last, findConflicts(last)[0], 'incoming'), 'x\nb');
  // The base section of a diff3 conflict is dropped with the markers.
  const diff3 = '<<<<<<< ours\nmine\n||||||| base\nold\n=======\nyours\n>>>>>>> theirs\n';
  assert.equal(apply(diff3, findConflicts(diff3)[0], 'both'), 'mine\nyours\n');
  // An empty side leaves nothing behind.
  const empty = 'a\n<<<<<<< HEAD\n=======\nb\n>>>>>>> x\nc\n';
  assert.equal(apply(empty, findConflicts(empty)[0], 'current'), 'a\nc\n');
});

test('Git marks come from the diff hunks: added, modified and the edge where lines were removed', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-marks-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => exec('git', ['-C', root, ...args], { env: gitEnvironment(), windowsHide: true, encoding: 'utf8', timeout: 10000 });
  await git('init', '-b', 'main'); await git('config', 'user.name', 'Test'); await git('config', 'user.email', 'test@example.invalid'); await git('config', 'core.autocrlf', 'false');
  const lines = Array.from({ length: 30 }, (_, index) => `line ${index}`);
  const write = (name, value) => fs.writeFile(path.join(root, name), value);
  await write('a.txt', lines.join('\n') + '\n'); await write('gone.txt', 'only\n'); await git('add', '.'); await git('commit', '-m', 'base');
  const marks = async (name, options = {}) => [...lineMarks(parseDiff(await readGitRaw(root, 'diff', { path: name, ...options })), 1000)];

  // First line removed, line 5 changed, two lines added after line 12, lines 20-21 removed.
  const edited = lines.slice(1).map(line => line === 'line 5' ? 'LINE 5' : line);
  edited.splice(edited.indexOf('line 12') + 1, 0, 'new a', 'new b');
  edited.splice(edited.indexOf('line 20'), 2);
  await write('a.txt', edited.join('\n') + '\n');
  assert.deepEqual(await marks('a.txt'), [[0, ' git-deleted-before'], [4, 'git-modified'], [12, 'git-added'], [13, 'git-added'], [20, ' git-deleted-after']]);
  // Staged changes are no longer marked; the next edit is.
  await git('add', 'a.txt'); assert.deepEqual(await marks('a.txt'), []);
  // An untracked file is compared with nothing: every line is added.
  await write('new.txt', 'x\ny\n'); assert.deepEqual(await marks('new.txt', { untracked: true }), [[0, 'git-added'], [1, 'git-added']]);
  // A file emptied of all its lines marks the edge before its first line.
  await write('gone.txt', ''); assert.deepEqual(await marks('gone.txt'), [[0, ' git-deleted-before']]);
  assert.deepEqual([...lineMarks(null, 10)], []);
});

// WCAG contrast of a CSS colour (#rrggbb) over a band (rgb(a) with alpha) laid on a surface.
const channels = value => value.startsWith('#') ? [1, 3, 5].map(at => parseInt(value.slice(at, at + 2), 16)) : value.match(/[\d.]+/g).map(Number);
const luminance = rgb => rgb.map(v => v / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, at) => sum + v * [0.2126, 0.7152, 0.0722][at], 0);
const over = (band, surface) => { const [r, g, b, a] = channels(band), base = channels(surface); return [r, g, b].map((v, at) => v * a + base[at] * (1 - a)); };
const contrast = (ink, background) => { const [x, y] = [luminance(channels(ink)), luminance(background)].sort((a, b) => b - a); return (x + 0.05) / (y + 0.05); };

test('the line numbers of added and removed lines are 4.5:1 or more on their bands, dark and light', () => {
  const { readCss } = require('./helpers/css-rules.cjs');
  const git = readCss('src/features/git/git.css'), themes = readCss('src/shared/styles/themes.css');
  // Dark: the card inside and outside the workbench; light: the white card.
  const cases = [['', git, ['#242424', '#262626']], [':root[data-theme="light"] ', themes, ['#ffffff']]];
  for (const [prefix, bands, surfaces] of cases) for (const kind of ['removed', 'added']) {
    const ink = git.rule(`${prefix}.git-line-${kind} > span`).color, band = bands.rule(`${prefix}.git-line-${kind}`).background;
    for (const surface of surfaces) assert.ok(contrast(ink, over(band, surface)) >= 4.5, `${prefix}${kind} ${ink} on ${band} over ${surface}`);
  }
});

test('a commit SHA stays one line, cut with an ellipsis', () => {
  const { readCss, assertRule } = require('./helpers/css-rules.cjs');
  assertRule(readCss('src/features/git/git.css'), '.git-commit-hash', { 'white-space': 'nowrap', overflow: 'hidden', 'text-overflow': 'ellipsis' });
});

test('a huge diff is drawn 2000 lines at a time, the rest on request', async t => {
  const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
  const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
  const added = Array.from({ length: 2500 }, (_, at) => `+line ${at}`).join('\n');
  const output = `diff --git a/a.txt b/a.txt\nindex 1111111..2222222 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1,2500 @@\n-old\n${added}\n@@ -90 +2590 @@\n-x\n+y\n`;
  stubGlobals(t, { window: { agentrix: { gitDiff: async () => ({ ok: true, value: parseDiff({ repository: true, output }) }) } } });
  const load = rendererLoader();
  let changed = Promise.withResolvers();
  const h = hookHarness('src/features/git/GitDiffView.tsx', { './git-diff': load('src/features/git/git-diff.ts'), './git-status': load('src/features/git/git-status.ts'),
    './i18n': { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]) }, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) }, {},
  () => { changed.resolve(); changed = Promise.withResolvers(); });
  t.after(() => h.dispose());
  const lines = node => !node || typeof node !== 'object' ? 0 : Array.isArray(node) ? node.reduce((sum, child) => sum + lines(child), 0)
    : typeof node.type === 'function' && node.type.name === 'HunkView' ? lines(node.type(node.props)) : (node.props?.className?.startsWith?.('git-line') ? 1 : 0) + lines(node.props?.children);
  const more = node => !node || typeof node !== 'object' ? null : Array.isArray(node) ? node.map(more).find(Boolean) : node.props?.className === 'tree-load-more' ? node : more(node.props?.children);
  const draw = () => h.render('GitDiffView', { projectId: 'p', filePath: 'a.txt', mode: 'worktree', onClose() {}, onOpenFile() {}, onError() {}, onChanged() {} }).result;
  while (!more(draw())) await changed.promise;
  assert.deepEqual([lines(draw()), more(draw()).props.children], [2000, '加载更多（2000 / 2503）']);
  more(draw()).props.onClick();
  assert.deepEqual([lines(draw()), more(draw())], [2503, undefined]);
});

test('a commit’s cut SHA shows whole in its tooltip, and its time is written in the interface’s language', async t => {
  const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
  const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
  const jsx = require('react/jsx-runtime'), hash = 'a1'.repeat(20);
  const commit = { hash, parents: [], subject: 's', refs: '', author: 'a', date: new Date(2026, 0, 5, 15, 4, 5).toISOString() };
  const history = Promise.resolve({ ok: true, value: { commits: [commit], nextOffset: null } });
  stubGlobals(t, { window: { agentrix: { gitFiles: () => new Promise(() => {}), gitHistory: () => history } } }, () => h.dispose());
  let language = 'zh';
  // Each component is drawn where it stands, on the panel's own hooks.
  const drawn = make => (type, props) => typeof type === 'function' ? type(props) : make(type, props);
  const h = hookHarness('src/features/git/GitPanel.tsx', { 'react/jsx-runtime': { ...jsx, jsx: drawn(jsx.jsx), jsxs: drawn(jsx.jsxs) },
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './git-status': rendererLoader()('src/features/git/git-status.ts'),
    './i18n': { currentLanguage: () => language, t: text => text } });
  const status = { repository: true, branch: 'main', head: hash, ahead: null, total: 0, files: [] };
  const draw = () => elements(h.render('GitPanel', { projectId: 'p', status, error: '', loading: false, revision: 0 }).result);
  draw(); await history; await null;
  draw().find(node => node.props.className === 'git-commit-row').props.onClick();
  assert.equal(draw().find(node => node.props.className === 'git-commit-hash').props.title, hash);
  const time = () => draw().find(node => node.type === 'small').props.title;
  assert.equal(time(), 'a · 2026/1/5 15:04:05');
  language = 'en';
  assert.match(time(), /^a · 1\/5\/2026, 3:04:05\sPM$/);
});

test('a step on a change is marked on its own button from the click, its question included, until the read after it is in', async t => {
  const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
  const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
  const output = 'diff --git a/a.txt b/a.txt\nindex 1111111..2222222 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n@@ -9 +9 @@\n-old\n+new\n';
  const answer = { ok: true, value: parseDiff({ repository: true, output }) }, waits = [];
  const held = () => new Promise(resolve => waits.push(resolve)), settle = async () => { for (let turn = 0; turn < 20; turn++) await null; };
  stubGlobals(t, { window: { agentrix: { gitDiff: held, confirmGitRevert: held, gitApply: held } } }, () => h.dispose());
  const load = rendererLoader();
  const h = hookHarness('src/features/git/GitDiffView.tsx', { './git-diff': load('src/features/git/git-diff.ts'), './git-status': load('src/features/git/git-status.ts'),
    './i18n': { t: text => text }, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) });
  const props = { projectId: 'p', filePath: 'a.txt', mode: 'worktree', onClose() {}, onOpenFile() {}, onError() {}, onChanged() {} };
  const reverts = () => elements(h.render('GitDiffView', props).result).filter(node => node.type.name === 'HunkView')
    .map(node => elements(node.type(node.props)).find(button => button.props.className === 'git-hunk-action git-revert').props);
  const busy = () => reverts().map(button => [button['aria-busy'], button.disabled]), WAITS = [[false, true], [true, true]], IDLE = [[false, false], [false, false]];
  reverts(); waits.shift()(answer); await settle();
  reverts()[1].onClick(); assert.deepEqual(busy(), WAITS, 'while the owner is asked');
  waits.shift()({ ok: true, value: false }); await settle(); assert.deepEqual(busy(), IDLE, 'refused');
  reverts()[1].onClick(); waits.shift()({ ok: true, value: true }); await settle(); assert.deepEqual(busy(), WAITS, 'being applied');
  waits.shift()({ ok: true, value: { applied: true } }); await settle(); assert.deepEqual(busy(), WAITS, 'read again, not done yet');
  waits.shift()(answer); await settle(); assert.deepEqual(busy(), IDLE);
});
