const { createEventStream } = require('../../shared/native-events.cjs');
const { commandPhrase } = require('../../command-phrase.cjs');
const { TRANSPORT } = require('./session.cjs');
const { toolIntent, toolInput, cleanText } = require('./requests.cjs');

const TEXT_LIMIT = 262144;
const REASONING_THROTTLE_MS = 1000;
const REASONING_SNIPPET = 512;
const USAGE_THROTTLE_MS = 750;
// A slice can keep an oversized provider frame alive; copy when clipping.
const copyPrefix = (text, limit) => text.length <= limit ? text : Buffer.from(text.slice(0, limit), 'utf16le').toString('utf16le');
const bounded = text => copyPrefix(text, TEXT_LIMIT);
// Secrets go before the cut, so none is left half visible.
const ARGUMENTS_LIMIT = 16384, ERROR_LIMIT = 2000, EVENT_BYTES = 1024 * 1024, EVENT_SPARE = 4096;
const cleaned = (text, limit = TEXT_LIMIT) => copyPrefix(cleanText(text), limit);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const STATUS = new Map([['pending', 'pending'], ['in_progress', 'in-progress'], ['completed', 'completed'], ['failed', 'failed']]);
const CHUNKS = { user_message_chunk: 'user-message', agent_message_chunk: 'agent-message', agent_thought_chunk: 'reasoning-summary' };
const TOOL_KINDS = new Set(['command', 'file-change', 'tool', 'web']);
const WEB_TOOLS = new Set(['search_web', 'read_url_content']);
// agy's own tools the window and the role steps know by another agent's name for the same thing.
const PLAN_TOOL = 'update_steps', SHARED_NAMES = { [PLAN_TOOL]: 'TodoWrite', ask_question: 'AskUserQuestion' };
// A skipped step is over; a failed one is not done.
const STEP_STATUS = { pending: 'pending', in_progress: 'in-progress', done: 'completed', completed: 'completed', skipped: 'completed', failed: 'pending' };
const STEPS = 100, STEP_CHARS = 200;
const TIMESTAMP_KEYS = ['occurredAtMs', 'timestamp', 'createdAt', 'created_at', 'at'];
const toolOutput = update => typeof update.rawOutput === 'string' ? update.rawOutput
  : Array.isArray(update.content) ? update.content.flatMap(block => block?.content?.type === 'text' ? [block.content.text] : []).join('\n') : null;

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) return Math.floor(value);
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return null;
}

