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
    pending = { ...image, id: node.newId() };
    node.outgoingSnapshots.set(peerId, pending);
  }
  const { meta, data, id } = pending;
  node.emit(peerId, 'InstallSnapshotReq', {
    term: node.currentTerm, leaderId: node.nodeId, ...meta,
    offset: 0, chunkIndex: 0, totalChunks: 1, data: data.toString('base64'), done: true,
  }, id);
}

function install(node, image) {
  const { lastIncludedIndex, lastIncludedTerm } = image.meta;
  node.log.installSnapshot(lastIncludedIndex, lastIncludedTerm);
  restoreImage(node, image);
  refreshConfig(node);
  persistState(node);
}

export function handleInstallSnapshot(node, msg) {
  const { term, leaderId, lastIncludedIndex, lastIncludedTerm, config, dedupSnapshot, data, done, totalChunks } = msg.payload;
  becomeFollower(node, term, leaderId);
  const accepted = done && totalChunks === 1;
  const bytes = Buffer.from(data, 'base64');
  if (accepted) {
    const meta = { lastIncludedIndex, lastIncludedTerm, config, dedupSnapshot };
    node.snapshotStore.save(meta, bytes);
    install(node, { meta, data: bytes });
  }
  node.emit(msg.from, 'InstallSnapshotResp', { term: node.currentTerm, accepted, nextOffset: accepted ? bytes.length : 0 }, msg.id);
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
  }
}
