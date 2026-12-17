import { ErrorCode, RaftKVError } from '../errors.js';
import { encodeJson } from '../util/encoding.js';
import { becomeFollower } from './election.js';
import { sendAppend } from './replication.js';
import { persistState, refreshConfig, restoreImage } from './state.js';

export function takeSnapshot(node) {
  const meta = {
    lastIncludedIndex: node.lastApplied,
    lastIncludedTerm: node.log.termAt(node.lastApplied),
    config: node.appliedConfig.toJSON(),
    dedupSnapshot: node.sm.dedup?.snapshot() ?? [],
  };
  const data = encodeJson(node.sm.snapshot());
  node.snapshotStore.save(meta, data);
  node.log.compact(node.lastApplied);
  return { meta, data };
}

export function sendSnapshot(node, peerId) {
  if (!node.isLeader()) return;
  let pending = node.outgoingSnapshots.get(peerId);
  if (!pending || pending.meta.lastIncludedIndex !== node.log.snapshotIndex) {
    const image = node.snapshotStore.loadLatest();
    if (!image) return;
    pending = { ...image, offset: 0, id: node.newId() };
    node.outgoingSnapshots.set(peerId, pending);
  }
  const { meta, data, offset, id } = pending;
  const size = node.options.snapshotChunkBytes;
  const end = Math.min(offset + size, data.length);
  node.emit(peerId, 'InstallSnapshotReq', {
    term: node.currentTerm, leaderId: node.nodeId, ...meta,
    offset, chunkIndex: Math.floor(offset / size), totalChunks: Math.ceil(data.length / size),
    data: data.subarray(offset, end).toString('base64'), done: end === data.length,
  }, id);
}

function install(node, image) {
  const { lastIncludedIndex, lastIncludedTerm } = image.meta;
  node.log.installSnapshot(lastIncludedIndex, lastIncludedTerm);
  restoreImage(node, image);
  refreshConfig(node);
  persistState(node);
}

function receiveChunk(node, meta, payload, bytes) {
  const { offset, chunkIndex, totalChunks, done } = payload;
  const key = meta.lastIncludedIndex + ':' + meta.lastIncludedTerm;
  let pending = node.incomingSnapshots.get(key);
  if (!pending) {
    pending = { meta, next: 0, offset: 0, parts: new Map(), done: false };
    node.incomingSnapshots.set(key, pending);
  }
  try {
    node.snapshotStore.writeChunk(meta, chunkIndex, totalChunks, bytes, offset);
  } catch (error) {
    if (!(error instanceof RaftKVError) || error.code !== ErrorCode.INVALID_ARGUMENT) throw error;
    return { accepted: false, nextOffset: pending.offset };
  }
  if (done && chunkIndex === totalChunks - 1) pending.done = true;
  if (chunkIndex >= pending.next) pending.parts.set(chunkIndex, { offset, length: bytes.length });
  while (pending.parts.has(pending.next)) {
    const part = pending.parts.get(pending.next);
    if (part.offset !== pending.offset) {
      node.snapshotStore.discardChunks(meta);
      node.incomingSnapshots.delete(key);
      return { accepted: false, nextOffset: 0 };
    }
    pending.offset += part.length;
    pending.parts.delete(pending.next++);
  }
  if (pending.next === totalChunks && pending.done) {
    node.snapshotStore.commitChunks(pending.meta, totalChunks);
    install(node, node.snapshotStore.loadLatest());
    for (const [id, item] of node.incomingSnapshots) {
      if (item.meta.lastIncludedIndex > node.commitIndex) continue;
      node.snapshotStore.discardChunks(item.meta);
      node.incomingSnapshots.delete(id);
    }
  }
  return { accepted: true, nextOffset: pending.offset };
}

export function handleInstallSnapshot(node, msg) {
  const { term, leaderId, lastIncludedIndex, lastIncludedTerm, config, dedupSnapshot, offset, data } = msg.payload;
  function reply(result) {
    node.emit(msg.from, 'InstallSnapshotResp', { term: node.currentTerm, ...result }, msg.id);
  }
  if (term < node.currentTerm || leaderId !== msg.from) return reply({ accepted: false, nextOffset: 0 });
  becomeFollower(node, term, leaderId);
  const bytes = Buffer.from(data, 'base64');
  if (lastIncludedIndex <= node.commitIndex) return reply({ accepted: true, nextOffset: offset + bytes.length });
  const meta = { lastIncludedIndex, lastIncludedTerm, config, dedupSnapshot };
  reply(receiveChunk(node, meta, msg.payload, bytes));
}

export function handleSnapshotResponse(node, msg) {
  const { term, accepted, nextOffset } = msg.payload;
  if (term > node.currentTerm) return becomeFollower(node, term);
  const peer = msg.from;
  const pending = node.outgoingSnapshots.get(peer);
  if (!node.isLeader() || term !== node.currentTerm || !pending || pending.id !== msg.id) return;
  if (!Number.isSafeInteger(nextOffset) || nextOffset < 0 || nextOffset > pending.data.length) return;
  if (accepted && nextOffset === pending.data.length) {
    node.outgoingSnapshots.delete(peer);
    const match = Math.max(node.matchIndex.get(peer) ?? 0, pending.meta.lastIncludedIndex);
    node.matchIndex.set(peer, match);
    node.nextIndex.set(peer, match + 1);
    sendAppend(node, peer);
  } else if (nextOffset !== pending.offset) {
    pending.offset = nextOffset;
    pending.id = node.newId();
    sendSnapshot(node, peer);
  }
}
