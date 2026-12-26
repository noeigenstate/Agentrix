// Each project folder's development memory, kept by Agentrix for good. Claude Code and Codex each keep only their own
// records, and Claude Code clears its transcripts after a month; this keeps every round either of them worked in the
// folder (what was asked, what it answered, which files changed, which checks ran) in this profile, never in the
// project, and never removes one. It is filled from their records when a CLI starts there and from the live
// conversation when a round ends (SSH projects too), and is what the handoff to the next CLI is made from.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { records } = require('../../session-files.cjs');
const { ConversationLog } = require('../../conversation.cjs');
const { promptText } = require('../../prompt-queue.cjs');
const { adapters, adapterOf } = require('../cli-adapters/registry.cjs');

const TEXT_LIMIT = 4000, CHECKS = new Set(['运行测试', '检查类型', '构建项目', '检查代码格式']);

// A folder's name in the archive: its path (case-folded on Windows), or for SSH the account, host and path.
function folderKey(folder) {
  const name = /^ssh:\/\//.test(folder) ? folder : process.platform === 'win32' ? path.resolve(folder).toLowerCase() : path.resolve(folder);
  return crypto.createHash('sha1').update(name).digest('hex').slice(0, 20);
}
const archiveFile = (dir, folder) => path.join(dir, `${folderKey(folder)}.jsonl`);

// A conversation's entries as rounds: each ask, its last reply, the files it wrote and the checks it ran. Notices the
// CLI puts in the user's place ("<task-notification>…") are not asks.
function roundsOf(entries, agent, session) {
  const result = [];
  let round;
  for (const entry of entries) {
    if (entry.role === 'user' && entry.sender?.kind === 'system') { round = null; continue; }
    if (entry.role === 'user' && !entry.answer && !entry.queued && entry.text && promptText(entry.text) !== null) {
      const at = Number(entry.at) || 0;
      const key = `${agent}:${session}:${crypto.createHash('sha1').update(`${at}\n${entry.text}`).digest('hex').slice(0, 16)}`;
      round = { key, agent, session, at, ask: entry.text.slice(0, TEXT_LIMIT), reply: '', files: [], checks: [] };
      result.push(round);
    }
    if (!round) continue;
    if (entry.role === 'assistant' && entry.text) round.reply = entry.text.slice(0, TEXT_LIMIT);
    else if (entry.role === 'tool' && entry.tool) {
      for (const file of entry.tool.written || []) if (!round.files.includes(file) && round.files.length < 40) round.files.push(file);
      const check = CHECKS.has(entry.tool.phrase) ? `${entry.tool.phrase}${entry.tool.failed ? '（失败）' : ''}` : '';
      if (check && !round.checks.includes(check)) round.checks.push(check);
    }
  }
  return result;
}

const sideFile = (dir, folder, extension) => path.join(dir, `${folderKey(folder)}${extension}`);
const byTime = rounds => [...rounds].sort((a, b) => a.at - b.at);

// The archive's lines as rounds. Every line is a round's whole state at that time, so a key's last line is its latest
// state and its earlier lines are dead; a line that is no round (a write cut short by a crash) is dirty.
function parseArchive(text) {
  const known = new Map(), offsets = new Map();
  let totalLines = 0, deadLines = 0, dirtyLines = 0, offset = 0;
  for (const line of text.split('\n')) {
    const start = offset;
    offset += Buffer.byteLength(line) + 1;
    if (!line.trim()) continue;
    totalLines++;
    let round = null;
    try { round = JSON.parse(line); } catch { }
    if (!round?.key) { dirtyLines++; continue; }
    if (known.has(round.key)) deadLines++;
    else offsets.set(round.key, start);
    known.set(round.key, round);
  }
  return { known, offsets, totalLines, deadLines, dirtyLines, needsNewline: text.length > 0 && !text.endsWith('\n') };
}

