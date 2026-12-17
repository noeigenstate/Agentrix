import { txnKey } from './wal-record.js';

export class TxnRecovery {
  inFlight = new Set();

  constructor({ host }) {
    this.host = host;
  }

  tick() {
    const { host } = this;
    const now = host.now();
    for (const [groupId, node] of host.groups) {
      if (groupId === 'meta' || !node.isLeader()) continue;
      for (const record of node.sm.coordinators.values()) {
        if (record.status === 'INIT') {
          if (record.deadline <= now) this.#recover(groupId, record);
        } else if (record.participants?.length && !host.coordinator.deliveries?.has(record)) {
          this.#recover(groupId, record);
        }
      }
      for (const record of node.sm.participants.values()) {
        if (record.status === 'PREPARED' && record.deadline <= now) this.#recover(groupId, record);
      }
    }
  }

  async #recover(groupId, record) {
    const id = txnKey(record);
    if (this.inFlight.has(id)) return;
    this.inFlight.add(id);
    const { txnId, ts, attempt = 0 } = record;
    const tx = { txnId, ts, attempt };
    const { coordinator, participant } = this.host;
    try {
      if (record.status === 'INIT') {
        await coordinator.query(groupId, tx);
      } else if (record.status === 'PREPARED') {
        const { status } = await this.host.rpc(record.coordinatorGroupId, 'TxnQueryReq', tx);
        if (status === 'COMMITTED') await participant.commit(groupId, tx);
        if (status === 'ABORTED') await participant.abort(groupId, tx);
      } else {
        await coordinator.resend(groupId, record);
      }
    } catch {
      // Only a replicated decision can release a prepared lock. Retry on a later tick.
    } finally {
      this.inFlight.delete(id);
    }
  }
}
