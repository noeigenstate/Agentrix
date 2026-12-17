import { createTree, del, dropTree, put, scan, verifyTree } from './btree.js';
import { encodeKey } from './codec.js';
import { VaultError } from './errors.js';

function invalid(message) {
  throw new VaultError('CATALOG_ERROR', message);
}

export function normalizeType(raw) {
  if (typeof raw !== 'string') invalid('Expected a column type');
  switch (raw.toUpperCase()) {
    case 'INT': case 'INTEGER': return 'INTEGER';
    case 'FLOAT': case 'DOUBLE': case 'REAL': return 'REAL';
    case 'BOOL': case 'BOOLEAN': return 'BOOLEAN';
    case 'TEXT': return 'TEXT';
    default: invalid(`Unknown column type: ${raw}`);
  }
}

export function buildIndexKeyInfo(table, index, row) {
  const values = index.cols.map(name => row[table.colIndex.get(name)]);
  return { keyBytes: encodeKey(values), hasNull: values.some(v => v.type === 'NULL') };
}

export function extractIndexKey(table, index, row) {
  return buildIndexKeyInfo(table, index, row).keyBytes;
}

function indexColumns(table) {
  table.colIndex = new Map(table.columns.map((col, i) => [col.name, i]));
  return table;
}

function tableRecord({ colIndex, ...record }) {
  return record;
}

export function requireColumns(table, cols) {
  if (!Array.isArray(cols) || !cols.length || new Set(cols).size !== cols.length) invalid(`Invalid column list for ${table.name}`);
  for (const name of cols) {
    if (!table.colIndex.has(name)) invalid(`Unknown column: ${table.name}.${name}`);
  }
  return cols;
}

export function sameColumns(a, b) {
  return a.length === b.length && a.every((name, i) => name === b[i]);
}

export function hasUniqueKey(table, cols) {
  const matches = key => sameColumns(key.cols, cols);
  return (table.primaryKey && matches(table.primaryKey)) || table.uniques.some(matches) || table.indexes.some(index => index.unique && matches(index));
}

function validateCheck(table, expr) {
  if (!expr || typeof expr !== 'object' || expr.type === 'select') return;
  if (expr.type === 'column' && ((expr.table != null && expr.table !== table.name) || !table.colIndex.has(expr.name))) {
    invalid(`Unknown column in CHECK: ${expr.name}`);
  }
  for (const child of Object.values(expr)) validateCheck(table, child);
}

function constraintsOf(ast) {
  const inline = [];
  for (const col of ast.columns) {
    const columns = [col.name];
    if (col.primaryKey) inline.push({ type: 'primaryKey', columns });
    if (col.unique) inline.push({ type: 'unique', columns });
    if (col.references) inline.push({ type: 'foreignKey', columns, references: col.references });
  }
  return inline.concat(ast.constraints ?? []);
}

function foreignKey(catalog, table, { name = null, columns, references }) {
  const target = references?.table === table.name ? table : catalog.getTable(references?.table);
  if (!target) invalid(`Unknown referenced table: ${references?.table}`);
  const cols = requireColumns(table, columns);
  const refCols = requireColumns(target, references.columns ?? target.primaryKey?.cols);
  if (cols.length !== refCols.length) invalid('Foreign key column count mismatch');
  if (!hasUniqueKey(target, refCols)) invalid('A foreign key must reference a unique key');
  if (cols.some((col, i) => table.columns[table.colIndex.get(col)].type !== target.columns[target.colIndex.get(refCols[i])].type)) {
    invalid('Foreign key column types must match');
  }
  const { onDelete = 'RESTRICT', onUpdate = 'RESTRICT' } = references;
  const actions = ['RESTRICT', 'CASCADE', 'SET NULL'];
  if (!actions.includes(onDelete) || !actions.includes(onUpdate)) invalid('Invalid foreign key action');
  return { name, cols, refTable: target.name, refCols: [...refCols], onDelete, onUpdate };
}

