// In-memory history for snapshot reads: before-images of rows, old index keys and deleted/added rowids.
// Only kept while an older transaction is active; the B+Tree on disk always holds the latest committed version.
import { encodeRowid } from './codec.js';
import { keyInRange } from './ssi.js';

function pushTo(map, key, entry) {
  const list = map.get(key);
  if (list) list.push(entry);
  else map.set(key, [entry]);
}

function pruneMap(map, oldestActiveSnapshot) {
  for (const [key, list] of map) {
    const kept = list.filter((entry) => entry.commitSeq > oldestActiveSnapshot);
    if (kept.length === 0) map.delete(key);
    else if (kept.length !== list.length) map.set(key, kept);
  }
}

export class VersionStore {
  constructor() {
    this.rows = new Map();
    this.indexDeltas = new Map();
    this.deletedOrAddedRowids = new Map();
  }

  // changes: Array<{ table, rowid, committedBefore, afterRow, oldIndexKeys: Map<indexId, Uint8Array> }>
  recordCommit(commitSeq, txId, changes, hasOlderActive) {
    if (!hasOlderActive) return;
    for (const { table, rowid, committedBefore, afterRow, oldIndexKeys } of changes) {
      pushTo(this.rows, `${table.id}:${rowid}`, { commitSeq, beforeRow: committedBefore, txId });
      for (const [indexId, keyBytes] of oldIndexKeys || []) {
        pushTo(this.indexDeltas, `${table.id}:${indexId}`, { commitSeq, keyBytes, rowid });
      }
      if (!committedBefore || !afterRow) pushTo(this.deletedOrAddedRowids, String(table.id), { commitSeq, rowid });
    }
  }

  getVisibleRow(tableId, rowid, snapshotSeq, latestCommittedRow) {
    const list = this.rows.get(`${tableId}:${rowid}`);
    if (list) for (const entry of list) if (entry.commitSeq > snapshotSeq) return entry.beforeRow;
    return latestCommittedRow;
  }

  hasWriteSince(tableId, rowid, snapshotSeq) {
    const list = this.rows.get(`${tableId}:${rowid}`);
    return Boolean(list && list.some((entry) => entry.commitSeq > snapshotSeq));
  }

  // indexId null: range is over encodeRowid keys and deleted/added rowids are searched.
  collectCandidateRowids(tableId, indexId, range, snapshotSeq) {
    const out = new Set();
    if (indexId === null) {
      for (const entry of this.deletedOrAddedRowids.get(String(tableId)) || []) {
        if (entry.commitSeq > snapshotSeq && keyInRange(encodeRowid(entry.rowid), range)) out.add(entry.rowid);
      }
      return out;
    }
    for (const entry of this.indexDeltas.get(`${tableId}:${indexId}`) || []) {
      if (entry.commitSeq > snapshotSeq && keyInRange(entry.keyBytes, range)) out.add(entry.rowid);
    }
    return out;
  }

  gc(oldestActiveSnapshot, hasActive) {
    const maps = [this.rows, this.indexDeltas, this.deletedOrAddedRowids];
    for (const map of maps) {
      if (hasActive) pruneMap(map, oldestActiveSnapshot);
      else map.clear();
    }
  }

  deadVersionCount() {
    let count = 0;
    for (const list of this.rows.values()) count += list.length;
    return count;
  }
}
