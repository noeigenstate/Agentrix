const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { findClaudeSession, encodeClaudeCwd } = require('../../claude-sessions.cjs');
const { containedFile, sameDirectory } = require('../../session-files.cjs');
const { scrubText } = require('../../shared/privacy-scrub.cjs');
const { createNormalizer } = require('./normalize.cjs');
// What stands in place of the messages a server did not send; the feed says it in the reader's language (ConversationFeed.tsx).
const EARLIER_LEFT_OUT = '（更早的消息没有读取；完整内容仍保存在服务器的对话记录里）';
// The pictures a replayed conversation may bring, in base64 characters: half of the 4 MB the event stream keeps of it, so that they
// do not push its messages out. One event holds 1 MB (native-events.cjs), so a larger picture takes none of it.
const HISTORY_PICTURES = 2 * 1024 * 1024, EVENT_BYTES = 1024 * 1024;

// The messages with the pictures that fit, newest first, the owner's before those tools read. One left out keeps its block without
// the picture, so its item can say so.
function boundPictures(messages) {
  const bounded = [...messages];
  let left = HISTORY_PICTURES;
  const keep = block => {
    if (block?.type !== 'image') return block;
    const size = block.source?.data?.length ?? 0;
    if (size > Math.min(left, EVENT_BYTES)) return { type: 'image' };
    left -= size;
    return block;
  };
  const inTool = block => block?.type === 'tool_result' && Array.isArray(block.content) ? { ...block, content: block.content.map(keep) } : block;
  for (const pick of [keep, inTool]) {
    for (let index = bounded.length - 1; index >= 0; index--) {
      const entry = bounded[index], content = entry.message?.content;
      if (entry.type === 'user' && Array.isArray(content)) bounded[index] = { ...entry, message: { ...entry.message, content: content.map(pick) } };
    }
  }
  return bounded;
}

// A transcript's entries as the SDK's own chain and compaction decoder reads them (`load` gives them; null when there are none).
const transcriptStore = (id, load) => ({ async load(key) { return key.sessionId !== id || key.subpath ? null : load(); } });

// The saved conversation's messages as they are replayed: with the pictures that fit. An output Claude Code saved to a file keeps its preview.
async function sessionHistory(sdk, spec, id, remoteEntries) {
  const messages = await savedMessages(sdk, spec, id, remoteEntries);
  return messages?.length ? boundPictures(messages) : messages;
}

function configHome(spec) {
  const env = spec.env || process.env;
  const userHome = process.platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME;
  return env.CLAUDE_CONFIG_DIR || path.join(userHome || os.homedir(), '.claude');
}

// The messages as the SDK reads them. An SSH session's transcript is on the server: `remoteEntries(id)` reads it there (null when the
// server has none), and this computer's files are never read in its place.
async function savedMessages(sdk, spec, id, remoteEntries) {
  if (spec.kind === 'ssh') {
    const entries = await remoteEntries(id);
    return entries && sdk.getSessionMessages(id, { dir: spec.cwd, sessionStore: transcriptStore(id, async () => entries.length ? entries : null) });
  }
  if (!sdk.getSessionMessages) return;
  const home = configHome(spec);
  // The SDK can find the same colliding directory. Only a missing file permits its fallback after a failed lookup.
  let mismatch = false;
  const filename = await findClaudeSession(spec.cwd, id, home, { strict: true, onMismatch: () => { mismatch = true; } });
  const history = mismatch ? [] : await sdk.getSessionMessages(id, { dir: spec.cwd });
  if (!filename) return history;
  const canonical = await fs.promises.realpath(spec.cwd).catch(() => spec.cwd);
  const canonicalFile = path.join(home, 'projects', encodeClaudeCwd(canonical), `${id}.jsonl`);
  if (history?.length && path.relative(filename, canonicalFile) === '') return history;
  // SDK 0.3.317 canonicalizes dir while its CLI may persist an alias slug. Feed
  // the verified local transcript to the SDK's own chain/compaction decoder.
  // This store is read-only and used only for history, never for a live query.
  return sdk.getSessionMessages(id, { dir: spec.cwd, sessionStore: transcriptStore(id, () => transcriptEntries(home, filename)) });
}

