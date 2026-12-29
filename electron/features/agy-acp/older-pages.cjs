// The part of a conversation that the window's stream no longer holds, read a page at a time from the log agy keeps of it. agy's log names no
// item, so an owner's session notes where each item it was told of stands (createPlaces), and the log is laid beside that. Loaded for that
// alone, with the reader of a replayed history: a role has nobody who scrolls, and its bundle on an SSH server has no room.
const { createHash } = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { parseTimestamp, normalizeMatchText, entryHeadText, buildToolEntry } = require('./events.cjs');
const { toolIntent } = require('./requests.cjs');

// What stands in place of what could not be read. The feed says the first, a server's, in the reader's language (ConversationFeed.tsx).
const EARLIER_LEFT_OUT = '（更早的消息没有读取；完整内容仍保存在服务器的对话记录里）';
const LOST = '（这里有内容的保存记录缺失或已损坏，无法显示）';
const PAGES_KEPT_MS = 120000, PAGE_BYTES = 4 * 1024 * 1024, TEXT_LIMIT = 262144, MAX_PLACES = 20000, MAX_ALIGNED = 2000, KEY_CHARS = 60;
const NOT_SAVED = new Set(['reasoning-summary', 'item.dropped']);
const keyOf = text => normalizeMatchText(text).replace(/\s+/g, '');
const sameKey = (a, b) => a.slice(0, KEY_CHARS) === b.slice(0, KEY_CHARS);

// Where each item stands: the user message it follows (`round`) and its place after that. `cut`: the replay dropped items before showing them.
function createPlaces() {
  const places = new Map(), rounds = [{ id: null, key: null, size: 0, round: 0 }];
  let last = null;
  // The words of an item are known once the next one begins.
  function settle() {
    if (!last) return;
    const { place, item } = last, { content } = item;
    place.key = place.text ? keyOf(entryHeadText(item)) : content?.tool ?? '';
    place.pictured ||= content?.images?.length > 0 || content?.imagesOmitted === true;
  }
  return {
    cut: false,
    has: id => places.has(id),
    heard(id, item) {
      if (NOT_SAVED.has(item.kind)) return;
      let place = places.get(id);
      if (!place || last?.place !== place) settle();
      if (!place) {
        const user = item.kind === 'user-message';
        place = { id, key: '', text: user || item.kind === 'agent-message', ...(user && { size: 0 }) };
        if (user) rounds.push(place);
        else rounds.at(-1).size++;
        place.round = rounds.length - 1;
        places.set(id, place);
        if (places.size > MAX_PLACES) places.delete(places.keys().next().value);
      }
      last = { place, item };
    },
    read() { settle(); return { places, rounds }; },
  };
}

// agy's log quotes a call's text arguments as JSON.
const unquoted = value => {
  if (typeof value !== 'string' || !/^"[\s\S]*"$/.test(value)) return value;
  try { return JSON.parse(value); } catch { return value; }
};
// What the owner wrote, without agy's marks around it and what it adds after them.
function ownWords(content) {
  const text = typeof content === 'string' ? content : '', open = /^\s*<USER_REQUEST>[^\S\n]*\n?/i.exec(text), end = text.lastIndexOf('</USER_REQUEST>');
  return open && end >= open[0].length ? text.slice(open[0].length, end).replace(/\r?\n$/, '') : text;
}

// The items of a log, oldest first, as a replay divides them: replies without a step between them are one. `saved` names an item by its row, so
// it stays the same while the log grows. A row that cannot be read leaves an item that says so; one agy is still writing, the last, does not.
async function readSaved(source, skipFirst) {
  const lines = createInterface({ input: source, crlfDelay: Infinity }), items = [], seen = new Map();
  let skip = skipFirst, broken = null, calls = [], planner = NaN;
  function nameOf(line) {
    const hash = createHash('sha1').update(line).digest('hex').slice(0, 20), times = seen.get(hash) ?? 0;
    seen.set(hash, times + 1);
    return `saved:${hash}.${times}`;
  }
  function plan(row, name, at) {
    if (typeof row.content === 'string' && row.content.trim()) {
      const last = items.at(-1);
      if (last?.kind === 'agent-message') last.text = (last.text + row.content).slice(0, TEXT_LIMIT);
      else items.push({ kind: 'agent-message', saved: name, at, text: row.content.slice(0, TEXT_LIMIT) });
    }
    planner = row.step_index;
    calls = (Array.isArray(row.tool_calls) ? row.tool_calls : []).map((call, index) => {
      const given = call?.args instanceof Object ? Object.fromEntries(Object.entries(call.args).map(([key, value]) => [key, unquoted(value)])) : {};
      return { kind: 'tool', saved: `${name}:${index}`, at, name: typeof call?.name === 'string' ? call.name : '', given };
    });
    items.push(...calls);
  }
  // A result names no call: its number does, or its turn among the results.
  function result(row) {
    const call = Number.isInteger(row.step_index) && Number.isInteger(planner) ? calls[row.step_index - planner - 1] : calls.find(({ status }) => !status);
    if (call) Object.assign(call, { status: row.status === 'ERROR' ? 'failed' : 'completed', output: typeof row.content === 'string' ? row.content.slice(0, TEXT_LIMIT) : null });
  }
  try {
    for await (const line of lines) {
      if (skip) { skip = false; continue; }
      if (!line.trim()) continue;
      if (broken && items.at(-1)?.kind !== 'lost') items.push({ kind: 'lost', saved: nameOf(broken), at: null });
      broken = null;
      let row;
      try { row = JSON.parse(line); } catch { /* Told below. */ }
      if (!(row instanceof Object)) { broken = line; continue; }
      const at = parseTimestamp(row.created_at ?? row.createdAt ?? row.timestamp ?? row.at);
      if (row.type === 'USER_INPUT') items.push({ kind: 'user-message', saved: nameOf(line), at, text: ownWords(row.content).slice(0, TEXT_LIMIT) });
      else if (row.type === 'PLANNER_RESPONSE') plan(row, nameOf(line), at);
      else if (row.type === 'GENERIC') result(row);
    }
  } finally { lines.close(); source.destroy(); }
  return { items, skipped: skipFirst === true };
}

