// Takes changes of a text file back on disk. git apply reads the file as Git sees it (without the lines a filter hides, with other line ends) and writes all
// of it anew, so it only does so where every other byte stays; elsewhere the blocks alone are put into the file's own bytes, or nothing is written.
// Hunks are those of parseDiff in project-git.cjs.
const { createHash, randomUUID } = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');
const nodePath = require('node:path');
const { LONG, outdated, withAside } = require('./features/git/binary-step.cjs');

const NOT_SHOWN = 'Git 显示的内容和磁盘上的文件对不上（过滤器、ident 或编码转换改动了它），还原会丢掉或改掉没有显示的内容，所以没有改动任何内容；请在编辑器里手动改回，或先备份这个文件再到终端里用 git 还原。';
// The first three can change what a line says, the others only its end.
const ATTRIBUTES = ['filter', 'ident', 'working-tree-encoding', 'text', 'crlf', 'eol'];
const OLD_MODE = /^old mode 100(\d{3})\nnew mode 100\d{3}$/m;
const isSaid = value => value !== 'unspecified' && value !== 'unset';
// Texts are held as latin1, one character for each byte, so bytes that are no UTF-8 stay as they are.
const unixEnds = text => text.replaceAll('\r\n', '\n');
const splitLines = text => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

async function readAttributes(run, path) {
  const values = (await run(['check-attr', '-z', ...ATTRIBUTES, '--', path])).split('\0').filter((_, at) => at % 3 === 2);
  return Object.fromEntries(ATTRIBUTES.map((name, at) => [name, values[at]]));
}

// What Git changes in the file between the disk and its own view.
async function readConversion(run, path) {
  const [attributes, autocrlf] = await Promise.all([readAttributes(run, path), run(['config', '--get', 'core.autocrlf'], { exitCodes: [1] })]);
  const said = names => names.some(name => attributes[name] !== 'unspecified');
  return { attributes, words: ATTRIBUTES.slice(0, 3).some(name => isSaid(attributes[name])),
    ends: said(['text', 'crlf', 'eol']) || !/^(?:(?:false|no|off|0)\n)?$/i.test(autocrlf) };
}

const blobId = (text, length) => createHash(length === 40 ? 'sha1' : 'sha256').update(`blob ${text.length}\0`).update(text, 'latin1').digest('hex');

// The file's text, and whether Git sees it with other line ends; refused where Git sees other words.
async function readShown(run, path, file) {
  const bytes = await fsp.readFile(file), text = bytes.toString('latin1');
  const id = (await run(['hash-object', `--path=${path}`, '--stdin'], { ...LONG, input: bytes })).trim();
  if (blobId(text, id.length) === id) return { text, view: text => text };
  if (blobId(unixEnds(text), id.length) === id) return { text, view: unixEnds };
  throw new Error(NOT_SHOWN);
}

// For a file that goes as a whole: a filter can hide lines of it that the owner was never shown.
async function refuseHidden(run, path, file, before) {
  if (before.isFile() && isSaid((await readAttributes(run, path)).filter)) await readShown(run, path, file);
}

// The patch as git apply gets it. Git looks for a hunk from where it stands once the hunks before it are applied, and takes the nearest passage that fits.
// A hunk alone has none before it, so both its starts become that of the side it is applied to, which is its exact place.
function placeAlone(patch, hunks, reverse) {
  const [hunk, ...others] = hunks;
  // A side without lines is a whole file, which has one place only.
  if (!hunk?.oldLines || !hunk.newLines || others.length) return patch;
  const start = reverse ? hunk.newStart : hunk.oldStart;
  return patch.replace(/\n@@ -\d+(\S*) \+\d+/, `\n@@ -${start}$1 +${start}`);
}

// A hunk's lines. bare: without a line break. On disk, end is the one the line has where the hunk does not show it as part of the line.
function readEntries({ newStart, newLines, lines }) {
  const entries = [];
  for (const { type, text } of lines) {
    if (type === '\\') entries.at(-1).bare = true;
    else entries.push({ mark: type, text: Buffer.from(text, 'utf8').toString('latin1'), bare: false });
  }
  return { first: newLines ? newStart - 1 : newStart, entries };
}

// How the line on disk ends where the hunk shows it as this one; undefined where it has no line break.
function endOf(line, { text, bare }) {
  if (bare && line === text) return undefined;
  if (!bare && line === `${text}\n`) return '\n';
  if (!bare && line === `${text}\r\n`) return '\r\n';
  throw outdated();
}

