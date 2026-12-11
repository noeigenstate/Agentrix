const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createRoomEntries } = require('./room-entries.cjs');
const { createRoomSend } = require('./room-send.cjs');
const { createRoomLaunch, writerBoard, blockingWriter, blockedByOf } = require('./room-launch.cjs');
const { pendingDelivery } = require('./room-pending.cjs');
const { createRoomPeers } = require('./room-peers.cjs');
const { teamFor, callRun, registeredRuns, rosterRuns, reconcileRoster, handback, ownerRunBinding, passThroughBinding } = require('./room-runs.cjs');
const { roomRecord, roomTargetRecord, deferredRoomReply, roomRunRecord } = require('../features/memory/room-records.cjs');
const { scrubText } = require('../features/agents/skill-privacy.cjs');
const { annotateRoomEntry } = require('../features/agents/owner-mention.mjs');
const { locateTeam } = require('../features/team/team-locate.cjs');

const accepted = result => result?.available === true || result?.spooled === true;
const label = speaker => speaker.kind === 'owner' ? '主人' : speaker.seatName ?? speaker.seatId ?? '未知角色';
const bounded = (map, key, value, limit) => {
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
};

function createRoomNotes(history) {
  const conversations = new Map();
  function say(room, message) {
    let recentNotes = conversations.get(room.terminalId);
    const thread = room.segmentIds[0];
    if (recentNotes?.thread !== thread) {
      recentNotes = { thread, messages: new Map(), omitted: 0 };
      bounded(conversations, room.terminalId, recentNotes, 128);
    }
    if (recentNotes.messages.has(message.id)) return;
    if (recentNotes.messages.size >= 8) { recentNotes.omitted++; return; }
    recentNotes.messages.set(message.id, message);
  }
  function delivered(room, entry, deliveries) {
    say(room, { id: entry.id, at: entry.at, from: { kind: 'owner' },
      to: { seatName: [...new Set(deliveries.map(({ target, runId }) => {
        const seat = target.seat ?? room.runs.find(run => run.id === runId)?.seat;
        return room.roles.find(role => role.id === seat)?.name ?? seat ?? '角色';
      }))].join('、') }, text: entry.blocks[0].text });
  }
  return { say, delivered,
    forgetTerminal(terminalId) { conversations.delete(terminalId); },
    claimNote(projectId, terminalId) {
      const pending = conversations.get(terminalId);
      if (!pending) return null;
      conversations.delete(terminalId);
      if (history.context(projectId, terminalId).segmentIds[0] !== pending.thread) return null;
      const lines = [...pending.messages.values()].sort((a, b) => a.at - b.at)
        .map(({ from, to, text }) => {
          const clean = scrubText(text, { secretsOnly: true }).text.replace(/\s+/g, ' ').trim();
          return `${label(from)} 对 ${label(to)}：${clean.slice(0, 150)}`;
        });
      if (pending.omitted) lines.push(`另有 ${pending.omitted} 条，请查项目记录。`);
      return { text: `你不在场时的对话\n${lines.join('\n')}`, restore() {
        try {
          if (history.context(projectId, terminalId).segmentIds[0] !== pending.thread) return;
        } catch { return; } // The pane may have closed while the response was in flight.
        const next = conversations.get(terminalId);
        if (!next) bounded(conversations, terminalId, pending, 128);
        else if (next.thread === pending.thread) {
          const combined = new Map([...pending.messages, ...next.messages]);
          next.messages = new Map([...combined].slice(0, 8));
          next.omitted += pending.omitted + Math.max(0, combined.size - 8);
        }
      } };
    },
  };
}

