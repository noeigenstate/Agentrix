const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const roleBegins = require('node:diagnostics_channel').channel('agentrix.role.begins');
const { setTimeout: delay } = require('node:timers/promises');
const { createRoomEntries, conversationOf } = require('./room-entries.cjs');
const { runReceipts } = require('../features/team/team.cjs');
const { PAGE_ROWS } = require('./room-history.cjs');
const { createRoomSend, submitRemote, seatRefusal, RUN_ENDED, RUN_LOST, NO_LEAD } = require('./room-send.cjs');
const { hasSegment, heldStart, inInbox, pendingDelivery, messageIdPattern } = require('./room-pending.cjs');
const { createRoomLaunch, createCarryOnCheck, saveBesideRole, uploadToServer, writerBoard, blockingWriter, blockedByOf, roomSeatName, seatOf } = require('./room-launch.cjs');
const { teamFor, callRun, registeredRuns, rosterRuns, reconcileRoster, handback, ownerRunBinding, passThroughBinding } = require('./room-runs.cjs');
const { roomRecord, roomTargetRecord, roomTargetHandoff, roomTargetRevocation, roomRunRecord } = require('../features/memory/room-records.cjs');
const { scrubText } = require('../features/agents/skill-privacy.cjs');
const { annotateRoomEntry } = require('../features/agents/owner-mention.mjs');
const { locateTeam } = require('../features/team/team-locate.cjs');

const accepted = result => result?.available === true || result?.spooled === true;
// room-history.cjs's words for a pane or project that no longer exists: mail kept for it can never be delivered.
const ROOM_CLOSED = '项目或窗格已关闭。';
const isRoomClosed = error => error?.message === ROOM_CLOSED;
const label = speaker => speaker.kind === 'owner' ? '主人' : speaker.seatName ?? speaker.seatId ?? '未知角色';
const bounded = (map, key, value, limit) => {
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
};

function deliveryName(room, { target, runId }) {
  const seat = room.runs.find(run => run.id === (runId ?? target.runId))?.seat ?? target.seat;
  return roomSeatName(room, seat) ?? seat ?? '角色';
}

function currentConversation(history, projectId, terminalId, segmentId) {
  try {
    const room = history.context(projectId, terminalId);
    return segmentId && !hasSegment(room, segmentId) ? null : conversationOf(room);
  } catch (error) {
    if (isRoomClosed(error) || error?.notReady) return null;
    throw error;
  }
}

function appendNote(pending, message) {
  const prior = pending.messages.get(message.id);
  if (prior) {
    if (message.recipients) for (const name of message.recipients) prior.recipients.add(name);
    return;
  }
  if (pending.messages.size >= 8) {
    // A broadcast can still gain a recipient through a late receipt.
    if (!pending.deliveries.has(message.id)) pending.omitted++;
    return;
  }
  pending.messages.set(message.id, message);
}

function saveNoteFile(destination, data, report) {
  const temporary = destination + '.' + randomUUID();
  try {
    if (data) {
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
      fs.writeFileSync(temporary, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, destination);
    } else fs.rmSync(destination, { force: true });
    return true;
  } catch (error) {
    if (data) try { fs.rmSync(temporary, { force: true }); } catch (failure) { report(failure); }
    report(error);
    return false;
  }
}

// claimNote is synchronous. Keep only the claimed keys beside the queue so a claim cannot overwrite a concurrent delivery.
function createRoomClaims(directory, report) {
  const file = id => path.join(directory, id + '.claimed');
  const journal = directory && path.join(directory, 'claims.pending');
  const clearing = new Set();
  let rollback = [], returning;
  function read(id) {
    const prior = rollback.find(([key]) => key === id);
    if (prior) return new Set(prior[1]);
    if (directory && messageIdPattern.test(id)) {
      try { return new Set(JSON.parse(fs.readFileSync(file(id), 'utf8'))); }
      catch (error) { if (error.code !== 'ENOENT') report(error); }
    }
    return new Set();
  }
  const save = (destination, values, keepEmpty) => saveNoteFile(destination, values.length || keepEmpty ? values : null, report);
  // A synchronous claim has not reached the caller until the stack unwinds. The next call or
  // a normal shutdown also proves the previous call returned.
  function commit() {
    if (returning && !save(journal, [])) return false;
    for (const id of clearing) if (save(file(id), [])) clearing.delete(id);
    returning = null;
    // A returned batch can still be in memory if publishing the rollback journal failed.
    return recover();
  }
  function recover() {
    if (!rollback.length) return true;
    for (const [id, keys, settled] of rollback) {
      if (!messageIdPattern.test(id) || !Array.isArray(keys)) continue;
      // A settled message no longer has a queue file. An empty marker still asks recovery to read it.
      if (!save(file(id), keys, settled)) return false;
    }
    if (!save(journal, [])) return false;
    rollback = [];
    return true;
  }
  if (journal) {
    try {
      const entries = JSON.parse(fs.readFileSync(journal, 'utf8'));
      if (Array.isArray(entries)) rollback = entries.filter(item => Array.isArray(item) && messageIdPattern.test(item[0]) && Array.isArray(item[1]));
      recover();
    } catch (error) { if (error.code !== 'ENOENT') report(error); }
  }
  function claim(batch) {
    if (!batch.length) return true;
    if (!commit()) return false;
    if (batch.every(item => item.settled && !fs.existsSync(file(item.id)))) return true;
    const before = batch.map(({ id, previous, settled }) => [id, [...previous], settled]);
    if (!save(journal, before)) return false;
    if (batch.every(({ id, seen, settled }) => settled || save(file(id), [...seen]))) {
      for (const { id, settled } of batch) if (settled && !save(file(id), [])) clearing.add(id);
      returning = batch;
      return true;
    }
    rollback = before;
    recover();
    return false;
  }
  function restore(batch) {
    if (!batch.length) return;
    returning = null;
    const desired = new Map(rollback.map(item => [item[0], item]));
    for (const item of batch) {
      clearing.delete(item[0]);
      desired.set(item[0], item);
    }
    rollback = [...desired.values()];
    if (save(journal, rollback)) recover();
  }
  return { read, claim, restore, commit };
}

const NOTICE_LIMIT = 512;

function createWaitingNotices(directory, report, translate) {
  const claims = createRoomClaims(directory, report), evictable = new WeakSet(), claimed = new WeakMap();
  function hold(notes, id, seen) {
    if (notes.waiting.size >= NOTICE_LIMIT) {
      const slot = [...notes.waiting].find(([, keys]) => evictable.has(keys));
      if (!slot) return false;
      notes.waiting.delete(slot[0]);
    }
    notes.waiting.set(id, seen);
    return true;
  }
  function reserve(notes, entry, waiting) {
    if (!notes) return;
    const full = () => new Error(translate('待送留言已达上限，请撤回一条或等留言送达后再发。'));
    if (!notes.loaded) {
      for (const id of waiting) {
        if (notes.waiting.has(id) || claims.read(id).size) continue;
        if (!hold(notes, id, new Set())) throw full();
      }
      notes.loaded = true;
    }
    if (!hold(notes, entry.id, new Set())) throw full();
    return () => notes.waiting.delete(entry.id);
  }
  function claimWaiting(notes, pending) {
    const batch = [];
    for (const id of pending.deliveries) {
      const seen = notes.waiting.get(id) ?? notes.reported.get(id);
      if (!directory || !seen || !messageIdPattern.test(id)) continue;
      const previous = claimed.get(seen) ?? claims.read(id);
      batch.push({ id, seen, previous, settled: notes.reported.has(id), added: [...seen].filter(key => !previous.has(key)) });
    }
    if (!claims.claim(batch)) return null;
    for (const { seen } of batch) {
      evictable.add(seen);
      claimed.set(seen, new Set(seen));
    }
    return () => {
      const restored = [];
      for (const { id, seen, added } of batch) {
        evictable.delete(seen);
        const keys = claimed.get(seen);
        for (const key of added) keys.delete(key);
        restored.push([id, [...keys], notes.reported.has(id)]);
      }
      claims.restore(restored);
    };
  }
  function recipients(notes, id, waiting) {
    const seen = notes.waiting.get(id) ?? notes.reported.get(id) ?? claims.read(id);
    if (!claimed.has(seen)) claimed.set(seen, notes.pending.deliveries.has(id) ? claims.read(id) : new Set(seen));
    if (!waiting) notes.waiting.delete(id);
    if (!waiting || !notes.waiting.has(id) && !hold(notes, id, seen)) bounded(notes.reported, id, seen, NOTICE_LIMIT);
    return seen;
  }
  return { reserve, claimWaiting, recipients, evictable, commit: claims.commit };
}

const noteText = text => scrubText(text, { secretsOnly: true }).text.replace(/\s+/g, ' ').trim().slice(0, 150);
const emptyBatch = () => ({ messages: new Map(), deliveries: new Set(), omitted: 0 });

// Persist the same eight redacted previews the lead can take. The keys also cover omitted
// recipients, so rereading a waiting file cannot count or announce them again.
function createNoteStore(directory, report) {
  const folder = directory && directory + '-notes';
  const dirty = new Map();
  function open(projectId, terminalId, thread) {
    const key = createHash('sha256').update(JSON.stringify([projectId, terminalId])).digest('hex');
    const file = folder && path.join(folder, key + '.json');
    const notes = { projectId, thread, file, pending: emptyBatch(), reported: new Map(), waiting: new Map(), staged: new Set() };
    if (!file || !thread) return notes;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data.thread !== thread) return notes;
      for (const [id, keys, waiting] of data.deliveries ?? []) {
        if (!messageIdPattern.test(id) || !Array.isArray(keys)) continue;
        notes.pending.deliveries.add(id);
        (waiting ? notes.waiting : notes.reported).set(id, new Set(keys));
      }
      for (const id of data.staged ?? []) if (typeof id === 'string') notes.staged.add(id);
      for (const message of data.messages.slice(0, 8)) {
        if (!message?.id || !message.from || typeof message.text !== 'string' || !(message.to || Array.isArray(message.recipients))) continue;
        if (message.recipients) message.recipients = new Set(message.recipients);
        // Older settled previews may have a rollback marker but no recorded recipient keys.
        const id = message.ownerId ?? message.id;
        if ((message.recipients || message.ownerId) && !notes.pending.deliveries.has(id)) {
          notes.pending.deliveries.add(id);
          notes.reported.set(id, new Set());
        }
        appendNote(notes.pending, message);
      }
      if (Number.isSafeInteger(data.omitted)) notes.pending.omitted = data.omitted;
    } catch (error) { if (error.code !== 'ENOENT') report(error); }
    return notes;
  }
  function save(notes) {
    const { file, thread, pending, waiting, reported, staged } = notes;
    if (!file || !thread) return;
    const messages = [...pending.messages.values()].map(item => ({ ...item, text: noteText(item.text), ...(item.recipients && { recipients: [...item.recipients] }) }));
    const deliveries = [...pending.deliveries].map(id => [id, [...(waiting.get(id) ?? reported.get(id) ?? [])], waiting.has(id)]);
    const data = messages.length || pending.omitted || staged.size ? { thread, messages, deliveries, omitted: pending.omitted, staged: [...staged] } : null;
    if (saveNoteFile(file, data, report)) dirty.delete(file);
    else dirty.set(file, notes);
  }
  return { open, save, flush() { for (const notes of dirty.values()) save(notes); } };
}

