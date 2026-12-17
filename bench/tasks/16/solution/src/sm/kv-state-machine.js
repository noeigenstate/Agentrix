import { ErrorCode, RaftKVError } from '../errors.js';
import { KvEngine } from '../storage/kv-engine.js';
import { LockTable } from '../txn/lock-table.js';
import { applyTxnRecord } from '../txn/wal-record.js';
import { compareKeys, decodeJson, keyInRange } from '../util/encoding.js';
import { DedupTable } from './dedup-table.js';

function checkMigration({ epoch, shardId }) {
  if (!Number.isSafeInteger(epoch) || epoch < 1 || !Number.isSafeInteger(shardId) || shardId < 0) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid migration identity');
  }
}

function sameRange(a, b) {
  return a.startKey === b.startKey && a.endKey === b.endKey;
}

function changesSince(base, current) {
  const previous = new Map(base);
  const entries = [];
  for (const [key, value] of current) {
    if (previous.get(key) !== value) entries.push([key, value]);
    previous.delete(key);
  }
  return { entries, deleted: [...previous.keys()] };
}

function chunkBytes({ chunkIndex, totalChunks, offset, data, done, phase }) {
  if (!['BASE', 'DELTA'].includes(phase) || !Number.isSafeInteger(chunkIndex) || chunkIndex < 0
    || !Number.isSafeInteger(totalChunks) || chunkIndex >= totalChunks || done !== (chunkIndex === totalChunks - 1)
    || !Number.isSafeInteger(offset) || offset < 0 || typeof data !== 'string' || !data) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid migration chunk');
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid base64 data');
  return bytes;
}

export class KvStateMachine {
  engine = new KvEngine();
  dedup = new DedupTable();
  locks = new LockTable();
  coordinators = new Map();
  participants = new Map();
  migration = null;
  frozenRanges = [];
  #incoming = null;

  constructor({ groupId }) {
    this.groupId = groupId;
  }

