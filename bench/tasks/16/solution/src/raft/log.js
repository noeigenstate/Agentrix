import { ErrorCode, RaftKVError } from '../errors.js';

function contiguous(entries, start) {
  return Array.isArray(entries) && entries.every((entry, i) =>
    entry?.index === start + i && Number.isSafeInteger(entry.term) && entry.term >= 0);
}

export class RaftLog {
  constructor({ wal, snapshotIndex = 0, snapshotTerm = 0 }) {
    this.wal = wal;
    this.snapshotIndex = snapshotIndex;
    this.snapshotTerm = snapshotTerm;
    const entries = wal.open();
    // A snapshot may have reached disk just before the WAL was compacted.
    const boundary = entries.find(entry => entry?.index === snapshotIndex);
    this.entries = boundary && boundary.term !== snapshotTerm ? [] : entries.filter(entry => (entry?.index ?? Infinity) > snapshotIndex);
    if (!contiguous(this.entries, snapshotIndex + 1)) throw new RaftKVError(ErrorCode.IO_ERROR, 'Discontinuous Raft log');
    if (entries.length !== this.entries.length) wal.rewrite(this.entries);
  }

  lastIndex() {
    return this.snapshotIndex + this.entries.length;
  }

  lastTerm() {
    return this.entries.at(-1)?.term ?? this.snapshotTerm;
  }

  termAt(index) {
    if (index === this.snapshotIndex) return this.snapshotTerm;
    return this.entryAt(index)?.term ?? -1;
  }

  entryAt(index) {
    return this.entries[index - this.snapshotIndex - 1] ?? null;
  }

  slice(start, end = this.lastIndex() + 1) {
    const first = this.snapshotIndex + 1;
    return this.entries.slice(Math.max(0, start - first), Math.max(0, end - first));
  }

  lastIndexOfTerm(term) {
    const entry = this.entries.findLast(item => item.term === term);
    return entry?.index ?? (term === this.snapshotTerm ? this.snapshotIndex : -1);
  }

  append(entries, { sync = true } = {}) {
    if (!contiguous(entries, this.lastIndex() + 1)) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid log append');
    this.wal.appendBatch(entries, { sync });
    for (const entry of entries) this.entries.push(entry);
    return this.lastIndex();
  }

  truncateFrom(index, { sync = true } = {}) {
    if (!Number.isSafeInteger(index) || index <= this.snapshotIndex) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid truncation');
    if (index > this.lastIndex()) return;
    const count = index - this.snapshotIndex - 1;
    this.wal.truncateTo(count, { sync });
    this.entries.length = count;
  }

  compact(index) {
    const term = this.termAt(index);
    if (term < 0) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid compaction index');
    this.#replace(index, term, this.slice(index + 1));
  }

  installSnapshot(index, term) {
    const suffix = this.termAt(index) === term ? this.slice(index + 1) : [];
    this.#replace(index, term, suffix);
  }

  #replace(index, term, suffix) {
    this.wal.rewrite(suffix);
    this.snapshotIndex = index;
    this.snapshotTerm = term;
    this.entries = suffix;
  }
}