async function transcriptEntries(home, filename) {
  const file = await fs.promises.open(filename, 'r'), entries = [];
  let input, lines;
  try {
    if (!await containedFile(path.join(home, 'projects'), filename, { file, exact: true })) return null;
    const { size } = await file.stat();
    if (!size) return null;
    input = file.createReadStream({ encoding: 'utf8', autoClose: false, end: size - 1 });
    lines = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      try { entries.push(JSON.parse(line)); } catch { /* Match the SDK's partial/malformed-line handling. */ }
    }
    return await containedFile(path.join(home, 'projects'), filename, { file, exact: true }) ? entries : null;
  } finally { lines?.close(); input?.destroy(); await file.close(); }
}

// A reopened conversation is drawn from its newest records. They begin with a whole message: one cut between its blocks, or from its
// tools' results, would name its items otherwise than the whole conversation does.
const REPLAY_RECORDS = 1000;
function replayStart(history) {
  let start = Math.max(0, history.length - REPLAY_RECORDS);
  const opens = index => {
    const { type, message } = history[index];
    if (type === 'user') return !Array.isArray(message?.content) || !message.content.some(block => block?.type === 'tool_result');
    return history.slice(0, index).findLast(entry => entry.type === 'assistant')?.message?.id !== message?.id;
  };
  while (start > 0 && !opens(start)) start--;
  return start;
}

// The whole conversation's messages. The SDK reads back to the last compaction only, so what came before is read as it stood then: from
// the entries before that compaction's boundary. Messages a compaction kept are in both parts and count once, where they were said.
async function allMessages(sdk, spec, id, entries) {
  const parts = [];
  for (let rest = entries; rest.length;) {
    const part = rest, messages = await sdk.getSessionMessages(id, { dir: spec.cwd, sessionStore: transcriptStore(id, async () => part) });
    parts.unshift(messages);
    const summaries = new Set(messages.filter(message => message.isCompactSummary).map(message => message.uuid));
    const summary = part.findLastIndex(entry => summaries.has(entry?.uuid));
    const boundary = part.slice(0, Math.max(0, summary)).findLastIndex(entry => entry?.type === 'system' && entry.subtype === 'compact_boundary');
    rest = part.slice(0, Math.max(0, boundary));
  }
  return [...new Map(parts.flat().map(message => [message.uuid, message])).values()];
}

// Every item of the saved conversation as a replay names it, oldest first. Thinking is left out, as the event stream keeps none.
async function savedItems(sdk, spec, id, { remoteEntries, clean }) {
  if (!sdk.getSessionMessages) return [];
  const home = configHome(spec), filename = spec.kind !== 'ssh' && await findClaudeSession(spec.cwd, id, home, { strict: true });
  const entries = spec.kind === 'ssh' ? await remoteEntries(id) : filename && await transcriptEntries(home, filename);
  const messages = entries ? await allMessages(sdk, spec, id, entries) : spec.kind === 'ssh' ? [] : await savedMessages(sdk, spec, id) ?? [];
  const items = new Map();
  const normalize = createNormalizer((type, payload, { itemId, occurredAtMs }) => {
    if (type !== 'item.upsert' || payload.kind === 'reasoning-summary') return;
    items.set(itemId, { type, payload: clean.value(payload), itemId, turnId: null, occurredAtMs: occurredAtMs ?? items.get(itemId)?.occurredAtMs ?? null });
  }, clean, null, false);
  for (const [index, message] of messages.entries()) {
    normalize({ ...message, isReplay: true });
    // A long conversation leaves the app's main process room for other work.
    if (index % 100 === 99) await new Promise(resolve => setImmediate(resolve));
  }
  normalize.settleReplay();
  return [...items.values()];
}