function createRoomStorage(memory, send, { say }, getObserver) {
  const recent = new Map(), deferred = new Map();
  const read = (room, op, data) => memory.openProjectMemory(room.project, op, { terminalId: room.terminalId, ...data }, room.cwd);
  const write = async (room, row) => accepted(await memory.openProjectMemory(room.project, 'write', { entries: [row] }, room.cwd));
  const feed = createRoomEntries({
    async save(room, entry, source) {
      if (source?.updateDelivery) {
        const latest = recent.get(entry.id);
        if (latest && JSON.stringify(latest.entry) === JSON.stringify(entry)) return { accepted: true, changed: false };
        const previousId = latest?.recordId ?? (await read(room, 'room-records', { key: entry.id }))?.recordId;
        source = previousId ? { supersedesId: previousId } : undefined;
      }
      const exists = source?.recorded || source?.kind && (await read(room, 'room-records', { sourceId: source.id }))?.exists;
      const row = roomRecord(room.terminalId, entry, exists ? { ...source, projectionOnly: true } : source);
      if (recent.get(entry.id)?.recordId === row.id) return { accepted: true, changed: false };
      if (!await write(room, row)) return false;
      bounded(recent, entry.id, { recordId: row.id, entry }, 768);
      return { accepted: true, changed: true };
    },
    async load(room, { key }) {
      const local = [...recent.values()].findLast(({ entry }) => entry.roomId === room.terminalId && (entry.id === key || entry.id.endsWith(`:room:${key}`)));
      if (local) return [local.entry];
      return (await read(room, 'room-records', { key }))?.entries ?? [];
    },
    publish: packet => send('room:entries', packet), said: say,
    ownerMention: (room, info) => getObserver()?.observe?.(room.project, room.terminalId, info),
    async deferReply(room, reply) {
      if (!await write(room, deferredRoomReply(room.terminalId, reply))) throw new Error('暂时无法保存提前到达的角色回答。');
      bounded(deferred, reply.event.id, { terminalId: room.terminalId, reply }, 256);
      return true;
    },
    async deferredReplies(room, id) {
      const stored = (await read(room, 'room-records', { deferredAsk: id }))?.replies ?? [];
      const replies = new Map(stored.map(reply => [reply.event.id, reply]));
      for (const [key, { terminalId, reply }] of deferred) {
        if (room.terminalId === terminalId && reply.event.replyTo === id) { replies.set(key, reply); deferred.delete(key); }
      }
      return [...replies.values()];
    },
  });
  async function entries(room) {
    if (!room.segmentId) return [];
    const stored = await read(room, 'room-records', { segmentId: room.segmentId });
    const entries = new Map(stored?.rows?.map(row => [row.entry.id, row.entry]) ?? []);
    for (const { entry } of recent.values()) {
      if (entry.roomId !== room.terminalId || entry.segmentId !== room.segmentId) continue;
      const next = entries.get(entry.id)?.blocks?.[0]?.next;
      const merged = next && entry.blocks?.[0]?.kind === 'run-stop' && !entry.blocks[0].next
        ? { ...entry, blocks: [{ ...entry.blocks[0], next }, ...entry.blocks.slice(1)] } : entry;
      entries.set(entry.id, merged);
    }
    return [...entries.values()].sort((a, b) => a.at - b.at).map(annotateRoomEntry);
  }
  function forgetTerminal(terminalId) {
    for (const [key, item] of recent) if (item.entry.roomId === terminalId) recent.delete(key);
    for (const [key, item] of deferred) if (item.terminalId === terminalId) deferred.delete(key);
  }
  return { feed, read, write, entries, forgetTerminal };
}

function createRoomStartWaits(current) {
  const pending = new Map();
  function resolve(item, ready) {
    clearTimeout(item.timer);
    pending.delete(item.id);
    try { item.resolve(ready && current(item.room)); } catch { item.resolve(false); }
  }
  return {
    wait(room, id) {
      if (!current(room)) return false;
      const call = room.session?.calls?.calls?.get(id);
      if (call?.done || call && !call.unconfirmed) return !call.done;
      if (pending.has(id)) return pending.get(id).promise;
      const item = { ...Promise.withResolvers(), id, room };
      item.timer = setTimeout(() => resolve(item, false), 60_000);
      item.timer.unref?.();
      pending.set(id, item);
      return item.promise;
    },
    observe(session, call) {
      const item = pending.get(call?.key);
      if (item?.room.session === session && (call.done || !call.unconfirmed)) resolve(item, !call.done);
    },
    forget(terminalId) {
      for (const item of pending.values()) if (item.room.terminalId === terminalId) resolve(item, false);
    },
  };
}

