const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { parseDiff, parseStatus } = require('../electron/project-git.cjs');

const load = rendererLoader();
const modules = { './git-diff': load('src/features/git/git-diff.ts'), './git-status': load('src/features/git/git-status.ts') };
const raw = {
  edited: 'diff --git a/src/a.ts b/src/a.ts\nindex 1111111..2222222 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n@@ -9 +9 @@\n-old\n+new\n',
  added: 'diff --git a/src/a.ts b/src/a.ts\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+new\n',
  emptyAdded: 'diff --git a/src/a.ts b/src/a.ts\nnew file mode 100644\nindex 0000000..e69de29\n',
  emptyDeleted: 'diff --git a/src/a.ts b/src/a.ts\ndeleted file mode 100644\nindex e69de29..0000000\n',
};
const entry = (index, worktree) => ({ path: 'src/a.ts', index, worktree, originalPath: null, submodule: false, conflict: false, untracked: index === '?' });
// More untracked files than the main process lists, all sorted before this one.
const crowd = Array.from({ length: 5000 }, (_, at) => `? a/${at}\0`).join('');
const cutOff = output => parseStatus({ repository: true, prefix: '', output });

// Every button the view draws, its hunks' bars included, and its text.
function drawn(node, found = { buttons: [], text: '' }) {
  if (Array.isArray(node)) { for (const child of node) drawn(child, found); return found; }
  if (typeof node === 'string') found.text += node;
  if (!node || typeof node !== 'object') return found;
  if (typeof node.type === 'function' && node.type.name === 'HunkView') return drawn(node.type(node.props), found);
  if (node.type === 'button') found.buttons.push(node.props);
  return drawn(node.props?.children, found);
}

// repo: what the main process answers now. The returned functions read the view as it is drawn at that moment.
async function view(t, mode, repo, read = true) {
  const calls = { status: 0, diff: [], apply: [], errors: [] };
  stubGlobals(t, { window: { agentrix: {
    gitStatus: async () => ++calls.status && repo.error ? { ok: false, error: repo.error } : { ok: true, value: repo.status || { files: repo.files || [], truncated: false } },
    gitDiff: async (_id, _path, options) => {
      calls.diff.push(options); await repo.hold;
      if (repo.unreadable) return { ok: false, error: repo.unreadable };
      return { ok: true, value: parseDiff({ repository: true, output: repo.output(options) }) };
    },
    confirmGitRevert: async (...asked) => { calls.asked = asked; return { ok: true, value: repo.confirm !== false }; },
    gitApply: async (_id, patch, options) => { calls.apply.push({ patch, ...options }); return repo.apply?.() || { ok: true, value: { applied: true } }; },
  } } });
  const icons = new Proxy({}, { get: () => () => null });
  let changed = Promise.withResolvers();
  const h = hookHarness('src/features/git/GitDiffView.tsx', { ...modules, './i18n': { t: text => text }, '@phosphor-icons/react': icons }, {},
    () => { changed.resolve(); changed = Promise.withResolvers(); });
  t.after(() => h.dispose());
  const props = { projectId: 'p', filePath: 'src/a.ts', mode, onClose() {}, onOpenFile() {}, onError: error => calls.errors.push(error), onChanged() {} };
  const draw = () => drawn(h.render('GitDiffView', props).result);
  const until = async ready => { while (!ready(draw())) await changed.promise; };
  const refresh = now => now.buttons.find(button => button.title === '刷新更改');
  const reading = now => !!refresh(now).children.props.className;
  const settle = () => until(now => !reading(now) && !refresh(now).disabled);
  const named = (kind, at = 0) => draw().buttons.filter(button => button.className.includes(kind))[at];
  // Presses a button that applies a patch and waits for the read that follows it.
  const click = async (kind, at) => {
    const before = calls.apply.length;
    named(kind, at).onClick();
    await until(() => calls.apply.length > before);
    await settle();
  };
  const reload = () => { refresh(draw()).onClick(); return settle(); };
  if (read) await settle();
  return { calls, draw, until, reading, settle, named, click, reload, count: kind => draw().buttons.filter(button => button.className.includes(kind)).length };
}

test('a staged change offers no 还原, per hunk or for the whole file; the working tree keeps both', async t => {
  const staged = await view(t, 'staged', { output: () => raw.edited });
  assert.equal(staged.count('git-revert'), 0, 'reversing a staged patch would rewrite the working tree');
  assert.equal(staged.count('git-keep'), 2, 'each staged hunk can still be unstaged');
  const worktree = await view(t, 'worktree', { output: () => raw.edited });
  assert.equal(worktree.count('git-revert'), 3, 'two hunks and 全部还原');
});

