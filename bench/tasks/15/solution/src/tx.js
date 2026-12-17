// Transactions: snapshot reads over the latest B+Tree plus VersionStore history, private write overlay with cmdId
// visibility, savepoints, First-Committer-Wins, SSI and an atomic pager batch per commit.
// Tree layouts: table key = encodeRowid(rowid), value = encodeRow(row);
// index key = extractIndexKey(table, index, row) + encodeRowid(rowid), value empty (unique and plain indexes alike).
import { VaultError } from './errors.js';
import { encodeRow, decodeRow, encodeRowid, decodeRowid, compareBytes } from './codec.js';
import { createTree, get, put, del, scan } from './btree.js';
import { VersionStore } from './mvcc.js';
import { SsiManager, keyInRange } from './ssi.js';

const EMPTY = new Uint8Array(0);
const LOW_ROWID = new Uint8Array(8);
const HIGH_ROWID = new Uint8Array(8).fill(0xff);

function txError(message) {
  return new VaultError('TRANSACTION_ERROR', message);
}

function serializationError(message) {
  return new VaultError('SERIALIZATION_FAILURE', message);
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

export function indexEntryKey(keyBytes, rowid) {
  return concatBytes(keyBytes, encodeRowid(rowid));
}

// Maps a range over index keys (prefix semantics) to tree bounds over index key + rowid suffix.
function treeBounds(range) {
  const o = {};
  if (range.startKey) {
    o.startKey = concatBytes(range.startKey, range.startInc ? LOW_ROWID : HIGH_ROWID);
    o.startInclusive = range.startInc;
  }
  if (range.endKey) {
    o.endKey = concatBytes(range.endKey, range.endInc ? HIGH_ROWID : LOW_ROWID);
    o.endInclusive = range.endInc;
  }
  return o;
}

const tableRoot = table => table.dataRootPage ?? table.rootPage;

function hasNull(table, index, row) {
  const positions = index.columns ?? index.cols.map(name => table.colIndex.get(name));
  return positions.some(col => row[col].type === 'NULL');
}

export class TxManager {
  constructor(hooks) {
    this.hooks = hooks;
    this.pager = hooks.pager;
    this.commitSeq = hooks.pager.getHeader().commitSeq;
    this.nextTxId = 1;
    this.activeTxs = new Map();
    this.versionStore = new VersionStore();
    this.ssi = new SsiManager();
  }

  begin({ readOnly = false } = {}) {
    const tx = new TxContext(this, this.nextTxId, this.commitSeq, readOnly);
    this.nextTxId += 1;
    this.activeTxs.set(tx.id, tx);
    this.ssi.begin(tx.id, tx.snapshotSeq, tx.readOnly);
    return tx;
  }

  finish(tx, status) {
    tx.status = status;
    this.activeTxs.delete(tx.id);
    this.gc();
  }

  gc() {
    let oldest = Infinity;
    for (const tx of this.activeTxs.values()) oldest = Math.min(oldest, tx.snapshotSeq);
    const hasActive = this.activeTxs.size > 0;
    this.versionStore.gc(oldest, hasActive);
    this.ssi.gc(oldest, hasActive);
  }

  tablesById() {
    const map = new Map();
    for (const table of this.hooks.getAllTables()) map.set(table.id, table);
    return map;
  }

  stats() {
    return { activeTransactions: this.activeTxs.size, deadVersions: this.versionStore.deadVersionCount() };
  }

  canRunVacuum() {
    return this.activeTxs.size === 0;
  }
}

export class TxContext {
  constructor(manager, id, snapshotSeq, readOnly) {
    this.manager = manager;
    this.id = id;
    this.snapshotSeq = snapshotSeq;
    this.readOnly = Boolean(readOnly);
    this.status = 'active';
    this.cmdId = 1;
    this.writeLog = [];
    this.overlay = new Map();
    this.indexWrites = new Map();
    this.savepoints = [];
  }

  assertActive() {
    if (this.status !== 'active') throw txError(`transaction ${this.id} is ${this.status}`);
  }

  // The catalog is restored from the markDdl snapshots in the log, so no snapshot is taken per statement.
  beginStatement() {
    this.assertActive();
    this.cmdId += 1;
    return { logLen: this.writeLog.length, catalogSnap: null };
  }

  rollbackStatement(mark) {
    this.assertActive();
    this.truncateLog(mark.logLen);
  }

  savepoint(name) {
    this.assertActive();
    this.savepoints.push({ name, logLen: this.writeLog.length });
  }

  findSavepoint(name) {
    this.assertActive();
    for (let i = this.savepoints.length - 1; i >= 0; i -= 1) if (this.savepoints[i].name === name) return i;
    throw txError(`no such savepoint: ${name}`);
  }

  rollbackTo(name) {
    const i = this.findSavepoint(name);
    this.truncateLog(this.savepoints[i].logLen);
    this.savepoints.length = i + 1;
  }

  release(name) {
    this.savepoints.length = this.findSavepoint(name);
  }

  truncateLog(logLen) {
    this.indexWrites.clear();
    let firstDdl = null;
    while (this.writeLog.length > logLen) {
      const entry = this.writeLog.pop();
      if ('ddlSnap' in entry) {
        firstDdl = entry;
        continue;
      }
      const rows = this.overlay.get(entry.tableId);
      const list = rows.get(entry.rowid);
      list.pop();
      if (list.length === 0) rows.delete(entry.rowid);
      if (rows.size === 0) this.overlay.delete(entry.tableId);
    }
    if (firstDdl) this.manager.hooks.restoreCatalog(firstDdl.ddlSnap);
  }

  firstDdl() {
    return this.writeLog.find((entry) => 'ddlSnap' in entry);
  }

  readOwn(tableId, rowid, readCmdId) {
    const list = this.overlay.get(tableId)?.get(rowid);
    if (list) for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].cmdId < readCmdId) return list[i];
    return null;
  }

  latestRow(table, rowid) {
    if (!tableRoot(table)) return null;
    const bytes = get(this.manager.pager, tableRoot(table), encodeRowid(rowid));
    return bytes ? decodeRow(bytes) : null;
  }

  snapshotRow(table, rowid, readCmdId) {
    const own = this.readOwn(table.id, rowid, readCmdId);
    if (own) return own.row;
    return this.manager.versionStore.getVisibleRow(table.id, rowid, this.snapshotSeq, this.latestRow(table, rowid));
  }

  lock(tableId, indexId, kind, range) {
    const { startKey, startInc, endKey, endInc } = range;
    this.manager.ssi.recordRead(this.id, { tableId, indexId, kind, startKey, startInc, endKey, endInc });
  }

  readRow(table, rowid, { recordLock = true, readCmdId = this.cmdId } = {}) {
    this.assertActive();
    const own = this.readOwn(table.id, rowid, readCmdId);
    if (own) return own.row;
    if (recordLock) {
      const key = encodeRowid(rowid);
      this.lock(table.id, null, 'point', { startKey: key, startInc: true, endKey: key, endInc: true });
    }
    return this.manager.versionStore.getVisibleRow(table.id, rowid, this.snapshotSeq, this.latestRow(table, rowid));
  }

  // startRowid and endRowid are both inclusive; either may be omitted.
  scanTable(table, { startRowid, endRowid, recordLock = true, readCmdId = this.cmdId } = {}) {
    this.assertActive();
    const startKey = startRowid == null ? null : encodeRowid(startRowid);
    const endKey = endRowid == null ? null : encodeRowid(endRowid);
    const range = { startKey, startInc: true, endKey, endInc: true };
    const { pager, versionStore } = this.manager;
    const latest = new Map();
    if (tableRoot(table)) {
      const bounds = { startKey, startInclusive: true, endKey, endInclusive: true };
      for (const { key, value } of scan(pager, tableRoot(table), bounds)) latest.set(decodeRowid(key), decodeRow(value));
    }
    const extra = [...versionStore.collectCandidateRowids(table.id, null, range, this.snapshotSeq)];
    for (const rowid of this.overlay.get(table.id)?.keys() || []) if (keyInRange(encodeRowid(rowid), range)) extra.push(rowid);
    for (const rowid of extra) if (!latest.has(rowid)) latest.set(rowid, null);
    const out = [];
    for (const [rowid, committed] of latest) {
      const own = this.readOwn(table.id, rowid, readCmdId);
      const row = own ? own.row : versionStore.getVisibleRow(table.id, rowid, this.snapshotSeq, committed);
      if (row) out.push({ rowid, row });
    }
    out.sort((a, b) => a.rowid - b.rowid);
    if (recordLock) this.lock(table.id, null, startKey || endKey ? 'range' : 'table', range);
    return out;
  }

  // Index staged keys incrementally so each UNIQUE probe need not rescan the whole INSERT.
  // Old candidates are harmless: scanIndex checks the visible row and its key again.
  overlayCandidates(table, index, exactKey) {
    if (!exactKey) return this.overlay.get(table.id)?.keys() ?? [];
    let cache = this.indexWrites.get(index);
    if (!cache) {
      cache = { cursor: 0, entries: new Map() };
      this.indexWrites.set(index, cache);
    }
    while (cache.cursor < this.writeLog.length) {
      const entry = this.writeLog[cache.cursor++];
      if (entry.tableId !== table.id || !entry.row) continue;
      const bytes = this.manager.hooks.extractIndexKey(table, index, entry.row);
      const key = Buffer.from(bytes).toString('hex');
      if (!cache.entries.has(key)) cache.entries.set(key, new Set());
      cache.entries.get(key).add(entry.rowid);
    }
    return cache.entries.get(Buffer.from(exactKey).toString('hex')) ?? [];
  }

  scanIndex(table, index, { startKey, startInc = true, endKey, endInc = false, exactKey, recordLock = true, readCmdId = this.cmdId } = {}) {
    this.assertActive();
    const range = { startKey: startKey ?? null, startInc, endKey: endKey ?? null, endInc };
    const { pager, versionStore, hooks } = this.manager;
    const rowids = new Set();
    if (index.rootPage) {
      for (const { key } of scan(pager, index.rootPage, treeBounds(range))) rowids.add(decodeRowid(key));
    } else if (tableRoot(table)) {
      // An index created by this transaction is not materialized until commit.
      for (const { key } of scan(pager, tableRoot(table))) rowids.add(decodeRowid(key));
    }
    for (const rowid of versionStore.collectCandidateRowids(table.id, index.id, range, this.snapshotSeq)) rowids.add(rowid);
    for (const rowid of this.overlayCandidates(table, index, exactKey)) rowids.add(rowid);
    const out = [];
    for (const rowid of rowids) {
      const row = this.snapshotRow(table, rowid, readCmdId);
      if (!row) continue;
      const keyBytes = hooks.extractIndexKey(table, index, row);
      if (keyInRange(keyBytes, range)) out.push({ rowid, row, keyBytes });
    }
    out.sort((a, b) => compareBytes(a.keyBytes, b.keyBytes) || a.rowid - b.rowid);
    if (recordLock) {
      const point = range.startKey && range.endKey && startInc && endInc && compareBytes(range.startKey, range.endKey) === 0;
      this.lock(table.id, index.id, point ? 'point' : 'range', range);
    }
    return out;
  }

  stageWrite(table, rowid, rowOrNull) {
    this.assertActive();
    if (this.readOnly) throw txError('cannot write in a read-only transaction');
    const row = rowOrNull || null;
    this.writeLog.push({ cmdId: this.cmdId, tableId: table.id, rowid, row });
    let rows = this.overlay.get(table.id);
    if (!rows) this.overlay.set(table.id, (rows = new Map()));
    const list = rows.get(rowid);
    if (list) list.push({ cmdId: this.cmdId, row });
    else rows.set(rowid, [{ cmdId: this.cmdId, row }]);
  }

  // catalogSnap is the catalog state before this DDL statement changes it.
  markDdl(catalogSnap) {
    this.assertActive();
    if (this.readOnly) throw txError('cannot change the schema in a read-only transaction');
    for (const id of this.manager.activeTxs.keys()) {
      if (id !== this.id) throw txError('schema changes are not allowed while other transactions are active');
    }
    this.writeLog.push({ cmdId: this.cmdId, tableId: null, rowid: null, row: null, ddlSnap: catalogSnap });
  }

  commit() {
    this.assertActive();
    const m = this.manager;
    if (this.writeLog.length === 0) {
      this.guard(() => m.ssi.checkAndCommit(this.id, m.commitSeq, []));
      m.finish(this, 'committed');
      return;
    }
    const prepared = this.guard(() => this.prepareCommit());
    this.guard(() => this.writeCommit(prepared));
    const hasOlderActive = [...m.activeTxs.keys()].some((id) => id !== this.id);
    m.versionStore.recordCommit(prepared.seq, this.id, prepared.changes, hasOlderActive);
    m.finish(this, 'committed');
  }

  rollback() {
    this.assertActive();
    this.abortTx();
  }

  guard(fn) {
    try {
      return fn();
    } catch (error) {
      this.abortTx();
      throw error;
    }
  }

  abortTx() {
    const ddl = this.firstDdl();
    if (ddl) this.manager.hooks.restoreCatalog(ddl.ddlSnap);
    this.manager.ssi.abort(this.id);
    this.manager.finish(this, 'aborted');
  }

  indexKeysOf(table, row) {
    const keys = new Map();
    if (!row) return keys;
    for (const index of table.indexes || []) keys.set(index.id, this.manager.hooks.extractIndexKey(table, index, row));
    return keys;
  }

  collectChanges() {
    const { versionStore } = this.manager;
    const tables = this.manager.tablesById();
    const changes = [];
    for (const [tableId, rows] of this.overlay) {
      const table = tables.get(tableId);
      if (!table) continue;
      for (const [rowid, list] of rows) {
        if (versionStore.hasWriteSince(tableId, rowid, this.snapshotSeq)) {
          throw serializationError(`row ${rowid} was changed by a concurrent transaction`);
        }
        const afterRow = list[list.length - 1].row;
        const committedBefore = this.latestRow(table, rowid);
        if (!committedBefore && !afterRow) continue;
        const oldIndexKeys = this.indexKeysOf(table, committedBefore);
        changes.push({ table, rowid, committedBefore, afterRow, oldIndexKeys, newIndexKeys: this.indexKeysOf(table, afterRow) });
      }
    }
    return changes;
  }

  movesAway(table, index, rowid, keyBytes) {
    const list = this.overlay.get(table.id)?.get(rowid);
    if (!list) return false;
    const row = list[list.length - 1].row;
    return !row || compareBytes(this.manager.hooks.extractIndexKey(table, index, row), keyBytes) !== 0;
  }

  checkUniqueConflicts(changes) {
    const { pager } = this.manager;
    for (const change of changes) {
      if (!change.afterRow) continue;
      for (const index of change.table.indexes || []) {
        if (!index.unique || !index.rootPage || hasNull(change.table, index, change.afterRow)) continue;
        const key = change.newIndexKeys.get(index.id);
        const bounds = treeBounds({ startKey: key, startInc: true, endKey: key, endInc: true });
        for (const { key: entryKey } of scan(pager, index.rootPage, bounds)) {
          const other = decodeRowid(entryKey);
          if (other === change.rowid || this.movesAway(change.table, index, other, key)) continue;
          throw serializationError(`unique index ${index.id} conflicts with a concurrent transaction`);
        }
      }
    }
  }

  prepareCommit() {
    const changes = this.collectChanges();
    const writeKeys = changes.map(({ table, rowid, oldIndexKeys, newIndexKeys }) => {
      const indexKeys = new Map();
      for (const index of table.indexes || []) {
        indexKeys.set(index.id, [oldIndexKeys.get(index.id), newIndexKeys.get(index.id)].filter(Boolean));
      }
      return { tableId: table.id, rowidKey: encodeRowid(rowid), indexKeys };
    });
    this.checkUniqueConflicts(changes);
    const seq = this.manager.commitSeq + 1;
    this.manager.ssi.checkAndCommit(this.id, seq, writeKeys);
    return { seq, changes };
  }

  writeCommit({ seq, changes }) {
    const { pager, hooks } = this.manager;
    const batch = pager.beginWrite();
    const before = hooks.serializeCatalog();
    try {
      const building = hooks.prepareCatalog?.(batch);
      const roots = applyChanges(batch, changes, building);
      hooks.onCatalogCommit(batch, { commitSeq: seq, roots });
      pager.commitWrite(batch);
    } catch (error) {
      pager.abortWrite(batch);
      hooks.restoreCatalog(before);
      throw error;
    }
    this.manager.commitSeq = seq;
  }
}