function deliveryNotes(room, entry, deliveries, pending, seen) {
  // A message in a running role's inbox counts as taken.
  const confirmed = deliveries.filter(item => ['delivered', 'started', 'resumed'].includes(item.status) || item.status === 'queued' && !item.blockedBy);
  // A lead addressed directly already has the original message.
  if (!entry.withLead) {
    const recipients = new Set();
    for (const item of confirmed) {
      const key = item.target.runId ? 'run:' + item.target.runId : 'seat:' + item.target.seat;
      if (!seen.has(key)) recipients.add(deliveryName(room, item));
      seen.add(key);
    }
    if (recipients.size) appendNote(pending, { id: entry.id, at: entry.at, from: { kind: 'owner' }, recipients, text: entry.blocks[0].text });
  }
  for (const item of confirmed.filter(item => ['started', 'resumed'].includes(item.status))) {
    const id = 'start:' + item.runId;
    if (seen.has(id)) continue;
    seen.add(id);
    appendNote(pending, { id, ownerId: entry.id, at: Date.now(), from: { seatName: deliveryName(room, item) }, to: room.lead,
      text: `已开始处理主人的消息：${entry.blocks[0].text}` });
  }
}

function recordDelivery(notes, notices, store, room, entry, deliveries) {
  const waiting = deliveries.some(pendingDelivery);
  const seen = notices.recipients(notes, entry.id, waiting);
  const count = seen.size;
  deliveryNotes(room, entry, deliveries, notes.pending, seen);
  if (seen.size !== count) {
    notices.evictable.delete(seen);
    notes.pending.deliveries.add(entry.id);
  }
  if (seen.size !== count || !waiting && seen.size) store.save(notes);
}

function mergeNotes(notes, pending) {
  const later = notes.pending;
  for (const message of later.messages.values()) appendNote(pending, message);
  pending.omitted += later.omitted;
  for (const id of later.deliveries) {
    if (pending.deliveries.has(id) && !later.messages.has(id)) {
      // A lead addressed directly only has separate start notices, no broadcast line.
      const seen = notes.waiting.get(id) ?? notes.reported.get(id);
      if (seen && [...seen].some(key => !key.startsWith('start:'))) pending.omitted--;
    }
    pending.deliveries.add(id);
  }
  notes.pending = pending;
}

function createRoomNotes(history, report = () => {}, translate = text => text) {
  const conversations = new Map();
  const notices = createWaitingNotices(history.pendingDirectory, report, translate);
  const store = createNoteStore(history.pendingDirectory, report);
  const returning = new Set();
  function commit() {
    for (const notes of returning) store.save(notes);
    returning.clear();
    notices.commit();
  }
  function flush() {
    commit();
    store.flush();
  }
  function notesFor(projectId, terminalId, segmentId) {
    const thread = currentConversation(history, projectId, terminalId, segmentId);
    if (!thread) return null;
    let notes = conversations.get(terminalId);
    if (notes?.thread !== thread || notes.projectId !== projectId) {
      if (returning.has(notes)) commit();
      notes = store.open(projectId, terminalId, thread);
      bounded(conversations, terminalId, notes, 128);
    }
    return notes;
  }
  return { flush,
    delivered(room, entry, deliveries) {
      const notes = notesFor(room.project.id, room.terminalId, entry.segmentId);
      if (notes) recordDelivery(notes, notices, store, room, entry, deliveries);
    },
    reserve: (room, entry, waiting) => notices.reserve(notesFor(room.project.id, room.terminalId, entry.segmentId), entry, waiting),
    // Only a reply whose save was interrupted can still owe a notice on duplicate replay.
    stageReply(room, id) {
      const notes = notesFor(room.project.id, room.terminalId, room.segmentId);
      if (!notes) return;
      notes.staged.add(id);
      store.save(notes);
    },
    say(room, message, replay = false) {
      const notes = notesFor(room.project.id, room.terminalId, room.segmentId);
      if (!notes) return;
      if (!notes.staged.delete(message.id) && replay) return;
      appendNote(notes.pending, message);
      store.save(notes);
    },
    forgetTerminal(terminalId) {
      flush();
      conversations.delete(terminalId);
    },
    claimNote(projectId, terminalId) {
      const notes = notesFor(projectId, terminalId);
      if (!notes || !notes.pending.messages.size && !notes.pending.omitted) return null;
      const pending = notes.pending;
      const restoreWaiting = notices.claimWaiting(notes, pending);
      if (!restoreWaiting) return null;
      notes.pending = emptyBatch();
      returning.add(notes);
      queueMicrotask(() => { if (returning.has(notes)) commit(); });
      const lines = [...pending.messages.values()].sort((a, b) => a.at - b.at)
        .map(({ from, to, recipients, text }) => `${label(from)} 对 ${recipients ? [...recipients].join('、') : label(to)}：${noteText(text)}`);
      if (pending.omitted) lines.push(`另有 ${pending.omitted} 条，请查项目记录。`);
      let restored = false;
      return { text: `你不在场时的对话\n${lines.join('\n')}`, restore() {
        if (restored || conversations.get(terminalId) !== notes) return;
        try {
          if (conversationOf(history.context(projectId, terminalId)) !== notes.thread) return;
        } catch { return; } // The pane may have closed while the response was in flight.
        restored = true;
        restoreWaiting();
        mergeNotes(notes, pending);
        returning.delete(notes);
        store.save(notes);
      } };
    },
  };
}

const entryKey = (room, id, owner = true) => JSON.stringify([room.project.id, room.terminalId, owner, owner ? id.toLowerCase() : id]);
const roomBucketKey = (projectId, terminalId) => `${projectId}\0${terminalId}`;

function liveEntries(room, stored, roomRecent) {
  const entries = new Map();
  const key = entry => entry.speaker.kind === 'owner' ? entry.id.toLowerCase() : entry.id;
  for (const { entry } of roomRecent?.values() ?? []) {
    if (hasSegment(room, entry.segmentId)) entries.set(key(entry), entry);
  }
  for (const { entry } of (stored?.rows ?? []).toReversed()) {
    const local = entries.get(key(entry)), next = entry.blocks?.[0]?.next;
    if (!local) entries.set(key(entry), entry);
    else if (next && local.blocks?.[0]?.kind === 'run-stop' && !local.blocks[0].next) {
      entries.set(entry.id, { ...local, blocks: [{ ...local.blocks[0], next }, ...local.blocks.slice(1)] });
    }
  }
  for (const entry of (stored?.earlier ?? []).toReversed()) if (!entries.has(key(entry))) entries.set(key(entry), entry);
  const sorted = [...entries.values()].sort((a, b) => a.at - b.at);
  const earlier = sorted.filter(entry => entry.segmentId !== room.segmentId && entry.speaker.kind === 'owner'
    && entry.deliveries?.some(item => item?.status === 'failed' && !item.resentAs)).slice(-20);
  const current = sorted.filter(entry => entry.segmentId === room.segmentId).slice(-100);
  const conversation = conversationOf(room);
  return [...earlier.map(entry => ({ ...entry, earlier: true })), ...current].map(entry => ({
    ...annotateRoomEntry(entry), conversation: hasSegment(room, entry.segmentId) ? conversation : entry.segmentId,
  }));
}

// What a member's entry says to the owner, whole, under the key its mark goes by (room-entries.cjs ownerMention); null for any other entry, a handback
// to the lead included. answersOwner: whether a run answers the owner.
function saidByMember({ at, speaker, blocks: [block] }, source, answersOwner) {
  if (speaker.kind !== 'agent' || speaker.role !== 'role') return null;
  if (block?.kind === 'handback') return !answersOwner(block.runId) ? null : { key: `role:handback:${block.runId}`, at, text: block.summary, speaker };
  return block?.kind === 'text' && source?.kind === 'owner-reply' ? { key: source.decisionKey ?? `role:message:${source.id}`, at, text: block.text, speaker } : null;
}

