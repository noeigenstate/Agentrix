import { VaultError } from './errors.js';
import { hasUniqueKey, requireColumns } from './catalog.js';
import { insertRow, updateRow, deleteRow, validateUniqueIndex } from './constraints.js';
import { planTableAccess } from './planner.js';
import {
  compareSort, compareValues, createScope, defaultColumnName, evalAssignments, evalExpr,
  isTruthy, rowBinding, toJsValue, valueKeyString,
} from './expr.js';
import {
  collectAggregates, collectWindows, evaluateGroups, evaluateWindows, exprChildren, isAggregateName,
} from './agg-window.js';

function catalogError(message) {
  throw new VaultError('CATALOG_ERROR', message);
}

function requireTable(catalog, name) {
  const table = catalog.getTable(name);
  if (!table) catalogError(`Unknown table: ${name}`);
  return table;
}

function checkWidth(actual, expected) {
  if (actual !== expected) throw new VaultError('CARDINALITY_ERROR', `Expected ${expected} columns, got ${actual}`);
}

function checkReferences(scope, expressions) {
  for (const expr of expressions) {
    if (!expr) continue;
    if (expr.type === 'column') scope.lookup(expr.table, expr.name);
    else checkReferences(scope, exprChildren(expr));
  }
}

function passes(expr, scope, ctx) {
  return !expr || isTruthy(evalExpr(expr, scope, ctx));
}

function candidates({ tx, outer, ctx }, table, qualifier, where) {
  const plan = planTableAccess(table, [qualifier], where, outer, ctx);
  switch (plan.kind) {
    case 'empty': return [];
    case 'rowidPoint':
    case 'rowidPoints': {
      const ids = plan.rowids ?? [plan.rowid];
      return ids.map(rowid => ({ rowid, row: tx.readRow(table, rowid) })).filter(entry => entry.row);
    }
    case 'rowidRange': {
      const startRowid = plan.startInc ? plan.startRowid : plan.startRowid + 1;
      const endRowid = plan.endInc ? plan.endRowid : plan.endRowid - 1;
      if (startRowid > Number.MAX_SAFE_INTEGER || endRowid < Number.MIN_SAFE_INTEGER) return [];
      if (startRowid != null && endRowid != null && startRowid > endRowid) return [];
      return tx.scanTable(table, { startRowid, endRowid });
    }
    case 'indexRange': return tx.scanIndex(table, plan.index, plan);
    default: return tx.scanTable(table);
  }
}

// The null bindings preserve the schema even when a source produces no rows.
function sourceRows(env, from, where = null) {
  if (!from) return { schema: [], rows: [[]] };
  if (from.type === 'join') return joinRows(env, from);
  const name = from.alias ?? from.name;
  let relation = from.type === 'derived' ? env.ctx.evalSubquery(from.query, env.outer) : env.ctx.ctes.get(from.name);
  if (!relation) {
    const table = requireTable(env.catalog, from.name);
    const rows = candidates(env, table, name, where).map(entry => entry.row);
    relation = { columns: [...table.colIndex.keys()], rows };
  }
  const bind = row => [rowBinding(name, relation.columns, row)];
  return { schema: bind(null), rows: relation.rows.map(bind) };
}

function joinRows(env, join) {
  // Apply WHERE to the completed join, never to a side that may need null padding.
  const left = sourceRows(env, join.left);
  const right = sourceRows(env, join.right);
  const schema = left.schema.concat(right.schema);
  checkReferences(createScope(schema, env.outer), [join.on]);
  const rows = [];
  const matched = new Set();
  for (const a of left.rows) {
    let hit = false;
    for (const b of right.rows) {
      const pair = a.concat(b);
      if (!passes(join.on, createScope(pair, env.outer), env.ctx)) continue;
      rows.push(pair);
      matched.add(b);
      hit = true;
    }
    if (!hit && (join.kind === 'left' || join.kind === 'full')) rows.push(a.concat(right.schema));
  }
  if (join.kind === 'right' || join.kind === 'full') {
    for (const b of right.rows) if (!matched.has(b)) rows.push(left.schema.concat(b));
  }
  return { schema, rows };
}

function projection(items, schema) {
  return items.flatMap(item => {
    if (item.type !== 'star') return [{ name: defaultColumnName(item), expr: item.expr }];
    const columns = [];
    schema.forEach((binding, source) => {
      if (item.table && !binding.qualifiers.includes(item.table)) return;
      binding.columns.forEach(({ name }, position) => columns.push({ name, source, position }));
    });
    if (!columns.length) catalogError(`Unknown source for ${item.table ?? ''}.*`);
    return columns;
  });
}