// The file's lines with the hunks taken back. A restored line gets the end of the line that stood for it, else that of the lines beside it.
function takeBack(text, hunks) {
  const lines = splitLines(text), result = [];
  let at = 0;
  const keep = end => { for (; at < end; at++) result.push({ text: lines[at], restored: false }); };
  for (const { first, entries } of hunks.map(readEntries)) {
    keep(Math.min(first, lines.length));
    let next = at;
    for (const entry of entries) if (entry.mark !== '-') entry.end = endOf(lines[next++], entry);
    let beside = entries.find(entry => entry.mark === ' ' && entry.end)?.end ?? entries.find(entry => entry.end)?.end ?? '\n';
    for (let index = 0; index < entries.length;) {
      const from = index;
      while (entries[index]?.mark === '-') index++;
      const added = index;
      while (entries[index]?.mark === '+') index++;
      for (let old = from; old < added; old++) {
        const { text, bare } = entries[old], instead = added + old - from;
        if (instead < index) beside = entries[instead].end ?? beside;
        result.push({ text: bare ? text : text + (text.endsWith('\r') ? '\n' : beside), restored: true });
      }
      at += index - added;
      if (index > from) continue;
      beside = entries[index++].end ?? beside;
      keep(at + 1);
    }
  }
  keep(lines.length);
  return result;
}

// Whether the text holds every line of takeBack that was not restored as it is, so nothing but the hunks changed.
function keepsRest(lines, text) {
  const found = splitLines(text);
  return found.length === lines.length && lines.every((line, at) => line.restored || line.text === found[at]);
}

// What Git writes to disk for a text of its own view, tried in an empty folder; null when a filter fails, which the step itself then reports.
async function readWritten(run, { gitDir, fullPath, attributes }, text) {
  const folder = await fsp.mkdtemp(nodePath.join(os.tmpdir(), 'agentrix-git-'));
  try {
    const said = Object.entries(attributes).map(([name, value]) => ({ unspecified: `!${name}`, unset: `-${name}`, set: name })[value] ?? `${name}=${value}`);
    await fsp.writeFile(nodePath.join(folder, '.gitattributes'), `* ${said.join(' ')}\n`);
    const id = (await run(['hash-object', '-w', '--stdin'], { ...LONG, input: Buffer.from(text, 'latin1') })).trim();
    const show = ['-C', folder, `--git-dir=${gitDir}`, `--work-tree=${folder}`, 'cat-file', '--filters', `--path=${fullPath}`, id];
    return (await run(show, { ...LONG, encoding: 'buffer' })).toString('latin1');
  } catch (error) {
    if (!isSaid(attributes.filter)) throw error;
    return null;
  } finally { await fsp.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {}); }
}

// The file's rights, with the right to run it as it was before the patch.
function modeOf(patch, before) {
  const mode = Number(before.mode) & 0o7777, old = OLD_MODE.exec(patch)?.[1];
  if (!old) return mode;
  return old === '755' ? mode | (mode & 0o444) >> 2 : mode & ~0o111;
}

// The text is written beside the file and takes its place only while that is free, so a file made there meanwhile stays.
async function replaceText(file, before, text, mode) {
  const fresh = nodePath.join(nodePath.dirname(file), `.agentrix-${randomUUID()}`);
  try {
    await fsp.writeFile(fresh, text, { encoding: 'latin1', flag: 'wx', mode });
    await withAside(file, before, () => fsp.link(fresh, file).catch(async error => {
      if (error.code === 'EEXIST') throw error;
      // The disk knows no second names. A copy could end halfway, so an empty file takes the free place and the whole text replaces it at once.
      await fsp.writeFile(file, '', { flag: 'wx' });
      await fsp.rename(fresh, file);
    }), { moves: true });
  } finally { await fsp.rm(fresh, { force: true }); }
  await fsp.chmod(file, mode);
}

// Takes the patch's hunks back in a file that stays. before: the file as it was when compared; step: git apply for the same patch (placeAlone).
// takeBack refuses a hunk that is not at its place before anything is written, and what git apply wrote is compared with it.
async function revertBlocks(run, { path, fullPath, file, before, gitDir, patch, hunks, step }) {
  const byGit = lines => withAside(file, before, async () => {
    await step(); await fsp.lstat(file);
    if (lines && !keepsRest(lines, await fsp.readFile(file, 'latin1'))) throw new Error(NOT_SHOWN);
  });
  if (!before.size) return byGit();
  const { attributes, words, ends } = await readConversion(run, path);
  if (!words && !ends) return byGit(takeBack(await fsp.readFile(file, 'latin1'), hunks));
  const mode = modeOf(patch, before);
  if (!hunks.length) return fsp.chmod(file, mode);
  const { text, view } = await readShown(run, path, file), lines = takeBack(text, hunks), result = lines.map(line => line.text).join('');
  if (words) {
    const written = await readWritten(run, { gitDir, fullPath, attributes }, view(result));
    if (written === null || !ends || unixEnds(written) !== unixEnds(result)) {
      if (written !== null && !keepsRest(lines, written)) throw new Error(NOT_SHOWN);
      return byGit(lines);
    }
  }
  await replaceText(file, before, result, mode);
}

module.exports = { placeAlone, refuseHidden, revertBlocks };