function createRoomStorage(history, memory, send, { say, stageReply }, getObserver, answersOwner) {
  const recent = new Map(), recentByRoom = new Map(), roomsByTerminal = new Map();
  function rememberRecent(key, item) {
    const bucketKey = roomBucketKey(item.projectId, item.entry.roomId);
    if (recent.has(key)) recent.delete(key);
    recent.set(key, item);
    let bucket = recentByRoom.get(bucketKey);
    if (!bucket) {
      recentByRoom.set(bucketKey, bucket = new Map());
      let keys = roomsByTerminal.get(item.entry.roomId);
      if (!keys) roomsByTerminal.set(item.entry.roomId, keys = new Set());
      keys.add(bucketKey);
    } else if (bucket.has(key)) {
      bucket.delete(key);
    }
    bucket.set(key, item);
    if (recent.size > 768) {
      const oldestKey = recent.keys().next().value;
      const oldest = recent.get(oldestKey);
      recent.delete(oldestKey);
      if (oldest) {
        const oldBucketKey = roomBucketKey(oldest.projectId, oldest.entry.roomId);
        const oldBucket = recentByRoom.get(oldBucketKey);
        if (oldBucket) {
          oldBucket.delete(oldestKey);
          if (!oldBucket.size) {
            recentByRoom.delete(oldBucketKey);
            const keys = roomsByTerminal.get(oldest.entry.roomId);
            keys?.delete(oldBucketKey);
            if (keys && !keys.size) roomsByTerminal.delete(oldest.entry.roomId);
          }
        }
      }
    }
  }
  const read = (room, op, data) => memory.openProjectMemory(room.project, op, { terminalId: room.terminalId, ...data }, room.cwd);
  async function write(room, ...entries) {
    history.pageChanged?.(room.terminalId);
    return accepted(await memory.openProjectMemory(room.project, 'write', { entries }, room.cwd));
  }
  async function readOwner(room, query) {
    const result = await read(room, 'room-records', query);
    // A check of earlier mail leaves it queued on `notReady` (room-pending.cjs refresh); a send tells the owner.
    if (result?.available !== true) throw Object.assign(new Error('项目记录暂时读不了，这条留言没有发出，请稍后再试。'), { notReady: true });
    return result;
  }
  async function saved(projectId, terminalId, id) {
    const result = await readOwner(history.context(projectId, terminalId), { key: id, owner: true });
    return result.entries?.[0] ?? null;
  }
  function latest(room, id) {
    return recent.get(entryKey(room, id))?.entry ?? saved(room.project.id, room.terminalId, id);
  }
  async function sent({ projectId, terminalId }, id) {
    const room = history.context(projectId, terminalId), sentId = id.toLowerCase();
    // Accepted writes may still be in the durable queue.
    for (const item of recent.values()) {
      if (item.projectId === projectId && item.entry.speaker.kind === 'owner' && item.entry.id.toLowerCase() === sentId) return true;
    }
    return (await readOwner(room, { sentId })).exists === true;
  }
  async function load(room, query) {
    const { key, owner = false } = query;
    let local;
    if (owner) {
      local = recent.get(entryKey(room, key));
    } else {
      const bucket = recentByRoom.get(roomBucketKey(room.project.id, room.terminalId));
      if (bucket?.size) {
        const suffix = `:room:${key}`;
        for (const item of bucket.values()) {
          if (item.entry.id === key || item.entry.id.endsWith(suffix)) local = item;
        }
      }
    }
    const result = local ?? await read(room, 'room-records', query);
    const entries = local ? [local.entry] : result?.entries ?? [];
    if (query.replyTo && result?.replyDecisionKey) return [{ ...entries[0], replyDecisionKey: result.replyDecisionKey }];
    return entries;
  }
  async function revision(room, entry) {
    const previousId = recent.get(entryKey(room, entry.id))?.recordId ?? (await readOwner(room, { key: entry.id, owner: true })).recordId;
    return previousId ? { supersedesId: previousId } : undefined;
  }
  const feed = createRoomEntries({
    async save(room, entry, source, original) {
      const key = entryKey(room, entry.id, entry.speaker.kind === 'owner'), latest = recent.get(key);
      if (source?.updateDelivery) {
        if (latest && JSON.stringify(latest.entry) === JSON.stringify(entry)) return { accepted: true, changed: false };
        source = await revision(room, entry);
      }
      const exists = source?.recorded || source?.kind && (await read(room, 'room-records', { sourceId: source.id }))?.exists;
      const row = roomRecord(room.terminalId, entry, exists ? { ...source, projectionOnly: true } : source);
      if (recent.get(key)?.recordId === row.id) return { accepted: true, changed: false };
      if (!latest && entry.blocks?.[0]?.kind === 'dispatch' && await sameDispatch(room, load, entry)) {
        rememberRecent(key, { projectId: room.project.id, recordId: row.id, entry });
        return { accepted: true, changed: false };
      }
      // The new message and the superseded receipt share one memory batch, before any target is contacted.
      const updates = original ? [roomRecord(room.terminalId, original, await revision(room, original))] : [];
      if (entry.replyTo) stageReply(room, entry.id);
      if (!await write(room, row, ...updates)) return false;
      if (original) rememberRecent(entryKey(room, original.id), { projectId: room.project.id, recordId: updates[0].id, entry: original });
      rememberRecent(key, { projectId: room.project.id, recordId: row.id, entry, replyDecisionKey: source?.decisionKey });
      const said = saidByMember(entry, source, answersOwner);
      if (said && currentConversation(history, room.project.id, room.terminalId, entry.segmentId)) getObserver()?.hear?.(room.terminalId, said);
      return { accepted: true, changed: true };
    },
    load, currentConversation: (room, segmentId) => currentConversation(history, room.project.id, room.terminalId, segmentId),
    publish(packet) { send('room:entries', packet); },
    said: say,
    ownerMention(room, info) {
      if (info.key === `role:handback:${info.speaker.runId}` && !answersOwner(info.speaker.runId)) return;
      if (currentConversation(history, room.project.id, room.terminalId, room.segmentId)) getObserver()?.observe?.(room.project, room.terminalId, info);
    },
  });
  async function entries(room) {
    if (!room.segmentId) return { conversation: null, entries: [] };
    const earlierSegments = room.segmentIds.filter(id => id !== room.segmentId);
    // The history asks for one row more than is drawn here, so that it can take this page as its own.
    const reading = read(room, 'room-records', { segmentId: room.segmentId, earlierSegments, limit: PAGE_ROWS + 1 });
    const page = await (history.sharePage?.(room, reading) ?? reading);
    const stored = page?.rows ? { ...page, rows: page.rows.slice(0, PAGE_ROWS) } : page;
    // A read may span a switch. Its rows still belong to the requested chain.
    return {
      conversation: currentConversation(history, room.project.id, room.terminalId),
      entries: liveEntries(room, stored, recentByRoom.get(roomBucketKey(room.project.id, room.terminalId))),
    };
  }
  function forgetTerminal(terminalId) {
    const keys = roomsByTerminal.get(terminalId);
    if (!keys) return;
    roomsByTerminal.delete(terminalId);
    for (const bucketKey of keys) {
      const bucket = recentByRoom.get(bucketKey);
      if (!bucket) continue;
      for (const entryId of bucket.keys()) recent.delete(entryId);
      recentByRoom.delete(bucketKey);
    }
  }
  return { feed, read, write, sent, saved, latest, load, entries, forgetTerminal };
}

function sameDispatch(room, load, entry) {
  return load(room, { key: `dispatch:${entry.blocks[0].runId}` })
    .then(([stored]) => !!stored && JSON.stringify(stored.blocks) === JSON.stringify(entry.blocks));
}

const START_LIMIT = 60_000;

function createRoomStartWaits(checkTarget) {
  const pending = new Map();
  function resolve(item, ready) {
    clearTimeout(item.timer);
    pending.delete(item.id);
    item.resolve(ready);
  }
  function limit(item, ms) {
    item.timer = setTimeout(() => expire(item), ms);
    item.timer.unref?.();
  }
  // Time held until the computer has room is no part of the limit: it runs whole from the end of the wait (AgentCalls.noteResources).
  function expire(item) {
    let call;
    try { call = checkTarget(item.room, item.seat).session?.calls?.calls?.get(item.id); } catch { /* The conversation or its seat is gone. */ }
    item.held = !!call?.waitingFor;
    const left = call?.waitingFor ? START_LIMIT : (call?.heldUntil ?? -Infinity) + START_LIMIT - Date.now();
    if (left > 0) limit(item, Math.min(left, START_LIMIT));
    else resolve(item, false);
  }
  return {
    // True once the role has begun, also when it is over again. One stopped while it still waited for the computer never began: `stoppedWaiting`.
    wait(room, id, seat) {
      room = checkTarget(room, seat);
      const call = room.session?.calls?.calls?.get(id);
      if (call?.done || call && !call.unconfirmed) return !call.unconfirmed;
      const held = !!call?.waitingFor;
      if (pending.has(id)) return pending.get(id).promise;
      const item = { ...Promise.withResolvers(), id, seat, room, held, terminalId: room.terminalId };
      limit(item, START_LIMIT);
      pending.set(id, item);
      return item.promise;
    },
    observe(session, call) {
      const item = pending.get(call?.key);
      if (item && item.terminalId === session.terminalId && (call.done || !call.unconfirmed)) {
        resolve(item, !call.unconfirmed || item.held && call.heldUntil == null && { stoppedWaiting: true });
      }
    },
    forget(terminalId) {
      for (const item of pending.values()) if (item.terminalId === terminalId) resolve(item, false);
    },
  };
}

const runNeedsReceipt = run => Boolean(run.cwd && (['starting', 'running', 'waiting'].includes(run.state) || !run.session));

// Outside Git a receipt is found by its run's id: the lead's pane, whose bootstrap names the private folder too, may be closed.
// That bootstrap also tells that the app started anew since a run began; without it the run's age does.
const appStart = Date.now() - process.uptime() * 1000;
function inspectRoomRoster(integrationDir, runs) {
  if (!runs.some(runNeedsReceipt)) return runs;
  let dispatch;
  const loadDispatch = () => dispatch ??= require(path.join(integrationDir, 'dispatch.cjs'));
  const locations = new Map();
  return reconcileRoster(runs, {
    async readRun(run) {
      try {
        if (!locations.has(run.cwd)) locations.set(run.cwd, locateTeam(run.cwd, { details: true }));
        const { status, team } = await locations.get(run.cwd);
        if (!['found', 'outside_git'].includes(status)) return null;
        return await loadDispatch().readDetachedRun(loadDispatch().detachedRuns(run.cwd, false, team ?? runReceipts(run.id)), run.id, { appStart });
      } catch { return null; }
    },
  });
}

// `verdict` is undefined while the receipt does not say yet.
async function pollReceipt(run, stillCurrent, readReceipt, verdict, { now = Date.now, pause = delay } = {}) {
  const deadline = now() + 10_000;
  do {
    if (!stillCurrent()) return null;
    const result = verdict(await readReceipt(run.cwd, run.id).catch(() => null));
    if (result !== undefined) return result;
    if (now() >= deadline) return null;
    await pause(100);
  } while (true);
}

const confirmRoleStop = (run, stillCurrent, readReceipt, options) => pollReceipt(run, stillCurrent, readReceipt,
  receipt => receipt?.settled === true ? receipt.ended && receipt.executionExited === true ? receipt : null : undefined, options);
// A role closes its inbox before its process is done, and its seat is free after that. No receipt proves nothing.
const awaitRoleEnd = (run, stillCurrent, readReceipt) => pollReceipt(run, stillCurrent, readReceipt,
  receipt => receipt?.ended || receipt?.settled ? true : !receipt || receipt.gone ? false : undefined);

// The owner's message a run's inbox control carried, from the project record: the app may have started again since.
const OWNER_MARK = /^\[Agentrix\] 主人 @你（message_id=([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})）/;
async function recordedOwner(memory, project, { runId, controlId, cwd }) {
  const query = { runId, sessionId: null, messageIds: [controlId], types: ['intervention'] };
  const result = await memory.openProjectMemory(project, 'run-facts', query, cwd || project.path);
  const fact = result?.available && result.facts?.find(item => item.id === runId && item.messageId === controlId);
  return fact ? fact.room?.ownerMessageId ?? OWNER_MARK.exec(fact.text)?.[1] ?? null : null;
}

// The owner's runs of this computer that main has not let begin, one mark each on disk. Main takes the mark away just before a role may begin
// (features/resources/role-starts.cjs), so a run that is over with its mark still there never began, also when the app was gone meanwhile.
function createUnbegunRuns(directory, report) {
  const file = id => path.join(directory, 'unbegun-' + id);
  function drop(id) {
    if (!directory || !messageIdPattern.test(id)) return;
    try { fs.rmSync(file(id), { force: true }); }
    catch (error) {
      report(error);
      // A mark that cannot be removed must not say that the run never began.
      try { fs.writeFileSync(file(id), ''); } catch (failure) { report(failure); }
    }
  }
  // Heard until the process ends: a role let go while the app closes has begun as well.
  roleBegins.subscribe(drop);
  return { drop,
    async add(id) {
      if (!directory) return;
      try {
        await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
        await fsp.writeFile(file(id), id, { flag: 'wx', mode: 0o600 });
      } catch (error) { report(error); }
    },
    has: id => !!directory && fsp.readFile(file(id), 'utf8').then(text => text === id, () => false),
  };
}

const HELD_STOPPED = '角色在等电脑空出资源时被停下，没有收到消息，请再发一次。';
const HELD_OVER = '角色还在等电脑空出资源时，Kapelo 已关闭或角色已退出，所以没有启动，也没有收到消息，请再发一次。';
const HELD_UNSURE = '无法确认角色是否已经启动并收到消息。请先查看它的进展，再决定是否重发。';
const begun = (call, receipt, run) => call?.done && !call.unconfirmed || receipt?.started || receipt?.confirmedAt
  || run?.session || ['running', 'waiting', 'done'].includes(run?.state);

