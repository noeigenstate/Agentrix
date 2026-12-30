const fsp = require('node:fs/promises');
const os = require('node:os');
const nodePath = require('node:path');

const NOT_CONFLICTED = '这个文件已经没有合并冲突了，请刷新列表。';
const STILL_THERE = '这个文件还在磁盘上，不能当作已删除；请刷新后再选。';
const GONE = '这个文件已经不在磁盘上，不能标为已解决；请从冲突列表打开它，再确认删除。';
const NOT_A_FILE = '这个位置现在是一个文件夹，不能标为已解决。';
const FOLDER_IS_LINK = '这个文件所在的文件夹现在是一个链接，不能标为已解决。';
const NOT_DONE = 'Git 没有把这个文件标为已解决，请重试。';
// For steps that read or write much: Git stopped halfway would leave its lock on the index behind.
const LONG = { timeout: 120_000 };

// The index's entries of exactly this path: "mode id stage", tab, path. A folder's name also lists what is in it.
async function indexEntries(git, path, options) {
  const records = (await git(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', path], options)).split('\0');
  return records.filter(record => record.slice(record.indexOf('\t') + 1) === path);
}
const conflictEntries = async (git, path) => (await indexEntries(git, path)).filter(entry => !/^\S+ \S+ 0\t/.test(entry));

// How many lines of the stored content are conflict markers, by the length Git writes them in for this file (longer ones are of a nested merge).
async function countMarkers(git, path, id) {
  const size = Number((await git(['check-attr', '-z', 'conflict-marker-size', '--', path])).split('\0')[2]) || 7;
  const pattern = `^(<{${size},}|>{${size},}|[|]{${size},})([[:space:]]|$)|^={${size}}[[:space:]]*$`;
  return Number(await git(['grep', '-c', '-h', '-a', '-E', '--no-color', '--no-recurse-submodules', '-e', pattern, id, '--'], { ...LONG, exitCodes: [1] }));
}

// Stores the file as git add does, in an index of its own, and answers "mode id": the project's index is not touched.
// That index holds the conflict's entries, which git add takes the mode and the line endings from, and the attributes that may be missing on disk.
async function storeContent(git, path, entries) {
  const folder = await fsp.mkdtemp(nodePath.join(os.tmpdir(), 'agentrix-git-')), index = { ...LONG, index: nodePath.join(folder, 'index') };
  try {
    const attributes = path.split('/').map((_, depth, parts) => [...parts.slice(0, depth), '.gitattributes'].join('/'));
    const known = await Promise.all(attributes.filter(name => name !== path).map(name => indexEntries(git, name)));
    await git(['update-index', '-z', '--index-info'], { ...index, input: [...entries, ...known.flat()].map(entry => entry + '\0').join('') });
    await git(['--literal-pathspecs', 'add', '--', path], index);
    const stored = /^(\S+ \S+) 0\t/.exec((await indexEntries(git, path, index))[0] || '');
    if (!stored) throw new Error(NOT_DONE);
    return stored[1];
  } finally { await fsp.rm(folder, { recursive: true, force: true, maxRetries: 5 }).catch(() => {}); }
}

const lstatOrNull = file => fsp.lstat(file).catch(error => { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; });

// Git on Windows walks into a junction as into a folder of the repository, so what it leads to would be staged as the owner's.
async function isUnderLink(top, path) {
  const parts = path.split('/');
  for (let count = 1; count < parts.length; count++) if ((await lstatOrNull(nodePath.join(top, ...parts.slice(0, count))))?.isSymbolicLink()) return true;
  return false;
}

// Whether the path holds the submodule the conflict is about; throws where it holds a folder, or a link to one, that is not to be staged.
async function isSubmodule(file, info, entries) {
  const submodule = entries.some(entry => entry.startsWith('160000 '));
  if (info.isSymbolicLink() ? submodule || (await fsp.stat(file).catch(() => null))?.isDirectory()
    : info.isDirectory() && !(submodule && await lstatOrNull(nodePath.join(file, '.git')))) throw new Error(NOT_A_FILE);
  return info.isDirectory();
}

// Takes one file out of the merge's conflicts: stages it as it is on disk or, with remove, its deletion. The disk is never written.
// path is relative to top, the repository's folder. Answers nothing when that is done; otherwise the question the owner must answer first:
// how many marker lines are left, and content, what they were counted in. agreed is the content of the question that was answered with yes.
async function resolveConflict(run, top, { path, remove, agreed }) {
  const git = (args, options) => run(['-C', top, ...args], options);
  const entries = await conflictEntries(git, path);
  if (!entries.length) throw new Error(NOT_CONFLICTED);
  const file = nodePath.join(top, path), info = await lstatOrNull(file);
  if (remove) {
    if (info) throw new Error(STILL_THERE);
    await git(['update-index', '--force-remove', '--', path], LONG);
  } else {
    if (!info) throw new Error(GONE);
    if (await isUnderLink(top, path)) throw new Error(FOLDER_IS_LINK);
    // A submodule is staged as the commit it stands on. Unlike git add, update-index never stages a folder's files instead.
    if (await isSubmodule(file, info, entries)) await git(['update-index', '--add', '--replace', '--', path], LONG);
    else {
      const content = await storeContent(git, path, entries);
      if (content !== agreed) {
        const markers = await countMarkers(git, path, content.split(' ')[1]);
        if (markers || agreed) return { markers, content };
      }
      await git(['update-index', '-z', '--index-info'], { ...LONG, input: `${content}\t${path}\0` });
      // Only notes the file's size and time, so that later reads need not compare its content again; what is staged stays, and counts without it.
      await git(['--literal-pathspecs', 'add', '--refresh', '--', path], LONG).catch(() => {});
    }
  }
  if ((await conflictEntries(git, path)).length) throw new Error(NOT_DONE);
  return null;
}

// The step Git has begun in this working tree and not finished, null when there is none or it cannot be read. gitDir: the working tree's own.
async function readUnderWay(gitDir) {
  const has = name => lstatOrNull(nodePath.join(gitDir, name));
  try {
    const [rebase, apply, mail, merge, pick, revert] = await Promise.all(
      ['rebase-merge', 'rebase-apply', 'rebase-apply/applying', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].map(has));
    // A rebase merges and picks as it goes, so it is named first. git am keeps its patches in the same folder and is none.
    if (rebase || apply && !mail) return 'rebase';
    if (merge) return 'merge';
    if (pick) return 'cherry-pick';
    if (revert) return 'revert';
    // Between two commits of a series only the list of those still to come is there.
    const next = /^(p|pick|revert)\s/m.exec(await fsp.readFile(nodePath.join(gitDir, 'sequencer', 'todo'), 'utf8'));
    return next && (next[1] === 'revert' ? 'revert' : 'cherry-pick');
  } catch { return null; }
}

module.exports = { readUnderWay, resolveConflict };