function updateTimestamp(update, envelope) {
  for (const source of [update, update?._meta, envelope, envelope?._meta]) {
    if (!source || typeof source !== 'object') continue;
    for (const key of TIMESTAMP_KEYS) {
      const parsed = parseTimestamp(source[key]);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function normalizeMatchText(value) {
  if (typeof value !== 'string') return '';
  return value.slice(0, 512)
    .replace(/^\s*<USER_REQUEST>\s*/i, '')
    .replace(/\s*<\/USER_REQUEST>[\s\S]*$/i, '')
    .replace(/\s+/g, ' ').trim().slice(0, 120);
}

function entryHeadText(entry) {
  if (entry.chunks) {
    let head = '';
    for (const piece of entry.chunks) {
      head += piece;
      if (head.length >= 512) break;
    }
    return head;
  }
  return typeof entry.content?.text === 'string' ? entry.content.text : '';
}

const textMatches = (a, b) => !!a && !!b && (a === b || a.startsWith(b) || b.startsWith(a));
const toolMatches = (a, b) => !!a && !!b && a === b;

function matchSequence(rList, tList, rKey, tKey, match, fromTail) {
  const pairs = [];
  if (!rList.length || !tList.length) return pairs;
  if (fromTail) {
    let tPos = tList.length - 1;
    for (let k = rList.length - 1; k >= 0 && tPos >= 0; k--) {
      const key = rKey(rList[k]), minJ = tList.length >= rList.length ? k : 0;
      let found = -1;
      if (key) for (let j = tPos; j >= minJ; j--) if (match(key, tKey(tList[j]))) { found = j; break; }
      if (found < 0) found = tPos;
      pairs.push([rList[k], tList[found]]);
      tPos = found - 1;
    }
    return pairs.reverse();
  }
  let tPos = 0;
  for (let k = 0; k < rList.length && tPos < tList.length; k++) {
    const key = rKey(rList[k]), maxJ = tList.length >= rList.length ? tList.length - rList.length + k : tList.length - 1;
    let found = -1;
    if (key) for (let j = tPos; j <= maxJ; j++) if (match(key, tKey(tList[j]))) { found = j; break; }
    if (found < 0) found = tPos;
    pairs.push([rList[k], tList[found]]);
    tPos = found + 1;
  }
  return pairs;
}

function matchTranscript(entries, at, tEvents) {
  const rKeys = entries.map(([, entry]) => entry.kind === 'user-message' || entry.kind === 'agent-message'
    ? normalizeMatchText(entryHeadText(entry)) : TOOL_KINDS.has(entry.kind) ? (entry.content?.tool || '') : '');
  const rUsers = [], tUsers = [];
  entries.forEach(([, entry], index) => { if (entry.kind === 'user-message') rUsers.push(index); });
  tEvents.forEach((event, index) => { if (event.kind === 'user-message') tUsers.push(index); });
  const anchors = matchSequence(rUsers, tUsers, i => rKeys[i], i => tEvents[i].text, textMatches, true);
  for (const [rIdx, tIdx] of anchors) if (at[rIdx] === null) at[rIdx] = tEvents[tIdx].at;
  const segments = anchors.length ? [
    ...(anchors[0][0] > 0 && anchors[0][1] > 0 ? [[0, anchors[0][0], 0, anchors[0][1], true]] : []),
    ...anchors.map(([rIdx, tIdx], index) => [
      rIdx + 1, index + 1 < anchors.length ? anchors[index + 1][0] : entries.length,
      tIdx + 1, index + 1 < anchors.length ? anchors[index + 1][1] : tEvents.length, false,
    ]),
  ] : [[0, entries.length, 0, tEvents.length, true]];
  for (const [rStart, rEnd, tStart, tEnd, fromTail] of segments) {
    for (const target of ['agent-message', 'tool']) {
      const rList = [], tList = [];
      for (let i = rStart; i < rEnd; i++) {
        const kind = entries[i][1].kind;
        if (at[i] === null && (target === 'tool' ? TOOL_KINDS.has(kind) : kind === target)) rList.push(i);
      }
      for (let i = tStart; i < tEnd; i++) if (tEvents[i].kind === target) tList.push(i);
      const matcher = target === 'tool' ? toolMatches : textMatches;
      const tKey = i => target === 'tool' ? tEvents[i].tool : tEvents[i].text;
      for (const [rIdx, tIdx] of matchSequence(rList, tList, i => rKeys[i], tKey, matcher, fromTail)) at[rIdx] = tEvents[tIdx].at;
    }
  }
}

function spreadRange(at, startIdx, endIdx, startAt, endAt, inclusiveEnd = true) {
  const count = endIdx - startIdx + 1, span = Math.max(0, endAt - startAt);
  const denom = inclusiveEnd ? Math.max(1, count - 1) : count;
  for (let k = 0; k < count; k++) at[startIdx + k] = count === 1 && inclusiveEnd ? endAt : startAt + Math.floor((span * k) / denom);
}

function fillGaps(at, transcript, sessionEndMs, nowMs) {
  const known = [];
  let highest = 0;
  for (let i = 0; i < at.length; i++) {
    if (at[i] === null) continue;
    if (at[i] < highest) at[i] = highest;
    highest = at[i];
    known.push(i);
  }
  const safeNow = count(nowMs) ?? 0;
  const beforeNow = value => {
    const parsed = parseTimestamp(value);
    return parsed === null ? null : safeNow > 0 ? Math.min(parsed, safeNow - 1) : parsed;
  };
  const clampedMtime = beforeNow(transcript?.mtimeMs);
  const clampedSessionEnd = beforeNow(sessionEndMs);
  const rawBirth = parseTimestamp(transcript?.birthtimeMs);
  const validBirth = rawBirth !== null && rawBirth > 0 ? rawBirth : null;
  if (!known.length) {
    let startAt, endAt;
    if (transcript?.firstAt != null && transcript?.lastAt != null) {
      startAt = transcript.firstAt; endAt = Math.max(startAt, transcript.lastAt);
    } else if (clampedSessionEnd !== null) {
      endAt = clampedSessionEnd; startAt = Math.max(0, endAt - (at.length - 1));
    } else if (clampedMtime !== null) {
      endAt = clampedMtime;
      startAt = validBirth !== null && validBirth < endAt ? validBirth : Math.max(0, endAt - (at.length - 1));
    } else {
      endAt = safeNow > 0 ? safeNow - 1 : 0; startAt = Math.max(0, endAt - (at.length - 1));
    }
    spreadRange(at, 0, at.length - 1, startAt, endAt, true);
    return;
  }
  if (known[0] > 0) {
    const nextAt = at[known[0]];
    const birth = validBirth !== null && validBirth <= nextAt ? validBirth : null;
    const floorAt = transcript?.firstAt != null && transcript.firstAt <= nextAt ? transcript.firstAt : birth ?? Math.max(0, nextAt - known[0]);
    spreadRange(at, 0, known[0] - 1, floorAt, nextAt, false);
  }
  for (let index = 0; index + 1 < known.length; index++) {
    const left = known[index], right = known[index + 1], gap = right - left - 1;
    if (gap <= 0) continue;
    const prevAt = at[left], nextAt = at[right];
    for (let k = 0; k < gap; k++) at[left + 1 + k] = prevAt + Math.floor(((nextAt - prevAt) * (k + 1)) / (gap + 1));
  }
  const last = known.at(-1);
  if (last < at.length - 1) {
    const prevAt = at[last], tailCount = at.length - 1 - last;
    const rawEnd = transcript?.lastAt ?? clampedMtime ?? clampedSessionEnd;
    let ceilAt = rawEnd !== null && rawEnd >= prevAt ? rawEnd : prevAt < safeNow ? Math.min(safeNow - 1, prevAt + tailCount) : prevAt;
    if (prevAt < safeNow && ceilAt >= safeNow) ceilAt = Math.max(prevAt, safeNow - 1);
    for (let k = 1; k <= tailCount; k++) at[last + k] = prevAt + Math.floor(((ceilAt - prevAt) * k) / tailCount);
  }
}

function resolveReplayTimestamps(entries, { transcript = null, sessionEndMs = null, nowMs = Date.now() } = {}) {
  if (!entries.length) return [];
  const at = entries.map(([, entry]) => entry.occurredAtMs ?? null);
  if (at.every(value => value !== null)) return at;
  if (transcript?.events?.length) matchTranscript(entries, at, transcript.events);
  fillGaps(at, transcript, sessionEndMs, nowMs);
  return at;
}

function tokenCounts(usage) {
  if (!usage) return null;
  return { input: count(usage.inputTokens), cachedInput: count(usage.cachedReadTokens), cacheWrite: count(usage.cachedWriteTokens),
    output: count(usage.outputTokens), reasoning: count(usage.thoughtTokens) };
}

function createEvents(spec, emit, now = Date.now, timers = globalThis) {
  const stream = createEventStream({ ...spec, transport: TRANSPORT }, emit, now);
  let contextTokens = null, contextWindow = null, total = null, round = null;
  let lastUsageAt = -Infinity, usageTimer = null, usageDirty = false, publishedContext = null;
  const clearUsageTimer = () => { if (usageTimer) { timers.clearTimeout(usageTimer); usageTimer = null; } usageDirty = false; };
  function usage(at = now()) {
    clearUsageTimer();
    lastUsageAt = at;
    publishedContext = `${contextTokens}:${contextWindow}`;
    const counts = total ?? tokenCounts({});
    stream.publish('usage.updated', { ...counts, contextTokens, contextWindow, round, costUsdMicros: null, costEstimated: null });
  }
  return {
    ...stream,
    now,
    captureReply: emit.captureReply,
    // The pictures that tools give back in this process may add to the stream's 4 MB, so that they do not push its messages out.
    picture: pictureBudget(1024 * 1024),
    dispose: clearUsageTimer,
    contextUse: () => ({ tokens: contextTokens, window: contextWindow }),
    beginRound() { round = null; lastUsageAt = -Infinity; clearUsageTimer(); },
    context(update, { immediate = false } = {}) {
      const nextTokens = count(update.used), nextWindow = count(update.size);
      const changed = nextTokens !== contextTokens || nextWindow !== contextWindow || publishedContext !== `${nextTokens}:${nextWindow}`;
      contextTokens = nextTokens;
      contextWindow = nextWindow;
      if (!changed) return;
      const at = now(), elapsed = Math.max(0, at - lastUsageAt);
      if (immediate || elapsed >= USAGE_THROTTLE_MS) return usage(at);
      usageDirty = true;
      if (!usageTimer) {
        usageTimer = timers.setTimeout(() => { usageTimer = null; if (usageDirty) usage(now()); }, USAGE_THROTTLE_MS - elapsed);
        usageTimer?.unref?.();
      }
    },
    tokens(value) {
      round = tokenCounts(value);
      if (!round) {
        if (usageDirty) usage();
        return null;
      }
      total = Object.fromEntries(Object.entries(round).map(([name, value]) => [name,
        value === null ? total?.[name] ?? null : (total?.[name] ?? 0) + value]));
      usage();
      return round;
    },
  };
}

function publishReplay(events, items, status, timing) {
  const list = [...items.entries()];
  const times = resolveReplayTimestamps(list, { ...timing, nowMs: timing.nowMs ?? events.now?.() ?? Date.now() });
  list.forEach(([itemId, entry], index) => {
    const occurredAtMs = times[index];
    if (entry.kind === 'item.dropped') {
      events.publish('item.dropped', { reason: 'too_large', bytes: entry.bytes }, { replay: true, occurredAtMs });
      return;
    }
    const isText = Object.values(CHUNKS).includes(entry.kind);
    const content = entry.chunks ? { ...entry.content, text: bounded(entry.chunks.join('')) } : entry.content;
    const settled = ['in-progress', 'pending'].includes(entry.status)
      ? (status === 'completed' ? (isText ? 'completed' : 'unknown') : status) : entry.status;
    events.publish('item.upsert', { kind: entry.kind, status: settled, content }, { itemId, replay: true, occurredAtMs });
  });
}

// Bound pictures until the replay has its timestamps, which drops the oldest; live ones stop at the total. Never follow a URI.
// `spare`: the bytes of the item's event that its other content takes.
function pictureBudget(total, replay = false) {
  const sizes = replay ? new Map() : new WeakMap();
  let bytes = 0;
  return (item, { mimeType, data }, spare = 0) => {
    const content = item.content ??= { images: [] }, used = sizes.get(content) ?? 0;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mimeType) || typeof data !== 'string' || spare + used + data.length > EVENT_BYTES
      || !replay && bytes + data.length > total || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || content.images.length >= 8) {
      content.imagesOmitted = true;
      return;
    }
    const image = `data:${mimeType};base64,${data}`;
    content.images.push(image);
    sizes.set(content, used + image.length);
    bytes += image.length;
    while (replay && bytes > total) {
      const [oldest, size] = sizes.entries().next().value;
      sizes.delete(oldest);
      bytes -= size;
      oldest.images = [];
      oldest.imagesOmitted = true;
    }
  };
}

// The whole to-do list a call of the plan tool gives, or null.
function planSteps(steps) {
  if (!Array.isArray(steps)) return null;
  return steps.filter(step => typeof step?.title === 'string' && step.title.trim()).slice(0, STEPS)
    .map(step => ({ step: cleaned(step.title.trim(), STEP_CHARS), status: STEP_STATUS[step.status] ?? 'pending' }));
}

// What a step that is neither a command nor a file change was asked, under the names the other agents' steps use.
function toolDetails(kind, tool, input, path) {
  const text = cleanText(JSON.stringify(input));
  let given = copyPrefix(text, ARGUMENTS_LIMIT);
  if (text.length <= ARGUMENTS_LIMIT) try { given = JSON.parse(text); } catch { /* Cleaning cut into the JSON: its text stays. */ }
  const query = kind === 'web' && [given.query, given.url].find(value => typeof value === 'string' && value);
  return { name: SHARED_NAMES[tool] ?? tool, arguments: given, ...(query && { query }), ...(path && { path }) };
}

function buildToolEntry(previous, update, occurredAtMs, picture) {
  const intent = toolIntent(update), tool = intent.tool ?? previous?.content.tool;
  const kind = ({ command: 'command', edit: 'file-change' })[intent.operation] || (WEB_TOOLS.has(tool) ? 'web' : previous?.kind || 'tool');
  const given = toolOutput(update), output = given === null ? null : cleaned(given), command = typeof intent.command === 'string' ? bounded(intent.command) : null;
  const content = { ...previous?.content, ...(intent.tool && { tool: intent.tool }), ...(output !== null && { output }) };
  const input = ['tool', 'web'].includes(kind) && tool && toolInput(update);
  if (input) Object.assign(content, toolDetails(kind, tool, input, intent.paths[0]));
  if (update.status === 'failed' && content.output) content.error = copyPrefix(content.output, ERROR_LIMIT);
  if (kind === 'command' && command) Object.assign(content, { command, phrase: commandPhrase(command).phrase, cwd: intent.paths[0] ?? null, exitCode: null });
  if (kind === 'file-change' && intent.paths.length) content.changes = intent.paths.slice(0, 100).map(path => ({ path, kind: 'edit', diff: null }));
  const pictures = Array.isArray(update.content) ? update.content.flatMap(block => block?.content?.type === 'image' ? [block.content] : []) : [];
  if (pictures.length) {
    content.images = [];
    const spare = EVENT_SPARE + Buffer.byteLength(JSON.stringify(content));
    for (const image of pictures) picture({ content }, image, spare);
  }
  return { kind, status: STATUS.get(update.status) || previous?.status || 'in-progress', content, occurredAtMs: previous?.occurredAtMs ?? occurredAtMs,
    plan: tool === PLAN_TOOL && planSteps(input?.steps) || previous?.plan };
}

function clearPending(state) {
  state.pendingText = '';
  state.pendingKind = null;
  state.pendingAt = null;
}

// Shared leading-whitespace gate for live and replay so whitespace-only fragments before a tool or end are discarded identically.
function takeTextChunk(state, kind, text, occurredAtMs) {
  if (state.pendingKind && state.pendingKind !== kind) clearPending(state);
  state.pendingKind = kind;
  if (state.pendingAt === null && occurredAtMs !== null) state.pendingAt = occurredAtMs;
  if (!text.trim()) {
    if (state.pendingText.length < TEXT_LIMIT) state.pendingText = copyPrefix(state.pendingText + text, TEXT_LIMIT);
    return null;
  }
  const full = state.pendingText + text, at = state.pendingAt ?? occurredAtMs;
  clearPending(state);
  return { full, at };
}

function appendReplayChunk(state, kind, block, occurredAtMs) {
  const { text } = block;
  if (block.type !== 'image' && !text) return;
  // Thoughts keep their own replay entry without splitting the surrounding agent-message, matching live continuity.
  if (kind === 'reasoning-summary') {
    let thought = state.thoughtKey ? state.items.get(state.thoughtKey) : null;
    if (!thought && !text.trim()) return;
    if (!thought) {
      state.thoughtKey = `${state.turnId}:text:${++state.textIndex}`;
      thought = { kind, status: 'completed', chunks: [], length: 0, occurredAtMs };
      state.remember(state.thoughtKey, thought);
    }
    if (thought.occurredAtMs === null && occurredAtMs !== null) thought.occurredAtMs = occurredAtMs;
    if (thought.length >= TEXT_LIMIT) return;
    const piece = copyPrefix(text, TEXT_LIMIT - thought.length);
    thought.chunks.push(piece);
    thought.length += piece.length;
    return;
  }
  let item = state.textKey ? state.items.get(state.textKey) : null;
  if (item && item.kind !== kind) { state.textKey = null; state.thoughtKey = null; item = null; }
  if (!item) {
    if (block.type === 'image') {
      const lead = state.pendingKind === kind ? state.pendingText : '';
      const at = (state.pendingKind === kind ? state.pendingAt : null) ?? occurredAtMs;
      clearPending(state);
      state.thoughtKey = null;
      state.textKey = `${state.turnId}:text:${++state.textIndex}`;
      item = { kind, status: 'completed', chunks: lead ? [lead] : [], length: lead.length, occurredAtMs: at };
      state.remember(state.textKey, item);
      state.picture(item, block);
      return;
    }
    const started = takeTextChunk(state, kind, text, occurredAtMs);
    if (!started) return;
    state.thoughtKey = null;
    state.textKey = `${state.turnId}:text:${++state.textIndex}`;
    const piece = bounded(started.full);
    item = { kind, status: 'completed', chunks: [piece], length: piece.length, occurredAtMs: started.at };
    state.remember(state.textKey, item);
    return;
  }
  if (item.occurredAtMs === null && occurredAtMs !== null) item.occurredAtMs = occurredAtMs;
  if (block.type === 'image') return state.picture(item, block);
  if (item.length >= TEXT_LIMIT) return;
  const piece = copyPrefix(text, TEXT_LIMIT - item.length);
  item.chunks.push(piece);
  item.length += piece.length;
}

function appendLiveChunk(state, kind, text, occurredAtMs) {
  if (!text) return;
  if (kind === 'reasoning-summary') {
    if (!text.trim()) return;
    const at = state.events.now?.() ?? Date.now();
    if (at - state.lastThoughtAt < REASONING_THROTTLE_MS) return;
    state.lastThoughtAt = at;
    state.thoughtKey ||= `${state.turnId}:thought`;
    state.events.publish('item.delta', { channel: 'reasoning-summary', text: copyPrefix(text, REASONING_SNIPPET) },
      { itemId: state.thoughtKey, replay: false, ...(occurredAtMs !== null && { occurredAtMs }) });
    return;
  }
  let item = state.textKey ? state.items.get(state.textKey) : null;
  if (item && item.kind !== kind) { state.settleText('completed'); item = null; }
  if (!item) {
    const started = takeTextChunk(state, kind, text, occurredAtMs);
    if (!started) return;
    state.textKey = `${state.turnId}:text:${++state.textIndex}`;
    if (kind === 'agent-message') state.events.captureReply?.(state.turnId, state.textKey, { text: started.full });
    const shown = bounded(started.full);
    state.remember(state.textKey, { kind, status: 'in-progress', content: { text: shown }, occurredAtMs: started.at });
    state.events.publish('item.delta', { channel: 'text', text: shown },
      { itemId: state.textKey, replay: false, ...(started.at !== null && { occurredAtMs: started.at }) });
    return;
  }
  if (kind === 'agent-message') state.events.captureReply?.(state.turnId, state.textKey, { text });
  const current = item.content.text;
  if (current.length >= TEXT_LIMIT) return;
  const piece = copyPrefix(text, TEXT_LIMIT - current.length);
  item.content = { text: current + piece };
  state.events.publish('item.delta', { channel: 'text', text: piece }, { itemId: state.textKey, replay: false });
}

const CUT_OFF = { status: 'interrupted', terminalReason: 'cancelled', error: null, message: '本轮已中断。', durationMs: null, tokens: null };
// Whether a saved conversation was cut off in its last turn: after its last words a step still runs, or the last one failed. A last step that
// completed proves nothing, as a turn can end on it without closing words. A thought is no words.
function endsCutOff(list) {
  const steps = list.slice(list.findLastIndex(({ kind }) => kind === 'user-message' || kind === 'agent-message') + 1).filter(({ kind }) => kind !== 'reasoning-summary');
  return steps.at(-1)?.status === 'failed' || steps.some(({ status }) => ['in-progress', 'pending'].includes(status));
}
function turnItems(events, turnId, replay = false) {
  const items = new Map();
  let plan = null;
  const remember = (itemId, item) => {
    // Where the item stands in an owner's conversation, for its older pages (older-pages.cjs).
    events.places?.heard(itemId, item);
    items.set(itemId, item);
    if (items.size <= 1000) return;
    const [oldest, { kind }] = items.entries().next().value;
    items.delete(oldest);
    if (replay && events.places && kind !== 'reasoning-summary') events.places.cut = true;
  };
  const put = (itemId, kind, status, content, occurredAtMs = null) => {
    remember(itemId, { kind, status, content, occurredAtMs });
    events.publish('item.upsert', { kind, status, content }, { itemId, replay, ...(occurredAtMs !== null && { occurredAtMs }) });
  };
  const state = {
    events, turnId, items, remember, picture: replay ? pictureBudget(4 * 1024 * 1024, true) : events.picture,
    textKey: null, textIndex: 0, dropIndex: 0, pendingText: '', pendingKind: null, pendingAt: null, thoughtKey: null, lastThoughtAt: -Infinity,
    resetReplay() { clearPending(state); state.textKey = null; state.thoughtKey = null; },
    settleText(status = 'completed') {
      clearPending(state);
      if (!state.textKey) return;
      const id = state.textKey, item = items.get(id);
      state.textKey = null;
      if (!item || !['in-progress', 'pending'].includes(item.status)) return;
      items.delete(id);
      events.publish('item.upsert', { kind: item.kind, status, content: item.content },
        { itemId: id, replay, ...(item.occurredAtMs !== null && { occurredAtMs: item.occurredAtMs }) });
    },
  };
  function tool(update, occurredAtMs) {
    const id = update.toolCallId;
    if (typeof id !== 'string' || !id) return;
    const itemId = replay ? `${turnId}:${id.slice(0, 120)}` : id;
    if (replay) state.resetReplay(); else state.settleText('completed');
    const entry = buildToolEntry(items.get(itemId), update, occurredAtMs, state.picture);
    if (entry.status === 'completed' && entry.plan) plan = entry.plan;
    if (replay) { remember(itemId, entry); return; }
    put(itemId, entry.kind, entry.status, entry.content, entry.occurredAtMs);
    items.get(itemId).plan = entry.plan;
    if (entry.status === 'completed' && entry.plan) events.publish('plan.updated', { explanation: null, steps: entry.plan });
  }
  return {
    update(value, envelope) {
      const kind = CHUNKS[value.sessionUpdate], occurredAtMs = updateTimestamp(value, envelope);
      const block = value.content, text = block?.type === 'text' && typeof block.text === 'string';
      if (kind === 'user-message' ? replay && (text || block?.type === 'image') : kind && text) {
        if (replay) appendReplayChunk(state, kind, block, occurredAtMs);
        else appendLiveChunk(state, kind, block.text, occurredAtMs);
      } else if (['tool_call', 'tool_call_update'].includes(value.sessionUpdate)) tool(value, occurredAtMs);
    },
    drop(bytes) {
      if (replay) state.resetReplay(); else state.settleText('completed');
      remember(`${turnId}:dropped:${++state.dropIndex}`, { kind: 'item.dropped', bytes, occurredAtMs: null });
    },
    finish(status, timing = {}) {
      if (replay) {
        state.resetReplay();
        publishReplay(events, items, status, timing);
        if (endsCutOff([...items.values()])) events.publish('turn.completed', CUT_OFF, { replay: true });
        if (plan?.some(step => step.status !== 'completed')) events.publish('plan.updated', { explanation: null, steps: plan }, { replay: true });
        return;
      }
      clearPending(state); state.textKey = null;
      for (const [itemId, entry] of items) {
        if (!['in-progress', 'pending'].includes(entry.status)) continue;
        const isText = Object.values(CHUNKS).includes(entry.kind);
        put(itemId, entry.kind, status === 'completed' ? isText ? 'completed' : 'unknown' : status, entry.content, entry.occurredAtMs ?? null);
      }
    },
  };
}

module.exports = { createEvents, turnItems, toolOutput, parseTimestamp, normalizeMatchText, resolveReplayTimestamps, entryHeadText, buildToolEntry };
