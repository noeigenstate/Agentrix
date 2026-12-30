const { randomUUID } = require('node:crypto');
const { OPEN_DEADLINE } = require('./codex-rpc.cjs');
const { itemPayload, settleReplayed, turnCompletion } = require('./events.cjs');

// A resumed conversation reads back this many of its newest generated pictures at once; older ones wait for the reader.
const RECENT_PICTURES = 6;
const HISTORY_MAX_BYTES = 4 * 1024 * 1024;
const HISTORY_MAX_ITEMS = 1000;
const MAX_HISTORY_OFFSETS = 256;
const MAX_DELIVERED_IDS = 8192;
const MAX_DELIVERED_DROPS = 1024;
const MAX_HISTORY_TURNS = 8192;
const MAX_PAGE_REQUESTS = 32;
// A cursor for the turns before what the shared stream still holds: HELD finds where those begin, PAST goes on from there, where the
// turns this process ran are older history like any other. PAST alone is the newest page.
// LOOKUP marks a look for a message, which starts there and is not the reader's.
const HELD = 'held:', PAST = 'past:', LOOKUP = 'lookup:', HELD_TURNS = 20, HELD_ITEMS = 50;

const isVisiblePayload = payload => {
  if (!payload) return false;
  if (payload.kind === 'user-message') return payload.content?.internal !== true;
  return payload.kind === 'agent-message' || payload.kind === 'plan';
};
const validIds = list => list.map(row => row?.id).filter(id => typeof id === 'string' && id);
const dropMarker = key => `\0drop:${key}`;

function rememberBounded(set, key, max) {
  if (typeof key !== 'string' || !key) return;
  if (set.has(key)) set.delete(key);
  set.add(key);
  if (set.size > max) set.delete(set.values().next().value);
}

function turnDropKey(page, cursor, bytes) {
  const ids = validIds(page?.data || []);
  return ids.length ? `turn:${ids.join(',')}` : `pos:${cursor ?? ''}:${bytes}`;
}

function itemDropKey(turn, item, index, size) {
  if (typeof item?.id === 'string' && item.id) return `item:${item.id}`;
  if (typeof turn?.id === 'string' && turn.id) return `titem:${turn.id}:${index}:${size}`;
  return `anon:${index}:${size}`;
}

const TERMINAL_TURN_STATUS = new Set(['completed', 'failed', 'interrupted']);
const usedLiveList = usedLive => usedLive?.size ? [...usedLive].sort((a, b) => a - b) : [];

function isLiveTurn(turn, { isHead = false, inLivePrefix = false, usedLive = null, notLoaded = false } = {}, live, historyTurnIds) {
  if (!turn || !live) return false;
  const items = turn.items || [];
  const records = typeof turn.id === 'string' && turn.id ? live.turnsById?.(turn.id) : null;
  if (!notLoaded) {
    for (const item of items) {
      if (typeof item?.id === 'string' && item.id && live.itemIds?.has(item.id)) {
        if (usedLive && records) for (const rec of records) if (rec.itemIds.has(item.id)) usedLive.add(rec.key);
        return true;
      }
      if (item?.type === 'userMessage' && typeof item.clientId === 'string' && item.clientId && live.clientIds?.has(item.clientId)) {
        if (usedLive && records) for (const rec of records) if (rec.clientIds.has(item.clientId)) usedLive.add(rec.key);
        return true;
      }
    }
  }
  if (!notLoaded && inLivePrefix && records?.length) {
    const nonTerminal = typeof turn.status === 'string' && !!turn.status && !TERMINAL_TURN_STATUS.has(turn.status);
    const userFps = nonTerminal && live.echoFingerprint
      ? items.filter(item => item?.type === 'userMessage').map(item => live.echoFingerprint(item.content || []))
      : [];
    for (const rec of records) {
      if (usedLive?.has(rec.key)) continue;
      if (rec.empty && items.length === 0) { usedLive?.add(rec.key); return true; }
      if (rec.active && rec.itemIds.size === 0 && nonTerminal && userFps.some(fp => rec.fingerprints.has(fp))) {
        usedLive?.add(rec.key);
        return true;
      }
    }
  }
  if (notLoaded || !isHead || !inLivePrefix || !live.isStarting?.()) return false;
  if (typeof turn.id === 'string' && turn.id && historyTurnIds.has(turn.id)) return false;
  if (typeof turn.status === 'string' && turn.status && !TERMINAL_TURN_STATUS.has(turn.status)) return true;
  const fp = live.startingFingerprint?.();
  if (fp && live.echoFingerprint) {
    for (const item of items) {
      if (item?.type === 'userMessage' && live.echoFingerprint(item.content || []) === fp) return true;
    }
  }
  return false;
}

