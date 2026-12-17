export function readIndex(node, timeoutTicks) {
  if (!node.isLeader()) return Promise.reject(node.leaderError());
  return Promise.resolve(node.commitIndex);
}

export function ackRead(node, readId, peerId) {}

export function tickReads(node) {}