// The messages the inbox of a run at work holds, by run (false), and those in the brief of a start held for memory or CPU (true). A helper that
// ends its run refuses first what its inbox left unread; one that is killed, or whose SSH channel is lost, says nothing: its end, or its absence
// after a restart or reconnect, settles them. A held start that ends before it began never got its message.
const QUEUED_RUN_LIMIT = 512, QUEUED_SEGMENTS = 5;
function createQueuedDeliveries({ context, scope, read, readRun, lostDelivery, lose, unbegun, report }) {
  const queued = new Map(), signedEnds = new Map(), scanned = new Map();
  function note(room, { id }, deliveries) {
    for (const item of deliveries ?? []) {
      const start = heldStart(item);
      if (!start && !inInbox(item)) { queued.get(item.runId)?.ids.delete(id); continue; }
      const held = queued.get(item.runId) ?? { terminalId: room.terminalId, ids: new Map() };
      held.ids.set(id, start);
      bounded(queued, item.runId, held, QUEUED_RUN_LIMIT);
      // The run can end before the outcome of the send is saved.
      if (room.session?.calls?.calls?.get(item.runId)?.done) void check(room.project.id, room.terminalId, item.runId);
    }
  }
  async function unstarted(runId, call, receipt) {
    if (!await unbegun.has(runId)) return { status: 'unknown', reason: HELD_UNSURE };
    const stopped = ['lead', 'owner'].includes(call?.failure?.stoppedBy ?? receipt?.ended?.stoppedBy);
    return { status: 'failed', reason: stopped ? HELD_STOPPED : HELD_OVER };
  }
  async function settle(room, runId, held) {
    const call = room.session?.calls?.calls?.get(runId), local = room.project.kind !== 'ssh';
    if (call && !call.done) return;
    const starts = [...held.ids.values()].includes(true);
    if (signedEnds.has(runId) && !starts) return queued.delete(runId);
    const run = starts || !call?.cwd ? (await scope(room.project.id, room.terminalId)).runs.find(run => run.id === runId) : null;
    const cwd = call?.cwd ?? run?.cwd ?? room.cwd;
    const receipt = local || !call ? await readRun(room, cwd, runId) : null;
    const over = call?.done || receipt?.ended || receipt?.settled || receipt?.gone || local && receipt === null;
    if (!over) return;
    // Only the helper itself names its agent in the end it writes. Over SSH its refusals can be lost with the channel.
    const told = signedEnds.has(runId) || local && receipt?.ended?.agent;
    const disconnected = !local && (!call || call.failure?.stoppedBy === 'connection');
    for (const [ownerMessageId, start] of [...held.ids]) {
      const outcome = start ? !begun(call, receipt, run) && await unstarted(runId, call, receipt)
        : !told && await lostDelivery?.({ runId, cwd, ownerMessageId, local, disconnected });
      if (outcome) await lose(room.project.id, room.terminalId, ownerMessageId, runId, outcome);
    }
    if (starts) unbegun.drop(runId);
    if (queued.get(runId) === held) queued.delete(runId);
  }
  // Once for each conversation a pane is found in: what an earlier start of the app left queued.
  async function scan(room) {
    const conversation = conversationOf(room);
    if (!room.segmentId || scanned.get(room.terminalId) === conversation) return;
    for (const segmentId of room.segmentIds.slice(-QUEUED_SEGMENTS)) {
      const page = await read(room, 'room-records', { segmentId, limit: PAGE_ROWS });
      if (page?.available !== true) return;
      for (const { entry } of page.rows ?? []) if (entry.speaker?.kind === 'owner') note(room, entry, entry.deliveries);
    }
    bounded(scanned, room.terminalId, conversation, 256);
  }
  async function check(projectId, terminalId, runId) {
    try {
      const room = context(projectId, terminalId);
      if (!runId) await scan(room);
      for (const [id, held] of [...queued]) if (held.terminalId === terminalId && (!runId || id === runId)) await settle(room, id, held);
    } catch (error) { if (!isRoomClosed(error) && !error?.notReady) report(error); }
  }
  return { note, check,
    ended(projectId, terminalId, runId, event) {
      if (event?.version === 1 && event.type === 'dispatch-end') bounded(signedEnds, runId, true, 1024);
      if (queued.has(runId)) void check(projectId, terminalId, runId);
    },
    forgetTerminal(terminalId) {
      scanned.delete(terminalId);
      for (const [id, held] of queued) if (held.terminalId === terminalId) queued.delete(id);
    },
  };
}

function combineNotes(first, second) {
  if (!first) return second;
  if (!second) return first;
  return {
    text: `${first.text}\n\n${second.text}`,
    restore() { first.restore?.(); second.restore?.(); },
  };
}

const SSH_RUN_FILE = 'ssh-runs.json';
const LOCAL_RUN_LIMIT = 512;
const SSH_RUN_LIMIT = 512;
const SSH_RUN_MAX_BYTES = 512 * 1024;
const SSH_RUN_KEYS = ['id', 'projectId', 'terminalId', 'segmentId', 'seat', 'title', 'cwd', 'agent', 'readOnly', 'origin',
  'calledAt', 'observedStartAt', 'ownerMessageId', 'leadTask', 'endedAt'];
const SSH_RUN_OPTIONAL_STRINGS = ['projectId', 'seat', 'title', 'cwd', 'agent'];

function sanitizeStoredSshRun(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.terminalId !== 'string' || !raw.terminalId) return null;
  if (raw.origin !== 'owner' || typeof raw.ownerMessageId !== 'string' || !raw.ownerMessageId) return null;
  if (raw.segmentId !== undefined && (typeof raw.segmentId !== 'string' || !raw.segmentId)) return null;
  if (raw.readOnly !== undefined && typeof raw.readOnly !== 'boolean') return null;
  if (raw.calledAt !== undefined && !Number.isFinite(raw.calledAt)) return null;
  if (raw.observedStartAt !== undefined && !Number.isFinite(raw.observedStartAt)) return null;
  if (raw.endedAt !== undefined && raw.endedAt !== null && !Number.isFinite(raw.endedAt)) return null;
  for (const key of SSH_RUN_OPTIONAL_STRINGS) if (raw[key] !== undefined && typeof raw[key] !== 'string') return null;
  const clean = { id: raw.id, terminalId: raw.terminalId, origin: raw.origin, ownerMessageId: raw.ownerMessageId, ssh: true, restored: true };
  if (raw.segmentId !== undefined) clean.segmentId = raw.segmentId;
  for (const key of SSH_RUN_OPTIONAL_STRINGS) if (raw[key] !== undefined) clean[key] = raw[key];
  if (raw.readOnly !== undefined) clean.readOnly = raw.readOnly;
  if (raw.leadTask === true) clean.leadTask = true;
  if (raw.calledAt !== undefined) clean.calledAt = raw.calledAt;
  if (raw.observedStartAt !== undefined) clean.observedStartAt = raw.observedStartAt;
  if (raw.endedAt !== undefined) clean.endedAt = raw.endedAt;
  return clean;
}

const omitKeys = (run, keys) => Object.fromEntries(Object.entries(run).filter(([key]) => !keys.includes(key)));

function packSshRuns(runs, maxBytes, startBytes, hasExisting, skipOversized) {
  let used = startBytes, dropped = false;
  const kept = [];
  for (let i = runs.length - 1; i >= 0; i--) {
    const item = JSON.stringify(runs[i]);
    const itemBytes = Buffer.byteLength(item, 'utf8') + (kept.length || hasExisting ? 1 : 0);
    if (used + itemBytes > maxBytes) {
      dropped = true;
      if (skipOversized) continue;
      break;
    }
    used += itemBytes;
    kept.push(item);
  }
  return { kept, used, dropped };
}

function serializeSshRuns(runs, maxBytes = SSH_RUN_MAX_BYTES) {
  const prefix = '{"version":1,"runs":[', suffix = ']}';
  const baseBytes = Buffer.byteLength(prefix + suffix, 'utf8');
  const running = runs.filter(run => run.endedAt == null);
  const ended = runs.filter(run => run.endedAt != null);
  let packed = packSshRuns(running, maxBytes, baseBytes, false, true);
  if (packed.dropped) {
    const noTitle = packSshRuns(running.map(run => omitKeys(run, ['title'])), maxBytes, baseBytes, false, true);
    if (noTitle.kept.length > packed.kept.length) packed = noTitle;
    if (packed.dropped) {
      const compact = packSshRuns(running.map(run => omitKeys(run, ['title', 'cwd'])), maxBytes, baseBytes, false, true);
      if (compact.kept.length > packed.kept.length) packed = compact;
    }
  }
  const kept = [...packed.kept];
  if (!packed.dropped) kept.push(...packSshRuns(ended, maxBytes, packed.used, kept.length > 0, false).kept);
  kept.reverse();
  return `${prefix}${kept.join(',')}${suffix}`;
}

// Both the count and byte caps trim from the front. Preserve admission order within each group.
const endedFirst = (a, b) => Number(a.endedAt == null) - Number(b.endedAt == null);

// Desktop-owned SSH run bindings survive restarts so replayed events keep proved origin and ownerMessageId.
function createSshRunStore(directory, report = () => {}, { maxBytes = SSH_RUN_MAX_BYTES, limit = SSH_RUN_LIMIT } = {}) {
  const file = directory ? path.join(directory, SSH_RUN_FILE) : null;
  let pending = Promise.resolve();
  function load() {
    if (!file) return [];
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) return [];
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed?.version !== 1 || !Array.isArray(parsed.runs)) return [];
      return parsed.runs.map(sanitizeStoredSshRun).filter(Boolean).sort(endedFirst).slice(-limit);
    } catch (error) {
      if (error.code !== 'ENOENT') report(error);
      return [];
    }
  }
  function save(sshOwnerRuns) {
    if (!file) return Promise.resolve();
    const runs = [...sshOwnerRuns.values()].filter(run => run.ssh === true).sort(endedFirst).slice(-limit)
      .map(run => Object.fromEntries(SSH_RUN_KEYS.filter(key => run[key] !== undefined).map(key => [key, run[key]])));
    const payload = serializeSshRuns(runs, maxBytes);
    const next = pending.catch(() => {}).then(async () => {
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = `${file}.${randomUUID()}`;
      await fsp.writeFile(temporary, payload, { mode: 0o600, flag: 'wx' });
      try { await fsp.rename(temporary, file); }
      finally { await fsp.rm(temporary, { force: true }); }
    });
    pending = next.catch(report);
    return pending;
  }
  return { load, save, flush: () => pending };
}

// A live owner run follows the lead within its conversation, even before its first dispatch event.
const ownerSegment = (room, segmentId) => hasSegment(room, segmentId) ? room.segmentId : segmentId;

