import { VaultError } from './errors.js';
import { createNodeVfs } from './vfs.js';
import { openPager } from './pager.js';
import { put, scan } from './btree.js';
import { decodeRow, decodeRowid } from './codec.js';
import { Catalog, extractIndexKey } from './catalog.js';
import { TxManager, indexEntryKey } from './tx.js';
import { parseScript, parseStatement } from './parser.js';
import { fromJsParam } from './expr.js';
import { executeStatement } from './executor.js';

export { VaultError };

const EMPTY = new Uint8Array(0);
const VFS_METHODS = ['open', 'close', 'read', 'write', 'sync', 'truncate', 'size', 'exists', 'unlink', 'rename', 'syncDir', 'list'];

function invalid(message) {
  throw new VaultError('INVALID_ARGUMENT', message);
}

function checkOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid('Expected an options object');
}

function backfill(batch, table, indexes) {
  // The table already includes this commit's INSERTs, UPDATEs and DELETEs.
  for (const { key, value } of scan(batch, table.dataRootPage)) {
    const row = decodeRow(value);
    const rowid = decodeRowid(key);
    for (const index of indexes) {
      const entry = indexEntryKey(extractIndexKey(table, index, row), rowid);
      index.rootPage = put(batch, index.rootPage, entry, EMPTY);
    }
  }
}

function createManager(pager, catalog) {
  let building;
  return new TxManager({
    pager, extractIndexKey,
    getTable: name => catalog.getTable(name),
    getAllTables: () => catalog.getAllTables(),
    serializeCatalog: () => catalog.serializeSnapshot(),
    restoreCatalog: snapshot => catalog.restoreSnapshot(snapshot),
    prepareCatalog(batch) {
      building = new Set(catalog.getAllTables().flatMap(table => table.indexes.filter(index => !index.rootPage)));
      catalog.prepareCommit(batch);
      return building;
    },
    onCatalogCommit(batch, { commitSeq, roots }) {
      batch.setHeader({ commitSeq });
      for (const table of catalog.getAllTables()) {
        const updated = roots.get(table.id);
        if (updated) {
          table.dataRootPage = updated.rootPage;
          for (const index of table.indexes) index.rootPage = updated.indexes.get(index.id) ?? index.rootPage;
        }
        const pending = table.indexes.filter(index => building.has(index));
        if (pending.length) backfill(batch, table, pending);
      }
      catalog.saveCommit(batch);
    },
  });
}

function transactionHandle(tx, checkOpen, run) {
  const check = () => {
    checkOpen();
    tx.assertActive();
  };
  const savepointAction = action => name => {
    check();
    if (typeof name !== 'string' || !name) invalid('Expected a nonempty savepoint name');
    tx[action](name);
  };
  return {
    id: tx.id,
    get status() { return tx.status; },
    exec(sql, params = []) {
      check();
      return run(parseStatement(sql), params, tx);
    },
    savepoint: savepointAction('savepoint'),
    rollbackTo: savepointAction('rollbackTo'),
    release: savepointAction('release'),
    commit() { checkOpen(); tx.commit(); },
    rollback() { checkOpen(); tx.rollback(); },
  };
}

class Database {
  #pager;
  #catalog;
  #manager;
  #options;
  #session = null;
  #closed = false;

  constructor(pager, options) {
    this.#pager = pager;
    this.#options = options;
    this.#reload();
  }