function defineTable(catalog, ast) {
  if (!ast.name || !Array.isArray(ast.columns) || !ast.columns.length || ast.columns.some(col => !col?.name)) {
    invalid('Expected a table name and columns');
  }
  const constraints = constraintsOf(ast);
  const keys = constraints.filter(c => c.type === 'primaryKey');
  if (keys.length > 1) invalid(`Multiple primary keys on ${ast.name}`);
  const pk = keys[0]?.columns;
  const columns = ast.columns.map(col => {
    const isPrimaryKey = Array.isArray(pk) && pk.includes(col.name);
    return {
      name: col.name, type: normalizeType(col.dataType), notNull: isPrimaryKey || Boolean(col.notNull),
      defaultExpr: col.defaultExpr ?? null, checkExprs: col.checks ?? [], isPrimaryKey,
    };
  });
  const table = indexColumns({
    id: catalog.nextTableId, name: ast.name, columns, primaryKey: null,
    uniques: [], checks: [], foreignKeys: [], indexes: [], dataRootPage: 0, nextRowid: 1,
  });
  if (table.colIndex.size !== columns.length) invalid(`Duplicate column in ${table.name}`);
  // Resolve the primary key first, even when a self-reference precedes it.
  if (keys.length) {
    const cols = requireColumns(table, pk);
    const isRowidAlias = cols.length === 1 && columns[table.colIndex.get(cols[0])].type === 'INTEGER';
    table.primaryKey = { cols, indexId: null, isRowidAlias };
  }
  for (const col of columns) for (const expr of col.checkExprs) validateCheck(table, expr);
  for (const constraint of constraints) {
    const { type, name = null, expr } = constraint;
    if (type === 'unique') {
      table.uniques.push({ name, cols: requireColumns(table, constraint.columns), indexId: null });
    } else if (type === 'check') {
      validateCheck(table, expr);
      table.checks.push({ name, expr });
    } else if (type !== 'primaryKey' && type !== 'foreignKey') invalid(`Unknown constraint: ${type}`);
  }
  // A self-reference may name a UNIQUE constraint declared later in the table.
  for (const constraint of constraints) {
    if (constraint.type === 'foreignKey') table.foreignKeys.push(foreignKey(catalog, table, constraint));
  }
  return table;
}

export class Catalog {
  #tables = new Map();
  #saved = new Map();
  nextTableId = 1;
  nextIndexSeq = 1;
  pendingDroppedRoots = [];
  dirty = false;