// The conversation before what a stream still holds of it, a page at a time. `read` gives { items, skipped }: the saved items, and the
// bytes of the transcript that could not be read before them, which the first page then says. What was read serves the next pages and is let go PAGES_KEPT_MS after one.
// A cursor names items, never places: the transcript grows while it is paged.
const PAGES_KEPT_MS = 120000, PAGE_BYTES = 4 * 1024 * 1024, HELD_IDS = 100;
const VISIBLE = new Set(['user-message', 'agent-message', 'plan']);
const messageOf = itemId => itemId.replace(/:\d+$/, '');
function createOlderPages(read, timers = globalThis) {
  let kept = null, timer = null;
  function clear() { if (timer) timers.clearTimeout(timer); timer = kept = null; }
  function saved(again) {
    if (again) kept = null;
    const reading = kept ??= read();
    reading.catch(() => { if (kept === reading) clear(); });
    if (timer) timers.clearTimeout(timer);
    timer = timers.setTimeout(clear, PAGES_KEPT_MS);
    timer?.unref?.();
    return reading;
  }
  // Where the first held item the transcript knows stands. One it does not know was never said to Claude, or is not written yet.
  function startOfHeld(items, ids) {
    const places = new Map();
    items.forEach(({ itemId }, index) => { for (const name of [messageOf(itemId), itemId]) if (!places.has(name)) places.set(name, index); });
    for (const id of ids) {
      const place = places.get(id) ?? places.get(messageOf(id));
      if (place !== undefined) return place;
    }
    return items.length;
  }
  return {
    clear,
    cursor: held => `held:${JSON.stringify(held.map(item => item.itemId).filter(id => !id.startsWith('shell:')).slice(0, HELD_IDS))}`,
    async page({ cursor, limit = 20 }) {
      const first = cursor.startsWith('held:'), { items, skipped } = await saved(first);
      const end = first ? startOfHeld(items, JSON.parse(cursor.slice(5))) : items.findIndex(({ itemId }) => `before:${itemId}` === cursor);
      let start = Math.max(0, end), visible = 0, bytes = 0;
      while (start > 0 && visible < limit && end - start < limit * 4) {
        const item = items[start - 1];
        bytes += Buffer.byteLength(JSON.stringify(item));
        if (start < end && bytes > PAGE_BYTES) break;
        if (VISIBLE.has(item.payload.kind)) visible++;
        start--;
      }
      const events = items.slice(start, Math.max(0, end));
      if (start > 0) return { events, nextCursor: `before:${items[start].itemId}` };
      if (skipped) events.unshift({ type: 'item.upsert', itemId: 'earlier-left-out', turnId: null, occurredAtMs: null,
        payload: { kind: 'agent-message', status: 'completed', content: { text: EARLIER_LEFT_OUT } } });
      return { events, nextCursor: null };
    },
  };
}

// One page of a folder's saved conversations, and how many files and how much of each are looked at for it. A first prompt with
// pictures is one long line, and its folder is written after them.
const PAGE_ROWS = 30, PAGE_FILES = 100, HEAD_BYTES = 4 * 1024 * 1024, TITLE_BYTES = 256 * 1024, TAIL_BYTES = 64 * 1024;
const SAVED = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.jsonl$/i;
const failed = code => Object.assign(new Error(code), { code });
const newestFirst = (a, b) => b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// Secrets go before the text is cut, so that no half of one stays.
function historyTitle(text) {
  if (typeof text !== 'string') return null;
  const clean = scrubText(text.slice(0, 2000), { secretsOnly: true }).text.replace(/\s+/g, ' ').trim();
  return Array.from(clean).slice(0, 200).join('') || null;
}

