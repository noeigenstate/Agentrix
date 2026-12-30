// A merge, rebase, cherry-pick or revert that is not finished: named by the status and in one line of the Git panel.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProjectGit, gitEnvironment } = require('../electron/project-git.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', '-c', 'core.editor=true',
  '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { env: gitEnvironment(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
const status = (dir, panel = new ProjectGit()) => panel.read({ id: 'p', kind: 'local', path: dir }, 'status');
const underWay = async dir => (await status(dir)).underWay;

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-under-way-')), dir = path.join(base, 'repo');
  t.after(() => fs.promises.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const commit = text => { fs.writeFileSync(path.join(dir, 'a.txt'), text); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', text.trim()); };
  fs.mkdirSync(dir); git(dir, 'init', '-q', '-b', 'main');
  commit('base\n'); git(dir, 'checkout', '-qb', 'other'); commit('theirs\n'); commit('theirs again\n');
  git(dir, 'checkout', '-q', 'main'); commit('ours\n');
  return { base, dir };
}
// Runs a step that stops at a conflict, and solves it as it was before the step.
function stopAndSolve(dir, ...step) {
  assert.throws(() => git(dir, ...step));
  git(dir, 'checkout', 'HEAD', '--', 'a.txt');
}

test('a merge whose conflicts are all solved is still named until it is committed', async t => {
  const { dir } = fixture(t);
  assert.equal(await underWay(dir), null);
  stopAndSolve(dir, 'merge', 'other');
  const read = await status(dir);
  assert.deepEqual([read.underWay, read.total], ['merge', 0]);
  git(dir, 'commit', '-qm', 'merged');
  assert.equal(await underWay(dir), null);
});

test('a rebase, a cherry-pick and a revert are each named, and the rest of a series too', async t => {
  const { dir } = fixture(t);
  stopAndSolve(dir, 'rebase', 'other'); assert.equal(await underWay(dir), 'rebase'); git(dir, 'rebase', '--abort');
  stopAndSolve(dir, 'rebase', '--apply', 'other'); assert.equal(await underWay(dir), 'rebase'); git(dir, 'rebase', '--abort');
  stopAndSolve(dir, 'revert', '--no-edit', 'HEAD~1'); assert.equal(await underWay(dir), 'revert'); git(dir, 'revert', '--abort');
  stopAndSolve(dir, 'cherry-pick', 'other~1', 'other'); assert.equal(await underWay(dir), 'cherry-pick');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'first of two');
  assert.equal(fs.existsSync(path.join(dir, '.git/CHERRY_PICK_HEAD')), false);
  assert.equal(await underWay(dir), 'cherry-pick', 'the second is still to come');
  git(dir, 'cherry-pick', '--abort'); assert.equal(await underWay(dir), null);
});

test('patches being applied with git am are not called a rebase', async t => {
  const { base, dir } = fixture(t);
  git(dir, 'format-patch', '-q', '-1', '-o', base, 'other~1');
  assert.throws(() => git(dir, 'am', path.join(base, '0001-theirs.patch')));
  assert.equal(await underWay(dir), null);
});

test('where .git is a file, a worktree and a submodule name their own merge only', async t => {
  const { base, dir } = fixture(t), tree = path.join(base, 'tree'), root = path.join(base, 'root'), sub = path.join(root, 'sub');
  git(dir, 'worktree', 'add', '-q', '-b', 'third', tree);
  stopAndSolve(tree, 'merge', 'other');
  assert.deepEqual([await underWay(tree), await underWay(dir)], ['merge', null]);
  fs.mkdirSync(root); git(root, 'init', '-q'); git(root, 'submodule', '--quiet', 'add', dir, 'sub'); git(root, 'commit', '-qm', 'one');
  stopAndSolve(sub, 'merge', 'origin/other');
  assert.ok(fs.statSync(path.join(sub, '.git')).isFile());
  assert.deepEqual([await underWay(sub), await underWay(root)], ['merge', null]);
});

test('a server’s answer carries both values through, and one of an older server has neither', async () => {
  const read = raw => new ProjectGit(() => ({ request: async () => ({ repository: true, prefix: '', output: '', ...raw }) })).read({ id: 's', kind: 'ssh', path: '/r' }, 'status');
  const [now, before] = [await read({ refs: 'mark', underWay: 'rebase' }), await read({})];
  assert.deepEqual([now.refs, now.underWay, before.refs, before.underWay], ['mark', 'rebase', null, null]);
});

test('the panel says in one line what is under way, in place of a clean working tree', t => {
  const jsx = require('react/jsx-runtime'), drawn = make => (type, props, key) => typeof type === 'function' ? type(props) : make(type, props, key);
  stubGlobals(t, { window: { agentrix: { gitHistory: () => new Promise(() => {}) } } }, () => panel.dispose());
  const panel = hookHarness('src/features/git/GitPanel.tsx', { 'react/jsx-runtime': { ...jsx, jsx: drawn(jsx.jsx), jsxs: drawn(jsx.jsxs) },
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './git-status': rendererLoader()('src/features/git/git-status.ts'),
    './i18n': { currentLanguage: () => 'zh', t: text => text } });
  const lines = underWay => elements(panel.render('GitPanel', { projectId: 'p', error: '', loading: false, revision: 0,
    status: { repository: true, branch: 'main', head: 'h', ahead: null, total: 0, files: [], underWay } }).result)
    .filter(node => node.props.className === 'git-empty' && node.props.children !== '正在读取提交…').map(node => node.props.children);
  assert.deepEqual(lines(null), ['工作区干净，没有未提交更改']);
  assert.deepEqual(['merge', 'rebase', 'cherry-pick', 'revert'].map(lines), [['合并（merge）正在进行，尚未完成。'], ['变基（rebase）正在进行，尚未完成。'],
    ['拣选（cherry-pick）正在进行，尚未完成。'], ['撤销提交（revert）正在进行，尚未完成。']]);
});
