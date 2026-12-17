import { ErrorCode, RaftKVError } from '../errors.js';
import { broadcastAppend } from './replication.js';

export function readIndex(node, timeoutTicks) {
  if (!node.isLeader()) return Promise.reject(node.leaderError());
  const id = node.newId();
  return new Promise((resolve, reject) => {
    const read = {
      term: node.currentTerm, index: null, acks: new Set([node.nodeId]), lastSent: null,
      deadline: node.ticks + timeoutTicks, resolve, reject,
    };
    node.reads.set(id, read);
    checkRead(node, id, read);
  });
}

function checkRead(node, id, read) {
  if (!node.isLeader() || read.term !== node.currentTerm) {
    node.reads.delete(id);
    read.reject(node.leaderError());
    return;
  }
  if (node.ticks >= read.deadline) {
    node.reads.delete(id);
    read.reject(new RaftKVError(ErrorCode.TIMEOUT, 'Read timed out'));
    return;
  }
  if (read.index === null) {
    if (!node.commitIndex || node.log.termAt(node.commitIndex) !== read.term) return;
    read.index = node.commitIndex;
  }
  if (!node.config.hasQuorum(read.acks)) {
    if (read.lastSent === null || node.ticks - read.lastSent >= node.options.heartbeatInterval) {
      read.lastSent = node.ticks;
      broadcastAppend(node, id);
    }
    return;
  }
  if (node.lastApplied < read.index) return;
  node.reads.delete(id);
  read.resolve(read.index);
}

export function ackRead(node, readId, peerId) {
  const read = node.reads.get(readId);
  if (!read || read.index === null || !node.config.isVoter(peerId)) return;
  read.acks.add(peerId);
  checkRead(node, readId, read);
}

export function tickReads(node) {
  for (const [id, read] of node.reads) checkRead(node, id, read);
}