function orderScope(columns, row, outer) {
  const output = rowBinding(null, columns, row);
  output.columns = output.columns.filter(({ name }, i) => columns.indexOf(name) === i && columns.lastIndexOf(name) === i);
  return createScope([output], outer);
}

function checkGrouping(schema, fields, core, orderBy) {
  const grouped = new Set();
  const expressions = new Set();
  const local = expr => schema.find(b => (!expr.table || b.qualifiers.includes(expr.table)) &&
    b.columns.some(c => c.name === expr.name))?.columns.find(c => c.name === expr.name);
  for (const expr of core.groupBy) {
    if (expr.type === 'column') grouped.add(local(expr));
    else expressions.add(JSON.stringify(expr));
  }
  const check = (expr, ordering = false) => {
    if (!expr || (expr.type === 'call' && !expr.over && isAggregateName(expr.name))) return;
    if (expressions.size && expressions.has(JSON.stringify(expr))) return;
    if (expr.type === 'column') {
      if (ordering && !expr.table && fields.filter(f => f.name === expr.name).length === 1) return;
      const column = local(expr);
      if (column && !grouped.has(column)) catalogError(`Ungrouped column: ${expr.name}`);
    }
    for (const child of exprChildren(expr)) check(child, ordering);
  };
  for (const field of fields) {
    if (field.expr) check(field.expr);
    else if (!grouped.has(schema[field.source].columns[field.position])) catalogError(`Ungrouped column: ${field.name}`);
  }
  check(core.having);
  for (const item of orderBy) check(item.expr, true);
}

function computed(node, group, window) {
  const value = window?.get(node) ?? group?.get(node);
  if (!value) throw new VaultError('SYNTAX_ERROR', `${node.name}() is not allowed here`);
  return value;
}

function queryRecords(env, core, source, fields, orderBy) {
  const { ctx, outer } = env;
  const { schema } = source;
  const makeScope = row => createScope(row ?? schema, outer);
  const inputs = fields.map(field => field.expr).filter(Boolean);
  const ordering = orderBy.map(item => item.expr);
  const emptyScope = makeScope(null);
  checkReferences(emptyScope, [...inputs, core.where, ...core.groupBy, core.having]);
  checkReferences(orderScope(fields.map(f => f.name), null, emptyScope), ordering);
  const exprs = [...inputs, ...ordering, core.having].filter(Boolean);
  const aggNodes = exprs.flatMap(collectAggregates);
  const windowNodes = exprs.flatMap(collectWindows);
  const grouped = core.groupBy.length || aggNodes.length;
  if (grouped) checkGrouping(schema, fields, core, orderBy);
  const rows = source.rows.filter(row => passes(core.where, makeScope(row), ctx));
  const records = grouped ? evaluateGroups({
    rows, groupByExprs: core.groupBy, havingExpr: core.having, aggNodes, makeScope, ctx,
  }) : rows.map(sampleRow => ({ sampleRow }));
  for (const record of records) {
    record.scope = makeScope(record.sampleRow);
    record.scope.aggMap = record.aggMap;
  }
  const windows = windowNodes.length ? evaluateWindows({
    records, windowNodes, makeScope: record => record.scope,
    ctx: { ...ctx, evalAggOrWin: (node, scope) => computed(node, scope.aggMap) },
  }) : [];
  return records.map(({ sampleRow, aggMap, scope }, i) => {
    const current = { ...ctx, evalAggOrWin: node => computed(node, aggMap, windows[i]) };
    const row = fields.map(({ expr, source, position }) => expr
      ? evalExpr(expr, scope, current)
      : (sampleRow ?? schema)[source].columns[position].value);
    return { row, scope, ctx: current };
  });
}

function rowKey(row) {
  return JSON.stringify(row.map(valueKeyString));
}

