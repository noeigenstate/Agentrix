import { becomeFollower } from './election.js';
import { ackRead } from './read-index.js';
import { applyCommitted, persistState, refreshConfig } from './state.js';

export function broadcastAppend(node, readId) {
  const members = new Set([...node.appliedConfig.members(), ...node.config.members()]);
  for (const peer of members) {
    if (peer !== node.nodeId) sendAppend(node, peer, readId);
  }
}

export function sendAppend(node, peerId, readId) {
  if (!node.isLeader()) return;
  const next = node.nextIndex.get(peerId) ?? 1;
  const payload = {
    term: node.currentTerm, leaderId: node.nodeId,
    prevLogIndex: next - 1, prevLogTerm: node.log.termAt(next - 1),
    entries: node.log.slice(next), leaderCommit: node.commitIndex,
  };
  if (readId !== undefined) payload.readId = readId;
  node.emit(peerId, 'AppendEntriesReq', payload);
}

function conflict(log, index) {
  const conflictTerm = log.termAt(index);
  if (conflictTerm < 0) return { conflictIndex: log.lastIndex() + 1 };
  while (index > log.snapshotIndex && log.termAt(index - 1) === conflictTerm) index--;
  return { conflictTerm, conflictIndex: index };
}

export function handleAppendEntries(node, msg) {
  const { term, leaderId, prevLogIndex, prevLogTerm, entries, leaderCommit, readId } = msg.payload;
  function reply(success, matchIndex, details) {
    const payload = { term: node.currentTerm, success, matchIndex, ...details };
    if (readId !== undefined) payload.readId = readId;
    node.emit(msg.from, 'AppendEntriesResp', payload, msg.id);
  }
  node.electionElapsed = 0;
  if (term < node.currentTerm || leaderId !== msg.from) return reply(false, 0);
  becomeFollower(node, term, leaderId);
  if (!Number.isSafeInteger(prevLogIndex) || !Number.isSafeInteger(leaderCommit) || leaderCommit < 0) return reply(false, 0);
  if (prevLogIndex < node.log.snapshotIndex || prevLogIndex > node.log.lastIndex() || node.log.termAt(prevLogIndex) !== prevLogTerm) {
    return reply(false, 0, conflict(node.log, prevLogIndex));
  }
  if (!Array.isArray(entries) || entries.some((e, i) => e?.index !== prevLogIndex + i + 1 || !Number.isSafeInteger(e.term) || e.term < 0)) {
    return reply(false, 0);
  }
  node.log.truncateFrom(prevLogIndex + 1, { sync: false });
  node.log.append(entries, { sync: false });
  if (node.pendingConfigIndex || entries.some(entry => entry.type === 'CONFIG')) refreshConfig(node);
  const matchIndex = prevLogIndex + entries.length;
  const commit = Math.min(leaderCommit, matchIndex);
  if (commit > node.commitIndex) {
    node.log.wal.sync();
    node.commitIndex = commit;
    persistState(node);
    applyCommitted(node);
  }
  reply(true, matchIndex);
}

export function handleAppendResponse(node, msg) {
  const { from, payload } = msg;
  const { term, success, matchIndex, readId } = payload;
  if (term > node.currentTerm) return becomeFollower(node, term);
  if (!node.isLeader() || term !== node.currentTerm || !node.config.members().includes(from)) return;
  if (!success) {
    const next = node.nextIndex.get(from) ?? node.log.lastIndex() + 1;
    node.nextIndex.set(from, next - 1);
    return;
  }
  if (!Number.isSafeInteger(matchIndex) || matchIndex < 0 || matchIndex > node.log.lastIndex()) return;
  const confirmed = Math.max(node.matchIndex.get(from) ?? 0, matchIndex);
  node.matchIndex.set(from, confirmed);
  node.nextIndex.set(from, Math.max(node.nextIndex.get(from) ?? 1, confirmed + 1));
  if (confirmed >= node.log.snapshotIndex) node.outgoingSnapshots.delete(from);
  if (advanceCommitIndex(node)) broadcastAppend(node);
  if (readId !== undefined) ackRead(node, readId, from);
}

export function advanceCommitIndex(node) {
  if (!node.isLeader()) return false;
  const members = node.config.members();
  for (let index = node.log.lastIndex(); index > node.commitIndex; index--) {
    const replicated = members.filter(id => id === node.nodeId || node.matchIndex.get(id) >= index);
    if (!node.config.hasQuorum(replicated)) continue;
    node.commitIndex = index;
    persistState(node);
    applyCommitted(node);
    if (!node.appliedConfig.isVoter(node.nodeId)) becomeFollower(node, node.currentTerm);
    return true;
  }
  return false;
}