test('全部还原 and each hunk hand over only the named file when git answers with two', async t => {
  const other = raw.edited.replaceAll('src/a.ts', 'src/b.ts');
  const v = await view(t, 'worktree', { output: () => other + raw.edited + other });
  assert.equal(v.count('git-keep'), 2, 'the other file draws no hunk');
  await v.click('git-revert', 0);
  assert.deepEqual(v.calls.apply, [{ patch: raw.edited, path: 'src/a.ts', reverse: true }]);
  await v.click('git-revert', 1);
  assert.equal(v.calls.apply[1].patch, raw.edited.slice(0, raw.edited.indexOf('@@ -9')));
});

test('a kept new file is shown as staged: only 取消暂存 is left, and unstaging makes it new again', async t => {
  const repo = { files: [entry('?', '?')], output: options => options.staged || options.untracked ? raw.added : '' };
  repo.apply = () => { repo.files = [repo.files[0].untracked ? entry('A', '.') : entry('?', '?')]; };
  const v = await view(t, 'untracked', repo);
  assert.equal(v.count('git-revert'), 1);
  await v.click('git-keep');
  assert.deepEqual(v.calls.diff.at(-1), { staged: true, untracked: false });
  assert.equal(v.count('git-revert'), 0, 'reverting now would delete the file and leave the staged copy');
  await v.click('git-keep');
  assert.deepEqual(v.calls.apply.map(({ patch, path, ...options }) => options), [{ cached: true }, { reverse: true, cached: true }]);
  assert.equal(v.count('git-revert'), 1, 'untracked again');
});

test('a new file that the cut-off list no longer holds keeps 保留 and 还原, until it has no changes', async t => {
  const repo = { files: [entry('?', '?')], output: options => options.untracked ? raw.added : '' };
  const v = await view(t, 'untracked', repo);
  repo.status = cutOff(`${crowd}? src/a.ts\0`);
  assert.equal(repo.status.truncated, true);
  await v.reload();
  assert.doesNotMatch(v.draw().text, /没有待处理的更改/);
  await v.click('git-revert');
  await v.click('git-keep');
  assert.deepEqual(v.calls.apply, [{ patch: raw.added, path: 'src/a.ts', reverse: true }, { patch: raw.added, path: 'src/a.ts', cached: true }]);
  repo.output = () => '';
  await v.reload();
  assert.match(v.draw().text, /这个文件没有待处理的更改了。/);
  assert.equal(v.count('git-keep') + v.count('git-revert'), 0);
});

test('a new file staged while the list is cut off has no 还原, even where git can still read it as new', async t => {
  const repo = { files: [entry('?', '?')], output: options => options.staged || options.untracked ? raw.added : '' };
  const v = await view(t, 'untracked', repo);
  repo.status = cutOff(`${crowd}? src/b.ts\0`);
  await v.reload();
  assert.deepEqual([v.count('git-keep'), v.count('git-revert')], [1, 0]);
  await v.click('git-keep');
  assert.deepEqual(v.calls.apply, [{ patch: raw.added, path: 'src/a.ts', reverse: true, cached: true }]);
});

test('a list too long to be read at all leaves the open file its changes', async t => {
  const repo = { files: [entry('?', '?')], output: options => options.untracked ? raw.added : '' };
  const v = await view(t, 'untracked', repo);
  repo.error = 'Git 读取超时或结果过大';
  await v.reload();
  assert.deepEqual([v.count('git-keep'), v.count('git-revert')], [1, 1]);
});

test('a new file committed elsewhere, or that cannot be read, offers nothing after a refresh', async t => {
  const repo = { files: [entry('?', '?')], output: options => options.untracked ? raw.added : '' };
  const v = await view(t, 'untracked', repo);
  repo.files = [];
  await v.reload();
  assert.equal(v.count('git-keep') + v.count('git-revert'), 0);
  repo.error = repo.unreadable = 'Git 读取超时';
  await v.reload();
  assert.match(v.draw().text, /Git 读取超时/);
  assert.equal(v.count('git-keep') + v.count('git-revert'), 0);
});

test('nothing can be decided on the old answer while the next one is read; a refused or failed step keeps the view', async t => {
  const repo = { output: () => raw.edited, confirm: false };
  const v = await view(t, 'worktree', repo);
  v.named('git-revert').onClick();
  repo.apply = () => ({ ok: false, error: 'patch does not apply' });
  await v.click('git-keep', 0);
  assert.deepEqual(v.calls.apply.map(call => call.cached), [true], 'the revert that was not confirmed applied nothing');
  assert.deepEqual(v.calls.errors, ['patch does not apply']);
  assert.equal(v.named('git-keep').disabled, false);
  const held = Promise.withResolvers();
  delete repo.apply; repo.hold = held.promise;
  v.named('git-keep').onClick();
  await v.until(v.reading);
  assert.ok(v.draw().buttons.filter(button => /git-(keep|revert)/.test(button.className)).every(button => button.disabled));
  held.resolve(); await v.settle();
  assert.equal(v.named('git-keep').disabled, false);
});

