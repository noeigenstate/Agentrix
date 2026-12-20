const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { parseDiff } = require('../electron/project-git.cjs');
const { fileDiff, newFileModes } = rendererLoader()('src/features/git/git-diff.ts');
const entry = (index, worktree, path = 'a') => ({ path, index, worktree, untracked: index === '?' });

const edit = (name, body = '@@ -1,2 +1,2 @@\n-old\n+new\n \n') => `diff --git a/${name} b/${name}\nindex 1111111..2222222 100644\n--- a/${name}\n+++ b/${name}\n${body}`;
const cut = (output, filePath) => fileDiff(parseDiff({ repository: true, output }), filePath);

test('only the named file is left of a diff that holds others, with its own header and lines', () => {
  const own = edit('app/[id].tsx'), other = edit('app/i.tsx', '@@ -1 +1,3 @@\n-a\n+b\n+c\n+d\n');
  for (const output of [own + other, other + own]) {
    const diff = cut(output, '[id].tsx');
    assert.equal(diff.patch, own);
    assert.deepEqual(diff.hunks.map(hunk => hunk.patch), [own]);
    assert.deepEqual(diff.hunks[0].lines.map(line => line.type), ['-', '+', ' ']);
    assert.deepEqual([diff.added, diff.removed], [1, 1]);
  }
  assert.deepEqual(cut(other, '[id].tsx').hunks, []);
  assert.equal(cut(other, '[id].tsx').patch, '');
});

test('names are told apart by the whole path, and quoted and spaced names are read', () => {
  const gone = edit('foo'), inside = edit('foo/foo');
  assert.equal(cut(gone + inside, 'foo').patch, gone, 'a file replaced by a folder that holds the same name');
  for (const [name, filePath] of [['my b/a file.txt', 'my b/a file.txt'], ['dir/xa.ts', 'xa.ts']]) assert.equal(cut(edit(name), filePath).patch, edit(name));
  assert.equal(cut(edit('dir/xa.ts'), 'a.ts').patch, '');
  const quoted = 'diff --git "a/\\344\\270\\255 \\"\\\\101\\t.txt" "b/\\344\\270\\255 \\"\\\\101\\t.txt"\nnew file mode 100644\nindex 0000000..e69de29\n';
  assert.equal(cut(quoted, '中 "\\101\t.txt').patch, quoted);
});

test('a change without lines is one whole-file hunk; a binary file has none', () => {
  const mode = 'diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n';
  assert.deepEqual(cut(mode, 'run.sh').hunks.map(({ header, lines, patch }) => ({ header, lines, patch })), [{ header: 'old mode 100644', lines: [], patch: mode }]);
  const binary = 'diff --git a/x.bin b/x.bin\nindex 1111111..2222222 100644\nBinary files a/x.bin and b/x.bin differ\n';
  assert.deepEqual([cut(binary, 'x.bin').binary, cut(binary, 'x.bin').hunks], [true, []]);
  assert.deepEqual(cut('', 'x').hunks, []);
});

test('both halves of a file that became a symbolic link keep their own header', () => {
  const file = 'diff --git a/x b/x\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-text\n';
  const link = 'diff --git a/x b/x\nnew file mode 120000\nindex 0000000..2222222\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+target\n\\ No newline at end of file\n';
  assert.deepEqual(cut(file + link, 'x').hunks.map(hunk => hunk.patch), [file, link]);
});

test('a file opened as new follows what git says of it now', () => {
  for (const truncated of [false, true]) {
    const modes = files => newFileModes({ files, truncated }, 'a');
    assert.deepEqual(modes([entry('?', '?')]), ['untracked']);
    assert.deepEqual(modes([entry('D', '.'), entry('?', '?')]), ['untracked'], 'taken out of the index, still on disk');
    assert.deepEqual(modes([entry('A', 'M')]), ['staged']);
    assert.deepEqual(modes([entry('.', 'M')]), ['worktree']);
  }
});

test('a list without the new file settles its state only when it is whole', () => {
  const others = [entry('?', '?', 'b')], modes = (files, truncated) => newFileModes({ files, truncated }, 'a');
  assert.deepEqual(modes(others, false), ['worktree']);
  assert.deepEqual(modes(others, true), ['staged', 'worktree', 'untracked'], 'read by path, the index first');
  assert.deepEqual(modes([entry('D', '.')], false), ['staged']);
  assert.deepEqual(modes([entry('D', '.'), ...others], true), ['untracked', 'staged'], 'its untracked entry may be cut off');
});