function inspectRoomRoster(integrationDir, runs) {
  const { detachedRuns, readDetachedRun } = require(path.join(integrationDir, 'dispatch.cjs'));
  const stores = new Map();
  return reconcileRoster(runs, {
    async readRun(run) {
      try {
        if (!stores.has(run.cwd)) stores.set(run.cwd, locateTeam(run.cwd, { details: true }).then(location =>
          ['found', 'outside_git'].includes(location.status) ? detachedRuns(run.cwd, false, location.team) : null));
        const store = await stores.get(run.cwd);
        return store && await readDetachedRun(store, run.id);
      } catch { return null; }
    },
  });
}

async function confirmRoleStop(run, stillCurrent, readReceipt, { now = Date.now, pause = delay } = {}) {
  const deadline = now() + 10_000;
  do {
    if (!stillCurrent()) return null;
    const receipt = await readReceipt(run.cwd, run.id).catch(() => null);
    if (receipt?.settled === true) return receipt.ended && receipt.executionExited === true ? receipt : null;
    if (now() >= deadline) return null;
    await pause(100);
  } while (true);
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
const SSH_RUN_KEYS = ['id', 'terminalId', 'segmentId', 'seat', 'title', 'cwd', 'agent', 'readOnly', 'origin',
  'calledAt', 'observedStartAt', 'ownerMessageId', 'peerAsk', 'endedAt'];
const SSH_RUN_OPTIONAL_STRINGS = ['seat', 'title', 'cwd', 'agent'];

function sanitizePeerAsk(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { id, runId, seat, taskId } = raw;
  if (typeof id !== 'string' || !id || typeof runId !== 'string' || !runId
    || typeof seat !== 'string' || !seat || typeof taskId !== 'string' || !taskId) return null;
  return { id, runId, seat, taskId };
}

function sanitizeStoredSshRun(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.terminalId !== 'string' || !raw.terminalId) return null;
  if (!['owner', 'peer'].includes(raw.origin)) return null;
  if (raw.origin === 'owner' && (typeof raw.ownerMessageId !== 'string' || !raw.ownerMessageId || raw.peerAsk !== undefined)) return null;
  if (raw.origin === 'peer' && raw.ownerMessageId !== undefined) return null;
  if (raw.segmentId !== undefined && (typeof raw.segmentId !== 'string' || !raw.segmentId)) return null;
  if (raw.readOnly !== undefined && typeof raw.readOnly !== 'boolean') return null;
  if (raw.calledAt !== undefined && !Number.isFinite(raw.calledAt)) return null;
  if (raw.observedStartAt !== undefined && !Number.isFinite(raw.observedStartAt)) return null;
  if (raw.endedAt !== undefined && raw.endedAt !== null && !Number.isFinite(raw.endedAt)) return null;
  for (const key of SSH_RUN_OPTIONAL_STRINGS) if (raw[key] !== undefined && typeof raw[key] !== 'string') return null;
  const peerAsk = raw.peerAsk !== undefined ? sanitizePeerAsk(raw.peerAsk) : undefined;
  if (raw.peerAsk !== undefined && !peerAsk) return null;
  const clean = { id: raw.id, terminalId: raw.terminalId, origin: raw.origin, ssh: true, restored: true };
  if (raw.segmentId !== undefined) clean.segmentId = raw.segmentId;
  for (const key of SSH_RUN_OPTIONAL_STRINGS) if (raw[key] !== undefined) clean[key] = raw[key];
  if (raw.readOnly !== undefined) clean.readOnly = raw.readOnly;
  if (raw.calledAt !== undefined) clean.calledAt = raw.calledAt;
  if (raw.observedStartAt !== undefined) clean.observedStartAt = raw.observedStartAt;
  if (raw.ownerMessageId !== undefined) clean.ownerMessageId = raw.ownerMessageId;
  if (peerAsk !== undefined) clean.peerAsk = peerAsk;
  if (raw.endedAt !== undefined) clean.endedAt = raw.endedAt;
  return clean;
}