async function readArchive(dir, folder) {
  let text = '';
  try { text = await fs.readFile(archiveFile(dir, folder), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return byTime(parseArchive(text).known.values());
}

// One writer per folder at a time. A failed write forgets the folder's index, so the next one reads the archive again.
const writing = new Map();
function serialize(file, action) {
  const next = (writing.get(file) || Promise.resolve()).catch(() => {}).then(action)
    .catch(error => { indexes.delete(file); throw error; })
    .finally(() => { if (writing.get(file) === next) writing.delete(file); });
  writing.set(file, next);
  return next;
}
async function writeAtomically(file, text) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temporary, 'wx');
    try { await handle.writeFile(text, 'utf8'); await handle.sync(); } finally { await handle.close(); }
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}
async function statOf(file) {
  try { return await fs.stat(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
const statMark = stat => stat ? `${stat.size}:${stat.mtimeMs}` : 'missing';

// The book's sidecar with the stat mark it was read at; anything else than a whole version 2 sidecar whose counts are
// not negative and whose byte counts fit the archive and the book is none, and the book is made again.
async function readMeta(dir, folder, archiveBytes) {
  const metaFile = sideFile(dir, folder, '.meta.json');
  let meta, mark;
  try {
    mark = statMark(await statOf(metaFile));
    meta = JSON.parse(await fs.readFile(metaFile, 'utf8'));
  } catch { return { meta: null, mark }; }
  const counts = ['archiveSyncedBytes', 'bookSize', 'bookStaleRounds', 'bookTotalRounds', 'lastBookAt'];
  const whole = meta?.version === 2 && typeof meta.archiveGeneration === 'string' && counts.every(name => Number.isSafeInteger(meta[name]) && meta[name] >= 0);
  const book = whole ? await statOf(sideFile(dir, folder, '.md')).catch(() => null) : null;
  const fits = whole && meta.archiveSyncedBytes <= archiveBytes && meta.bookSize <= (book?.size ?? -1);
  return { meta: fits ? meta : null, mark };
}

// The latest folders' archives held in memory, checked against the file before each use and read again when it
// changed outside. generation names the archive's layout: it changes when the archive is rewritten, and the book's
// sidecar records the generation its byte count belongs to.
const INDEX_LIMIT = 64, indexes = new Map();
async function archiveIndex(dir, folder) {
  const file = archiveFile(dir, folder), stat = await statOf(file), cached = indexes.get(file);
  indexes.delete(file);
  if (cached?.statMark === statMark(stat)) { indexes.set(file, cached); return cached; }
  const buffer = stat ? await fs.readFile(file).catch(error => { if (error.code === 'ENOENT') return Buffer.alloc(0); throw error; }) : Buffer.alloc(0);
  const { meta: book, mark: bookMark } = cached ? { meta: null } : await readMeta(dir, folder, buffer.length);
  const index = { ...parseArchive(buffer.toString('utf8')), file, archiveBytes: buffer.length, statMark: statMark(stat), book, bookMark,
    generation: book?.archiveGeneration ?? crypto.randomUUID(), folderRecorded: !!cached?.folderRecorded };
  indexes.set(file, index);
  if (indexes.size > INDEX_LIMIT) indexes.delete(indexes.keys().next().value);
  return index;
}

// Writes the archive again, oldest first with one line per round. The sidecar goes first, so a crash before the
// rename leaves no byte count that would point into the new layout.
async function compact(dir, folder, index) {
  const rounds = byTime(index.known.values()), offsets = new Map();
  let text = '';
  for (const round of rounds) { offsets.set(round.key, Buffer.byteLength(text)); text += JSON.stringify(round) + '\n'; }
  await fs.rm(sideFile(dir, folder, '.meta.json'), { force: true });
  await writeAtomically(index.file, text);
  Object.assign(index, { offsets, totalLines: rounds.length, deadLines: 0, dirtyLines: 0, needsNewline: false,
    archiveBytes: Buffer.byteLength(text), generation: crypto.randomUUID(), book: null });
}
async function append(index, changed) {
  const prefix = index.needsNewline ? '\n' : '';
  let offset = index.archiveBytes + prefix.length;
  for (const { key, line, fresh } of changed) {
    if (fresh) index.offsets.set(key, offset);
    offset += Buffer.byteLength(line) + 1;
  }
  await fs.appendFile(index.file, prefix + changed.map(item => item.line).join('\n') + '\n', 'utf8');
  Object.assign(index, { archiveBytes: offset, needsNewline: false });
}

// Adds rounds, or a round's later state (its reply arrived, more files changed), as new lines; the archive is written
// again only the first time, when it holds a broken line, or when old states of rounds outweigh the rounds.
function remember(dir, folder, rounds) {
  if (!rounds.length) return Promise.resolve(0);
  const file = archiveFile(dir, folder);
  return serialize(file, async () => {
    const index = await archiveIndex(dir, folder), changed = [];
    for (const round of rounds) {
      const old = index.known.get(round.key), line = JSON.stringify({ ...old, ...round });
      if (old && JSON.stringify(old) === line) continue;
      index.known.set(round.key, JSON.parse(line));
      index.totalLines++;
      if (old) index.deadLines++;
      changed.push({ key: round.key, line, fresh: !old });
    }
    if (!changed.length) return 0;
    await fs.mkdir(dir, { recursive: true });
    const { deadLines: dead, totalLines: total } = index;
    if (!index.archiveBytes || dead >= 64 || (dead >= 16 && total >= index.known.size * 2) || index.dirtyLines > 0) await compact(dir, folder, index);
    else await append(index, changed);
    if (!index.folderRecorded) {
      await fs.writeFile(sideFile(dir, folder, '.folder.txt'), folder, { encoding: 'utf8', flag: 'wx' }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      index.folderRecorded = true;
    }
    index.statMark = statMark(await fs.stat(file));
    return changed.length;
  });
}

async function conversation(agent, filename, cwd) {
  const log = new ConversationLog(() => {}, 4000, { pictures: false });
  const { conversation: take } = adapterOf(agent).transcript;
  for await (const record of records(filename, { historyWindow: true })) { try { take(log, record, cwd); } catch { } }
  return log.list;
}

// Every conversation both CLIs had in this folder, read again only when its file changed since the last look.
const looked = new Map();
async function gather(dir, cwd, homes = {}, roleNoticeSender) {
  const sources = [];
  for (const { manifest: { id: agent }, transcript } of adapters()) {
    if (!transcript?.list) continue;
    for (const source of await transcript.list(cwd, homes[`${agent}Home`])) sources.push({ ...source, agent });
  }
  const rounds = [], read = new Map();
  for (const source of sources) {
    let stat; try { stat = await fs.stat(source.filename); } catch { continue; }
    const key = JSON.stringify([dir, cwd, source.filename]), mark = `${stat.size}:${stat.mtimeMs}`;
    if (looked.get(key) === mark) continue;
    const entries = await conversation(source.agent, source.filename, cwd).catch(() => null);
    if (!entries) continue;
    const attributed = source.agent === 'claude' && roleNoticeSender ? entries.map(entry => roleNoticeSender(source.id, entry) ?? entry) : entries;
    rounds.push(...roundsOf(attributed, source.agent, source.id));
    read.set(key, mark);
  }
  const changed = await remember(dir, cwd, rounds);
  for (const [key, mark] of read) {
    looked.set(key, mark);
    if (looked.size > 10000) looked.delete(looked.keys().next().value);
  }
  return changed;
}

// The whole memory as Markdown, oldest first, for an agent that needs to look further back than the handoff.
function renderRound(round) {
  const name = adapterOf(round.agent)?.manifest.label ?? adapterOf('claude').manifest.label;
  const lines = [`### ${new Date(round.at).toLocaleString('zh-CN', { hour12: false })} · ${name}`, '', `**User:** ${round.ask}`];
  if (round.reply) lines.push(`**${name}:** ${round.reply}`);
  if (round.files?.length) lines.push(`Changed: ${round.files.join(', ')}`);
  if (round.checks?.length) lines.push(`Checks: ${round.checks.join(', ')}`);
  return lines.join('\n') + '\n';
}
// Text an agent reads with its own tools. On Windows they read it through PowerShell 5.1, whose Get-Content takes a
// file without a byte-order mark for the system code page (GBK on a Chinese system) and turns every Chinese word into
// garbage; with the mark it reads UTF-8.
const forAgents = text => (process.platform === 'win32' ? '\uFEFF' : '') + text;
const bookHeader = folder => forAgents(`# Development memory of ${folder}\n\n<!-- agentrix-memory-book:v2 -->\n`
  + 'Every round worked in this folder with Claude Code or Codex, oldest first. Kept by Agentrix.\n\n');
const bookBlocks = rounds => rounds.map(round => renderRound(round) + '\n').join('');
const latestAt = (rounds, from = 0) => rounds.reduce((latest, round) => Math.max(latest, Number(round.at) || 0), from);

// The book made again from the whole archive, with its sidecar.
async function rebuildBook(dir, folder, index, rounds) {
  const text = bookHeader(folder) + bookBlocks(rounds), meta = { version: 2, archiveGeneration: index.generation,
    archiveSyncedBytes: index.archiveBytes, bookSize: Buffer.byteLength(text), bookStaleRounds: 0, bookTotalRounds: rounds.length, lastBookAt: latestAt(rounds) };
  await fs.mkdir(dir, { recursive: true });
  await writeAtomically(sideFile(dir, folder, '.md'), text);
  await writeAtomically(sideFile(dir, folder, '.meta.json'), JSON.stringify(meta));
  index.book = meta;
  index.bookMark = statMark(await statOf(sideFile(dir, folder, '.meta.json')));
}

// The rounds in the archive's bytes from `from` on, last state of each, or null when `from` is not a line start.
async function roundsSince(index, from) {
  const start = Math.max(0, from - 1), length = index.archiveBytes - start, buffer = Buffer.alloc(length);
  const handle = await fs.open(index.file, 'r');
  let bytesRead;
  try { ({ bytesRead } = await handle.read(buffer, 0, length, start)); } finally { await handle.close(); }
  if (bytesRead !== length || (from > 0 && buffer[0] !== 0x0a)) return null;
  return byTime(parseArchive(buffer.subarray(from - start).toString('utf8')).known.values());
}

// Appends the rounds added since the book was last written; false when the book holds too many superseded or
// misplaced blocks and is better made again.
async function appendBook(dir, folder, index, meta) {
  const added = await roundsSince(index, meta.archiveSyncedBytes);
  if (!added) return false;
  let stale = meta.bookStaleRounds, last = meta.lastBookAt;
  for (const round of added) {
    if ((index.offsets.get(round.key) ?? Infinity) < meta.archiveSyncedBytes) stale++;
    if ((Number(round.at) || 0) < last) stale++;
    last = latestAt([round], last);
  }
  const total = meta.bookTotalRounds + added.length;
  if (stale >= 32 || (stale >= 8 && stale * 2 >= total)) return false;
  const text = bookBlocks(added), next = { ...meta, archiveSyncedBytes: index.archiveBytes,
    bookSize: meta.bookSize + Buffer.byteLength(text), bookStaleRounds: stale, bookTotalRounds: total, lastBookAt: last };
  await fs.appendFile(sideFile(dir, folder, '.md'), text, 'utf8');
  await fs.writeFile(sideFile(dir, folder, '.meta.json'), JSON.stringify(next), 'utf8');
  index.book = next;
  index.bookMark = statMark(await statOf(sideFile(dir, folder, '.meta.json')));
  return true;
}

// Brings the book up to the archive: nothing when its sidecar matches, the new rounds appended when only rounds were
// added, otherwise made again (a version 1 book, a lost or damaged sidecar or book, a rewritten archive).
function writeMemoryBook(dir, folder) {
  const file = sideFile(dir, folder, '.md');
  return serialize(archiveFile(dir, folder), async () => {
    const index = await archiveIndex(dir, folder), rounds = byTime(index.known.values());
    // A sidecar changed outside since it was read or written here is read and checked again.
    if (index.book && statMark(await statOf(sideFile(dir, folder, '.meta.json'))) !== index.bookMark) {
      ({ meta: index.book, mark: index.bookMark } = await readMeta(dir, folder, index.archiveBytes));
    }
    const meta = index.book, book = await statOf(file);
    const usable = meta?.archiveGeneration === index.generation && book?.size === meta.bookSize && meta.archiveSyncedBytes <= index.archiveBytes;
    if (usable && meta.archiveSyncedBytes === index.archiveBytes) return { file, rounds };
    if (!usable || !await appendBook(dir, folder, index, meta)) await rebuildBook(dir, folder, index, rounds);
    return { file, rounds };
  });
}

module.exports = { folderKey, roundsOf, readArchive, remember, gather, writeMemoryBook, renderRound, forAgents };
