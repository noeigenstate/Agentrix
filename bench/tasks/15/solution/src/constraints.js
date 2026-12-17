import { VaultError } from './errors.js';
import { buildIndexKeyInfo, sameColumns } from './catalog.js';
import { encodeKey } from './codec.js';
import { buildPrefixRange } from './planner.js';
import {
  NULL_VAL, coerceToColumnType, createScope, evalAssignments, evalExpr, isCheckFailed,
  isTruthy, rowBinding, valuesDistinct,
} from './expr.js';

function violation(message) {
  throw new VaultError('CONSTRAINT_VIOLATION', message);
}

function tableScope(table, row, qualifier = table.name, outer = null) {
  return createScope([rowBinding(qualifier, [...table.colIndex.keys()], row)], outer);
}

function checkedRow({ ctx }, table, values) {
  const row = values.map((v, i) => coerceToColumnType(v, table.columns[i].type));
  for (const [i, col] of table.columns.entries()) {
    if (col.notNull && row[i].type === 'NULL') violation(`${table.name}.${col.name} cannot be NULL`);
  }
  const scope = tableScope(table, row);
  const check = expr => {
    if (isCheckFailed(evalExpr(expr, scope, ctx))) violation(`CHECK failed on ${table.name}`);
  };
  for (const col of table.columns) col.checkExprs.forEach(check);
  for (const { expr } of table.checks) check(expr);
  return row;
}

function keyValues(table, row, cols) {
  return cols.map(name => row[table.colIndex.get(name)]);
}

function aliasValue(table, row) {
  const pk = table.primaryKey;
  if (pk?.isRowidAlias) return row[table.colIndex.get(pk.cols[0])].value;
  return null;
}

// Constraint probes must also see rows staged earlier in this command.
function matchingRows(tx, table, cols, values) {
  const readCmdId = tx.cmdId + 1;
  const pk = table.primaryKey;
  if (pk?.isRowidAlias && sameColumns(pk.cols, cols)) {
    const rowid = values[0].value;
    const row = tx.readRow(table, rowid, { readCmdId });
    return row ? [{ rowid, row }] : [];
  }
  const index = table.indexes.find(i => cols.every((name, n) => i.cols[n] === name));
  if (index) {
    const bytes = encodeKey(values);
    const exactKey = index.cols.length === cols.length ? bytes : null;
    return tx.scanIndex(table, index, { ...buildPrefixRange(bytes), readCmdId, exactKey });
  }
  return tx.scanTable(table, { readCmdId }).filter(({ row }) =>
    cols.every((name, i) => !valuesDistinct(row[table.colIndex.get(name)], values[i])));
}

function uniqueConflict(tx, table, row, skipId, target) {
  const keys = table.indexes.filter(index => index.unique);
  if (table.primaryKey?.isRowidAlias) keys.unshift(table.primaryKey);
  let other = null;
  for (const { cols } of keys) {
    const values = keyValues(table, row, cols);
    if (values.some(v => v.type === 'NULL')) continue;
    const hit = matchingRows(tx, table, cols, values).find(entry => entry.rowid !== skipId);
    if (!hit) continue;
    if (!target || sameColumns(cols, target)) return hit;
    other = cols;
  }
  if (other) violation(`Duplicate key on ${table.name} (${other.join(', ')})`);
  return null;
}

function checkParents({ tx, catalog }, table, row) {
  for (const fk of table.foreignKeys) {
    const values = keyValues(table, row, fk.cols);
    if (values.some(v => v.type === 'NULL')) continue;
    const parent = catalog.getTable(fk.refTable);
    if (!matchingRows(tx, parent, fk.refCols, values).length) violation(`Missing parent in ${parent.name}`);
  }
}

