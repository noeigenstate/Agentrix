const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { ProjectGit, gitEnvironment, parseDiff } = require('../electron/project-git.cjs');
const { registerGitIpc } = require('../electron/features/git/ipc.cjs');

const OUTDATED = { applied: false, outdated: true }, KEEP = { cached: true }, REVERT = { reverse: true };
const handlersOf = (projectGit, project) => {
  const handlers = new Map();
  registerGitIpc({ handle: (name, run) => handlers.set(name, run), findProject: () => project, projectGit, affectsEditor: () => false, trash: assert.fail });
  return (name, patch, options) => handlers.get('project:git-apply')('p', patch, { path: name, ...options });
};
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-git-outdated-')), at = name => path.join(dir, name);
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { env: gitEnvironment(), windowsHide: true, encoding: 'utf8' });
  git('init', '-b', 'main');
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['core.autocrlf', 'false']]) git('config', key, value);
  fs.writeFileSync(at('a.txt'), 'one\n'); fs.writeFileSync(at('a.png'), Buffer.from([0, 1])); git('add', '.'); git('commit', '-qm', 'base');
  const reader = new ProjectGit(), project = { id: 'p', path: dir, kind: 'local' };
  return { at, git, apply: handlersOf(reader, project), diff: async (name, options) => (await reader.read(project, 'diff', { path: name, ...options })).patch };
}

test('a step on a view the file has moved on from is told apart and changes nothing, for text and pictures', async t => {
  const f = fixture(t);
  for (const [name, options, [seen, now]] of [['a.txt', {}, ['two\n', 'three\n']], ['a.png', { binary: true }, [Buffer.from([0, 2]), Buffer.from([0, 3])]]]) {
    fs.writeFileSync(f.at(name), seen);
    const patch = await f.diff(name);
    for (const current of [now, fs.readFileSync(f.at(name === 'a.txt' ? 'a.png' : 'a.txt'))]) {
      fs.writeFileSync(f.at(name), current);
      for (const step of [KEEP, REVERT]) assert.deepEqual(await f.apply(name, patch, { ...options, ...step }), OUTDATED);
      assert.deepEqual([fs.readFileSync(f.at(name)), f.git('diff', '--cached')], [Buffer.from(current), '']);
    }
    f.git('checkout', '--', name);
    assert.deepEqual(await f.apply(name, patch, { ...options, ...REVERT }), OUTDATED, 'nothing is changed any more');
  }
  fs.writeFileSync(f.at('new.txt'), 'new\n');
  const patch = await f.diff('new.txt', { untracked: true });
  f.git('add', 'new.txt');
  assert.deepEqual(await f.apply('new.txt', patch, REVERT), OUTDATED);
  assert.equal(fs.readFileSync(f.at('new.txt'), 'utf8'), 'new\n');
});

test('a patch that is no patch, or is of another file, stays an error', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.at('a.txt'), 'two\n');
  const patch = await f.diff('a.txt');
  await assert.rejects(f.apply('a.txt', patch.replace('@@ -1 +1 @@', '@@ -1,9 +1,9 @@'), KEEP), /无效的补丁/);
  await assert.rejects(f.apply('a.png', patch, KEEP), /无效的补丁/);
  await assert.rejects(f.apply('a.txt', 'nonsense', KEEP), /无效的补丁/);
});

test('a server\'s refusal of an outdated patch is told the same way, its other refusals as they are', async () => {
  let refusal = '无效的补丁。', waits;
  const reader = new ProjectGit(() => ({ request: async (_name, _data, options) => { waits = options; throw new Error(refusal); } })), apply = handlersOf(reader, { id: 'p', kind: 'ssh', path: '/srv' });
  const patch = 'diff --git a/a.txt b/a.txt\nindex 1111111..2222222 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n';
  assert.deepEqual(await apply('a.txt', patch, KEEP), OUTDATED);
  assert.ok(waits.timeout > 120_000, 'one writing step alone may take the server two minutes');
  await assert.rejects(apply('b.txt', patch, KEEP), /无效的补丁/);
  refusal = 'index.lock'; await assert.rejects(apply('a.txt', patch, KEEP), /index\.lock/);
});

test('the view says that the file just changed and shows it as it is now', async t => {
  const output = text => `diff --git a/a.ts b/a.ts\nindex 1111111..2222222 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+${text}\n`;
  let text = 'first', answer = { ok: true, value: OUTDATED };
  const said = [], changed = [], noop = () => {}, turns = async () => { for (let turn = 0; turn < 40; turn++) await null; };
  stubGlobals(t, { window: { agentrix: { gitDiff: async () => ({ ok: true, value: parseDiff({ repository: true, output: output(text) }) }),
    confirmGitRevert: async () => ({ ok: true, value: true }), gitApply: async () => answer } } }, () => view.dispose());
  const load = rendererLoader(), view = hookHarness('src/features/git/GitDiffView.tsx', { './i18n': { t: words => words },
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './git-diff': load('src/features/git/git-diff.ts'), './git-status': load('src/features/git/git-status.ts') });
  const props = { projectId: 'p', filePath: 'a.ts', mode: 'worktree', onClose: noop, onOpenFile: noop, onError: words => said.push(words), onChanged: () => changed.push(text) };
  const hunk = () => elements(view.render('GitDiffView', props).result).find(node => node.type.name === 'HunkView').props;
  view.render('GitDiffView', props); await turns();
  for (const [step, now] of [['onKeep', 'second'], ['onRevert', 'third']]) {
    text = now; hunk()[step](); await turns(); hunk(); await turns();
    assert.deepEqual([said.pop(), hunk().hunk.lines.at(-1).text, hunk().disabled, changed.at(-1)], ['文件刚才变了，已重新读取。', now, false, now]);
  }
  answer = { ok: false, error: 'index.lock' }; hunk().onKeep(); await turns();
  assert.deepEqual([said, hunk().disabled], [['index.lock'], false]);
});