// `dir`: the folder of the conversation in its profile. The full log is the one with every word; the short one stands in for it. A deleted one has nothing.
async function readSavedFile(dir) {
  let found = { items: [], skipped: false };
  if (!dir || !await fs.lstat(dir).then(stat => stat.isDirectory(), () => false)) return found;
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const file = path.join(dir, '.system_generated', 'logs', name);
    if (!await fs.lstat(file).then(stat => stat.isFile(), () => false)) continue;
    const read = await readSaved(fsSync.createReadStream(file, { encoding: 'utf8' }), false);
    if (read.items.some(({ kind }) => kind !== 'lost')) return read;
    if (read.items.length) found = read;
  }
  return found;
}

// Pairs two lists that tell the same story in the same order: from the front, then the back, then the best way through what is left between.
// `sure`: the score from which a pair needs no comparison with others.
function align(left, right, score, sure) {
  const pairs = [];
  let start = 0, l = left.length, r = right.length;
  while (start < l && start < r && score(left[start], right[start]) >= sure) pairs.push([left[start], right[start++]]);
  while (l > start && r > start && score(left[l - 1], right[r - 1]) >= sure) pairs.push([left[--l], right[--r]]);
  const rows = Math.min(l - start, MAX_ALIGNED), width = Math.min(r - start, MAX_ALIGNED) + 1, best = new Uint16Array((rows + 1) * width);
  const scoreAt = (i, j) => score(left[start + i], right[start + j]);
  for (let i = rows - 1; i >= 0; i--) for (let j = width - 2; j >= 0; j--) {
    const at = i * width + j, pair = scoreAt(i, j);
    best[at] = Math.max(best[at + width], best[at + 1], pair && pair + best[at + width + 1]);
  }
  for (let i = 0, j = 0; i < rows && j < width - 1;) {
    const at = i * width + j, pair = scoreAt(i, j);
    if (pair && best[at] === pair + best[at + width + 1]) pairs.push([left[start + i++], right[start + j++]]);
    else if (best[at] === best[at + width]) i++;
    else j++;
  }
  return pairs;
}

// The saved user messages, each with what follows it. A replay joins messages nothing was said between into one: `whole`, which begins at `first`.
function savedRounds(items) {
  const rounds = [{ key: null, whole: '', first: 0, items: [] }];
  items.forEach((item, index) => {
    item.index = index;
    const before = rounds.at(-1);
    if (item.kind === 'user-message') {
      const key = keyOf(item.text), joins = before.key !== null && !before.items.length;
      rounds.push({ item, key, whole: joins ? before.whole + key : key, first: joins ? before.first : index, items: [] });
    } else if (item.kind !== 'lost') {
      item.key = item.kind === 'tool' ? toolIntent({ name: item.name, rawInput: item.given }).tool : keyOf(item.text);
      before.items.push(item);
    }
  });
  return rounds;
}
function roundScore(told, saved) {
  if (told.key === null || saved.key === null) return told.key === saved.key ? 1 : 0;
  return sameKey(told.key, saved.key) || sameKey(told.key, saved.whole) ? 2 + (told.size > 0 === saved.items.length > 0) : 0;
}
const itemScore = (told, saved) => told.text !== (saved.kind === 'agent-message') ? 0
  : told.text ? (saved.key.startsWith(told.key) || told.key.startsWith(saved.key) ? 2 : 0) : !told.key || told.key === saved.key ? 1 : 0;

