// What the changes view shows of one file and hands back to git. Only a type import, so tests load it directly.
import type { GitDiff, GitHunk, GitStatus } from '../../shared/types';

export type GitDiffMode = 'worktree' | 'staged' | 'untracked';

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
// The name in "diff --git a/x b/x": one name twice, so the second half is whole even when it holds spaces.
// Git quotes a name with special characters and writes its UTF-8 bytes in octal.
function sectionName(section: string) {
  const names = /^diff --git ([^\n]*)/.exec(section)?.[1] || '', name = names.slice((names.length + 1) / 2);
  if (!name.startsWith('"')) return name;
  return name.slice(1, -1).replace(/((?:\\[0-7]{3})+)|\\(.)/g, (_, octal, char) => octal
    ? new TextDecoder().decode(Uint8Array.from(octal.slice(1).split('\\'), (code: string) => parseInt(code, 8)))
    : ESCAPES[char] || char);
}

// A change without lines (an empty file added or deleted, a file mode) is decided as a whole; git's own line names it.
function wholeFile(section: string): GitHunk {
  return { header: /^diff --git [^\n]*\n([^\n]*)/.exec(section)?.[1] as string, oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, lines: [], patch: section };
}

// Git's output cut down to this file. Every patch the view applies comes from here, so none can reach another file.
export function fileDiff(diff: GitDiff, filePath: string): GitDiff {
  const sections = diff.patch.split(/(?<=\n)(?=diff --git )/).map(text => ({ text, name: sectionName(text) }));
  // Names start at the repository's top, above the project: they end with the project's path, this file's being the shortest.
  const own = sections.map(section => section.name).filter(name => `/${name}`.endsWith(`/${filePath}`)).sort((a, b) => a.length - b.length)[0];
  let read = 0;
  const hunks = sections.flatMap(({ text, name }) => {
    const [header, ...bodies] = text.split(/(?<=\n)(?=@@ )/);
    const found = diff.hunks.slice(read, read + bodies.length);
    read += bodies.length;
    if (name !== own) return [];
    if (!bodies.length) return diff.binary ? [] : [wholeFile(text)];
    // The reader takes a following section's header for lines of the hunk before it.
    return found.map((hunk, at) => ({ ...hunk, patch: header + bodies[at], lines: hunk.lines.slice(0, bodies[at].replace(/\n$/, '').split('\n').length - 1) }));
  });
  const count = (type: string) => hunks.reduce((sum, hunk) => sum + hunk.lines.filter(line => line.type === type).length, 0);
  return { ...diff, hunks, added: count('+'), removed: count('-'), patch: sections.filter(({ name }) => name === own).map(({ text }) => text).join('') };
}
