export class LearnerSync {
  #promoting = new Set();

  constructor({ host }) {
    this.host = host;
  }

  caughtUp(node, nodeId) {
    const matchIndex = node.matchIndex.get(nodeId) ?? 0;
    return node.commitIndex - matchIndex <= this.host.options.learnerCatchupThreshold;
  }

  tick(node) {
    if (!node.isLeader() || this.#promoting.has(node) || node.pendingConfigIndex > node.commitIndex) return;
    const nodeId = node.config.autoPromote?.find(id => node.config.isLearner(id) && this.caughtUp(node, id));
    if (!nodeId) return;
    this.#promoting.add(node);
    // A new leader can resume promotion from the replicated learner list.
    this.host.membership.promoteLearner({ groupId: node.groupId, nodeId })
      .catch(() => {})
      .finally(() => this.#promoting.delete(node));
  }
}