// The entries at the start of a transcript, up to `bytes` of it; a line cut there does not parse and is left out.
async function* headEntries(file, bytes) {
  const chunk = Buffer.alloc(64 * 1024);
  let rest = Buffer.alloc(0), at = 0, bytesRead;
  do {
    ({ bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, bytes - at), at));
    at += bytesRead;
    const text = Buffer.concat([rest, chunk.subarray(0, bytesRead)]), end = bytesRead ? text.lastIndexOf(10) + 1 : text.length;
    rest = text.subarray(end);
    for (const line of text.subarray(0, end).toString('utf8').split('\n')) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      yield entry;
    }
  } while (bytesRead);
}

async function recordedFolder(file) {
  for await (const entry of headEntries(file, HEAD_BYTES)) if (typeof entry?.cwd === 'string' && entry.cwd) return entry.cwd;
  return null;
}

// When the last message was said, from the end of the transcript: a title or another record can be written long after it. A message is
// never later than the file, whose own time stands where the end holds no whole message.
async function lastMessageAt(file, written) {
  const { size } = await file.stat(), start = Math.max(0, size - TAIL_BYTES), { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start);
  for (const line of buffer.toString('utf8', 0, bytesRead).split('\n').reverse()) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!['user', 'assistant'].includes(entry?.type) || entry.isSidechain || entry.isMeta || entry.isCompactSummary) continue;
    const at = Date.parse(entry.timestamp);
    if (at >= 0) return Math.min(at, written);
  }
  return written;
}

// A page of the project folder's own conversations on this computer, the last written first, each with the time of its last message. Different folders can share one transcript
// folder, so each conversation counts only when the folder it recorded first is this one; what records none is left out. The SDK
// reads the title. It does not look where the CLI saved under another spelling of the folder, so there it is given the entries.
async function listSavedSessions(sdk, spec, { signal, cursor = null } = {}) {
  const [, after, afterId] = /^(\d{1,16}):([\w-]{36})$/.exec(cursor ?? '') ?? [];
  if (cursor !== null && !afterId) throw failed('invalid_cursor');
  const checkOpen = () => { if (signal?.aborted) throw failed('session_closed'); };
  const projects = path.join(configHome(spec), 'projects'), found = new Map();
  const canonical = await fs.promises.realpath(spec.cwd).catch(() => spec.cwd);
  for (const folder of new Set([spec.cwd, canonical].map(encodeClaudeCwd))) {
    const names = await fs.promises.readdir(path.join(projects, folder)).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    checkOpen();
    await Promise.all(names.map(async name => {
      const id = SAVED.exec(name)?.[1], filename = path.join(projects, folder, name);
      const at = id && Math.floor((await fs.promises.stat(filename).catch(() => null))?.mtimeMs);
      if (at >= 0 && !(found.get(id)?.at >= at)) found.set(id, { id, at, filename });
    }));
  }
  checkOpen();
  const last = afterId && { at: Number(after), id: afterId };
  const files = [...found.values()].sort(newestFirst).filter(item => !last || newestFirst(last, item) < 0);
  const sessions = [];
  let seen = 0;
  while (seen < files.length && seen < PAGE_FILES && sessions.length < PAGE_ROWS) {
    const { id, at, filename } = files[seen++];
    const file = await fs.promises.open(filename, 'r').catch(() => null);
    if (!file) continue;
    try {
      if (!await containedFile(projects, filename, { file, exact: true }) || !sameDirectory(await recordedFolder(file), spec.cwd)) continue;
      const head = async () => { const entries = []; for await (const entry of headEntries(file, TITLE_BYTES)) entries.push(entry); return entries; };
      const info = await sdk.getSessionInfo(id, { dir: spec.cwd }) ?? await sdk.getSessionInfo(id, { dir: spec.cwd, sessionStore: transcriptStore(id, head) });
      if (!info?.archived) sessions.push({ id, title: historyTitle(info?.summary), at: await lastMessageAt(file, at) });
    } finally { await file.close(); }
    checkOpen();
  }
  return { sessions: sessions.sort(newestFirst), nextCursor: seen < files.length ? `${files[seen - 1].at}:${files[seen - 1].id}` : null };
}
module.exports = { sessionHistory, savedItems, createOlderPages, replayStart, listSavedSessions, historyTitle };
