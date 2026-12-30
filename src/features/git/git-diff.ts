// What the changes view shows of one file and hands back to git. Only a type import, so tests load it directly.
import type { GitDiff, GitHunk, GitStatus } from '../../shared/types';

export type GitDiffMode = 'worktree' | 'staged' | 'untracked';
// truncated: too long to be read whole, so the last hunk lacks its end. originalPath: the name a renamed file had.
// submodule: the change is a submodule's: whether its commit moved, and whether changes inside it are not committed.
// remote: a binary file on a server, where main has no step for it.
export type FileDiff = GitDiff & { remote?: boolean; truncated?: boolean; originalPath?: string; submodule?: { moved: boolean; dirty: boolean } };

// A file opened as new is new only while git lists it as untracked. Once in the index it is a staged change that can
// only be unstaged: reverting it as new would delete it from disk and leave the staged copy behind.
// Answers the states to read by path, in order, until one has changes: a cut-off list that lacks the file settles none.
// The index goes first there, so a staged file is never read as new.
export function newFileModes({ files, truncated }: Pick<GitStatus, 'files' | 'truncated'>, filePath: string): GitDiffMode[] {
  const own = files.filter(file => file.path === filePath);
  if (own.some(file => file.untracked)) return ['untracked'];
  if (truncated && !own.length) return ['staged', 'worktree', 'untracked'];
  // Git lists untracked files last: one taken out of the index may have lost that entry.
  if (truncated && own.some(file => file.index === 'D')) return ['untracked', 'staged'];
  return [own.some(file => file.index !== '.') ? 'staged' : 'worktree'];
}

const ESCAPES: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };
// Git quotes a name with special characters and writes its UTF-8 bytes in octal.
function unquoted(name: string) {
  if (!name.startsWith('"')) return name;
  return name.slice(1, -1).replace(/((?:\\[0-7]{3})+)|\\(.)/g, (_, octal, char) => octal
    ? new TextDecoder().decode(Uint8Array.from(octal.slice(1).split('\\'), (code: string) => parseInt(code, 8)))
    : ESCAPES[char] || char);
}
// The name in "diff --git a/x b/x": one name twice, so the second half is whole even when it holds spaces. A rename says both of its names.
function sectionNames(section: string) {
  const renamed = /\nrename from ([^\n]*)\nrename to ([^\n]*)\n/.exec(section);
  if (renamed) return { name: `b/${unquoted(renamed[2])}`, from: unquoted(renamed[1]) };
  const names = /^diff --git ([^\n]*)/.exec(section)?.[1] || '';
  return { name: unquoted(names.slice((names.length + 1) / 2)), from: '' };
}

// A change without lines (an empty file added or deleted, a file mode) is decided as a whole; git's own line names it.
function wholeFile(section: string): GitHunk {
  return { header: /^diff --git [^\n]*\n([^\n]*)/.exec(section)?.[1] as string, oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, lines: [], patch: section };
}

// The changes the view decides: a binary file has no hunks, so its whole change, a change of type included, stands as one.
export function decidedHunks(diff: FileDiff): GitHunk[] {
  if (!diff.binary || !diff.patch) return diff.hunks;
  const whole = wholeFile(diff.patch);
  return [diff.patch.includes('\ndiff --git ') ? { ...whole, header: 'type changed' } : whole];
}

// Git's output cut down to this file. Every patch the view applies comes from here, so none can reach another file.
export function fileDiff(diff: GitDiff, filePath: string): FileDiff {
  const sections = diff.patch.split(/(?<=\n)(?=diff --git )/).map(text => ({ text, ...sectionNames(text) }));
  // Names start at the repository's top, above the project: they end with the project's path, this file's being the shortest.
  const own = sections.map(section => section.name).filter(name => `/${name}`.endsWith(`/${filePath}`)).sort((a, b) => a.length - b.length)[0];
  const from = sections.find(section => section.name === own)?.from;
  let read = 0;
  const hunks = sections.flatMap(({ text, name }) => {
    const [header, ...bodies] = text.split(/(?<=\n)(?=@@ )/);
    const found = diff.hunks.slice(read, read + bodies.length);
    read += bodies.length;
    if (name !== own) return [];
    if (!bodies.length) return diff.binary ? [] : [wholeFile(text)];
    return found.map((hunk, at) => ({ ...hunk, patch: header + bodies[at] }));
  });
  const count = (type: string) => hunks.reduce((sum, hunk) => sum + hunk.lines.filter(line => line.type === type).length, 0);
  // The names of a rename start at the repository's top too, after the "b/" of its own.
  const originalPath = from && own ? { originalPath: from.slice(own.length - filePath.length - 2) } : {};
  return { ...diff, ...originalPath, hunks, added: count('+'), removed: count('-'), patch: sections.filter(({ name }) => name === own).map(({ text }) => text).join('') };
}