function createOwnerRunRegistry(sshRuns, { localLimit = LOCAL_RUN_LIMIT, sshLimit = SSH_RUN_LIMIT } = {}) {
  const local = new Map();
  const ssh = new Map(sshRuns.load().map(run => [run.id, run]));
  const forProject = kind => kind === 'ssh' ? ssh : local;
  function checkCapacity(kind, id) {
    const runs = forProject(kind);
    if (runs.has(id) || runs.size < (kind === 'ssh' ? sshLimit : localLimit)) return null;
    for (const run of runs.values()) if (run.endedAt != null) return run.id;
    throw new Error('进行中的任务已达上限，请等一些任务结束后再发。');
  }
  return {
    ssh, local, forProject, checkCapacity,
    forRoom(room) {
      const runs = forProject(room.project.kind);
      let roster;
      for (const run of runs.values()) {
        if (run.terminalId !== room.terminalId || run.restored || run.endedAt != null || run.segmentId === room.segmentId) continue;
        const segmentId = ownerSegment(room, run.segmentId);
        if (segmentId === run.segmentId) continue;
        // Project the live seat without changing the binding that proves where the owner sent the message.
        roster ??= new Map(runs);
        roster.set(run.id, { ...run, segmentId });
      }
      return roster ?? runs;
    },
    async admit(kind, run) {
      const isSsh = kind === 'ssh';
      const runs = forProject(kind), ended = checkCapacity(kind, run.id);
      if (ended !== null) runs.delete(ended);
      runs.set(run.id, isSsh ? { ...run, ssh: true } : run);
      if (isSsh) await sshRuns.save(ssh);
    },
    unadmit(kind, id) {
      if (forProject(kind).delete(id) && kind === 'ssh') return sshRuns.save(ssh);
    },
    get(id, terminalId) {
      const run = ssh.get(id) ?? local.get(id);
      return run && (!terminalId || run.terminalId === terminalId) ? run : null;
    },
    syncSsh(row) {
      const saved = ssh.get(row.id);
      if (!saved?.ssh) return;
      const nextEnded = row.endedAt ?? saved.endedAt;
      if (saved.segmentId === row.segmentId && saved.endedAt === nextEnded) return;
      saved.segmentId = row.segmentId;
      if (nextEnded != null) saved.endedAt = nextEnded;
      return sshRuns.save(ssh);
    },
    forgetTerminal(terminalId, { persistSsh = false, clearMemory = true } = {}) {
      for (const [id, run] of local) if (run.terminalId === terminalId) local.delete(id);
      let saved;
      if (persistSsh) {
        let removedSsh = false;
        const match = typeof persistSsh === 'function' ? persistSsh : () => true;
        for (const [id, run] of ssh) {
          if (run.terminalId !== terminalId || !match(run)) continue;
          ssh.delete(id);
          removedSsh = true;
        }
        if (removedSsh) saved = sshRuns.save(ssh);
      }
      if (clearMemory) {
        for (const [id, run] of ssh) if (run.terminalId === terminalId) ssh.delete(id);
      }
      return saved;
    },
    forgetLocalTerminal(terminalId) {
      for (const [id, run] of local) if (run.terminalId === terminalId) local.delete(id);
    },
    hasSshFor(terminalId) {
      for (const run of ssh.values()) if (run.terminalId === terminalId) return true;
      return false;
    },
    flush: () => sshRuns.flush?.() ?? Promise.resolve(),
  };
}

// The message ID lets recovery find the saved receipt. The marker name still binds the exact project, pane and run.
function createRoomRevocations(directory, write, report) {
  function marker(projectId, terminalId, id, runId) {
    const key = JSON.stringify([projectId, terminalId, id.toLowerCase(), runId]);
    return path.join(directory, 'revoked-' + createHash('sha256').update(key).digest('hex'));
  }
  async function save(room, id, runId) {
    try {
      if (await write(room, roomTargetRevocation(room.terminalId, id, runId))) return true;
      throw new Error('项目记录暂时无法保存送达状态。');
    } catch (error) {
      if (directory) {
        try {
          fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
          fs.writeFileSync(marker(room.project.id, room.terminalId, id, runId), id.toLowerCase(), { flag: 'wx', mode: 0o600 });
        } catch (failure) { if (failure.code !== 'EEXIST') report(failure); }
      }
      report(error);
      return false;
    }
  }
  async function revoked(room, id, runId) {
    if (!directory) return false;
    const file = marker(room.project.id, room.terminalId, id, runId);
    try { await fsp.lstat(file); }
    catch (error) {
      if (error.code === 'ENOENT') return false;
      report(error);
      return true;
    }
    if (await save(room, id, runId)) await fsp.rm(file, { force: true }).catch(report);
    return true;
  }
  // A persisted failed receipt denies replies itself, including after the pane has gone away.
  async function settled(projectId, entry) {
    if (!directory) return;
    for (const item of entry.deliveries) {
      if (item.status === 'failed' && item.runId) await fsp.rm(marker(projectId, entry.roomId, entry.id, item.runId), { force: true }).catch(report);
    }
  }
  return { save, revoked, settled };
}

function createRoomMessages({ feed, load, read, write }, checkTarget, notes, getObserver, ownerRuns, clearBrokerImages, directory, report = () => {}) {
  const messages = new Map();
  const revocations = createRoomRevocations(directory, write, report);
  function remember(room, entry) {
    const message = { terminalId: room.terminalId, segmentId: entry.segmentId, at: entry.at, targets: new Map() };
    bounded(messages, entryKey(room, entry.id), message, 512);
    return message;
  }
  async function authorize(room, messageId, runId, { retry, launch } = {}) {
    let message = messages.get(entryKey(room, messageId));
    if (!message) {
      const [entry] = await load(room, { key: messageId, owner: true });
      if (entry?.speaker.kind !== 'owner' || entry.roomId !== room.terminalId || entry.id.toLowerCase() !== messageId.toLowerCase()) return false;
      if (!hasSegment(room, entry.segmentId)) return false;
      message = remember(room, entry);
    }
    if (message.targets.get(runId) === false) return false;
    // A reservation never proves delivery. A direct send can wait until startup succeeds to reserve.
    message.targets.set(runId, null);
    const args = [room.terminalId, message.segmentId, messageId, runId, message.at];
    const persist = () => write(room, roomTargetRecord(...args, true));
    const handoff = async () => {
      try {
        if (!await write(room, roomTargetHandoff(...args))) throw new Error('项目记录暂时无法保存送达状态。');
      } catch (error) { report(error); }
    };
    const activate = () => {
      if (message.targets.get(runId) !== null) return message.targets.get(runId);
      const submitted = handoff();
      message.targets.set(runId, submitted);
      return submitted;
    };
    if (!retry && !launch) return { write: persist, activate };
    try { return await persist() && { activate }; }
    catch (error) {
      if (!retry) throw error;
      report(error);
      return false;
    }
  }
  async function revoke(room, messageId, runId) {
    const targets = messages.get(entryKey(room, messageId))?.targets;
    const handoff = targets?.get(runId);
    if (handoff === false) return;
    targets?.set(runId, false);
    // Deny live replies immediately, and order the durable revocation after the channel evidence.
    await handoff;
    return revocations.save(room, messageId, runId);
  }
  return { authorize, revoke, settled: revocations.settled,
    isRevoked: (room, messageId, runId) => messages.get(entryKey(room, messageId))?.targets.get(runId) === false,
    ...createRoomAdmission(ownerRuns, checkTarget, authorize, revoke, clearBrokerImages),
    async provesTarget(room, messageId, runId, entry, hasPending) {
      if (entry?.roomId !== room.terminalId || typeof entry.segmentId !== 'string' || !entry.segmentId) return false;
      const saved = messages.get(entryKey(room, messageId));
      if (saved?.segmentId === entry.segmentId && saved.at === entry.at && saved.targets.has(runId)) return !!saved.targets.get(runId);
      if (await revocations.revoked(room, messageId, runId)) return false;
      const pending = entry.deliveries === undefined && await hasPending?.(messageId.toLowerCase());
      const proof = await read(room, 'room-records', { segmentId: entry.segmentId, target: { messageId, runId, at: entry.at, pending } });
      // A live reply still needs positive proof. Recovery must keep the candidate until the lookup succeeds.
      return proof?.available === true ? proof.proved === true : null;
    },
    async record(room, entry, waiting = [], original) {
      if (!room.segmentId) throw new Error('这里还没有开始对话。请先启动总指挥，再发消息。');
      const release = notes.reserve(room, entry, waiting);
      let saved = false;
      try { saved = await feed.put(room, entry, undefined, original); }
      finally { if (!saved) release?.(); }
      if (!saved) return false;
      remember(room, entry);
      getObserver()?.clear?.(room.terminalId, { withLead: entry.withLead === true }, entry.id);
      return true;
    },
    async completeTargets(room, entry, deliveries) {
      // Refuse rejected runs even while the receipt write is pending.
      const targets = messages.get(entryKey(room, entry.id))?.targets;
      for (const item of deliveries) if (item.status === 'failed' && targets?.get(item.runId)) await revoke(room, entry.id, item.runId);
      notes.delivered(room, entry, deliveries);
      const updated = { ...entry, deliveries, ...(deliveries.every(item => item.status === 'failed') && { delivery: 'failed' }) };
      if (!await feed.put(room, updated, { updateDelivery: true })) throw new Error('项目记录暂时无法保存送达状态。');
      if (!deliveries.some(pendingDelivery)) await revocations.settled(room.project.id, updated);
    },
    forgetTerminal(terminalId) {
      for (const [id, msg] of messages) if (msg.terminalId === terminalId) messages.delete(id);
    },
  };
}

function createRoomAdmission(ownerRuns, checkTarget, authorize, revoke, clearBrokerImages) {
  return {
    async admit(room, run) {
      let authorized = false;
      try {
        // Check before issuing a proof and again at admission in case a concurrent launch took the last slot.
        ownerRuns.checkCapacity(room.project.kind, run.id);
        const attempt = room.launchAttempt;
        authorized = await authorize(room, run.ownerMessageId, run.id, { launch: true, retry: attempt?.retry });
        if (!authorized) {
          if (attempt?.retry) attempt.cancelled = true;
          return false;
        }
        if (attempt?.claim && room.project.kind !== 'ssh' && !await attempt.claim({ candidateRunId: run.id })) attempt.cancelled = true;
        if (attempt?.cancelled) {
          await revoke(room, run.ownerMessageId, run.id);
          return false;
        }
        const latest = checkTarget(room, run.seat);
        await ownerRuns.admit(room.project.kind, { ...run, projectId: room.project.id, segmentId: latest.segmentId, terminalId: room.terminalId });
        if (attempt) {
          attempt.binding = ownerRuns.get(run.id, room.terminalId);
          if (!attempt.binding) throw new Error(ROOM_CLOSED);
          attempt.binding.activate = authorized.activate;
        }
        return true;
      } catch (error) {
        if (authorized) {
          if (room.launchAttempt) room.launchAttempt.failedRunId = run.id;
          await revoke(room, run.ownerMessageId, run.id);
        }
        clearBrokerImages?.(room, run.id);
        throw error;
      }
    },
    async unadmit(room, run) {
      if (room.launchAttempt) room.launchAttempt.failedRunId = run.id;
      const revoked = run.ownerMessageId && revoke(room, run.ownerMessageId, run.id);
      clearBrokerImages?.(room, run.id);
      await Promise.all([revoked, ownerRuns.unadmit(room.project.kind, run.id)]);
    },
  };
}

