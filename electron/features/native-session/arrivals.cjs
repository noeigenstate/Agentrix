// Whether a message of the owner's arrived, by the agent's own saved conversation alone: it is there under the id it was sent with, or nothing is known of it.
const fs = require('node:fs');
const { adapterOf } = require('../cli-adapters/registry.cjs');

// How much of the end of a transcript is read as the app is about to close, and how long after one look for a file that is not there yet the next comes.
const TAIL_BYTES = 1024 * 1024, FIND_MS = 1000;
// How far back a message is looked for: it is one of the last the owner sent.
const PAGES = 10, PAGE_ITEMS = 100;

// A message that waits in the CLI's queue is noted in the transcript too (`queue-operation`), which says nothing of its being read.
const isTaken = (entry, id) => !entry?.isSidechain && (entry?.type === 'user' && entry.uuid === id
  || entry?.type === 'attachment' && entry.attachment?.type === 'queued_command' && entry.attachment.source_uuid === id);
function endOf(filename) {
  const file = fs.openSync(filename, 'r');
  try {
    const { size } = fs.fstatSync(file), buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    return buffer.toString('utf8', 0, fs.readSync(file, buffer, 0, buffer.length, size - buffer.length));
  } finally { fs.closeSync(file); }
}

// Whether a CLI's saved conversation names every message by the id it was sent with, so that one it does not have was not read. Such a CLI also says `delivered`
// of a message no turn has begun with; of any other it is what the CLI works on.
const namesInputs = agent => !!adapterOf(agent)?.nativePolicy?.replayHistory;

// The transcript of a session on this computer whose CLI replays its messages from there (replayHistory). Its place is looked for as soon as a message was given, so
// that it can be read at once later. A new conversation has none before its first message is written, so it is looked for as long as one waits unread.
function locate(record, thread) {
  const { spec, nativePolicy } = record, transcript = spec.kind !== 'ssh' && nativePolicy.replayHistory && adapterOf(spec.agent).transcript;
  if (!thread || !transcript || record.transcript?.thread === thread) return;
  const place = record.transcript = { thread, filename: null };
  const find = async () => {
    if (record.transcript !== place || !record.unread?.size) { if (record.transcript === place) record.transcript = null; return; }
    place.filename = await transcript.find(spec.cwd, thread, transcript.home(spec.env || process.env)).catch(() => null) || null;
    if (!place.filename) setTimeout(find, FIND_MS).unref?.();
  };
  void find();
}
// Those of these ids that the transcript has as messages the agent took. One that cannot be read proves nothing.
function writtenIds({ transcript }, ids) {
  if (!ids.length || !transcript?.filename) return new Set();
  let text;
  try { text = endOf(transcript.filename); } catch { return new Set(); }
  const named = ids.filter(id => text.includes(id)), found = new Set();
  for (const line of named.length ? text.split('\n') : []) for (const id of named) if (line.includes(id)) {
    try { if (isTaken(JSON.parse(line), id)) found.add(id); } catch { /* a line cut at either end */ }
  }
  return found;
}

// The same by the runtime's own older pages, read from the newest on: they go back beyond a compaction, and are there for a server's conversation too.
// `newest` asks for that start where the runtime would go on before what it replayed, and leaves the reader's pages as they are.
async function savedIds(runtime, ids) {
  const left = new Set(ids), found = new Set();
  let cursor = runtime.loadOlderHistory && runtime.historyCursor?.({ evicted: true, items: [], newest: true });
  for (let page = 0; cursor && left.size && page < PAGES; page++) {
    const { events = [], nextCursor } = await runtime.loadOlderHistory({ cursor, limit: PAGE_ITEMS }) ?? {};
    for (const { type, payload } of events) {
      const id = type === 'item.upsert' && payload.kind === 'user-message' && !payload.content?.unsent && payload.content?.clientMessageId;
      if (left.delete(id)) found.add(id);
    }
    cursor = nextCursor;
  }
  return found;
}

module.exports = { locate, writtenIds, savedIds, namesInputs };
