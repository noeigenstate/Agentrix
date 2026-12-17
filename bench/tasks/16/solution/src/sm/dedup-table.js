import { ErrorCode, RaftKVError } from '../errors.js';

function update(records, clientId, seqNo, result) {
  if (typeof clientId !== 'string' || !clientId || !Number.isSafeInteger(seqNo) || seqNo < 1 || result === undefined) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid deduplication record');
  }
  if (seqNo > (records.get(clientId)?.lastSeqNo ?? 0)) {
    records.set(clientId, { lastSeqNo: seqNo, lastResult: structuredClone(result) });
  }
}

function load(data, records = new Map()) {
  if (!Array.isArray(data)) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid deduplication data');
  for (const pair of data) {
    if (!Array.isArray(pair) || pair.length !== 2) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid deduplication entry');
    update(records, pair[0], pair[1]?.lastSeqNo, pair[1]?.lastResult);
  }
  return records;
}

export class DedupTable {
  #records = new Map();

  get(clientId) {
    const record = this.#records.get(clientId);
    return record ? structuredClone(record) : null;
  }

  record(clientId, seqNo, result) {
    update(this.#records, clientId, seqNo, result);
  }

  snapshot() {
    return structuredClone([...this.#records]);
  }

  restore(data) {
    this.#records = load(data);
  }

  merge(data) {
    this.#records = load(data, new Map(this.#records));
  }
}