for (const [name, mode, output, files, reverts, mark] of [
  ['new', 'untracked', raw.emptyAdded, [entry('?', '?')], 1, /已新增/],
  ['staged', 'staged', raw.emptyAdded, [entry('A', '.')], 0, /已新增/],
  ['deleted', 'worktree', raw.emptyDeleted, [entry('.', 'D')], 1, /已删除/],
]) test(`an empty file (${name}) can be decided as a whole`, async t => {
  const v = await view(t, mode, { files, output: () => output });
  assert.doesNotMatch(v.draw().text, /没有待处理的更改|没有已暂存的更改/);
  assert.match(v.draw().text, mark);
  assert.equal(v.count('git-revert'), reverts);
  await v.click('git-keep');
  if (reverts) await v.click('git-revert');
  assert.deepEqual(v.calls.apply.map(call => call.patch), Array(1 + reverts).fill(output));
});

test('a file without changes still says so', async t => {
  const v = await view(t, 'worktree', { output: () => '' });
  assert.match(v.draw().text, /这个文件没有待处理的更改了。/);
});

test('after only the deletion of a type change is kept, the file on disk is offered as new', async t => {
  const removal = 'diff --git a/src/a.ts b/src/a.ts\ndeleted file mode 120000\nindex 1111111..0000000\n--- a/src/a.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-target\n';
  const repo = { output: options => options.untracked ? '' : removal + raw.added };
  const v = await view(t, 'worktree', repo);
  assert.match(v.draw().text, /\+1 −1/);
  repo.apply = () => { repo.output = options => options.untracked ? raw.added : ''; };
  await v.click('git-keep', 0);
  assert.deepEqual(v.calls.apply, [{ patch: removal, path: 'src/a.ts', cached: true }]);
  assert.match(v.draw().text, /新文件/);
  assert.equal(v.count('git-revert'), 1);
});

test('the file’s name and tools show at once, and a reading notice only once the read has taken 100 ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const held = Promise.withResolvers(), v = await view(t, 'worktree', { output: () => raw.edited, hold: held.promise }, false);
  const first = v.draw();
  assert.match(first.text, /a\.ts/);
  assert.equal(v.reading(first), true, 'the refresh button turns from the start');
  assert.doesNotMatch(first.text, /正在读取更改|没有待处理的更改/);
  t.mock.timers.tick(100);
  assert.match(v.draw().text, /正在读取更改/);
  held.resolve(); await v.settle();
  assert.doesNotMatch(v.draw().text, /正在读取更改/);
  assert.equal(v.count('git-keep'), 2);
});

test('a retry keeps the reason on screen until the read has taken 100 ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const held = Promise.withResolvers(), repo = { unreadable: 'Git 读取超时' }, v = await view(t, 'worktree', repo);
  repo.hold = held.promise;
  v.draw().buttons.find(button => button.children === '重试').onClick();
  assert.match(v.draw().text, /Git 读取超时/);
  t.mock.timers.tick(100);
  assert.doesNotMatch(v.draw().text, /Git 读取超时/);
  held.resolve(); await v.settle();
  assert.match(v.draw().text, /Git 读取超时/);
});

test('a new file opens with one read; the status is asked only when git no longer reads it as new, and after a step', async t => {
  const repo = { files: [entry('?', '?')], output: options => options.untracked ? raw.added : '' }, v = await view(t, 'untracked', repo);
  assert.deepEqual([v.calls.diff, v.calls.status], [[{ staged: false, untracked: true }], 0]);
  assert.equal(v.count('git-revert'), 1);
  await v.reload();
  assert.equal(v.calls.status, 1);
  const staged = await view(t, 'untracked', { files: [entry('A', '.')], output: options => options.staged ? raw.added : '' });
  assert.deepEqual([staged.calls.status, staged.count('git-keep'), staged.count('git-revert')], [1, 1, 0]);
});

test('a revert that deletes the file is asked as one, also where Git was only told of the new file', async t => {
  for (const [output, deletes] of [[raw.added, true], [raw.emptyAdded, true], [raw.edited, false], [raw.edited.replace('+new', '+new file mode 100644'), false]]) {
    const v = await view(t, 'worktree', { output: () => output, confirm: false });
    await v.named('git-revert').onClick();
    assert.deepEqual(v.calls.asked, ['p', 'src/a.ts', v.calls.asked[2], deletes]);
    assert.equal(v.named('git-revert').title.includes('从磁盘删除'), deletes);
    assert.deepEqual(v.calls.apply, []);
  }
});