  #checkFrozen(key, proposalEpoch) {
    const range = this.frozenRanges.find(range => keyInRange(key, range.startKey, range.endKey));
    if (!range) return;
    if (proposalEpoch < range.freezeEpoch) {
      throw new RaftKVError(ErrorCode.STALE_EPOCH, 'Proposal crossed a split barrier', {
        currentEpoch: range.freezeEpoch, requestEpoch: proposalEpoch
      });
    }
    if (this.migration?.freezeEpoch === range.freezeEpoch) {
      throw new RaftKVError(ErrorCode.SHARD_MIGRATING, 'Key range is frozen', {
        shardId: this.migration.shardId, groupId: this.groupId, epoch: this.migration.epoch
      });
    }
  }

  #checkLock(key) {
    const holder = this.locks.get(key);
    if (holder) {
      throw new RaftKVError(ErrorCode.TXN_LOCKED, 'Key is locked', {
        key, holderTxnId: holder.txnId, holderTs: holder.ts
      });
    }
  }

  get(key) {
    this.#checkFrozen(key);
    this.#checkLock(key);
    return this.engine.get(key);
  }

  apply(command, index, term) {
    switch (command?.type) {
      case 'PUT':
      case 'DEL': return this.#write(command);
      case 'SHARD_BEGIN_MIGRATION': return this.#begin(command);
      case 'SHARD_FREEZE_RANGE': return this.#freeze(command);
      case 'SHARD_APPLY_CHUNK': return this.#applyChunk(command);
      case 'SHARD_GC': return this.#gc(command);
    }
    if (typeof command?.type !== 'string' || !command.type.startsWith('TXN_')) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Unknown data command');
    }
    if (command.type === 'TXN_PREPARE') {
      if (!Array.isArray(command.ops) || !command.ops.length) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Missing transaction operations');
      for (const op of command.ops) this.#checkFrozen(op?.key, command.epoch);
    }
    return applyTxnRecord(this, command, index);
  }

  #write({ type, key, value, clientId, seqNo, proposalEpoch }) {
    if (typeof key !== 'string' || !key || (type === 'PUT' && typeof value !== 'string')
      || (proposalEpoch !== undefined && (!Number.isSafeInteger(proposalEpoch) || proposalEpoch < 0))
      || typeof clientId !== 'string' || !clientId || !Number.isSafeInteger(seqNo) || seqNo < 1) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid write request');
    }
    this.#checkFrozen(key, proposalEpoch);
    const previous = this.dedup.get(clientId);
    if (seqNo === previous?.lastSeqNo) return previous.lastResult;
    if (seqNo < previous?.lastSeqNo) return { duplicate: true, stale: true, result: null };
    this.#checkLock(key);
    let result = true;
    if (type === 'PUT') this.engine.put(key, value);
    else result = this.engine.del(key);
    this.dedup.record(clientId, seqNo, result);
    return result;
  }

  #begin(command) {
    checkMigration(command);
    const { epoch, shardId, startKey, endKey } = command;
    if (typeof startKey !== 'string' || !startKey || compareKeys(startKey, endKey) >= 0) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid migration range');
    }
    if (this.frozenRanges.some(range => range.freezeEpoch > epoch)) return true;
    if (this.migration) {
      if (this.migration.epoch === epoch && this.migration.shardId === shardId && sameRange(this.migration, command)) return true;
      throw new RaftKVError(ErrorCode.SHARD_MIGRATING, 'Previous split is still active', { shardId, groupId: this.groupId, epoch });
    }
    const base = { entries: this.engine.exportEntries(startKey, endKey), dedup: this.dedup.snapshot() };
    this.migration = { epoch, shardId, startKey, endKey, base };
    return true;
  }

  #freeze(command) {
    const { epoch, shardId, startKey, endKey, freezeEpoch } = command;
    if (freezeEpoch === epoch + 1 && this.frozenRanges.some(range => range.freezeEpoch === freezeEpoch && sameRange(range, command))) return true;
    const migration = this.migration;
    if (!migration || migration.epoch !== epoch || migration.shardId !== shardId || !sameRange(migration, command)
      || !Number.isSafeInteger(freezeEpoch) || freezeEpoch !== epoch + 1) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'No matching migration to freeze');
    }
    for (const [key] of this.locks.snapshot()) {
      if (keyInRange(key, startKey, endKey)) this.#checkLock(key);
    }
    const changes = changesSince(migration.base.entries, this.engine.exportEntries(startKey, endKey));
    migration.delta = { ...changes, dedup: this.dedup.snapshot() };
    migration.freezeEpoch = freezeEpoch;
    this.frozenRanges.push({ startKey, endKey, freezeEpoch });
    return true;
  }

  #applyChunk(command) {
    checkMigration(command);
    const bytes = chunkBytes(command);
    const { epoch, shardId, phase, chunkIndex, offset, totalChunks, data, done } = command;
    const incoming = this.#incoming ?? { epoch, shardId };
    if (incoming.epoch !== epoch || incoming.shardId !== shardId || (phase === 'DELTA' && !incoming.BASE?.complete)) {
      return { accepted: false, nextOffset: 0 };
    }
    const transfer = incoming[phase] ?? { totalChunks, nextOffset: 0, parts: [] };
    const { nextOffset, parts } = transfer;
    if (transfer.totalChunks !== totalChunks) return { accepted: false, nextOffset };
    if (transfer.complete) return { accepted: true, nextOffset };
    if (chunkIndex < parts.length) return { accepted: parts[chunkIndex] === data, nextOffset };
    if (chunkIndex !== parts.length || offset !== nextOffset) return { accepted: false, nextOffset };
    if (done) {
      const buffers = parts.map(part => Buffer.from(part, 'base64'));
      buffers.push(bytes);
      this.#install(phase, decodeJson(Buffer.concat(buffers)));
      // Keep the receipt across restarts so an old BASE cannot overwrite later writes.
      transfer.complete = true;
      delete transfer.parts;
    } else {
      parts.push(data);
    }
    transfer.nextOffset += bytes.length;
    incoming[phase] = transfer;
    this.#incoming = incoming;
    return { accepted: true, nextOffset: transfer.nextOffset };
  }

  #install(phase, payload) {
    const { entries, dedup, deleted } = payload ?? {};
    if (!Array.isArray(entries) || entries.some(pair => !Array.isArray(pair) || pair.length !== 2
      || typeof pair[0] !== 'string' || !pair[0] || typeof pair[1] !== 'string')
      || (phase === 'DELTA' && (!Array.isArray(deleted) || deleted.some(key => typeof key !== 'string' || !key)))) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid migration data');
    }
    this.dedup.merge(dedup);
    this.engine.loadEntries(entries, { clear: phase === 'BASE' });
    if (phase === 'DELTA') {
      for (const key of deleted) this.engine.del(key);
    }
  }

  #gc(command) {
    const migration = this.migration;
    if (!migration || migration.epoch !== command.epoch) return true;
    if (!migration.freezeEpoch || !sameRange(migration, command)) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Range is not ready for cleanup');
    }
    this.engine.deleteRange(command.startKey, command.endKey);
    this.migration = null;
    return true;
  }

  snapshot() {
    return structuredClone({
      entries: this.engine.exportEntries(), dedup: this.dedup.snapshot(), locks: this.locks.snapshot(),
      coordinators: [...this.coordinators], participants: [...this.participants],
      migration: this.migration, frozenRanges: this.frozenRanges, incoming: this.#incoming
    });
  }

  restore(data) {
    const state = structuredClone(data);
    this.engine.loadEntries(state.entries, { clear: true });
    this.dedup.restore(state.dedup);
    this.locks.restore(state.locks);
    this.coordinators = new Map(state.coordinators);
    this.participants = new Map(state.participants);
    this.migration = state.migration;
    this.frozenRanges = state.frozenRanges;
    this.#incoming = state.incoming;
  }
}