// Gives the saved items the names the session told them by. Rounds are paired from the newest, where the window's part begins, and the items of
// one from its start. `lacking`: the session was told of an earlier part that the log does not have.
function nameItems({ items, skipped }, { places, rounds }) {
  const saved = savedRounds(items), told = rounds.map(() => []), first = new Map();
  for (const place of places.values()) if (place.size === undefined) told[place.round].push(place);
  const named = (place, item, from = item.index) => { Object.assign(item, { id: place.id, pictured: place.pictured }); first.set(place.id, { from, index: item.index }); };
  const pairs = new Map(align(rounds.toReversed(), saved.toReversed(), roundScore, 3).map(([place, round]) => [round, place]));
  let current = null, earliest = null;
  const following = new Map();
  for (const round of saved) {
    const place = pairs.get(round);
    if (place) {
      if (round.item || round.items.length) earliest ??= round;
      following.set(place, current = []);
      if (round.item) named(place, round.item, sameKey(place.key, round.key) ? round.item.index : round.first);
    }
    current?.push(...round.items);
  }
  for (const [place, list] of following) for (const [item, row] of align(told[place.round], list, itemScore, 1)) named(item, row);
  const before = earliest ? rounds.slice(0, pairs.get(earliest).round) : rounds;
  const lacking = before.some(({ size }) => size > 0) && !(earliest && saved.slice(0, saved.indexOf(earliest)).some(round => round.items.length));
  return { items, skipped, first, lacking };
}

const note = (text, itemId) => ({ type: 'item.upsert', itemId, turnId: null, occurredAtMs: null, payload: { kind: 'agent-message', status: 'completed', content: { text } } });
// A saved item as the window draws it. agy's log holds no picture: an item that had one says so, as does a message without a word.
function eventOf(item) {
  if (item.kind === 'lost') return note(LOST, item.saved);
  const { kind, status, content } = item.kind !== 'tool' ? { kind: item.kind, status: 'completed', content: { text: item.text } }
    : buildToolEntry(null, { toolCallId: item.saved, name: item.name, rawInput: item.given, status: item.status, rawOutput: item.output }, item.at, null);
  const pictured = item.pictured || kind === 'user-message' && !item.text.trim();
  return { type: 'item.upsert', itemId: item.id ?? item.saved, turnId: null, occurredAtMs: item.at,
    payload: { kind, status: item.kind === 'tool' && !item.status ? 'unknown' : status, content: { ...content, ...(pictured && { images: [], imagesOmitted: true }) } } };
}

// `read` gives what agy saved. What was read serves the next pages and is let go PAGES_KEPT_MS after one. A cursor names an item, never a place.
function createOlderPages(read, places, timers = globalThis) {
  let kept = null, timer = null;
  function clear() { if (timer) timers.clearTimeout(timer); timer = kept = null; }
  function saved(again) {
    if (again) kept = null;
    const reading = kept ??= read().then(found => nameItems(found ?? { items: [], skipped: false }, places.read()));
    reading.catch(() => { if (kept === reading) clear(); });
    if (timer) timers.clearTimeout(timer);
    timer = timers.setTimeout(clear, PAGES_KEPT_MS);
    timer?.unref?.();
    return reading;
  }
  // Where the window's part begins. When its first item is not in the log, it begins after the last one before it that is; -1 when none is.
  function startOfHeld(first, id) {
    let after = -1;
    for (const known of places.read().places.keys()) {
      if (known === id) return first.get(id)?.from ?? after;
      if (first.has(known)) after = Math.max(after, first.get(known).index + 1);
    }
    return -1;
  }
  return {
    clear,
    // Null while the window's stream (`held`) has the whole conversation.
    cursor({ evicted, items }) {
      const oldest = (evicted || places.cut) && items.find(({ itemId }) => places.has(itemId));
      return oldest ? `held:${oldest.itemId}` : null;
    },
    async page({ cursor, limit = 20 }) {
      const fresh = cursor.startsWith('held:'), { items, skipped, first, lacking } = await saved(fresh);
      const end = fresh ? startOfHeld(first, cursor.slice(5)) : items.findIndex(item => `before:${item.saved}` === cursor);
      if (end < 0) return { events: [note(skipped ? EARLIER_LEFT_OUT : LOST, 'earlier-left-out')], nextCursor: null };
      const events = [];
      let start = end, visible = 0, bytes = 0;
      while (start > 0 && visible < limit && events.length < limit * 4) {
        const event = eventOf(items[start - 1]);
        bytes += Buffer.byteLength(JSON.stringify(event));
        if (events.length && bytes > PAGE_BYTES) break;
        if (items[start - 1].kind !== 'tool') visible++;
        events.unshift(event);
        start--;
      }
      if (start > 0) return { events, nextCursor: `before:${items[start].saved}` };
      if (skipped || lacking) events.unshift(note(skipped ? EARLIER_LEFT_OUT : LOST, 'earlier-left-out'));
      return { events, nextCursor: null };
    },
  };
}

module.exports = { createPlaces, createOlderPages, readSaved, readSavedFile };