// Admission persists a binding before launch. Keep this attempt private to one target, including on a resume fallback.
function createTrackedLaunch(deps) {
  function checkLaunch(room, seat) {
    const latest = deps.checkTarget(room, seat);
    const { role, bootstrapFile, sessionKey } = room.launchAttempt;
    const next = latest.roles.find(item => item.id === seat);
    // The local helper pins its arguments before waiting for the registry lock. Prepare them
    // again only if the actual launch inputs changed, before any helper or SSH request starts.
    const local = latest.project.kind !== 'ssh';
    if (role.agent !== next.agent || role.access !== next.access || role.name !== next.name || local &&
      (role.model !== next.model || bootstrapFile !== latest.session?.bootstrapFile || sessionKey !== latest.session?.sessionKey)) {
      throw Object.assign(new Error('窗格会话已变化，请重试。'), { prepareAgain: true });
    }
    return latest;
  }
  const launch = createRoomLaunch({ ...deps, checkTarget: checkLaunch, remoteLaunch: deps.remoteLaunch && (async (room, payload) => {
    const attempt = room.launchAttempt;
    if (attempt.claim && !await attempt.claim({ candidateRunId: payload.runId })) {
      attempt.cancelled = true;
      return { status: 'failed' };
    }
    return submitRemote(() => checkLaunch(room, attempt.role.id), 'dispatch-launch', payload.runId, payload.messageId,
      latest => deps.remoteLaunch(latest, payload), () => { attempt.handoff = attempt.binding.activate(); });
  }) });
  return async function begin(room, role, request, claim, retry) {
    room = deps.checkTarget(room, role.id);
    role = room.roles.find(item => item.id === role.id);
    const launchAttempt = { claim, retry, role, bootstrapFile: room.session?.bootstrapFile, sessionKey: room.session?.sessionKey };
    try {
      const result = await launch({ ...room, launchAttempt }, role, request);
      if (launchAttempt.cancelled) return null;
      if (result.runId && room.project.kind !== 'ssh') await launchAttempt.binding.activate();
      await launchAttempt.handoff;
      return launchAttempt.failedRunId ? { ...result, failedRunId: launchAttempt.failedRunId } : result;
    } catch (error) {
      // Local beforeLaunch throws on a cancelled admission. SSH returns a non-start result above.
      if (launchAttempt.cancelled) return null;
      if (!error.prepareAgain) {
        if (launchAttempt.failedRunId && error && typeof error === 'object') error.failedRunId ??= launchAttempt.failedRunId;
        throw error;
      }
      return begin(room, role, request, claim, retry);
    } finally {
      if (launchAttempt.binding) {
        delete launchAttempt.binding.activate;
        delete launchAttempt.binding.signed;
      }
    }
  };
}

function createTargetCheck(context) {
  return (room, seat, runId) => {
    const latest = context(room.project.id, room.terminalId);
    if (!hasSegment(latest, room.submittedSegmentId ?? room.segmentId)) throw new Error('这里已经换成新的对话，消息没有发出。');
    if (!latest.conductor) throw Object.assign(new Error('指挥家模式已关闭，不能 @ 角色。打开指挥家模式后再发。'), { conductorOff: true });
    const call = runId && latest.session?.calls?.calls?.get(runId);
    const ids = latest.roles.map(role => role.id);
    seat = seatOf(seat, ids);
    const unknown = runId && latest.project.kind === 'ssh' && !call;
    const lost = runId && !latest.includesRun({ id: runId }) || unknown || call && seatOf(call.seat ?? call.declaredSpelling, ids) !== seat;
    const refusal = seatRefusal(latest, seat) ?? (unknown && !latest.session ? NO_LEAD : lost ? RUN_LOST : null);
    if (refusal || call?.done) throw Object.assign(new Error(refusal ?? RUN_ENDED), { runEnded: !refusal });
    return { ...room, ...latest };
  };
}

async function blockedWriter(room, prior, remoteWriters) {
  const cwd = prior?.cwd ?? room.cwd;
  if (room.project.kind !== 'ssh') return blockingWriter(await writerBoard(cwd), room);
  const result = await remoteWriters?.(room, cwd).catch(() => null);
  if (!result || result.uncertain || !Array.isArray(result.writers)) return { uncertain: true };
  return blockedByOf(result.writers[0], room);
}

function isTerminalClosed(history, projectId, terminalId) {
  if (!projectId) return false;
  try {
    const room = history.context(projectId, terminalId);
    return projectId === terminalId && room.project?.primaryTerminalClosed === true;
  } catch (error) { return isRoomClosed(error); }
}

function createSshForget(history, ownerRuns, report) {
  let disposed = false;
  const paneProjects = new Map(), pending = new Map(), settling = new Set();
  function runSettle(terminalId, entry) {
    if (pending.get(terminalId) === entry) pending.delete(terminalId);
    const checked = new Map();
    const closedFor = run => {
      const projectId = run.projectId || entry.fallback;
      if (!projectId) return false;
      if (!checked.has(projectId)) checked.set(projectId, isTerminalClosed(history, projectId, terminalId));
      return checked.get(projectId);
    };
    let task;
    try {
      const saved = ownerRuns.forgetTerminal(terminalId, { persistSsh: closedFor, clearMemory: disposed });
      if (saved && !ownerRuns.hasSshFor(terminalId)) paneProjects.delete(terminalId);
      task = Promise.resolve(saved);
    } catch (error) { task = Promise.reject(error); }
    task = task.catch(report).finally(() => { settling.delete(task); });
    entry.task = task;
    settling.add(task);
    return task;
  }
  return {
    remember(projectId, terminalId) {
      paneProjects.delete(terminalId);
      bounded(paneProjects, terminalId, projectId, 256);
    },
    forget(terminalId) {
      if (disposed || !ownerRuns.hasSshFor(terminalId)) {
        paneProjects.delete(terminalId);
        ownerRuns.forgetTerminal(terminalId);
        return;
      }
      ownerRuns.forgetLocalTerminal(terminalId);
      const fallback = history.projectIdOf?.(terminalId) || paneProjects.get(terminalId) || null;
      const existing = pending.get(terminalId);
      if (existing && !existing.task) {
        existing.fallback ||= fallback;
        return existing.promise;
      }
      const entry = { fallback, task: null, promise: null };
      // terminal:close removes the pane right after disposal; app quit leaves panes open.
      entry.promise = Promise.resolve().then(() => entry.task ?? runSettle(terminalId, entry));
      pending.set(terminalId, entry);
      return entry.promise;
    },
    dispose() {
      disposed = true;
      for (const [terminalId, entry] of [...pending]) if (!entry.task) runSettle(terminalId, entry);
      paneProjects.clear();
      return Promise.all([...settling, ownerRuns.flush()]).then(() => {});
    },
  };
}

