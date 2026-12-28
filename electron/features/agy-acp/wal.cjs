const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Worker, isMainThread, workerData } = require('node:worker_threads');

// agy keeps each conversation in a SQLite database whose write-ahead log (-wal) holds the recent turns. A local agy is always ended by a
// forced stop, so SQLite never empties that log. Here SQLite copies it into the database and cuts it to 0 bytes; no file is removed.
const CLOSE_WAIT_MS = 500;
const conversationsIn = profile => path.join(profile, 'antigravity-cli', 'conversations');

// A file that no other name shares: what is written to a hard link changes the file of its other names too.
const isOwn = stat => stat.isFile() && stat.nlink <= 1;

// The conversation's database and the time of its log, or null without a log to empty. Every folder from the data folder down and each
// file is looked at itself (lstat), so nothing is reached through a link.
async function ownLog({ dataDir, profile, sessionId }) {
  const root = path.resolve(dataDir), file = path.join(conversationsIn(profile), sessionId + '.db');
  const parts = path.relative(root, file).split(path.sep);
  if (parts[0] !== 'agy') return null;
  try {
    let folder = root;
    for (const part of parts.slice(0, -1)) if (!(await fs.lstat(folder = path.join(folder, part))).isDirectory()) return null;
    const [database, log] = await Promise.all([file, file + '-wal'].map(name => fs.lstat(name)));
    const index = await fs.lstat(file + '-shm').catch(() => null);
    // SQLite itself drops the log of an empty database, and tries a read-only one for over a second.
    if (![database, log, index].every(stat => !stat || isOwn(stat)) || !database.size || !(database.mode & 0o200) || !log.size) return null;
    return { file, at: log.mtimeMs };
  } catch { return null; }
}

// Runs in the worker. Without a wait, so a busy or locked database is left at once. The reader stays open longer than the writer:
// SQLite removes the log with the last connection that may write. Nothing is written unless the database, read with its log, is sound.
// Of a log damaged in the middle SQLite reads what comes before the damage: that is copied, and the whole log is cut.
function checkpoint(file, DatabaseSync) {
  const existing = pathToFileURL(file);
  existing.searchParams.set('mode', 'rw');
  let reader, writer;
  try {
    reader = new DatabaseSync(file, { readOnly: true, timeout: 0 });
    if (reader.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') return;
    writer = new DatabaseSync(existing, { timeout: 0 });
    const { busy, log, checkpointed } = writer.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
    if (!busy && log > 0 && checkpointed === log) writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  } finally {
    writer?.close();
    reader?.close();
  }
}

// Empties the log of one conversation off the main thread. What cannot be emptied is left as it is, without an error.
async function emptyConversationLog(conversation) {
  const own = await ownLog(conversation);
  if (!own) return;
  await new Promise(resolve => {
    const worker = new Worker(__filename, { workerData: { agyDatabase: own.file }, stderr: true });
    worker.once('error', () => {});
    worker.once('exit', resolve);
  });
}

// Holds the conversation in `occupied` until its log was handled, with the end of that as the value: whoever opens it waits for it.
function holdEmptied(occupied, key, conversation, empty = emptyConversationLog) {
  const done = Promise.resolve(conversation).then(empty).catch(() => {}).finally(() => occupied.delete(key));
  occupied.set(key, done);
  return done;
}

// Frees the conversation of a session whose process has gone, its log emptied first. A close waits for that a moment at most.
async function releaseEmptied(session, occupied) {
  const { lock, spec, profile } = session;
  const dataDir = spec.dataDir || session.dataDir || (spec.env ?? process.env).AGENTRIX_DATA_DIR;
  session.lock = null;
  const done = holdEmptied(occupied, lock, { dataDir, profile, sessionId: session.sessionId ?? spec.providerSessionId }, session.emptyLog);
  let timer;
  await Promise.race([done, new Promise(resolve => { timer = setTimeout(resolve, CLOSE_WAIT_MS); })]);
  clearTimeout(timer);
}

// Empties the log of a conversation that no session has.
async function emptyIdleLog(conversation, { occupied, lockKey }) {
  const key = lockKey(await fs.realpath(conversation.profile), conversation.sessionId);
  if (!occupied.has(key)) await holdEmptied(occupied, key, conversation);
}

if (!isMainThread && workerData?.agyDatabase) checkpoint(workerData.agyDatabase, require('node:sqlite').DatabaseSync);

module.exports = { conversationsIn, ownLog, emptyConversationLog, emptyIdleLog, releaseEmptied };