function cascade(env, table, before, after, refs, seen) {
  for (const { table: child, fk } of refs) {
    const oldKey = keyValues(table, before, fk.refCols);
    if (oldKey.some(v => v.type === 'NULL')) continue;
    const newKey = after && keyValues(table, after, fk.refCols);
    if (newKey && oldKey.every((v, i) => !valuesDistinct(v, newKey[i]))) continue;
    const action = after ? fk.onUpdate : fk.onDelete;
    const matches = matchingRows(env.tx, child, fk.cols, oldKey);
    if (matches.length && action === 'RESTRICT') violation(`${child.name} still references ${table.name}`);
    for (const { rowid, row } of matches) {
      if (action === 'CASCADE' && !after) {
        changeRow(env, child, rowid, null, seen);
        continue;
      }
      const next = row.slice();
      fk.cols.forEach((name, i) => {
        next[child.colIndex.get(name)] = action === 'SET NULL' ? NULL_VAL : newKey[i];
      });
      changeRow(env, child, rowid, next, seen);
    }
  }
}

function changeRow(env, table, rowid, values, seen) {
  const { tx, catalog } = env;
  const current = id => tx.readRow(table, id, { readCmdId: tx.cmdId + 1, recordLock: false });
  const before = current(rowid);
  if (!before) return;
  const refs = catalog.getReferencingForeignKeys(table.name);
  if (refs.length) {
    const change = JSON.stringify([table.id, rowid, values]);
    if (seen.has(change)) return;
    seen.add(change);
  }
  const row = values && checkedRow(env, table, values);
  if (row && uniqueConflict(tx, table, row, rowid, null)) violation(`Duplicate key on ${table.name}`);
  const nextId = row ? aliasValue(table, row) ?? rowid : rowid;
  if (nextId !== rowid) {
    catalog.allocRowid(table, nextId);
    tx.stageWrite(table, rowid, null);
  }
  // Publish the parent first so cascades see its new key, including self-references.
  tx.stageWrite(table, nextId, row);
  if (refs.length) cascade(env, table, before, row, refs, seen);
  if (row && table.foreignKeys.length) {
    const finalRow = current(nextId);
    if (finalRow) checkParents(env, table, finalRow);
  }
}

export function updateRow(env, table, rowid, row) {
  changeRow(env, table, rowid, row, new Set());
}

export function deleteRow(env, table, rowid) {
  changeRow(env, table, rowid, null, new Set());
}

function resolveConflict(env, table, { rowid, row }, excluded, conflict) {
  if (!conflict) violation(`Duplicate key on ${table.name}`);
  const skip = { action: 'nothing', rowid: null };
  if (conflict.action === 'nothing') return skip;
  const scope = tableScope(table, row, table.name, tableScope(table, excluded, 'excluded'));
  if (conflict.where && !isTruthy(evalExpr(conflict.where, scope, env.ctx))) return skip;
  updateRow(env, table, rowid, evalAssignments(table, row, conflict.set, scope, env.ctx));
  return { action: 'update', rowid };
}

export function insertRow(env, table, columns, values, onConflict) {
  const { tx, catalog, ctx } = env;
  if (values.length !== (columns?.length ?? table.columns.length)) {
    throw new VaultError('CARDINALITY_ERROR', 'INSERT column count mismatch');
  }
  const candidate = columns ? new Array(table.columns.length) : values;
  if (columns) {
    columns.forEach((name, i) => { candidate[table.colIndex.get(name)] = values[i]; });
    table.columns.forEach(({ defaultExpr }, i) => {
      candidate[i] ??= defaultExpr ? evalExpr(defaultExpr, createScope([]), ctx) : NULL_VAL;
    });
  }
  const row = checkedRow(env, table, candidate);
  const hit = uniqueConflict(tx, table, row, null, onConflict?.columns);
  if (hit) return resolveConflict(env, table, hit, row, onConflict);
  const rowid = catalog.allocRowid(table, aliasValue(table, row));
  tx.stageWrite(table, rowid, row);
  checkParents(env, table, row);
  return { action: 'insert', rowid };
}

export function validateUniqueIndex({ tx }, table, index) {
  if (!index.unique) return;
  const seen = new Set();
  for (const { row } of tx.scanTable(table, { readCmdId: tx.cmdId + 1 })) {
    const { keyBytes, hasNull } = buildIndexKeyInfo(table, index, row);
    if (hasNull) continue;
    const key = Buffer.from(keyBytes).toString('hex');
    if (seen.has(key)) violation(`Duplicate key for index ${index.name}`);
    seen.add(key);
  }
}