function novel(row, seen) {
  const key = rowKey(row);
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

function orderRows(columns, records, orderBy) {
  if (orderBy.length) {
    for (const record of records) {
      const scope = orderScope(columns, record.row, record.scope);
      record.keys = orderBy.map(item => evalExpr(item.expr, scope, record.ctx));
    }
    records.sort((a, b) => {
      for (const [i, item] of orderBy.entries()) {
        const desc = item.direction === 'desc';
        const first = item.nulls == null ? desc : item.nulls === 'first';
        const diff = compareSort(a.keys[i], b.keys[i], desc, first);
        if (diff) return diff;
      }
      return 0;
    });
  }
  return { columns, rows: records.map(record => record.row) };
}

function selectCore(env, core, orderBy) {
  const source = sourceRows(env, core.from, core.where);
  const fields = projection(core.columns, source.schema);
  let records = queryRecords(env, core, source, fields, orderBy);
  if (core.distinct) {
    const seen = new Set();
    records = records.filter(record => novel(record.row, seen));
  }
  return orderRows(fields.map(f => f.name), records, orderBy);
}

function checkSetTypes(samples, rows) {
  for (const row of rows) {
    row.forEach((value, i) => {
      if (value.type === 'NULL') return;
      if (!samples[i]) samples[i] = value;
      else if (samples[i].type !== value.type) compareValues(samples[i], value);
    });
  }
}

function combine(left, right, { op, all }) {
  const { columns } = left;
  checkWidth(right.columns.length, columns.length);
  const samples = [];
  checkSetTypes(samples, left.rows);
  checkSetTypes(samples, right.rows);
  const seen = new Set();
  if (op === 'union') {
    const rows = left.rows.concat(right.rows);
    return { columns, rows: all ? rows : rows.filter(row => novel(row, seen)) };
  }
  const keys = new Set(right.rows.map(rowKey));
  const rows = left.rows.filter(row => keys.has(rowKey(row)) === (op === 'intersect') && novel(row, seen));
  return { columns, rows };
}

function orderRelation(env, relation, orderBy) {
  if (!orderBy.length) return relation;
  const records = relation.rows.map(row => ({ row, scope: env.outer, ctx: env.ctx }));
  return orderRows(relation.columns, records, orderBy);
}

function queryBody(env, body, orderBy = []) {
  if (body.type === 'selectCore') return selectCore(env, body, orderBy);
  const relation = body.type === 'select' ? env.ctx.evalSubquery(body, env.outer)
    : combine(queryBody(env, body.left), queryBody(env, body.right), body);
  return orderRelation(env, relation, orderBy);
}

function limitRows(env, relation, query) {
  if (!query.limit) return relation;
  const count = expr => {
    const value = evalExpr(expr, env.outer ?? createScope([]), env.ctx);
    if (value.type !== 'INTEGER' || value.value < 0) {
      throw new VaultError('INVALID_ARGUMENT', 'LIMIT and OFFSET must be non-negative integers');
    }
    return value.value;
  };
  const limit = count(query.limit);
  const offset = query.offset ? count(query.offset) : 0;
  return { columns: relation.columns, rows: relation.rows.slice(offset, offset + limit) };
}

function references(node, name) {
  if (!node || typeof node !== 'object') return 0;
  if (node.type === 'table') return Number(node.name === name);
  if (node.type === 'select' && node.with?.ctes.some(cte => cte.name === name)) return 0;
  return Object.values(node).reduce((n, child) => n + references(child, name), 0);
}

function recursiveRows(env, { name, columns, query }) {
  const { body } = query;
  if (body.op !== 'union' || references(body.left, name) || references(body.right, name) !== 1) {
    catalogError(`Invalid recursive definition for ${name}`);
  }
  const seed = queryBody(env, body.left);
  columns ??= seed.columns;
  checkWidth(seed.columns.length, columns.length);
  const seen = new Set();
  const samples = [];
  const rows = [];
  let step = seed;
  for (let depth = 0; ; depth++) {
    checkWidth(step.columns.length, columns.length);
    checkSetTypes(samples, step.rows);
    const delta = body.all ? step.rows : step.rows.filter(row => novel(row, seen));
    if (!delta.length) break;
    if (depth > env.options.maxRecursionDepth) throw new VaultError('INVALID_ARGUMENT', 'Recursion depth exceeded');
    for (const row of delta) rows.push(row);
    env.ctx.ctes.set(name, { columns, rows: delta });
    step = queryBody(env, body.right);
  }
  return limitRows(env, orderRelation(env, { columns, rows }, query.orderBy), query);
}

function bindCtes(env, clause) {
  const names = new Set();
  for (const cte of clause.ctes) {
    if (names.has(cte.name)) catalogError(`Duplicate CTE: ${cte.name}`);
    names.add(cte.name);
    const recursive = clause.recursive && references(cte.query.body, cte.name);
    const relation = recursive ? recursiveRows(env, cte) : env.ctx.evalSubquery(cte.query, env.outer);
    const columns = cte.columns ?? relation.columns;
    checkWidth(columns.length, relation.columns.length);
    env.ctx.ctes.set(cte.name, { columns, rows: relation.rows });
  }
}

function environment(tx, catalog, context, options, outer) {
  const ctx = { params: context.params, ctes: new Map(context.ctes) };
  ctx.evalSubquery = (query, scope) => executeSelect(tx, catalog, query, ctx, options, scope);
  return { tx, catalog, ctx, options, outer };
}

export function executeSelect(tx, catalog, selectAst, ctx, options, outerScope = null) {
  const env = environment(tx, catalog, ctx, options, outerScope);
  if (selectAst.with) bindCtes(env, selectAst.with);
  return limitRows(env, queryBody(env, selectAst.body, selectAst.orderBy), selectAst);
}

function executeDdl(env, stmt) {
  const { tx, catalog } = env;
  tx.markDdl(catalog.serializeSnapshot());
  switch (stmt.type) {
    case 'createTable': return catalog.createTable(stmt);
    case 'dropTable': return catalog.dropTable(stmt.name, stmt.ifExists);
    case 'dropIndex': return catalog.dropIndex(stmt.name, stmt.ifExists);
    case 'createIndex': {
      const index = catalog.createIndex(stmt);
      if (index?.unique) validateUniqueIndex(env, catalog.getTable(stmt.table), index);
      return;
    }
    default: throw new VaultError('SYNTAX_ERROR', `Unexpected statement: ${stmt.type}`);
  }
}

function checkAssignments(table, assignments, scope) {
  requireColumns(table, assignments.map(item => item.column));
  checkReferences(scope, assignments.map(item => item.value));
}

function executeInsert(env, stmt, result) {
  const { columns, onConflict, source } = stmt;
  const table = requireTable(env.catalog, stmt.table);
  if (columns) requireColumns(table, columns);
  if (onConflict?.columns && !hasUniqueKey(table, onConflict.columns)) catalogError('Conflict target must match a unique key');
  if (onConflict?.action === 'update') {
    const names = [...table.colIndex.keys()];
    const scope = createScope([rowBinding(table.name, names)], createScope([rowBinding('excluded', names)]));
    checkAssignments(table, onConflict.set, scope);
    checkReferences(scope, [onConflict.where]);
  }
  const width = columns?.length ?? table.columns.length;
  const literal = source.type === 'values';
  const input = literal ? source : env.ctx.evalSubquery(source, null);
  if (literal) for (const tuple of input.rows) checkWidth(tuple.length, width);
  else checkWidth(input.columns.length, width);
  const scope = createScope([]);
  for (const tuple of input.rows) {
    const values = literal ? tuple.map(expr => evalExpr(expr, scope, env.ctx)) : tuple;
    const { action, rowid } = insertRow(env, table, columns, values, onConflict);
    if (action !== 'nothing') result.changes++;
    if (action === 'insert') result.lastInsertRowid = rowid;
  }
}

function executeMutation(env, stmt, result) {
  const table = requireTable(env.catalog, stmt.table);
  const qualifier = stmt.alias ?? table.name;
  const columns = [...table.colIndex.keys()];
  const scopeFor = row => createScope([rowBinding(qualifier, columns, row)]);
  if (stmt.set) checkAssignments(table, stmt.set, scopeFor(null));
  checkReferences(scopeFor(null), [stmt.where]);
  const targets = candidates(env, table, qualifier, stmt.where).filter(({ row }) => passes(stmt.where, scopeFor(row), env.ctx));
  for (const { rowid, row } of targets) {
    if (stmt.type === 'delete') deleteRow(env, table, rowid);
    else {
      // Keep any cascaded changes to unassigned columns. SET expressions use the original row.
      const current = env.tx.readOwn(table.id, rowid, env.tx.cmdId + 1);
      const next = evalAssignments(table, current?.row ?? row, stmt.set, scopeFor(row), env.ctx);
      updateRow(env, table, rowid, next);
    }
  }
  result.changes = targets.length;
}

export function executeStatement(tx, catalog, stmt, params, options) {
  const mark = tx.beginStatement();
  const result = { columns: [], rows: [], changes: 0, lastInsertRowid: null };
  try {
    if (tx.readOnly && stmt.type !== 'select') throw new VaultError('TRANSACTION_ERROR', 'Read-only transaction');
    const env = environment(tx, catalog, { params }, options, null);
    if (stmt.type === 'select') {
      const relation = env.ctx.evalSubquery(stmt, null);
      result.columns = relation.columns;
      result.rows = relation.rows.map(row => row.map(toJsValue));
    } else if (stmt.type === 'insert') executeInsert(env, stmt, result);
    else if (stmt.type === 'update' || stmt.type === 'delete') executeMutation(env, stmt, result);
    else executeDdl(env, stmt);
    return result;
  } catch (error) {
    tx.rollbackStatement(mark);
    throw error;
  }
}
