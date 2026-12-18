const { createEventStream } = require('../../shared/native-events.cjs');
const { commandPhrase } = require('../../command-phrase.cjs');
const { TRANSPORT } = require('./session.cjs');
const { toolIntent } = require('./requests.cjs');

const bounded = text => text.slice(-262144);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const STATUS = new Map([['pending', 'pending'], ['in_progress', 'in-progress'], ['completed', 'completed'], ['failed', 'failed']]);
const CHUNKS = { user_message_chunk: 'user-message', agent_message_chunk: 'agent-message', agent_thought_chunk: 'reasoning-summary' };
const TOOL_KINDS = new Set(['command', 'file-change', 'tool']);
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

function createEvents(spec, emit, now = Date.now) {
  const stream = createEventStream({ ...spec, transport: TRANSPORT }, emit, now);
  let contextTokens = null, contextWindow = null, total = null, round = null;
  function usage() {
    const counts = total ?? tokenCounts({});
    stream.publish('usage.updated', { ...counts, contextTokens, contextWindow, round, costUsdMicros: null, costEstimated: null });
  }
  return {
    ...stream,
    now,
    captureReply: emit.captureReply,
    beginRound() { round = null; },
    context(update) {
      contextTokens = count(update.used);
      contextWindow = count(update.size);
      usage();
    },
    tokens(value) {
      round = tokenCounts(value);
      if (!round) return null;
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

// Bound pictures until the replay has its timestamps. Never follow a history URI.
function replayPictures() {
  const sizes = new Map();
  let bytes = 0;
  return (item, { mimeType, data }) => {
    const content = item.content ??= { images: [] }, used = sizes.get(content) ?? 0;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mimeType) || typeof data !== 'string' || used + data.length > 1024 * 1024
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || content.images.length >= 8) {
      content.imagesOmitted = true;
      return;
    }
    const image = `data:${mimeType};base64,${data}`;
    content.images.push(image);
    sizes.set(content, used + image.length);
    bytes += image.length;
    while (bytes > 4 * 1024 * 1024) {
      const [oldest, size] = sizes.entries().next().value;
      sizes.delete(oldest);
      bytes -= size;
      oldest.images = [];
      oldest.imagesOmitted = true;
    }
  };
}

function turnItems(events, turnId, replay = false) {
  const items = new Map(), picture = replay && replayPictures();
  let textKey = null, textIndex = 0, dropIndex = 0;
  function put(itemId, kind, status, content, occurredAtMs = null) {
    const item = { kind, status, content, occurredAtMs };
    items.set(itemId, item);
    events.publish('item.upsert', { kind, status, content }, { itemId, replay, ...(occurredAtMs !== null && { occurredAtMs }) });
  }
  function remember(itemId, item) {
    items.set(itemId, item);
    if (items.size > 1000) items.delete(items.keys().next().value);
  }
  function chunk(kind, block, occurredAtMs) {
    const { text } = block;
    if (replay) {
      if (items.get(textKey)?.kind !== kind) {
        textKey = `${turnId}:text:${++textIndex}`;
        remember(textKey, { kind, status: 'completed', chunks: [], length: 0, occurredAtMs });
      }
      const item = items.get(textKey);
      if (item.occurredAtMs === null && occurredAtMs !== null) item.occurredAtMs = occurredAtMs;
      if (block.type === 'image') return picture(item, block);
      item.chunks.push(text);
      item.length += text.length;
      if (item.length > 524288) {
        const tail = bounded(item.chunks.join(''));
        item.chunks = [tail];
        item.length = tail.length;
      }
      return;
    }
    if (items.get(textKey)?.kind !== kind) {
      textKey = `${turnId}:text:${++textIndex}`;
      put(textKey, kind, 'in-progress', { text: '' }, occurredAtMs);
    }
    const item = items.get(textKey);
    if (kind === 'agent-message') events.captureReply?.(turnId, textKey, { text });
    item.content = { text: bounded(item.content.text + text) };
    events.publish('item.delta', { channel: kind === 'reasoning-summary' ? 'reasoning-summary' : 'text', text: bounded(text) }, { itemId: textKey, replay });
  }
  function tool(update, occurredAtMs) {
    const id = update.toolCallId;
    if (typeof id !== 'string' || !id) return;
    const itemId = replay ? `${turnId}:${id.slice(0, 120)}` : id;
    textKey = null;
    const previous = items.get(itemId), intent = toolIntent(update);
    const kind = ({ command: 'command', edit: 'file-change' })[intent.operation] || previous?.kind || 'tool';
    const output = toolOutput(update), command = typeof intent.command === 'string' ? bounded(intent.command) : null;
    const content = { ...previous?.content, ...(intent.tool && { tool: intent.tool }), ...(output !== null && { output: bounded(output) }) };
    if (kind === 'command' && command) Object.assign(content, { command, phrase: commandPhrase(command).phrase, cwd: intent.paths[0] ?? null, exitCode: null });
    if (kind === 'file-change' && intent.paths.length) content.changes = intent.paths.slice(0, 100).map(path => ({ path, kind: 'edit', diff: null }));
    const nextStatus = STATUS.get(update.status) || previous?.status || 'in-progress';
    const at = previous?.occurredAtMs ?? occurredAtMs;
    if (replay) remember(itemId, { kind, status: nextStatus, content, occurredAtMs: at });
    else { put(itemId, kind, nextStatus, content, at); if (items.size > 1000) items.delete(items.keys().next().value); }
  }
  return {
    update(value, envelope) {
      const kind = CHUNKS[value.sessionUpdate], occurredAtMs = updateTimestamp(value, envelope);
      const block = value.content, text = block?.type === 'text' && typeof block.text === 'string';
      if (kind === 'user-message' ? replay && (text || block?.type === 'image') : kind && text) chunk(kind, block, occurredAtMs);
      else if (['tool_call', 'tool_call_update'].includes(value.sessionUpdate)) tool(value, occurredAtMs);
    },
    drop(bytes) {
      textKey = null;
      remember(`${turnId}:dropped:${++dropIndex}`, { kind: 'item.dropped', bytes, occurredAtMs: null });
    },
    finish(status, timing = {}) {
      if (replay) { publishReplay(events, items, status, timing); return; }
      for (const [itemId, entry] of items) {
        if (!['in-progress', 'pending'].includes(entry.status)) continue;
        const isText = Object.values(CHUNKS).includes(entry.kind);
        put(itemId, entry.kind, status === 'completed' ? isText ? 'completed' : 'unknown' : status, entry.content, entry.occurredAtMs ?? null);
      }
    },
  };
}

module.exports = { createEvents, turnItems, toolOutput, parseTimestamp, normalizeMatchText, resolveReplayTimestamps };