function leadingUnnamedCount(items, start) {
  let count = 0;
  for (let i = start; i < items.length; i++) {
    if (typeof items[i]?.id === 'string' && items[i].id) break;
    ++count;
  }
  return count;
}

function matchAnchorTurn(turn, ti, resumed) {
  if (!resumed.intraTurn) return { found: true, startTurn: ti + 1, startItem: 0, dropAnchor: false };
  const items = [...(turn.items || [])].reverse(), itemIndex = new Map();
  for (let j = 0; j < items.length; j++) {
    const id = items[j]?.id;
    if (typeof id === 'string' && id && !itemIndex.has(id)) itemIndex.set(id, j);
  }
  if (resumed.anchorItemId && itemIndex.has(resumed.anchorItemId)) {
    return { found: true, startTurn: ti, startItem: itemIndex.get(resumed.anchorItemId) + 1, dropAnchor: false };
  }
  for (let r = 0; r < resumed.remainingItemIds.length; r++) {
    const id = resumed.remainingItemIds[r];
    if (!itemIndex.has(id)) continue;
    const lead = r === 0 ? (resumed.remainingHeadUnnamed || 0) : 0;
    return { found: true, startTurn: ti, startItem: Math.max(0, itemIndex.get(id) - lead), dropAnchor: false };
  }
  if (!resumed.remainingItemIds.length && resumed.remainingHeadUnnamed > 0 && items.length > 0) {
    return { found: true, startTurn: ti, startItem: Math.max(0, items.length - resumed.remainingHeadUnnamed), dropAnchor: false };
  }
  return { found: true, startTurn: ti + 1, startItem: 0, dropAnchor: true };
}

function matchTurnOnPage(page, resumed, sawPrior, scanCtx, notLoaded = false) {
  const turns = page.data || [], byId = new Map(), liveIdx = new Set();
  const scanOpts = i => ({ isHead: scanCtx.isHeadPage && i === 0, inLivePrefix: scanCtx.inLivePrefix, usedLive: scanCtx.usedLive, notLoaded });
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    if (scanCtx && isLiveTurn(turn, scanOpts(i), scanCtx.live, scanCtx.historyTurnIds)) {
      liveIdx.add(i);
      continue;
    }
    if (scanCtx) scanCtx.inLivePrefix = false;
    const id = turn?.id;
    if (typeof id === 'string' && id && !byId.has(id)) byId.set(id, i);
  }
  if (resumed.anchorTurnId && byId.has(resumed.anchorTurnId)) {
    const ti = byId.get(resumed.anchorTurnId);
    return matchAnchorTurn(turns[ti], ti, resumed);
  }
  for (const id of resumed.remainingTurnIds) {
    if (byId.has(id)) return { found: true, startTurn: byId.get(id), startItem: 0, dropAnchor: true };
  }
  let passedPrior = sawPrior;
  for (let i = 0; i < turns.length; i++) {
    if (liveIdx.has(i)) continue;
    const id = turns[i]?.id;
    if (typeof id === 'string' && resumed.priorTurnSet.has(id)) passedPrior = true;
    else if (passedPrior) return { found: true, startTurn: i, startItem: 0, dropAnchor: true };
  }
  return { found: false, sawPrior: passedPrior };
}