  constructor(pager) {
    const { catalogRootPage } = pager.getHeader();
    if (!catalogRootPage) return;
    for (const { key, value } of scan(pager, catalogRootPage)) {
      this.#saved.set(Buffer.from(key).toString(), Buffer.from(value).toString());
    }
    try {
      const meta = JSON.parse(this.#saved.get('meta'));
      this.nextTableId = meta.nextTableId;
      this.nextIndexSeq = meta.nextIndexSeq;
      if (![this.nextTableId, this.nextIndexSeq].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error();
      for (const [key, json] of this.#saved) {
        if (key === 'meta') continue;
        const table = indexColumns(JSON.parse(json));
        if (key !== `t:${table.id}` || this.#tables.has(table.name)) throw new Error();
        this.#tables.set(table.name, table);
      }
    } catch {
      throw new VaultError('CORRUPTION_ERROR', 'Invalid catalog metadata');
    }
  }

  getTable(name) { return this.#tables.get(name) ?? null; }
  getTableById(id) { return this.getAllTables().find(table => table.id === id) ?? null; }
  getAllTables() { return [...this.#tables.values()]; }

  findIndex(name) {
    for (const table of this.#tables.values()) {
      const index = table.indexes.find(i => i.name === name);
      if (index) return { table, index };
    }
    return null;
  }

  getReferencingForeignKeys(tableName) {
    const refs = [];
    for (const table of this.#tables.values()) {
      for (const fk of table.foreignKeys) if (fk.refTable === tableName) refs.push({ table, fk });
    }
    return refs;
  }

  #addIndex(table, cols, unique, name = null) {
    const id = this.nextIndexSeq++;
    const auto = name === null;
    if (auto) {
      name = `__auto_${id}`;
      while (this.findIndex(name)) name += '_';
    }
    const index = { id, name, cols: [...cols], unique, auto, rootPage: 0 };
    table.indexes.push(index);
    this.dirty = true;
    return index;
  }

  createTable(ast) {
    if (this.#tables.has(ast.name)) {
      if (ast.ifNotExists) return null;
      invalid(`Table already exists: ${ast.name}`);
    }
    const table = defineTable(this, structuredClone(ast));
    const pk = table.primaryKey;
    if (pk && !pk.isRowidAlias) pk.indexId = this.#addIndex(table, pk.cols, true).id;
    for (const u of table.uniques) u.indexId = this.#addIndex(table, u.cols, true).id;
    this.#tables.set(table.name, table);
    this.nextTableId++;
    this.dirty = true;
    return table;
  }

  dropTable(name, ifExists = false) {
    const table = this.getTable(name);
    if (!table) {
      if (ifExists) return;
      invalid(`Unknown table: ${name}`);
    }
    if (this.getReferencingForeignKeys(name).some(ref => ref.table !== table)) {
      throw new VaultError('CONSTRAINT_VIOLATION', `Other tables reference ${name}`);
    }
    if (table.dataRootPage) this.pendingDroppedRoots.push(table.dataRootPage);
    for (const index of table.indexes) if (index.rootPage) this.pendingDroppedRoots.push(index.rootPage);
    this.#tables.delete(name);
    this.dirty = true;
  }

  createIndex(ast) {
    if (!ast.name) invalid('Expected an index name');
    if (this.findIndex(ast.name)) {
      if (ast.ifNotExists) return null;
      invalid(`Index already exists: ${ast.name}`);
    }
    const table = this.getTable(ast.table);
    if (!table) invalid(`Unknown table: ${ast.table}`);
    return this.#addIndex(table, requireColumns(table, ast.columns), Boolean(ast.unique), ast.name);
  }

  dropIndex(name, ifExists = false) {
    const found = this.findIndex(name);
    if (!found) {
      if (ifExists) return;
      invalid(`Unknown index: ${name}`);
    }
    const { table, index } = found;
    if (index.auto) invalid(`Cannot drop a constraint index: ${name}`);
    if (index.rootPage) this.pendingDroppedRoots.push(index.rootPage);
    table.indexes.splice(table.indexes.indexOf(index), 1);
    this.dirty = true;
  }

  allocRowid(table, explicitRowid) {
    const id = explicitRowid ?? table.nextRowid;
    if (!Number.isSafeInteger(id)) throw new VaultError('NUMERIC_OVERFLOW', 'Rowid out of range');
    if (id >= table.nextRowid) {
      table.nextRowid = id + 1;
      this.dirty = true;
    }
    return id;
  }

  serializeSnapshot() {
    return structuredClone({
      tables: this.getAllTables().map(tableRecord), saved: [...this.#saved],
      nextTableId: this.nextTableId, nextIndexSeq: this.nextIndexSeq,
      pendingDroppedRoots: this.pendingDroppedRoots, dirty: this.dirty,
    });
  }

  restoreSnapshot(snap) {
    const { tables, saved, nextTableId, nextIndexSeq, pendingDroppedRoots, dirty } = structuredClone(snap);
    this.#tables = new Map(tables.map(table => [table.name, indexColumns(table)]));
    this.#saved = new Map(saved);
    this.nextTableId = nextTableId;
    this.nextIndexSeq = nextIndexSeq;
    this.pendingDroppedRoots = pendingDroppedRoots;
    this.dirty = dirty;
  }

  prepareCommit(batch) {
    for (const table of this.#tables.values()) {
      if (!table.dataRootPage) table.dataRootPage = createTree(batch);
      for (const index of table.indexes) if (!index.rootPage) index.rootPage = createTree(batch);
    }
  }

  saveCommit(batch) {
    const { catalogRootPage } = batch.getHeader();
    this.prepareCommit(batch);
    for (const root of this.pendingDroppedRoots) dropTree(batch, root);
    let root = catalogRootPage || createTree(batch);
    // A split can change a root even when no DDL ran. Compare records without reading the catalog again.
    const before = catalogRootPage ? this.#saved : new Map();
    const after = new Map([['meta', JSON.stringify({ nextTableId: this.nextTableId, nextIndexSeq: this.nextIndexSeq })]]);
    for (const table of this.#tables.values()) after.set(`t:${table.id}`, JSON.stringify(tableRecord(table)));
    for (const key of before.keys()) {
      if (!after.has(key)) root = del(batch, root, Buffer.from(key)).rootPageId;
    }
    for (const [key, value] of after) {
      if (value !== before.get(key)) root = put(batch, root, Buffer.from(key), Buffer.from(value));
    }
    if (root !== catalogRootPage) batch.setHeader({ catalogRootPage: root });
    this.#saved = after;
    this.pendingDroppedRoots = [];
    this.dirty = false;
  }

  rebuildForVacuum(oldPager, newBatch) {
    const copy = oldRoot => {
      let root = createTree(newBatch);
      for (const { key, value } of scan(oldPager, oldRoot)) root = put(newBatch, root, key, value);
      return root;
    };
    const compact = new Catalog(oldPager);
    for (const table of compact.#tables.values()) {
      table.dataRootPage = copy(table.dataRootPage);
      for (const index of table.indexes) index.rootPage = copy(index.rootPage);
    }
    compact.saveCommit(newBatch);
    this.restoreSnapshot(compact.serializeSnapshot());
  }

  verify(pager) {
    const errors = [];
    const check = root => {
      if (root) errors.push(...verifyTree(pager, root).errors);
    };
    check(pager.getHeader().catalogRootPage);
    for (const table of this.#tables.values()) {
      check(table.dataRootPage);
      for (const index of table.indexes) check(index.rootPage);
    }
    return { ok: !errors.length, errors };
  }
}