function createRoomHost({ history, memory, routing, memberPresence, integrationDir, send, intervene, stop, readReceipt, report, translate, previewImage,
  ownerDecision = null, claimModeNote = null, remoteLaunch = null, remoteWriters = null, remoteReceipt: readRemoteReceipt = null,
  remoteImages: uploadRemoteImages = null, stashImages: stashBrokerImages = null, clearImages: clearBrokerImages = null }) {
  let decisionObserver = ownerDecision;
  const ownerRuns = createOwnerRunRegistry(createSshRunStore(history.pendingDirectory, report)), notes = createRoomNotes(history, report, translate);
  const storage = createRoomStorage(history, memory, send, notes, () => decisionObserver, id => observations.answersOwner(id));
  const { feed, read, write, entries, sent, saved } = storage, observed = new Map(), sshForget = createSshForget(history, ownerRuns, report);
  const context = (projectId, terminalId) => {
    const room = history.context(projectId, terminalId);
    sshForget.remember(projectId, terminalId);
    const includesRun = run => {
      const known = observed.get(run.id);
      const segment = known?.terminalId === terminalId ? known.segmentId : ownerRuns.get(run.id, terminalId)?.segmentId ?? run.segmentId;
      return !segment || hasSegment(room, segment);
    };
    return { ...room, includesRun, ...teamFor(room, routing(), memberPresence), provesTarget: (id, runId, entry) => messages.provesTarget(room, id, runId, entry, hasPending) };
  };
  const current = room => {
    const latest = history.context(room.project.id, room.terminalId);
    return latest.session === room.session && latest.segmentId === room.segmentId;
  };
  const checkTarget = createTargetCheck(context);
  const starts = createRoomStartWaits(checkTarget);
  const messages = createRoomMessages(storage, checkTarget, notes, () => decisionObserver, ownerRuns, clearBrokerImages, history.pendingDirectory, report);
  const unbegun = createUnbegunRuns(history.pendingDirectory, report);
  const ownerRun = (id, session) => ownerRuns.get(id, session?.terminalId) ?? ownerRunBinding(session, id);
  // A run the owner ended to let it carry on goes on with a task of the lead's (leadTask), unless the owner had started that task too.
  const isOwnerRun = (id, session) => { const run = ownerRun(id, session); return !!run && !run.leadTask; };
  const leadTask = (room, id) => !isOwnerRun(id, room.session);
  const launch = createTrackedLaunch({ leadTask, integrationDir, report, translate, current, checkTarget, remoteLaunch, uploadRemoteImages,
    stashBrokerImages, clearBrokerImages,
    async admit(room, run) {
      const admitted = await messages.admit(room, run);
      if (admitted && room.project.kind !== 'ssh') await unbegun.add(run.id);
      return admitted;
    },
    unadmit(room, run) { unbegun.drop(run.id); return messages.unadmit(room, run); } });
  const roomClosed = (projectId, terminalId) => {
    try { history.context(projectId, terminalId); return false; } catch (error) { return isRoomClosed(error); }
  };
  async function scope(projectId, terminalId) {
    let room;
    try { room = context(projectId, terminalId); }
    catch (error) { throw isRoomClosed(error) ? Object.assign(error, { roomClosed: true }) : error; }
    const registered = await registeredRuns(room);
    const stored = await read(room, 'room-records', { runSegments: room.segmentIds, registeredIds: registered.map(run => run.id) });
    const runs = rosterRuns(room, stored?.runs ?? [], registered, ownerRuns.forRoom(room), stored?.registered);
    return { ...room, runs: integrationDir && room.project.kind !== 'ssh' ? await inspectRoomRoster(integrationDir, runs) : runs };
  }
  const receiptReader = room => async (cwd, id) => room?.project?.kind === 'ssh' ? readRemoteReceipt?.(room, cwd, id) ?? null : readReceipt(cwd, id);
  const { hasPending, controlOwner, refuseDelivery, loseDelivery, ...api } = createRoomSend({
    scope, roomClosed, pendingDirectory: history.pendingDirectory, report, uploadRemoteImages,
    saveFile: (room, run, name, data) => room.project.kind === 'ssh' ? uploadToServer(room.session?.remoteConnection, name, data) : saveBesideRole(integrationDir, run, name, data),
    blockedWriter: (room, prior) => blockedWriter(room, prior, remoteWriters),
    carryOnScope: createCarryOnCheck({ integrationDir, remoteWriters }),
    sent, saved, recovered: notes.delivered, latest: storage.latest,
    record: messages.record, authorize: messages.authorize, revoke: messages.revoke, settled: messages.settled,
    async completeTargets(room, entry, deliveries) { await messages.completeTargets(room, entry, deliveries); inboxes.note(room, entry, deliveries); },
    intervene, launch, awaitStart: starts.wait, stop, current, checkTarget, translate, previewImage,
    confirmStop: (run, stillCurrent, room) => confirmRoleStop(run, stillCurrent, receiptReader(room)),
    awaitEnd: (room, run) => awaitRoleEnd(run, () => current(room), receiptReader(room)),
  });
  // Given the bootstrap, a local read also judges a run whose helper is gone (dispatch-intake.cjs readRoleReceipt).
  const inboxes = createQueuedDeliveries({ context, scope, read, report, unbegun, lose: loseDelivery, lostDelivery: intervene?.lostDelivery,
    readRun: (room, cwd, id) => room.project.kind === 'ssh' ? readRemoteReceipt?.(room, cwd, id) : readReceipt(cwd, id, room.session?.bootstrapFile) });
  const syncOwnerRun = row => {
    const local = ownerRuns.local.get(row.id);
    if (local && row.endedAt != null) local.endedAt = row.endedAt;
    return ownerRuns.syncSsh(row);
  };
  const observations = createRoomObservations({
    observed, context, read, write, load: storage.load, feed, ownerRun, syncOwnerRun,
    report, say: notes.say, stageReply: notes.stageReply, isRevoked: messages.isRevoked,
  });
  function forgetTerminal(terminalId) {
    starts.forget(terminalId); inboxes.forgetTerminal(terminalId); notes.forgetTerminal(terminalId); storage.forgetTerminal(terminalId);
    const sshCleanup = sshForget.forget(terminalId);
    messages.forgetTerminal(terminalId); clearBrokerImages?.({ terminalId }); observations.forgetTerminal(terminalId);
    const mail = api.forgetTerminal(terminalId).catch(report);
    return sshCleanup ? Promise.all([mail, sshCleanup]).then(() => {}) : mail;
  }
  return { ...api, ...observations, forgetTerminal,
    async refreshRoom(projectId, terminalId) {
      await api.refreshRoom(projectId, terminalId);
      await inboxes.check(projectId, terminalId);
    },
    dispose() { const cleanup = sshForget.dispose(); notes.flush(); api.dispose(); return cleanup; },
    observe(project, session, call, event) {
      starts.observe(session, call);
      if (call?.done) {
        void api.refreshRoom(project.id, session.terminalId).catch(report);
        inboxes.ended(project.id, session.terminalId, call.key, event);
      }
      return observations.observe(project, session, call, event);
    },
    // A run gave a message back unread after its inbox had taken it (dispatch-intake.cjs).
    async messageRefused(project, terminalId, { reason, agent, ...control }) {
      const id = controlOwner(control.runId, control.controlId) ?? (project.kind === 'ssh' ? null : await recordedOwner(memory, project, control));
      if (!id) return;
      const words = intervene.refusalReason?.(reason, agent, project.kind !== 'ssh') ?? '角色没有收下这条消息，请稍后再发。';
      await refuseDelivery(project.id, terminalId, id, control.runId, words).catch(error => { if (error?.roomClosed !== true) throw error; });
    },
    entries: (projectId, terminalId) => entries(context(projectId, terminalId)),
    // The part of the conversation a change of the team is shown in, or null before it has begun. A closed pane throws.
    teamOrigin(projectId, terminalId) {
      const { segmentId, lead: speaker } = history.context(projectId, terminalId);
      return segmentId ? { segmentId, speaker } : null;
    },
    teamHolds: (projectId, terminalId, segmentId) => !!currentConversation(history, projectId, terminalId, segmentId),
    teamChange: (projectId, terminalId, { segmentId, ...change }) => feed.teamChange({ ...context(projectId, terminalId), segmentId }, change),
    claimNote: (projectId, terminalId) => combineNotes(claimModeNote?.(projectId, terminalId) ?? null, notes.claimNote(projectId, terminalId)),
    // Where the owner's answer to a member goes: the run that asked while several copies of the member work, else the member; null for one that is gone.
    async answerTarget(projectId, terminalId, { seatId, runId }) {
      const room = context(projectId, terminalId), seat = seatId && seatOf(seatId, room.roles.map(role => role.id));
      if (!room.conductor || !seat || seatRefusal(room, seat)) return null;
      const { running = [] } = (await api.members(projectId, terminalId)).find(member => member.seat === seat) ?? {};
      return running.length > 1 && running.some(run => run.runId === runId) ? { runId } : { seat };
    },
    isOwnerRun,
    isPassThrough: (id, session) => !ownerRun(id, session) && !!passThroughBinding(session, id),
    setOwnerDecisionObserver(next) { decisionObserver = next; },
  };
}

const STOP_SOURCES = new Set(['lead', 'owner', 'connection']);
const stopSource = (call, event) => [call?.failure?.stoppedBy, event?.stoppedBy].find(value => STOP_SOURCES.has(value)) ?? null;
const nextSummary = row => typeof row?.title === 'string' && row.title.trim() ? { runId: row.id, title: row.title.trim() } : null;

const isAfterRun = (later, earlier) => Number.isSafeInteger(later?.startedAt) && Number.isSafeInteger(earlier?.startedAt)
  && (later.startedAt > earlier.startedAt || later.startedAt === earlier.startedAt && later.order > earlier.order);

function taskLinks(observations, feed, report) {
  const recordOf = item => {
    const { rows: _rows, lead: _lead, terminalId: _terminalId, original: _original, order: _order,
      finished: _finished, fallback: _fallback, hadEnded: _hadEnded, startSeen: _startSeen, answersOwner: _answersOwner, ...record } = item;
    return record;
  };
  const findNextRun = item => {
    if (!item.taskId) return null;
    const candidates = [...observations.values()].filter(other => other.terminalId === item.terminalId && other.id !== item.id
      && other.taskId === item.taskId && isAfterRun(other, item));
    candidates.sort((a, b) => a.startedAt - b.startedAt || a.order - b.order);
    return nextSummary(candidates[0]);
  };
  // Backfill `next` onto the most recent stopped run of the same task once its replacement run begins.
  function linkStoppedTask(room, row) {
    const next = nextSummary(row);
    if (!row.taskId || !next) return;
    const stopped = [...observations.values()].filter(item => item.terminalId === room.terminalId && item.id !== row.id
      && item.taskId === row.taskId && item.state === 'stopped' && !item.stop?.next && isAfterRun(row, item));
    const prior = stopped.sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt) || b.order - a.order)[0];
    if (!prior) return;
    const link = (prior.rows ?? Promise.resolve()).catch(report).then(async () => {
      if (observations.get(prior.id) !== prior || prior.state !== 'stopped' || !prior.stop || prior.stop.next) return;
      prior.stop = { ...prior.stop, next };
      await feed.run(prior.original, recordOf(prior));
    });
    prior.rows = link.finally(() => { if (prior.rows === link) prior.rows = null; });
    return link;
  }
  return { recordOf, linkStoppedTask, findNextRun };
}

function createRunOrigins({ read, write, load, report }) {
  const opening = new Map();
  async function confirmLaunch(room, binding) {
    // Only the local signed run list survives a restart as evidence of the exact brief.
    // An SSH pre-booking alone cannot establish that dispatch-launch was sent.
    if (room.project.kind === 'ssh' || binding.ssh || !binding.ownerMessageId) return;
    if (binding.activate) return binding.activate();
    const [entry] = await load(room, { key: binding.ownerMessageId, owner: true });
    if (entry?.roomId !== room.terminalId || !entry.segmentId || entry.delivery === 'failed') return;
    if (entry.deliveries && (!Array.isArray(entry.deliveries) ||
      !entry.deliveries.some(item => item && (pendingDelivery(item) || item.status === 'unknown' && !item.runId)))) return;
    const proof = roomTargetHandoff(room.terminalId, entry.segmentId, entry.id, binding.id, entry.at);
    if (!await write(room, proof)) throw new Error('项目记录暂时无法保存送达状态。');
    return binding.seat;
  }
  async function firstObservation(room, id, binding, launch) {
    let saved;
    try { saved = await read(room, 'room-records', { observedRunId: id }); }
    catch (error) { report(error); saved = { available: false }; }
    if (saved?.segmentId) return saved;
    if (binding?.segmentId) return { segmentId: binding.segmentId };
    if (binding?.ownerMessageId) {
      const [owner] = await load(room, { key: binding.ownerMessageId, owner: true });
      return owner?.roomId === room.terminalId ? { segmentId: owner.segmentId } : null;
    }
    return saved?.available === false ? saved : launch;
  }
  async function originalRun(room, call, event, direct) {
    const key = entryKey(room, call.key, false), prior = opening.get(key);
    // A live declaration supplies a possible origin only. A stored segment takes precedence,
    // even if the first successful read happens at start or end, after the pane has moved on.
    const live = !call.roomOwner && !room.session.calls?.replaying && (event?.version !== 1 || event.type === 'dispatch-declared' || event.unconfirmed);
    const launch = prior ? prior.launch : live ? { segmentId: room.segmentId, lead: room.lead } : null;
    const look = () => firstObservation(room, call.key, direct, launch);
    const first = prior ? prior.first.then(result => result?.available === false ? look() : result) : look();
    const entry = { first, launch, terminalId: room.terminalId };
    bounded(opening, key, entry, 1024);
    let result;
    try { result = await first; }
    finally { if (result?.available !== false && opening.get(key) === entry) opening.delete(key); }
    return result;
  }
  function forgetOrigins(terminalId) {
    for (const [key, entry] of opening) if (entry.terminalId === terminalId) opening.delete(key);
  }
  return { confirmLaunch, originalRun, forgetOrigins };
}

const hasStartSeen = (prior, row, call, event) => prior?.startSeen === true
  || event?.type === 'dispatch-start' && !event.unconfirmed
  || !row.endedAt && row.state !== 'starting'
  || call.unconfirmed === false || !!call.sessionId;