// Where the oldest turn the stream still holds goes on before its oldest held item. `held.seen`: a newer held turn was passed.
function matchHeldOnPage(page, held) {
  const turns = page.data || [];
  for (let ti = 0; ti < turns.length; ti++) {
    const turn = turns[ti], items = [...(turn?.items || [])].reverse(), ids = new Set(validIds(items));
    const oldest = held.items.find(id => ids.has(id));
    if (oldest) return { found: true, startTurn: ti, startItem: items.findIndex(item => item?.id === oldest) + 1, dropAnchor: false };
    if (turn?.id === held.turns[0]) return { found: true, startTurn: ti + 1, startItem: 0, dropAnchor: true };
    if (held.turns.includes(turn?.id)) held.seen = true;
    else if (held.seen) return { found: true, startTurn: ti, startItem: 0, dropAnchor: true };
  }
  return { found: false };
}

// `failure`: why a turn failed, in the owner's words. `isWorking`: whether a turn of this process runs.
function createHistoryPages(options) {
  const { spec, events, render, translate, live, request, isAvailable, isClosed, isRpcClosed, failure, isWorking = () => false } = options;
  let historyCursor = null, lookupPages = null;
  const historyOffsets = new Map(), historyOffsetKeys = new Map();
  const deliveredIds = new Set(), deliveredDrops = new Set(), historyTurnIds = new Set();

  const rememberDelivered = key => rememberBounded(deliveredIds, key, MAX_DELIVERED_IDS);
  const rememberHistoryTurn = id => rememberBounded(historyTurnIds, id, MAX_HISTORY_TURNS);
  function rememberDropped(dropKey) {
    rememberBounded(deliveredDrops, dropKey, MAX_DELIVERED_DROPS);
    rememberDelivered(dropMarker(dropKey));
  }
  function touchOffset(token, entry) {
    historyOffsets.delete(token);
    historyOffsets.set(token, entry);
  }
  function storeToken(key, entry) {
    const existing = historyOffsetKeys.get(key);
    if (existing) {
      const current = historyOffsets.get(existing);
      if (current) touchOffset(existing, current);
      return existing;
    }
    if (historyOffsets.size >= MAX_HISTORY_OFFSETS) {
      const oldest = historyOffsets.keys().next().value;
      historyOffsetKeys.delete(historyOffsets.get(oldest).key);
      historyOffsets.delete(oldest);
    }
    const token = `page:${randomUUID()}`;
    historyOffsets.set(token, { ...entry, key });
    historyOffsetKeys.set(key, token);
    return token;
  }
  function saveOffset(data) {
    const usedLive = usedLiveList(data.usedLive);
    const key = JSON.stringify([
      'offset', data.rpcCursor, data.limit, data.anchorTurnId, data.anchorItemId, data.intraTurn, data.stopItem,
      data.remainingHeadUnnamed, data.remainingItemIds, data.remainingTurnIds, data.priorTurnIds,
      data.fallbackNextCursor, data.sawPrior, data.inLivePrefix ?? null, usedLive,
    ]);
    return storeToken(key, { ...data, usedLive, recover: false, priorTurnSet: new Set(data.priorTurnIds) });
  }
  function saveRecovery(rpcCursor, limit, phase, inLivePrefix = false, usedLive = null) {
    const normalized = rpcCursor ?? null, matched = usedLiveList(usedLive);
    const key = JSON.stringify(['recover', normalized, limit, phase, inLivePrefix, matched]);
    return storeToken(key, { recover: true, rpcCursor: normalized, limit, phase, inLivePrefix, usedLive: matched });
  }
  function pageCursor(rpcCursor, usedLimit, page, stopTurn, stopItem) {
    const turns = page.data || [];
    let anchorTurnId = null, anchorItemId = null, remainingHeadUnnamed = 0;
    let remainingItemIds = [], remainingTurnIds = [], priorTurnIds = [];
    if (stopItem > 0) {
      const turn = turns[stopTurn], items = [...(turn?.items || [])].reverse();
      anchorTurnId = typeof turn?.id === 'string' && turn.id ? turn.id : null;
      for (let i = stopItem - 1; i >= 0; i--) {
        if (typeof items[i]?.id === 'string' && items[i].id) { anchorItemId = items[i].id; break; }
      }
      remainingHeadUnnamed = leadingUnnamedCount(items, stopItem);
      remainingItemIds = validIds(items.slice(stopItem));
      remainingTurnIds = validIds(turns.slice(stopTurn + 1));
      priorTurnIds = validIds(turns.slice(0, stopTurn));
    } else {
      const prev = stopTurn > 0 ? turns[stopTurn - 1] : null;
      anchorTurnId = typeof prev?.id === 'string' && prev.id ? prev.id : null;
      remainingTurnIds = validIds(turns.slice(stopTurn));
      priorTurnIds = validIds(turns.slice(0, Math.max(0, stopTurn - 1)));
    }
    const fallbackNextCursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : null;
    return saveOffset({
      rpcCursor: rpcCursor ?? null, limit: usedLimit, anchorTurnId, anchorItemId, intraTurn: stopItem > 0,
      stopItem, remainingHeadUnnamed, remainingItemIds, remainingTurnIds, priorTurnIds, fallbackNextCursor, sawPrior: false,
    });
  }
  async function requestTurnsPage(cursor, limit, maxPageLimit, budget = null) {
    let current = limit;
    while (true) {
      if (budget && budget.remaining <= 0) return { exhausted: true, resumeLimit: current };
      if (budget) --budget.remaining;
      try {
        const page = await request('thread/turns/list', {
          threadId: events.binding.providerSessionId, cursor, limit: current, sortDirection: 'desc', itemsView: 'full',
        }, OPEN_DEADLINE);
        if (!Array.isArray(page?.data)) throw new Error('invalid_history');
        return { page, usedLimit: current, nextLimit: Math.min(maxPageLimit, current * 2), droppedBytes: null, exhausted: false };
      } catch (error) {
        if (error.code !== 'history_frame_limit') throw error;
        if (current > 1) { current = Math.max(1, Math.floor(current / 2)); continue; }
        if (budget && budget.remaining <= 0) return { exhausted: true, resumeLimit: 1 };
        if (budget) --budget.remaining;
        // A single enormous turn cannot fit the display budget. Advance using metadata, keeping the session usable.
        const page = await request('thread/turns/list', {
          threadId: events.binding.providerSessionId, cursor, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
        }, OPEN_DEADLINE);
        if (!Array.isArray(page?.data)) throw new Error('invalid_history');
        return { page, usedLimit: 1, nextLimit: Math.min(maxPageLimit, 2), droppedBytes: error.bytes, exhausted: false };
      }
    }
  }
  function cursorBefore({ items }) {
    const turns = [...new Set(items.map(item => item.turnId).filter(Boolean))].slice(0, HELD_TURNS);
    if (!turns.length) return historyCursor;
    const inOldest = items.filter(item => item.turnId === turns[0]).map(item => item.itemId).slice(0, HELD_ITEMS);
    return HELD + JSON.stringify({ turns, items: inOldest, seen: false, cursor: null, limit: null });
  }
  async function locateHeldPage(held, maxPageLimit, budget) {
    const visited = new Set(held.cursor ? [held.cursor] : []);
    let { cursor } = held, limit = held.limit ?? maxPageLimit;
    while (true) {
      const fetched = await requestTurnsPage(cursor, limit, maxPageLimit, budget);
      if (isClosed()) throw new Error('session_closed');
      if (fetched.exhausted) return { found: false, exhausted: true, resumeCursor: HELD + JSON.stringify({ ...held, cursor, limit: fetched.resumeLimit }) };
      const match = matchHeldOnPage(fetched.page, held);
      if (match.found) return { exhausted: false, cursor, fetched, visited, ...match };
      const next = fetched.page.nextCursor;
      if (!next || visited.has(next)) return { found: false, exhausted: false };
      visited.add(next); cursor = next; limit = fetched.nextLimit;
    }
  }
  async function locateResumedPage(resumed, maxPageLimit, budget, live) {
    let seekCursor = resumed.rpcCursor, limit = resumed.limit, sawPrior = Boolean(resumed.sawPrior);
    const scanCtx = {
      isHeadPage: false, inLivePrefix: resumed.inLivePrefix ?? seekCursor === null,
      usedLive: new Set(resumed.usedLive || []), live, historyTurnIds,
    };
    const pageMax = Math.max(maxPageLimit, resumed.limit);
    const visited = new Set(seekCursor ? [seekCursor] : []);
    const checkpoint = resumeLimit => ({
      found: false, exhausted: true,
      resumeCursor: saveOffset({
        rpcCursor: seekCursor ?? null, limit: resumeLimit, anchorTurnId: resumed.anchorTurnId,
        anchorItemId: resumed.anchorItemId, intraTurn: resumed.intraTurn, stopItem: resumed.stopItem,
        remainingHeadUnnamed: resumed.remainingHeadUnnamed, remainingItemIds: resumed.remainingItemIds,
        remainingTurnIds: resumed.remainingTurnIds, priorTurnIds: resumed.priorTurnIds,
        fallbackNextCursor: resumed.fallbackNextCursor, sawPrior,
        inLivePrefix: scanCtx.inLivePrefix, usedLive: scanCtx.usedLive,
      }),
    });
    while (true) {
      if (budget.remaining <= 0) return checkpoint(limit);
      const fetched = await requestTurnsPage(seekCursor, limit, pageMax, budget);
      if (isClosed()) throw new Error('session_closed');
      if (fetched.exhausted) return checkpoint(fetched.resumeLimit);
      scanCtx.isHeadPage = seekCursor === null;
      const match = matchTurnOnPage(fetched.page, resumed, sawPrior, scanCtx, fetched.droppedBytes !== null);
      if (match.found) return { found: true, exhausted: false, cursor: seekCursor, fetched, visited, ...match };
      sawPrior = match.sawPrior;
      const next = fetched.page.nextCursor;
      if (!next || visited.has(next)) break;
      visited.add(next);
      seekCursor = next;
      limit = Math.min(pageMax, fetched.nextLimit);
    }
    return { found: false, exhausted: false, fallbackCursor: resumed.fallbackNextCursor };
  }
  // How the conversation's newest turn ended, where its record says it did not complete: the items alone cannot tell a turn that was cut off from one
  // that failed. One recorded as still running ran in an earlier process and ended with it, unless this process hears it at work.
  function tellCutEnd(turn) {
    if (!turn || typeof turn.status !== 'string' || turn.status === 'completed' || isWorking() || live.turnsById?.(turn.id)) return;
    const ended = turn.status === 'failed' ? turn : { ...turn, status: 'interrupted', error: null };
    events.publish('turn.completed', turnCompletion(ended, null, failure), { turnId: turn.id, replay: true });
  }
  async function replayHistory() {
    const boundedInitial = Number.isSafeInteger(spec.initialReplayLimit) && spec.initialReplayLimit > 0;
    const targetItems = boundedInitial ? Math.min(spec.initialReplayLimit, HISTORY_MAX_ITEMS) : HISTORY_MAX_ITEMS;
    const maxPageLimit = boundedInitial ? Math.min(20, targetItems) : 50;
    const history = [], remembered = [], cursors = new Set();
    let limit = maxPageLimit, bytes = 0, turns = 0, pictures = 0, newest = null;
    historyCursor = null;
    while (history.length < targetItems && turns < 1000) {
      const before = history.length, beforeRemembered = remembered.length, beforePictures = pictures;
      try {
        const { page, usedLimit, nextLimit, droppedBytes } = await requestTurnsPage(historyCursor, limit, maxPageLimit);
        if (droppedBytes !== null) {
          events.publish('item.dropped', { reason: 'too_large', bytes: droppedBytes }, { replay: true });
          remembered.push({ dropKey: turnDropKey(page, historyCursor, droppedBytes) });
        }
        limit = nextLimit;
        let truncated = false, stopTurn = 0, stopItem = 0;
        for (let ti = 0; ti < page.data.length; ti++) {
          if (turns >= 1000) { stopTurn = ti; stopItem = 0; truncated = true; break; }
          ++turns;
          const turn = page.data[ti], items = [...(turn.items || [])].reverse();
          newest ??= turn;
          if (typeof turn?.id === 'string' && turn.id) remembered.push({ turnId: turn.id });
          for (let ii = 0; ii < items.length; ii++) {
            // History comes newest first: its newest generated pictures are read back now, older ones when asked.
            const item = items[ii];
            let mode = null;
            const picture = image => render(image, mode = pictures++ < RECENT_PICTURES ? 'history' : 'later');
            const serialized = JSON.stringify({ payload: settleReplayed(itemPayload(item, true, picture, translate, events.clean), turn.status), itemId: item.id, turnId: turn.id, mode });
            const size = Buffer.byteLength(serialized) + 1024;
            if (history.length === 0 && size > HISTORY_MAX_BYTES) {
              events.publish('item.dropped', { reason: 'too_large', bytes: size }, { replay: true });
              remembered.push({ dropKey: itemDropKey(turn, item, ii, size) });
              continue;
            }
            if (history.length >= HISTORY_MAX_ITEMS || bytes + size > HISTORY_MAX_BYTES) { stopTurn = ti; stopItem = ii; truncated = true; break; }
            // Detach bounded text slices from the large provider frame before retaining them.
            const entry = JSON.parse(serialized);
            history.push(entry); remembered.push({ item: entry }); bytes += size;
          }
          if (truncated) break;
        }
        if (truncated) {
          if (before > 0) { history.length = before; remembered.length = beforeRemembered; pictures = beforePictures; }
          else historyCursor = pageCursor(historyCursor, usedLimit, page, stopTurn, stopItem);
          break;
        }
        historyCursor = page.nextCursor && !cursors.has(page.nextCursor) ? page.nextCursor : null;
      } catch (error) {
        if (isClosed() || isRpcClosed()) throw error;
        // The thread is already bound. Keep the pages we read and the cursor for the missing page.
        history.length = before; remembered.length = beforeRemembered;
        events.publish('error', { code: 'history_unavailable', message: translate('暂时无法读取历史消息，可以继续对话。'),
          stage: 'history', retryable: true, willRetry: false });
        break;
      }
      if (!historyCursor) break;
      cursors.add(historyCursor);
    }
    const published = new Set();
    for (const item of history.reverse()) {
      if (events.publish('item.upsert', item.payload, { itemId: item.itemId, turnId: item.turnId, replay: true })) {
        published.add(item);
        if (item.mode) events.settle(item.itemId, item.mode);
      }
    }
    // Nothing of it to show: the round before it did not end so.
    if (newest && history.some(item => item.turnId === newest.id)) tellCutEnd(newest);
    for (const entry of remembered) {
      if (entry.dropKey) rememberDropped(entry.dropKey);
      else if (entry.turnId) rememberHistoryTurn(entry.turnId);
      else if (published.has(entry.item)) { rememberDelivered(entry.item.itemId); rememberHistoryTurn(entry.item.turnId); }
    }
  }
  function recordDroppedTurn(page, cursor, droppedBytes, emitDrop, recovery, liveScan, state) {
    if (droppedBytes === null || !emitDrop) return;
    const turns = page.data || [], { live } = liveScan;
    if (turns.length > 0) {
      let allLive = true;
      for (let ti = 0; ti < turns.length; ti++) {
        const opts = { isHead: cursor === null && ti === 0, inLivePrefix: liveScan.inLivePrefix, usedLive: liveScan.usedLive, notLoaded: true };
        if (isLiveTurn(turns[ti], opts, live, historyTurnIds)) continue;
        liveScan.inLivePrefix = false;
        allLive = false;
      }
      if (allLive) return;
    }
    const dropKey = turnDropKey(page, cursor, droppedBytes);
    if (recovery) {
      if (deliveredDrops.has(dropKey)) {
        if (recovery.phase === 'seek' && deliveredIds.has(dropMarker(dropKey))) recovery.phase = 'skip';
        return;
      }
      if (recovery.phase === 'seek') return;
    }
    state.collected.push({ type: 'item.dropped', payload: { reason: 'too_large', bytes: droppedBytes }, itemId: null, turnId: null, occurredAtMs: null });
    state.delivered.push({ dropKey });
    ++state.visible;
  }
  function collectPageItems(page, { cursor, startTurn, startItem, recovery, liveScan }, state) {
    const turns = page.data || [], { live } = liveScan;
    for (let ti = startTurn; ti < turns.length; ti++) {
      const turn = turns[ti];
      if (isLiveTurn(turn, { isHead: cursor === null && ti === 0, inLivePrefix: liveScan.inLivePrefix, usedLive: liveScan.usedLive }, live, historyTurnIds)) continue;
      liveScan.inLivePrefix = false;
      const items = [...(turn.items || [])].reverse();
      for (let ii = ti === startTurn ? startItem : 0; ii < items.length; ii++) {
        const item = items[ii], hasId = typeof item?.id === 'string' && !!item.id;
        if (recovery) {
          if (hasId && deliveredIds.has(item.id)) {
            if (recovery.phase === 'seek') recovery.phase = 'skip';
            continue;
          }
          if (hasId && deliveredDrops.has(`item:${item.id}`)) {
            if (recovery.phase === 'seek' && deliveredIds.has(dropMarker(`item:${item.id}`))) recovery.phase = 'skip';
            continue;
          }
          if (recovery.phase === 'seek') continue;
        }
        const picture = image => render(image, 'later');
        const serialized = JSON.stringify({
          type: 'item.upsert',
          payload: settleReplayed(itemPayload(item, true, picture, translate, events.clean), turn.status),
          itemId: item.id, turnId: turn.id, occurredAtMs: null,
        });
        const size = Buffer.byteLength(serialized) + 1024;
        if (state.collected.length === 0 && size > HISTORY_MAX_BYTES) {
          const dropKey = itemDropKey(turn, item, ii, size);
          if (recovery && deliveredDrops.has(dropKey)) continue;
          state.collected.push({ type: 'item.dropped', payload: { reason: 'too_large', bytes: size }, itemId: null, turnId: null, occurredAtMs: null });
          state.delivered.push({ dropKey });
          ++state.visible;
          continue;
        }
        if (state.collected.length >= HISTORY_MAX_ITEMS || state.bytes + size > HISTORY_MAX_BYTES) {
          return { truncated: true, stopTurn: ti, stopItem: ii };
        }
        const entry = JSON.parse(serialized);
        state.collected.push(entry);
        state.delivered.push({ itemId: entry.itemId, turnId: entry.turnId });
        state.bytes += size;
        if (isVisiblePayload(entry.payload)) ++state.visible;
      }
    }
    return { truncated: false, stopTurn: 0, stopItem: 0 };
  }
  // It keeps its own places, as nothing it read was shown to the reader, and prepares no picture.
  async function lookUp(cursor, limit) {
    lookupPages ??= createHistoryPages({ ...options, render: () => null });
    const page = await lookupPages.loadOlderHistory({ cursor, limit });
    return { ...page, nextCursor: page.nextCursor && LOOKUP + page.nextCursor };
  }
  async function loadOlderHistory({ cursor: startCursor, limit: requested = 20 } = {}) {
    if (!isAvailable()) throw new Error('session_unavailable');
    if (typeof startCursor !== 'string' || !startCursor) throw new Error('invalid_cursor');
    if (startCursor.startsWith(LOOKUP)) return lookUp(startCursor.slice(LOOKUP.length), requested);
    const targetVisible = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 100) : 20;
    const maxRaw = targetVisible * 4, maxPageLimit = Math.min(20, targetVisible);
    const budget = { remaining: MAX_PAGE_REQUESTS };
    const held = startCursor.startsWith(HELD) ? JSON.parse(startCursor.slice(HELD.length)) : null, past = !!held || startCursor.startsWith(PAST);
    if (past && !held) startCursor = startCursor.slice(PAST.length);
    const liveTurns = past ? null : live, onward = next => past && next && !next.startsWith(HELD) ? PAST + next : next;
    const resumed = held || historyOffsets.get(startCursor) || null;
    const stalePage = startCursor.startsWith('page:') && !resumed;
    const recovery = resumed?.recover ? { phase: resumed.phase }
      : stalePage ? { phase: deliveredIds.size ? 'seek' : 'fallback' } : null;
    let cursor = resumed?.recover ? resumed.rpcCursor : stalePage ? null : startCursor || null;
    let cursors = new Set(cursor ? [cursor] : []);
    let startTurn = 0, startItem = 0, prefetched = null, dropAnchor = true;
    let limit = resumed?.recover ? Math.min(maxPageLimit, resumed.limit) : maxPageLimit, pageMax = maxPageLimit;
    if (resumed?.recover) {
      touchOffset(startCursor, resumed);
    } else if (resumed) {
      if (!held) touchOffset(startCursor, resumed);
      const located = held ? await locateHeldPage(held, maxPageLimit, budget) : await locateResumedPage(resumed, maxPageLimit, budget, liveTurns);
      if (located.exhausted) return { events: [], nextCursor: onward(located.resumeCursor) };
      // The record has none of what is held: what lies before the first replay is older all the same.
      if (held && !located.found) return historyCursor ? loadOlderHistory({ cursor: historyCursor, limit: requested }) : { events: [], nextCursor: null };
      if (!located.found) {
        if (!located.fallbackCursor) return { events: [], nextCursor: null };
        cursor = located.fallbackCursor;
        cursors = new Set([cursor]);
      } else {
        cursor = located.cursor; cursors = located.visited; prefetched = located.fetched;
        startTurn = located.startTurn; startItem = located.startItem; dropAnchor = located.dropAnchor;
        pageMax = Math.max(maxPageLimit, resumed.limit ?? 0);
      }
    }
    const state = { collected: [], delivered: [], bytes: 0, visible: 0 };
    const liveScan = {
      live: liveTurns, inLivePrefix: !prefetched && (resumed?.recover ? resumed.inLivePrefix === true : cursor === null),
      usedLive: new Set(resumed?.recover ? resumed.usedLive || [] : []),
    };
    const checkpointCursor = resumeLimit => recovery ? saveRecovery(cursor, resumeLimit, recovery.phase, liveScan.inLivePrefix, liveScan.usedLive) : cursor;
    let nextCursor = null;
    while (state.visible < targetVisible && state.collected.length < maxRaw && state.bytes < HISTORY_MAX_BYTES) {
      if (!prefetched && budget.remaining <= 0) { nextCursor = checkpointCursor(limit); break; }
      const before = state.collected.length, beforeDelivered = state.delivered.length;
      const emitDrop = prefetched ? dropAnchor : true;
      const fetched = prefetched || await requestTurnsPage(cursor, limit, pageMax, budget);
      prefetched = null;
      if (isClosed()) throw new Error('session_closed');
      if (fetched.exhausted) { nextCursor = checkpointCursor(fetched.resumeLimit); break; }
      const { page, usedLimit, nextLimit, droppedBytes } = fetched;
      recordDroppedTurn(page, cursor, droppedBytes, emitDrop, recovery, liveScan, state);
      const scan = droppedBytes !== null ? { truncated: false, stopTurn: 0, stopItem: 0 }
        : collectPageItems(page, { cursor, startTurn, startItem, recovery, liveScan }, state);
      if (scan.truncated) {
        if (before > 0) {
          state.collected.length = before; state.delivered.length = beforeDelivered;
          nextCursor = cursor;
        } else nextCursor = pageCursor(cursor, usedLimit, page, scan.stopTurn, scan.stopItem);
        break;
      }
      nextCursor = page.nextCursor && !cursors.has(page.nextCursor) ? page.nextCursor : null;
      if (!nextCursor) {
        if (recovery?.phase === 'seek') {
          recovery.phase = 'fallback'; cursor = null; cursors = new Set();
          liveScan.inLivePrefix = true; liveScan.usedLive.clear();
          startTurn = 0; startItem = 0; pageMax = maxPageLimit; limit = maxPageLimit;
          continue;
        }
        break;
      }
      cursors.add(nextCursor); cursor = nextCursor;
      startTurn = 0; startItem = 0; pageMax = maxPageLimit; limit = Math.min(maxPageLimit, nextLimit);
    }
    for (const entry of state.delivered) {
      if (entry.dropKey) rememberDropped(entry.dropKey);
      else { rememberDelivered(entry.itemId); rememberHistoryTurn(entry.turnId); }
    }
    return { events: state.collected.reverse(), nextCursor: onward(nextCursor) };
  }

  return {
    replayHistory,
    loadOlderHistory,
    cursor: held => held?.newest ? LOOKUP + PAST : held?.evicted ? cursorBefore(held) : historyCursor,
    clear() { lookupPages?.clear(); historyOffsets.clear(); historyOffsetKeys.clear(); deliveredIds.clear(); deliveredDrops.clear(); historyTurnIds.clear(); },
  };
}

module.exports = { createHistoryPages };