  #reload() {
    const nextTxId = this.#manager?.nextTxId ?? 1;
    this.#catalog = new Catalog(this.#pager);
    this.#manager = createManager(this.#pager, this.#catalog);
    this.#manager.nextTxId = nextTxId;
  }

  #checkOpen() {
    if (this.#closed) throw new VaultError('DATABASE_CLOSED', 'Database is closed');
  }

  #start(readOnly) {
    for (const tx of this.#manager.activeTxs.values()) {
      if (tx.firstDdl()) throw new VaultError('TRANSACTION_ERROR', 'Another transaction has pending schema changes');
    }
    return this.#manager.begin({ readOnly });
  }

  begin(options = {}) {
    this.#checkOpen();
    checkOptions(options);
    const { readOnly = false } = options;
    if (typeof readOnly !== 'boolean') invalid('readOnly must be a boolean');
    return transactionHandle(this.#start(readOnly), () => this.#checkOpen(), (stmt, params, tx) => this.#run(stmt, params, tx));
  }

  exec(sql, params = []) {
    this.#checkOpen();
    return this.#run(parseStatement(sql), params, this.#session);
  }

  execMany(sql) {
    this.#checkOpen();
    return parseScript(sql).map(stmt => this.#run(stmt, [], this.#session));
  }

  #run(stmt, params, tx) {
    if (!Array.isArray(params) || params.length !== stmt.paramCount) invalid(`Expected ${stmt.paramCount} parameters`);
    switch (stmt.type) {
      case 'begin':
        if (tx) throw new VaultError('TRANSACTION_ERROR', 'Transaction already active');
        this.#session = this.#start(stmt.readOnly);
        break;
      case 'commit': case 'rollback':
        if (!tx) throw new VaultError('TRANSACTION_ERROR', 'No active transaction');
        if (tx === this.#session) this.#session = null;
        tx[stmt.type]();
        break;
      case 'savepoint': case 'rollbackTo': case 'release':
        if (!tx) throw new VaultError('TRANSACTION_ERROR', 'No active transaction');
        tx[stmt.type](stmt.name);
        break;
      case 'checkpoint': this.checkpoint(); break;
      case 'vacuum': this.vacuum(); break;
      default: return this.#execute(tx, stmt, Array.from(params, fromJsParam));
    }
    return { columns: [], rows: [], changes: 0, lastInsertRowid: null };
  }

  #execute(tx, stmt, params) {
    if (tx) return executeStatement(tx, this.#catalog, stmt, params, this.#options);
    const auto = this.#start(false);
    try {
      const result = executeStatement(auto, this.#catalog, stmt, params, this.#options);
      auto.commit();
      return result;
    } catch (error) {
      if (auto.status === 'active') auto.rollback();
      throw error;
    }
  }

  checkpoint() {
    this.#checkOpen();
    return this.#pager.checkpoint();
  }

  vacuum() {
    this.#checkOpen();
    if (!this.#manager.canRunVacuum()) throw new VaultError('TRANSACTION_ERROR', 'Cannot vacuum during an active transaction');
    try {
      const result = this.#pager.compactFrom(batch => this.#catalog.rebuildForVacuum(this.#pager, batch));
      this.#manager.ssi.clear();
      return result;
    } finally {
      // A failed rename or directory sync may leave either layout installed.
      this.#reload();
    }
  }

  integrityCheck() {
    this.#checkOpen();
    const errors = [...this.#pager.verifyPages().errors, ...this.#catalog.verify(this.#pager).errors];
    return { ok: errors.length === 0, errors };
  }

  stats() {
    this.#checkOpen();
    const { pageSize, pageCount, walFrames } = this.#pager.stats();
    return { pageSize, pageCount, walFrames, ...this.#manager.stats() };
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    try {
      for (const tx of this.#manager.activeTxs.values()) tx.rollback();
      this.#session = null;
    } finally {
      this.#pager.close();
    }
  }
}

export function openDatabase(dir, options = {}) {
  if (typeof dir !== 'string' || !dir) invalid('Expected a nonempty database directory');
  checkOptions(options);
  const { vfs, pageSize = 4096, createIfMissing = true, cachePages = 256, maxRecursionDepth = 1000 } = options;
  if (vfs !== undefined && VFS_METHODS.some(name => typeof vfs?.[name] !== 'function')) invalid('Invalid VFS');
  if (typeof createIfMissing !== 'boolean' || pageSize !== 4096) invalid('Invalid database options');
  if (![cachePages, maxRecursionDepth].every(n => Number.isSafeInteger(n) && n >= 0)) invalid('Invalid cache or recursion limit');
  let pager;
  try {
    pager = openPager(vfs ?? createNodeVfs(dir), { pageSize, cachePages, createIfMissing });
    return new Database(pager, { maxRecursionDepth });
  } catch (error) {
    pager?.close();
    if (error instanceof VaultError) throw error;
    throw new VaultError('IO_ERROR', error.message, error.code);
  }
}