async function finishObservedRun({ read, write, load, feed, say, stageReply, isRevoked, report }, room, row, known, call, event, direct,
  { recordReplay, noticeReplay, alreadyNoticed, markNoticed }, findNextRun) {
  let saved;
  try { saved = await read(room, 'room-handback', { runId: row.id }); }
  catch (error) { report?.(error); saved = { available: false }; }
  if (saved?.available === false) return { available: false };
  const remoteAnswer = room.project.kind === 'ssh' ? event?.answer : undefined;
  const facts = handback(saved, event, remoteAnswer,
    row.state === 'failed' ? call.failure : null, { remote: room.project.kind === 'ssh', agent: row.agent ?? call.sourceAgent });
  known.taskId ??= saved?.taskId ?? saved?.run?.task_id ?? null;
  delete known.handback;
  delete known.stop;
  delete known.question;
  // A run stopped midway reports nothing: its record is the change of task, with the files it left in the working tree.
  if (row.state === 'stopped') {
    const by = stopSource(call, event), next = saved?.next ?? findNextRun(known);
    known.stop = { changedFiles: facts.changedFiles, ...(by ? { by } : {}), ...(next ? { next } : {}) };
  } else known.handback = facts;
  if (known.handback?.needsDecision) {
    known.question = { id: 'lead', at: row.endedAt, text: known.handback.decisionText || '角色有待总指挥决定的事项。', awaiting: 'lead' };
    delete known.handback.decisionText;
  }
  const answer = facts.summary.trim().slice(0, 3800);
  const rawAnswer = (saved?.run?.answer_text ?? (typeof remoteAnswer === 'string' ? remoteAnswer : '')).trim();
  let replyTo = direct?.ownerMessageId ?? row.ownerMessageId, startSeen = known.startSeen;
  const unconfirmedFailure = row.state === 'failed' && (call.failure?.reason ?? event?.reason) === 'unconfirmed' && !rawAnswer;
  if (unconfirmedFailure && !startSeen && !replyTo) {
    let stored;
    try { stored = await read(room, 'room-records', { runSegments: room.segmentIds }); }
    catch (error) { report?.(error); stored = { available: false }; }
    if (stored?.available === false) return { available: false };
    const priorRun = stored?.runs?.find(run => run.id === row.id);
    if (priorRun) {
      if (priorRun.session || ['running', 'waiting', 'done', 'stopped'].includes(priorRun.state)) startSeen = true;
      if (priorRun.ownerMessageId) replyTo = priorRun.ownerMessageId;
      if (priorRun.ownerStarted) known.ownerStarted = true;
    }
  }
  const [owner] = replyTo && (row.state === 'failed' || answer && direct?.readOnly === false) ? await load(room, { key: replyTo, owner: true }) : [];
  const failedOnLaunch = unconfirmedFailure && !startSeen
    && (owner?.deliveries?.some(item => item?.runId === row.id && item.status === 'failed') || replyTo && isRevoked?.(room, replyTo, row.id));
  if (failedOnLaunch) {
    delete known.handback;
    delete known.question;
    if (known.ownerStarted && !recordReplay) {
      await write(room, roomRunRecord(room.terminalId, { ...row, ownerStarted: true, ...(replyTo && { ownerMessageId: replyTo }) }));
    }
    known.finished = true;
    return;
  }
  // The lead is told of its own task by the notice of the run's end, and by that alone.
  const origin = owner && answer && !direct?.leadTask && { ...room, segmentId: owner.segmentId }, id = 'end:' + row.id;
  // Save the end before making its notice claimable. As with a reply, a staged notice
  // survives an interruption here, while a claimed notice stays gone on replay.
  if (origin && !alreadyNoticed) {
    if (!noticeReplay) stageReply?.(origin, id);
    if (known.ownerStarted && !recordReplay) await write(room, roomRunRecord(room.terminalId, row));
    say(origin, { id, at: row.endedAt, from: row.speaker, to: room.lead, text: answer }, noticeReplay);
    markNoticed();
  } else if (known.ownerStarted && !recordReplay) {
    await write(room, roomRunRecord(room.terminalId, row));
  }
  if (answer && row.state === 'done' && replyTo && !direct?.leadTask) {
    const replied = await feed.message(room, { id: row.id, at: row.endedAt, kind: 'owner-reply', replyTo, text: answer,
      runId: row.id, decisionKey: `role:handback:${row.id}`, from: { runId: row.id, seat: row.seat } }, row.speaker, { kind: 'owner' });
    if (replied && !known.handback.needsDecision && !known.handback.needsApproval && !known.handback.changedFiles) delete known.handback;
  }
  known.finished = true;
}

function createRoomObservations(deps) {
  const { context, write, feed, ownerRun, syncOwnerRun, report, observed: observations = new Map() } = deps;
  const { recordOf, findNextRun, linkStoppedTask } = taskLinks(observations, feed, report);
  const { confirmLaunch, originalRun, forgetOrigins } = createRunOrigins(deps);
  const noticedEnds = new Map();
  let seq = 0;
  async function observe(project, session, call, event) {
    if (!call?.dispatch) return;
    const room = context(project.id, session.terminalId);
    if (!room.segmentId || room.session !== session) return;
    const direct = ownerRun(call.key, session)
      ?? (project.kind === 'ssh' ? call.toOwner === true ? { toOwner: true } : null : passThroughBinding(session, call.key));
    // Capture the accepted start before the first storage read. The launch response can be lost while it runs.
    const bound = direct?.ownerMessageId && event?.id === call.key && (!event.seat || event.seat === direct.seat);
    const confirmed = bound && event.type === 'dispatch-start' && !event.unconfirmed;
    if (bound && direct.ssh && direct.activate && event.version === 1) {
      if (event.type === 'dispatch-declared') direct.signed = 'declared';
      if (confirmed && direct.signed === 'declared') direct.signed = 'started';
    }
    // Dispatch mutates the same call in place as the signed frames arrive.
    call = { ...call };
    const first = observations.get(call.key) ?? await originalRun(room, call, event, direct);
    if (first?.available === false) return first;
    if (!first?.segmentId || first.endedAt != null && !call.done) return;
    let known = observations.get(call.key);
    const started = confirmed && confirmLaunch(room, direct);
    const ownerStarted = !!direct?.ownerMessageId || known?.ownerStarted === true;
    const origin = direct?.origin ?? known?.origin;
    const priorSegmentId = known?.segmentId ?? first.segmentId;
    // Owner runs have no dispatch card to update. A live handback follows the lead within its chain only.
    const segmentId = ownerStarted ? ownerSegment(room, priorSegmentId) : priorSegmentId;
    const row = callRun(room, call, {
      ...direct, segmentId, taskId: known?.taskId,
      ...(known?.ownerMessageId && !direct?.ownerMessageId && { ownerMessageId: known.ownerMessageId }),
      ...(origin ? { origin } : {}),
    });
    const prior = known;
    const previous = known?.rows ?? Promise.resolve();
    const startSeen = hasStartSeen(prior, row, call, event);
    if (known?.state === row.state && known.session === row.session && (known.taskId ?? null) === (row.taskId ?? null)
      && known.segmentId === row.segmentId && (known.startSeen || !startSeen) && (!known.endedAt || known.finished || known.rows)) {
      return started && known.rows ? Promise.all([started, known.rows]).then(([, result]) => result) : (known.rows ?? started);
    }
    const settled = prior && (!prior.endedAt || prior.finished) ? prior : prior?.fallback ?? null;
    const hadEnded = first === prior ? !!prior.hadEnded : first.endedAt != null;
    known = { ...row, ...(call.discussion && { discussion: call.discussion }), terminalId: session.terminalId, revision: (known?.revision ?? 0) + 1, order: known?.order ?? ++seq,
      fallback: settled, hadEnded, startSeen,
      // The lead passed the owner's question on to it (toOwner), or the owner wrote to it and it does not go on with a task of the lead's.
      answersOwner: row.toOwner === true || (direct ? !!direct.ownerMessageId && !direct.leadTask : prior?.answersOwner === true),
      ...(settled?.finished && { ...(settled.handback && { handback: settled.handback }),
        ...(settled.stop && { stop: settled.stop }), ...(settled.question && { question: settled.question }) }) };
    // Only what the run's room line is written with: the pane's session and roster are not kept past a restart or lead change.
    const original = { project: room.project, terminalId: room.terminalId, segmentId: row.segmentId, cwd: room.cwd,
      lead: first.lead ?? room.lead };
    known.lead = original.lead;
    known.original = original;
    known.rows = previous.catch(report).then(async () => {
      if (started) await started;
      if (ownerStarted) await syncOwnerRun?.(row);
      if (row.endedAt) {
        const base = prior && (!prior.endedAt || prior.finished) ? prior : known.fallback;
        const noticeState = {
          recordReplay: base ? base.endedAt != null : known.hadEnded,
          noticeReplay: known.hadEnded,
          alreadyNoticed: noticedEnds.has(row.id),
          markNoticed: () => bounded(noticedEnds, row.id, session.terminalId, 2048),
        };
        const finished = await finishObservedRun(deps, room, row, known, call, event, direct, noticeState, findNextRun);
        if (finished?.available === false) {
          if (observations.get(call.key) === known) {
            if (base) { base.rows = null; observations.set(call.key, base); }
            else observations.delete(call.key);
          }
          return finished;
        }
      } else if (known.ownerStarted) await write(room, roomRunRecord(room.terminalId, row));
      await feed.run(original, recordOf(known));
      await linkStoppedTask(room, known);
    }).finally(() => {
      if (!known.endedAt || known.finished) delete known.fallback;
      if (observations.get(call.key) === known) known.rows = null;
    });
    bounded(observations, call.key, known, 1024);
    return known.rows;
  }

  async function message(project, session, event) {
    const room = context(project.id, session.terminalId);
    if (!room.segmentId || room.session !== session) return false;
    // Only a reply to the owner is a room message; a role's reply may come after the owner's message left this segment.
    const call = event.kind === 'owner-reply' && event.to?.kind === 'owner' ? session.calls?.calls?.get(event.from.runId) : null;
    const row = call?.dispatch && callRun(room, call);
    if (!row || row.seat !== event.from.seat && call.declaredSpelling !== event.from.seat) return false;
    const direct = ownerRun(row.id, session);
    if (direct?.ownerMessageId && typeof event.replyTo === 'string' && direct.ownerMessageId.toLowerCase() === event.replyTo.toLowerCase() && direct.seat === event.from.seat) {
      room.replayedSeat = await confirmLaunch(room, direct);
    }
    return feed.message(room, { ...event, agent: row.speaker.agent, model: row.speaker.model }, row.speaker, event.to);
  }

  return { observe, message,
    answersOwner: id => observations.get(id)?.answersOwner === true,
    forgetTerminal(terminalId) {
      forgetOrigins(terminalId);
      for (const [key, item] of observations) if (item.terminalId === terminalId) observations.delete(key);
      for (const [key, pane] of noticedEnds) if (pane === terminalId) noticedEnds.delete(key);
    },
    needsLeadNotice(id) {
      const { handback: result, stop, original } = observations.get(id) ?? {};
      if (original && !currentConversation({ context }, original.project.id, original.terminalId, original.segmentId)) return false;
      return !!(result?.needsDecision || result?.changedFiles || stop?.changedFiles);
    },
  };
}

module.exports = { createRoomHost, createRoomObservations, inspectRoomRoster, confirmRoleStop, createSshRunStore, createOwnerRunRegistry };
