// Serializable Snapshot Isolation (Cahill): SIREAD locks, rw-antidependency edges and dangerous-structure checks.
// Lock ranges use prefix semantics: a key that starts with a bound counts as equal to that bound.
import { VaultError } from './errors.js';
import { compareBytes } from './codec.js';

function startsWith(key, prefix) {
  if (key.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) if (key[i] !== prefix[i]) return false;
  return true;
}

function compareToBound(key, bound) {
  return startsWith(key, bound) ? 0 : compareBytes(key, bound);
}

// range: { startKey: Uint8Array|null, startInc, endKey: Uint8Array|null, endInc }
export function keyInRange(key, range) {
  if (range.startKey) {
    const c = compareToBound(key, range.startKey);
    if (c < 0 || (c === 0 && !range.startInc)) return false;
  }
  if (range.endKey) {
    const c = compareToBound(key, range.endKey);
    if (c > 0 || (c === 0 && !range.endInc)) return false;
  }
  return true;
}

export function lockHits(lock, writeKey) {
  if (lock.tableId !== writeKey.tableId) return false;
  if (lock.kind === 'table') return true;
  if (lock.indexId === null) return keyInRange(writeKey.rowidKey, lock);
  const keys = writeKey.indexKeys.get(lock.indexId) || [];
  return keys.some((key) => keyInRange(key, lock));
}

function addEdge(reader, writer) {
  reader.outConflicts.add(writer.id);
  writer.inConflicts.add(reader.id);
}

export class SsiManager {
  constructor() {
    this.txs = new Map();
  }

  begin(txId, snapshotSeq, readOnly) {
    this.txs.set(txId, {
      id: txId, snapshotSeq, commitSeq: null, status: 'active', readOnly: Boolean(readOnly),
      inConflicts: new Set(), outConflicts: new Set(), siReads: [], writeKeys: [],
    });
  }

  recordRead(txId, lock) {
    const reader = this.txs.get(txId);
    if (!reader || reader.status !== 'active') return;
    reader.siReads.push(lock);
    for (const writer of this.txs.values()) {
      if (writer.status !== 'committed' || writer.commitSeq <= reader.snapshotSeq) continue;
      if (writer.writeKeys.some((wk) => lockHits(lock, wk))) addEdge(reader, writer);
    }
  }

  // A record dropped by gc() was committed, so a missing id counts as committed and not aborted.
  isLive(id) {
    const rec = this.txs.get(id);
    return !rec || rec.status !== 'aborted';
  }

  isCommitted(id) {
    const rec = this.txs.get(id);
    return !rec || rec.status === 'committed';
  }

  neighbours(id, side) {
    const rec = this.txs.get(id);
    return rec ? [...rec[side]] : [];
  }

  isDangerous(t) {
    const ins = [...t.inConflicts];
    const outs = [...t.outConflicts];
    if (ins.some((r) => this.isLive(r)) && outs.some((w) => this.isCommitted(w))) return true;
    if (ins.some((p) => this.isCommitted(p) && this.neighbours(p, 'inConflicts').some((r) => this.isLive(r)))) return true;
    return outs.some((p) => this.isCommitted(p) && this.neighbours(p, 'outConflicts').some((w) => this.isCommitted(w)));
  }

  checkAndCommit(txId, commitSeq, writeKeys) {
    const t = this.txs.get(txId);
    if (!t || t.status !== 'active') throw new VaultError('TRANSACTION_ERROR', `transaction ${txId} is not active`);
    t.writeKeys = writeKeys;
    for (const r of this.txs.values()) {
      if (r === t || r.status === 'aborted') continue;
      if (r.status === 'committed' && r.commitSeq <= t.snapshotSeq) continue;
      if (r.siReads.some((lock) => writeKeys.some((wk) => lockHits(lock, wk)))) addEdge(r, t);
    }
    if (this.isDangerous(t)) {
      this.abort(txId);
      throw new VaultError('SERIALIZATION_FAILURE', 'could not serialize access due to read/write dependencies among transactions');
    }
    t.status = 'committed';
    t.commitSeq = commitSeq;
  }

  abort(txId) {
    const t = this.txs.get(txId);
    if (!t) return;
    t.status = 'aborted';
    for (const id of t.inConflicts) this.txs.get(id)?.outConflicts.delete(txId);
    for (const id of t.outConflicts) this.txs.get(id)?.inConflicts.delete(txId);
    this.txs.delete(txId);
  }

  gc(oldestActiveSnapshot, hasActive) {
    for (const [id, rec] of this.txs) {
      if (rec.status !== 'committed') continue;
      if (!hasActive || rec.commitSeq <= oldestActiveSnapshot) this.txs.delete(id);
    }
  }

  clear() {
    this.txs.clear();
  }
}
