const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { readGitRaw, parseDiff, parseStatus, gitEnvironment } = require('../electron/project-git.cjs');
const { fileDiff } = rendererLoader()('src/features/git/git-diff.ts');

const NAME = 'x', TEXT = 'one\n\ntwo\n', LINK = 'target', WHOLE = /整个文件一起操作/;
const canLink = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-git-link-'));
  try { fs.symlinkSync(LINK, path.join(dir, 'link')); return true; } catch { return false; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})();
const needsLinks = { skip: !canLink && 'this account cannot create symbolic links' };

// A repository whose commit holds x as `from`. put writes one kind to the index or the disk.
function fixture(t, from) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-git-type-')), file = path.join(dir, NAME);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (args, input) => execFileSync('git', ['-C', dir, ...args], { env: gitEnvironment(), windowsHide: true, encoding: 'utf8', input });
  git(['init', '-b', 'main']);
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['core.autocrlf', 'false'], ['core.symlinks', 'true']]) git(['config', key, value]);
  const index = kind => {
    const blob = git(['hash-object', '-w', '--stdin'], kind === 'link' ? LINK : TEXT).trim();
    git(['update-index', '--add', '--cacheinfo', `${kind === 'link' ? '120000' : '100644'},${blob},${NAME}`]);
  };
  const disk = kind => { fs.rmSync(file, { force: true }); if (kind === 'link') fs.symlinkSync(LINK, file); else fs.writeFileSync(file, TEXT); };
  index(from); git(['commit', '-m', 'base']);
  const read = async (options = {}) => fileDiff(parseDiff(await readGitRaw(dir, 'diff', { path: NAME, ...options })), NAME);
  const apply = (patch, options) => readGitRaw(dir, 'apply', { path: NAME, patch, ...options });
  const mode = () => git(['ls-files', '-s']).slice(0, 6);
  const status = async () => parseStatus(await readGitRaw(dir, 'status')).files.map(entry => entry.index + entry.worktree);
  return { file, index, disk, read, apply, mode, status };
}
const KEEP = { cached: true }, UNSTAGE = { cached: true, reverse: true }, REVERT = { reverse: true };
const MODES = { file: '100644', link: '120000' };

for (const [from, to] of [['file', 'link'], ['link', 'file']]) {
  const counts = to === 'link' ? [1, 3] : [3, 1];
  const checkHunks = diff => {
    assert.deepEqual([diff.added, diff.removed, diff.hunks.length], [...counts, 2]);
    assert.deepEqual(diff.hunks.map(hunk => [...new Set(hunk.lines.map(line => line.type))].filter(type => type !== '\\')), [['-'], ['+']]);
    assert.equal(diff.hunks.map(hunk => hunk.patch).join(''), diff.patch);
  };

  test(`${from} to ${to}: staged halves are read apart and unstaged in order, or both at once`, async t => {
    const f = fixture(t, from);
    f.index(to);
    const diff = await f.read({ staged: true }), [removal, addition] = diff.hunks;
    checkHunks(diff);
    await assert.rejects(f.apply(removal.patch, UNSTAGE), WHOLE);
    await assert.rejects(f.apply(addition.patch.replace(/^\+(one|target)/m, '+other'), UNSTAGE), /无效的补丁/);
    await assert.rejects(f.apply(diff.patch.replace(/^\+(one|target)/m, '+other'), UNSTAGE), /无效的补丁/);
    assert.equal(f.mode(), MODES[to], 'a refused patch changes nothing');
    await f.apply(addition.patch, UNSTAGE);
    assert.equal(f.mode(), '');
    await f.apply((await f.read({ staged: true })).patch, UNSTAGE);
    assert.equal(f.mode(), MODES[from]);
    f.index(to);
    await f.apply(diff.patch, UNSTAGE);
    assert.equal(f.mode(), MODES[from]);
    await assert.rejects(f.apply(diff.patch, UNSTAGE), /无效的补丁/);
  });

  test(`${from} to ${to}: working-tree halves are staged in order, or both at once`, to === 'link' ? needsLinks : {}, async t => {
    const f = fixture(t, from);
    f.disk(to);
    const diff = await f.read(), [removal, addition] = diff.hunks;
    checkHunks(diff);
    await assert.rejects(f.apply(addition.patch, KEEP), WHOLE);
    assert.equal(f.mode(), MODES[from]);
    await f.apply(removal.patch, KEEP);
    assert.deepEqual(await f.status(), ['D.', '??']);
    await f.apply((await f.read({ untracked: true })).patch, KEEP);
    assert.equal(f.mode(), MODES[to]);
    f.index(from);
    await f.apply(diff.patch, KEEP);
    assert.equal(f.mode(), MODES[to]);
    assert.deepEqual(await f.status(), ['T.']);
  });

  test(`${from} to ${to}: a working-tree half is reverted only when it can be`, to === 'link' ? needsLinks : {}, async t => {
    const f = fixture(t, from);
    f.disk(to);
    const diff = await f.read();
    await assert.rejects(f.apply(diff.hunks[0].patch, REVERT), WHOLE);
    assert.equal(fs.lstatSync(f.file).isSymbolicLink(), to === 'link', 'a refused revert leaves the disk alone');
    await f.apply(diff.hunks[1].patch, REVERT);
    assert.throws(() => fs.lstatSync(f.file), { code: 'ENOENT' });
    assert.equal((await f.read()).patch, diff.hunks[0].patch, 'the deletion is what is left');
  });

  test(`${from} to ${to}: the whole change is reverted at once`, needsLinks, async t => {
    const f = fixture(t, from);
    f.disk(to);
    await f.apply((await f.read()).patch, REVERT);
    assert.equal(fs.lstatSync(f.file).isSymbolicLink(), from === 'link');
    assert.deepEqual(await f.status(), []);
  });
}