function serializeSshRuns(runs, maxBytes = SSH_RUN_MAX_BYTES) {
  const prefix = '{"version":1,"runs":[', suffix = ']}';
  let used = Buffer.byteLength(prefix + suffix, 'utf8');
  const kept = [];
  for (let i = runs.length - 1; i >= 0; i--) {
    const item = JSON.stringify(runs[i]);
    const itemBytes = Buffer.byteLength(item, 'utf8') + (kept.length ? 1 : 0);
    if (used + itemBytes > maxBytes) break;
    used += itemBytes;
    kept.push(item);
  }
  kept.reverse();
  return `${prefix}${kept.join(',')}${suffix}`;
}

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
      return parsed.runs.map(sanitizeStoredSshRun).filter(Boolean).slice(-limit);
    } catch (error) {
      if (error.code !== 'ENOENT') report(error);
      return [];
    }
  }
  function save(sshOwnerRuns) {
    if (!file) return Promise.resolve();
    const runs = [...sshOwnerRuns.values()].filter(run => run.ssh === true).slice(-limit)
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
    return next.catch(report);
  }
  return { load, save };
}

function createOwnerRunRegistry(sshRuns, { localLimit = LOCAL_RUN_LIMIT, sshLimit = SSH_RUN_LIMIT } = {}) {
  const local = new Map();
  const ssh = new Map(sshRuns.load().map(run => [run.id, run]));
  return {
    ssh, local,
    forProject: kind => kind === 'ssh' ? ssh : local,
    async admit(kind, run) {
      const isSsh = kind === 'ssh';
      bounded(isSsh ? ssh : local, run.id, isSsh ? { ...run, ssh: true } : run, isSsh ? sshLimit : localLimit);
      if (isSsh) await sshRuns.save(ssh);
    },
    unadmit(kind, id) {
      const isSsh = kind === 'ssh';
      const removed = (isSsh ? ssh : local).delete(id);
      if (removed && isSsh) return sshRuns.save(ssh);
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
    forgetTerminal(terminalId) {
      for (const map of [local, ssh]) for (const [id, run] of map) if (run.terminalId === terminalId) map.delete(id);
    },
  };
}

// Trusted origin bindings for SSH peer asks: never trust server self-reports. Priority order is
// in-memory ownerRuns -> persisted SQLite roomRunRecord -> HMAC-verified active lead dispatch calls.
async function sshPeerBindings(room, ownerRuns, read) {
  const byId = new Map();
  const segments = new Set(room.segmentIds ?? (room.segmentId ? [room.segmentId] : []));
  for (const run of ownerRuns.values()) {
    if (run.terminalId === room.terminalId && (!segments.size || segments.has(run.segmentId) || room.session?.calls?.calls?.has(run.id))) {
      byId.set(run.id, run);
    }
  }
  const stored = room.segmentIds?.length ? await read(room, 'room-records', { runSegments: room.segmentIds }) : null;
  for (const run of stored?.runs ?? []) {
    if (!run?.id || byId.has(run.id)) continue;
    const origin = ['owner', 'peer', 'lead'].includes(run.origin)
      ? run.origin
      : run.peerAsk ? 'peer' : run.ownerStarted === true ? 'owner' : null;
    if (origin) byId.set(run.id, { ...run, origin });
  }
  for (const call of room.session?.calls?.calls?.values() ?? []) {
    if (!call?.dispatch || call.done || call.roomOwner === true || byId.has(call.key)) continue;
    byId.set(call.key, {
      id: call.key, seat: call.seat ?? call.declaredSpelling ?? null, origin: 'lead',
      ...(call.taskId ? { taskId: call.taskId } : {}),
    });
  }
  return [...byId.values()];
}

function createRoomHost({ history, memory, routing, memberPresence, integrationDir, send, intervene, stop, readReceipt, report, translate, previewImage,
  ownerDecision = null, claimModeNote = null, remoteLaunch = null, remoteWriters = null, remoteReceipt: readRemoteReceipt = null,
  remoteImages: uploadRemoteImages = null, stashImages: stashBrokerImages = null, clearImages: clearBrokerImages = null }) {
  let decisionObserver = ownerDecision;
  const sshRuns = createSshRunStore(history.pendingDirectory, report);
  const ownerRuns = createOwnerRunRegistry(sshRuns), messages = new Map(), notes = createRoomNotes(history);
  const { feed, read, write, entries, forgetTerminal: forgetStorage } = createRoomStorage(memory, send, notes, () => decisionObserver);
  const context = (projectId, terminalId) => {
    const room = history.context(projectId, terminalId);
    return { ...room, ...teamFor(room, routing(), memberPresence), provesTarget: async (messageId, runId, entry) => {
      if (entry?.roomId !== terminalId || typeof entry.segmentId !== 'string' || !entry.segmentId) return false;
      const saved = messages.get(messageId);
      if (saved?.terminalId === terminalId && saved.targets.has(runId)) return true;
      const proof = await read(room, 'room-records', { segmentId: entry.segmentId, target: { messageId, runId } });
      return proof?.proved === true;
    } };
  };
  const current = room => {
    const latest = history.context(room.project.id, room.terminalId);
    return latest.session === room.session && latest.segmentId === room.segmentId;
  };
  const starts = createRoomStartWaits(current);

  async function authorize(room, messageId, runId) {
    let message = messages.get(messageId);
    if (!message) {
      const saved = await read(room, 'room-records', { key: messageId }), entry = saved?.entries?.[0];
      if (entry?.speaker.kind !== 'owner' || !room.segmentIds.includes(entry.segmentId)) return false;
      message = { terminalId: room.terminalId, segmentId: entry.segmentId, at: entry.at, targets: new Set() };
      bounded(messages, messageId, message, 512);
    }
    if (message.terminalId !== room.terminalId || !current(room)) return false;
    if (!await write(room, roomTargetRecord(room.terminalId, message.segmentId, messageId, runId, message.at)) || !current(room)) return false;
    message.targets.add(runId);
    return true;
  }
  const launch = createRoomLaunch({ integrationDir, report,
    current, remoteLaunch, uploadRemoteImages, stashBrokerImages, clearBrokerImages,
    async admit(room, run) {
      if (run.origin === 'peer' ? !current(room) : !await authorize(room, run.ownerMessageId, run.id)) return false;
      await ownerRuns.admit(room.project.kind, { ...run, segmentId: room.segmentId, terminalId: room.terminalId });
      return true;
    },
    unadmit(room, run) {
      if (run.ownerMessageId) messages.get(run.ownerMessageId)?.targets.delete(run.id);
      clearBrokerImages?.(room, run.id);
      return ownerRuns.unadmit(room.project.kind, run.id);
    },
  });
  async function scope(projectId, terminalId) {
      const room = context(projectId, terminalId);
      const registered = await registeredRuns(room);
      const stored = await read(room, 'room-records', { runSegments: room.segmentIds, registeredIds: registered.map(run => run.id) });
      const runs = rosterRuns(room, stored?.runs ?? [], registered, ownerRuns.forProject(room.project.kind), stored?.registered);
      return { ...room, runs: integrationDir && room.project.kind !== 'ssh' ? await inspectRoomRoster(integrationDir, runs) : runs };
  }
  const api = createRoomSend({
    scope, pendingDirectory: history.pendingDirectory, report, uploadRemoteImages,
    blockedWriter: async (room, prior) => {
      if (room.project.kind === 'ssh') {
        if (!remoteWriters) return { uncertain: true };
        const result = await remoteWriters(room, prior?.cwd ?? room.cwd).catch(() => ({ uncertain: true }));
        if (!result || result.uncertain || !Array.isArray(result.writers)) return { uncertain: true };
        return blockedByOf(result.writers[0], room);
      }
      return blockingWriter(await writerBoard(prior?.cwd ?? room.cwd), room);
    },
    async record(room, entry) {
      if (!room.segmentId) throw new Error('请先打开这个窗格的会话。');
      if (!await feed.put(room, entry)) return false;
      const id = entry.id;
      bounded(messages, id, { terminalId: room.terminalId, segmentId: entry.segmentId, at: entry.at, targets: new Set() }, 512);
      decisionObserver?.clear?.(room.terminalId);
      return true;
    },
    intervene, authorize, launch, awaitStart: starts.wait, stop, current, translate, previewImage,
    confirmStop: (run, stillCurrent, room) => confirmRoleStop(run, stillCurrent,
      (cwd, id) => room?.project?.kind === 'ssh'
        ? readRemoteReceipt ? readRemoteReceipt(room, cwd, id) : Promise.resolve(null)
        : readReceipt(cwd, id)),
    async completeTargets(room, entry, deliveries) {
      const delivered = deliveries.filter(item => !pendingDelivery(item) && !['failed', 'withdrawn'].includes(item.status));
      // A message the lead got as well needs no note of it for the lead's next input: the lead read it, with every mark, itself.
      if (delivered.length && !entry.withLead) notes.delivered(room, entry, delivered);
      for (const item of delivered.filter(item => ['started', 'resumed'].includes(item.status))) {
        const seat = room.roles.find(role => role.id === (item.target.seat ?? room.runs.find(run => run.id === item.target.runId)?.seat));
        notes.say(room, { id: 'start:' + item.runId, at: Date.now(), from: { seatName: seat?.name }, to: room.lead,
          text: `已开始处理主人的消息：${entry.blocks[0].text}` });
      }
      const updated = { ...entry, deliveries, ...(deliveries.every(item => item.status === 'failed') && { delivery: 'failed' }) };
      if (!await feed.put(room, updated, { updateDelivery: true })) throw new Error('项目记录暂时无法保存送达状态。');
    },
  });
  const peerBindings = room => room.project.kind === 'ssh' ? sshPeerBindings(room, ownerRuns.ssh, read) : registeredRuns(room);
  const askPeer = createRoomPeers({ scope, bindings: peerBindings, current, launch,
    async recordAsk(room, event, asker, role) {
      const speaker = (seatId, seatName, agent, model, runId) => ({ kind: 'agent', role: 'role', seatId, seatName, agent, model, runId, modelVerified: false });
      const from = asker.speaker ?? speaker(asker.seat, room.roles.find(r => r.id === asker.seat)?.name, asker.agent, asker.model, asker.id);
      await feed.message(room, event, from, speaker(role.id, role.name, role.agent, role.model, event.to.runId));
    },
    async readBudget(room, askBudget) {
      const stored = await read(room, 'room-records', { askBudget });
      if (!stored?.available) throw new Error('无法核对本轮提问次数。');
      return stored;
    },
    async charge(room, askId, askBudget) {
      if (!await write(room, { id: 'room:ask-budget:' + askId, kind: 'system_notice', speaker_kind: 'system', provenance: 'native_event', body: '',
        occurred_at: Date.now(), metadata: { roomTerminal: room.terminalId, askId, askBudget } })) throw new Error('无法保存本轮提问次数。');
    },
    async cancelCharge(room, askId) {
      if (!await write(room, { id: 'room:ask-cancel:' + askId, kind: 'system_notice', speaker_kind: 'system', provenance: 'native_event',
        body: '', occurred_at: Date.now(), metadata: { roomTerminal: room.terminalId } })) throw new Error('无法更新本轮提问次数。');
    },
  });
  const ownerRun = (id, session) => ownerRuns.get(id, session?.terminalId) ?? ownerRunBinding(session, id);
  const syncOwnerRun = row => ownerRuns.syncSsh(row);
  const observations = createRoomObservations({ context, read, write, feed, ownerRun, syncOwnerRun, report, say: notes.say });
  function forgetTerminal(terminalId) {
    starts.forget(terminalId);
    notes.forgetTerminal(terminalId);
    forgetStorage(terminalId);
    ownerRuns.forgetTerminal(terminalId);
    for (const [id, msg] of messages) if (msg.terminalId === terminalId) messages.delete(id);
    clearBrokerImages?.({ terminalId });
    observations.forgetTerminal(terminalId);
  }
  return { ...api, ...observations, forgetTerminal, askPeer,
    observe(project, session, call, event) {
      starts.observe(session, call);
      if (call?.done) void api.refreshRoom(project.id, session.terminalId).catch(report);
      return observations.observe(project, session, call, event);
    },
    entries: (projectId, terminalId) => entries(context(projectId, terminalId)),
    claimNote: (projectId, terminalId) => combineNotes(claimModeNote?.(projectId, terminalId) ?? null, notes.claimNote(projectId, terminalId)),
    isOwnerRun: (id, session) => !!ownerRun(id, session),
    isPassThrough: (id, session) => !ownerRun(id, session) && !!passThroughBinding(session, id),
    setOwnerDecisionObserver(next) { decisionObserver = next; },
  };
}

const STOP_SOURCES = new Set(['lead', 'owner', 'connection']);
const stopSource = (call, event) => [call?.failure?.stoppedBy, event?.stoppedBy].find(value => STOP_SOURCES.has(value)) ?? null;
const nextSummary = row => typeof row?.title === 'string' && row.title.trim() ? { runId: row.id, title: row.title.trim() } : null;

const isAfterRun = (later, earlier) => Number.isSafeInteger(later?.startedAt) && Number.isSafeInteger(earlier?.startedAt)
  && (later.startedAt > earlier.startedAt || later.startedAt === earlier.startedAt && later.order > earlier.order);

function createRoomObservations({ context, read, write, feed, ownerRun, syncOwnerRun, report, say }) {
  const observations = new Map();
  let seq = 0;
  const recordOf = item => {
    const { rows: _rows, lead: _lead, terminalId: _terminalId, original: _original, order: _order, ...record } = item;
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
  async function observe(project, session, call, event) {
    if (!call?.dispatch) return;
    const room = context(project.id, session.terminalId);
    if (!room.segmentId || room.session !== session) return;
    let known = observations.get(call.key);
    const direct = ownerRun(call.key, session)
      ?? (project.kind === 'ssh' ? call.toOwner === true ? { toOwner: true } : null : passThroughBinding(session, call.key));
    const ownerStarted = !!direct?.ownerMessageId || known?.ownerStarted === true;
    if (known && !room.segmentIds.includes(known.segmentId) && !ownerStarted) return;
    const origin = direct?.origin ?? known?.origin;
    const peerAsk = direct?.peerAsk ?? known?.peerAsk;
    const priorSegmentId = known?.segmentId ?? direct?.segmentId;
    const segmentId = priorSegmentId && room.segmentIds.includes(priorSegmentId) ? priorSegmentId : room.segmentId;
    const row = callRun(room, call, {
      ...direct, segmentId, taskId: known?.taskId,
      ...(origin ? { origin } : {}), ...(peerAsk ? { peerAsk } : {}),
    });
    const previous = known?.rows ?? Promise.resolve();
    if (known?.state === row.state && known.session === row.session && (known.taskId ?? null) === (row.taskId ?? null) && known.segmentId === row.segmentId) return;
    known = { ...row, terminalId: session.terminalId, revision: (known?.revision ?? 0) + 1, order: known?.order ?? ++seq };
    const original = { ...room, segmentId: row.segmentId, lead: observations.get(call.key)?.lead ?? room.lead };
    known.lead = original.lead;
    known.original = original;
    known.rows = previous.catch(report).then(async () => {
      if (ownerStarted) await syncOwnerRun?.(row);
      if (row.endedAt) {
        const saved = await read(room, 'room-handback', { runId: row.id });
        const facts = handback(saved, event, project.kind === 'ssh' ? event?.answer : undefined);
        known.taskId ??= saved?.taskId ?? saved?.run?.task_id ?? null;
        // A run stopped midway reports nothing: its record is the change of task, with the files it left in the working tree.
        if (row.state === 'stopped') {
          const by = stopSource(call, event), next = saved?.next ?? findNextRun(known);
          known.stop = { changedFiles: facts.changedFiles, ...(by ? { by } : {}), ...(next ? { next } : {}) };
        } else known.handback = facts;
        if (known.handback?.needsDecision) {
          known.question = { id: 'lead', at: row.endedAt, text: known.handback.decisionText || '角色有待总指挥决定的事项。', awaiting: 'lead' };
          delete known.handback.decisionText;
        }
        const rawAnswer = saved?.run?.answer_text ?? (project.kind === 'ssh' && typeof event?.answer === 'string' ? event.answer : '');
        const answer = rawAnswer.trim().slice(0, 3800);
        const replyTo = direct?.ownerMessageId;
        if (replyTo && answer && direct.readOnly === false) {
          say(room, { id: 'end:' + row.id, at: row.endedAt, from: row.speaker, to: room.lead, text: answer });
        }
        if (answer && row.state === 'done' && replyTo) {
          const replied = await feed.message(room, { id: row.id, at: row.endedAt, kind: 'owner-reply', replyTo, text: answer,
            runId: row.id, decisionKey: `role:handback:${row.id}`, from: { runId: row.id, seat: row.seat } }, row.speaker, { kind: 'owner' });
          if (replied && !known.handback.needsDecision && !known.handback.changedFiles) delete known.handback;
        }
      }
      if (known.ownerStarted || known.origin === 'peer') await write(room, roomRunRecord(room.terminalId, row));
      await feed.run(original, recordOf(known));
      await linkStoppedTask(room, known);
    }).finally(() => {
      if (observations.get(call.key) === known) known.rows = null;
    });
    bounded(observations, call.key, known, 1024);
    return known.rows;
  }

  async function message(project, session, event) {
    const room = context(project.id, session.terminalId);
    if (!room.segmentId || room.session !== session) return false;
    const calls = session.calls?.calls;
    const speaker = (runId, seat, allowPrior = false) => {
      const call = calls?.get(runId), previous = observations.get(runId);
      if (!call?.dispatch || !allowPrior && previous && !room.segmentIds.includes(previous.segmentId)) return null;
      const row = callRun(room, call);
      return row.seat === seat || call.declaredSpelling === seat ? row.speaker : null;
    };
    const from = speaker(event.from.runId, event.from.seat, event.kind === 'owner-reply');
    const to = event.to.kind === 'owner' ? event.to : speaker(event.to.runId, event.to.seat);
    if (!from || !to) return false;
    return feed.message(room, { ...event, agent: from.agent, model: from.model }, from, to);
  }

  return { observe, message,
    forgetTerminal(terminalId) {
      for (const [key, item] of observations) if (item.terminalId === terminalId) observations.delete(key);
    },
    needsLeadNotice(id) {
      const { handback: result, stop } = observations.get(id) ?? {};
      return !!(result?.needsDecision || result?.changedFiles || stop?.changedFiles);
    },
  };
}

module.exports = { createRoomHost, confirmRoleStop, createSshRunStore, createOwnerRunRegistry };
