// A submodule's changes in the Git panel: only what works is offered, and main never reports a step that did not happen.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProjectGit } = require('../electron/project-git.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const load = rendererLoader(), icons = new Proxy({}, { get: () => () => null }), noop = () => {};
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always',
  '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-submodule-'));
  t.after(() => fs.promises.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const lib = path.join(base, 'lib'), root = path.join(base, 'root'), sub = path.join(root, 'sub'), inner = path.join(sub, 's.txt');
  for (const dir of [lib, root]) { fs.mkdirSync(dir); git(dir, 'init', '-q'); }
  fs.writeFileSync(path.join(lib, 's.txt'), '1\n'); git(lib, 'add', '-A'); git(lib, 'commit', '-qm', 'one');
  git(root, 'submodule', '--quiet', 'add', lib, 'sub'); git(root, 'commit', '-qm', 'one');
  const project = { id: 'p', kind: 'local', path: root }, panel = new ProjectGit();
  const diff = (staged = false) => panel.read(project, 'diff', { path: 'sub', staged });
  const apply = (patch, options) => panel.read(project, 'apply', { path: 'sub', patch, ...options });
  const status = async () => (await panel.read(project, 'status')).files.map(file => file.index + file.worktree);
  return { root, sub, inner, diff, apply, status, edit: text => fs.writeFileSync(inner, text), commit: () => git(sub, 'commit', '-qam', 'more') };
}

// What the changes view draws of a diff: its notes, its hunk's steps and whether it offers to open the file.
async function drawn(t, value) {
  stubGlobals(t, { window: { agentrix: { gitDiff: async () => ({ ok: true, value }), gitStatus: async () => ({ ok: true, value: { files: [] } }) } } }, () => view.dispose());
  const view = hookHarness('src/features/git/GitDiffView.tsx', { '@phosphor-icons/react': icons, './i18n': { t: text => text },
    './git-diff': load('src/features/git/git-diff.ts'), './git-status': load('src/features/git/git-status.ts') });
  const props = { projectId: 'p', filePath: 'sub', mode: 'worktree', onClose: noop, onOpenFile: noop, onError: noop, onChanged: noop };
  view.render('GitDiffView', props);
  for (let turn = 0; turn < 40; turn++) await null;
  const nodes = elements(view.render('GitDiffView', props).result), hunk = nodes.find(node => node.type.name === 'HunkView').props;
  return { note: nodes.filter(node => node.props.className === 'git-diff-note').map(node => node.props.children).join(''), keep: !!hunk.onKeep, revert: !!hunk.onRevert,
    opens: nodes.some(node => node.type === 'button' && [node.props.children].flat().includes('打开文件')) };
}

test('changes not committed inside a submodule: neither step is offered, and main refuses both', async t => {
  const f = fixture(t); f.edit('2\n');
  const diff = await f.diff();
  assert.deepEqual(diff.submodule, { moved: false, dirty: true });
  await assert.rejects(f.apply(diff.hunks[0].patch, { cached: true }), /没有可以保留的更改/);
  await assert.rejects(f.apply(diff.hunks[0].patch, { reverse: true }), /到它自己的文件夹里还原/);
  assert.equal(fs.readFileSync(f.inner, 'utf8'), '2\n'); assert.deepEqual(await f.status(), ['.M']);
  assert.deepEqual(await drawn(t, diff), { note: '这是子模块（单独的 Git 仓库），改动在它里面还没有提交，只能到它自己的文件夹里保留或还原。', keep: false, revert: false, opens: false });
});

test('a file new inside a submodule is shown as such, not as no change at all', async t => {
  const f = fixture(t); fs.writeFileSync(path.join(f.sub, 'new.txt'), 'n\n');
  assert.deepEqual((await f.diff()).submodule, { moved: false, dirty: true });
});

test('the owner\'s diff.submodule setting does not empty the view of a submodule', async t => {
  const f = fixture(t); f.edit('2\n'); f.commit();
  for (const format of ['log', 'diff']) {
    git(f.root, 'config', 'diff.submodule', format); const diff = await f.diff();
    assert.equal(diff.hunks.length, 1); assert.deepEqual(diff.submodule, { moved: true, dirty: false });
  }
});

test('a submodule on another commit: 保留 records it and can be taken back, 还原 is neither offered nor reported as done', async t => {
  const f = fixture(t); f.edit('2\n'); f.commit(); f.edit('3\n');
  const diff = await f.diff(), head = git(f.sub, 'rev-parse', 'HEAD').trim();
  assert.deepEqual(diff.submodule, { moved: true, dirty: true });
  const view = await drawn(t, diff);
  assert.match(view.note, /“保留”只记下它现在的提交/); assert.deepEqual([view.keep, view.revert], [true, false]);
  await assert.rejects(f.apply(diff.hunks[0].patch, { reverse: true }), /到它自己的文件夹里还原/);
  assert.equal(git(f.sub, 'rev-parse', 'HEAD').trim(), head);
  assert.deepEqual(await f.apply(diff.hunks[0].patch, { cached: true }), { applied: true });
  assert.equal(git(f.root, 'rev-parse', ':sub').trim(), head); assert.deepEqual(await f.status(), ['MM']);
  assert.deepEqual(await f.apply((await f.diff(true)).hunks[0].patch, { cached: true, reverse: true }), { applied: true });
  assert.deepEqual(await f.status(), ['.M']); assert.equal(fs.readFileSync(f.inner, 'utf8'), '3\n');
});

test('a submodule whose folder is gone: 保留 records that, 还原 is refused; a server project is refused before it is asked', async t => {
  const f = fixture(t);
  await fs.promises.rm(f.sub, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  const { patch } = await f.diff();
  await assert.rejects(f.apply(patch, { reverse: true }), /到它自己的文件夹里还原/);
  const remote = new ProjectGit(() => ({ request: () => assert.fail('the server was asked') }));
  await assert.rejects(remote.read({ id: 's', kind: 'ssh', path: '/srv' }, 'apply', { path: 'sub', patch, reverse: true }), /到它自己的文件夹里还原/);
  assert.deepEqual(await f.apply(patch, { cached: true }), { applied: true });
  assert.deepEqual(await f.status(), ['D.']);
});