function applyIndex(batch, rootPage, change, index) {
  const oldKey = change.oldIndexKeys.get(index.id);
  const newKey = change.newIndexKeys.get(index.id);
  if (oldKey && newKey && compareBytes(oldKey, newKey) === 0) return rootPage;
  let root = rootPage;
  if (oldKey) root = del(batch, root, indexEntryKey(oldKey, change.rowid)).rootPageId;
  if (newKey) root = put(batch, root, indexEntryKey(newKey, change.rowid), EMPTY);
  return root;
}

// Returns Map<tableId, { rootPage, indexes: Map<indexId, rootPage> }> for every table the commit touched.
function applyChanges(batch, changes, building) {
  const roots = new Map();
  for (const change of changes) {
    const { table, rowid, afterRow } = change;
    let entry = roots.get(table.id);
    if (!entry) {
      entry = { rootPage: tableRoot(table) || createTree(batch), indexes: new Map() };
      roots.set(table.id, entry);
    }
    const key = encodeRowid(rowid);
    entry.rootPage = afterRow ? put(batch, entry.rootPage, key, encodeRow(afterRow)) : del(batch, entry.rootPage, key).rootPageId;
    for (const index of table.indexes || []) {
      if (building?.has(index)) continue;
      const root = entry.indexes.get(index.id) ?? (index.rootPage || createTree(batch));
      entry.indexes.set(index.id, applyIndex(batch, root, change, index));
    }
  }
  return roots;
}
