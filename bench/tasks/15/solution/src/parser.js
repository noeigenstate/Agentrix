import { tokenize, syntaxError } from './lexer.js';

const RESERVED = new Set([
  'all', 'and', 'as', 'asc', 'between', 'by', 'case', 'cast', 'check', 'create', 'cross', 'delete', 'desc', 'distinct',
  'drop', 'else', 'end', 'escape', 'except', 'exists', 'false', 'foreign', 'from', 'full', 'group', 'having', 'in',
  'inner', 'insert', 'intersect', 'into', 'is', 'join', 'left', 'like', 'limit', 'not', 'null', 'offset', 'on', 'or',
  'order', 'outer', 'primary', 'recursive', 'references', 'right', 'select', 'set', 'then', 'true', 'union', 'unique',
  'update', 'values', 'when', 'where', 'with',
]);
const CALLABLE_RESERVED = new Set(['left', 'right']);
const DATA_TYPES = new Map([
  ['integer', 'INTEGER'], ['int', 'INTEGER'], ['real', 'REAL'], ['float', 'REAL'], ['double', 'REAL'],
  ['text', 'TEXT'], ['boolean', 'BOOLEAN'], ['bool', 'BOOLEAN'],
]);
const OP_BP = new Map([
  ['=', 4], ['<>', 4], ['!=', 4], ['<', 4], ['<=', 4], ['>', 4], ['>=', 4],
  ['||', 5], ['+', 6], ['-', 6], ['*', 7], ['/', 7], ['%', 7],
]);
const BP = { or: 1, and: 2, not: 3, compare: 4, unary: 8 };
const MAX_DEPTH = 1000;

function describe(token) {
  if (token.type === 'EOF') return 'end of input';
  if (token.type === 'STRING') return `string '${token.value}'`;
  if (token.type === 'PARAM') return token.value === null ? "'?'" : `'$${token.value}'`;
  return `'${token.value}'`;
}

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.pos = 0;
    this.depth = 0;
    this.paramStyle = null;
    this.paramCount = 0;
  }

  peek(k = 0) {
    return this.tokens[Math.min(this.pos + k, this.tokens.length - 1)];
  }

  next() {
    const token = this.peek();
    if (token.type !== 'EOF') this.pos += 1;
    return token;
  }

  atEnd() {
    return this.peek().type === 'EOF';
  }

  fail(message, token = this.peek()) {
    throw syntaxError(message, token);
  }

  unexpected(token = this.peek()) {
    this.fail(`Unexpected ${describe(token)}`, token);
  }

  isKw(word, k = 0) {
    const token = this.peek(k);
    return token.type === 'IDENT' && !token.quoted && token.value === word;
  }

  acceptKw(word) {
    if (!this.isKw(word)) return false;
    this.pos += 1;
    return true;
  }

  expectKw(word) {
    if (!this.acceptKw(word)) this.fail(`Expected ${word.toUpperCase()} but found ${describe(this.peek())}`);
  }

  isOp(op, k = 0) {
    const token = this.peek(k);
    return token.type === 'OP' && token.value === op;
  }

  acceptOp(op) {
    if (!this.isOp(op)) return false;
    this.pos += 1;
    return true;
  }

  expectOp(op) {
    if (!this.acceptOp(op)) this.fail(`Expected '${op}' but found ${describe(this.peek())}`);
  }

  isName(k = 0) {
    const token = this.peek(k);
    return token.type === 'IDENT' && (token.quoted || !RESERVED.has(token.value));
  }

  expectName(what) {
    if (!this.isName()) this.fail(`Expected ${what} but found ${describe(this.peek())}`);
    return this.next().value;
  }

  commaList(parseItem) {
    const items = [parseItem()];
    while (this.acceptOp(',')) items.push(parseItem());
    return items;
  }

  nameList() {
    this.expectOp('(');
    const names = this.commaList(() => this.expectName('column name'));
    this.expectOp(')');
    return names;
  }

  parseAlias() {
    if (this.acceptKw('as')) return this.expectName('alias');
    return this.isName() ? this.next().value : null;
  }

  parseIfExists(withNot) {
    if (!this.acceptKw('if')) return false;
    if (withNot) this.expectKw('not');
    this.expectKw('exists');
    return true;
  }

  startsQuery(k) {
    return this.isKw('select', k) || this.isKw('with', k) || (this.isOp('(', k) && this.startsQuery(k + 1));
  }

  // ---- statements ----

  parseStatementBody() {
    const token = this.peek();
    if (this.isOp('(')) return this.parseQuery();
    if (token.type !== 'IDENT' || token.quoted) this.unexpected();
    switch (token.value) {
      case 'select': case 'with': return this.parseQuery();
      case 'insert': return this.parseInsert();
      case 'update': return this.parseUpdate();
      case 'delete': return this.parseDelete();
      case 'create': return this.parseCreate();
      case 'drop': return this.parseDrop();
      case 'begin': case 'commit': case 'rollback': case 'savepoint': case 'release': return this.parseTransaction();
      case 'checkpoint': case 'vacuum': this.next(); return { type: token.value };
      default: return this.fail(`Unknown statement ${describe(token)}`, token);
    }
  }

  parseTransaction() {
    const word = this.next().value;
    if (word === 'begin') {
      const readOnly = this.acceptKw('read');
      if (readOnly) this.expectKw('only');
      return { type: 'begin', readOnly };
    }
    if (word === 'commit') return { type: 'commit' };
    if (word === 'savepoint') return { type: 'savepoint', name: this.expectName('savepoint name') };
    if (word === 'release') {
      this.acceptKw('savepoint');
      return { type: 'release', name: this.expectName('savepoint name') };
    }
    if (!this.acceptKw('to')) return { type: 'rollback' };
    this.acceptKw('savepoint');
    return { type: 'rollbackTo', name: this.expectName('savepoint name') };
  }

  parseCreate() {
    this.next();
    if (this.acceptKw('table')) return this.parseCreateTable();
    const unique = this.acceptKw('unique');
    if (!this.acceptKw('index')) this.fail(`Expected ${unique ? 'INDEX' : 'TABLE or INDEX'} after CREATE`);
    const ifNotExists = this.parseIfExists(true);
    const name = this.expectName('index name');
    this.expectKw('on');
    const table = this.expectName('table name');
    return { type: 'createIndex', name, table, columns: this.nameList(), unique, ifNotExists };
  }

  parseDrop() {
    this.next();
    let type = 'dropIndex';
    if (this.acceptKw('table')) type = 'dropTable';
    else if (!this.acceptKw('index')) this.fail('Expected TABLE or INDEX after DROP');
    const ifExists = this.parseIfExists(false);
    return { type, name: this.expectName(type === 'dropTable' ? 'table name' : 'index name'), ifExists };
  }

  parseCreateTable() {
    const ifNotExists = this.parseIfExists(true);
    const name = this.expectName('table name');
    const columns = [];
    const constraints = [];
    this.expectOp('(');
    do {
      const isConstraint = ['primary', 'unique', 'check', 'foreign'].some((word) => this.isKw(word));
      if (isConstraint) constraints.push(this.parseTableConstraint());
      else columns.push(this.parseColumnDef());
    } while (this.acceptOp(','));
    this.expectOp(')');
    if (columns.length === 0) this.fail('Table must have at least one column');
    return { type: 'createTable', name, ifNotExists, columns, constraints };
  }

  parseDataType() {
    const token = this.peek();
    const dataType = token.type === 'IDENT' && !token.quoted ? DATA_TYPES.get(token.value) : undefined;
    if (!dataType) this.fail(`Expected column type but found ${describe(token)}`);
    this.next();
    return dataType;
  }

  parseColumnDef() {
    const name = this.expectName('column name');
    const column = {
      name, dataType: this.parseDataType(), primaryKey: false, notNull: false, unique: false,
      defaultExpr: null, checks: [], references: null,
    };
    for (;;) {
      if (this.acceptKw('primary')) {
        this.expectKw('key');
        column.primaryKey = true;
      } else if (this.acceptKw('not')) {
        this.expectKw('null');
        column.notNull = true;
      } else if (this.acceptKw('unique')) column.unique = true;
      else if (this.acceptKw('default')) column.defaultExpr = this.parseExpr();
      else if (this.acceptKw('check')) column.checks.push(this.parseParenExpr());
      else if (this.acceptKw('references')) column.references = this.parseReferences();
      else return column;
    }
  }

  parseTableConstraint() {
    if (this.acceptKw('primary')) {
      this.expectKw('key');
      return { type: 'primaryKey', columns: this.nameList() };
    }
    if (this.acceptKw('unique')) return { type: 'unique', columns: this.nameList() };
    if (this.acceptKw('check')) return { type: 'check', expr: this.parseParenExpr() };
    this.expectKw('foreign');
    this.expectKw('key');
    const columns = this.nameList();
    this.expectKw('references');
    return { type: 'foreignKey', columns, references: this.parseReferences() };
  }

  parseReferences() {
    const table = this.expectName('table name');
    const ref = { table, columns: this.isOp('(') ? this.nameList() : null, onDelete: 'RESTRICT', onUpdate: 'RESTRICT' };
    while (this.acceptKw('on')) {
      const key = this.acceptKw('delete') ? 'onDelete' : 'onUpdate';
      if (key === 'onUpdate') this.expectKw('update');
      ref[key] = this.parseRefAction();
    }
    return ref;
  }

  parseRefAction() {
    if (this.acceptKw('restrict')) return 'RESTRICT';
    if (this.acceptKw('cascade')) return 'CASCADE';
    if (!this.acceptKw('set')) this.fail('Expected RESTRICT, CASCADE or SET NULL');
    this.expectKw('null');
    return 'SET NULL';
  }

  parseInsert() {
    this.next();
    this.expectKw('into');
    const table = this.expectName('table name');
    const columns = this.isOp('(') && !this.startsQuery(1) ? this.nameList() : null;
    let source;
    if (this.acceptKw('values')) source = { type: 'values', rows: this.commaList(() => this.parseValuesRow()) };
    else if (this.startsQuery(0)) source = this.parseQuery();
    else this.fail(`Expected VALUES or SELECT but found ${describe(this.peek())}`);
    const onConflict = this.isKw('on') ? this.parseOnConflict() : null;
    return { type: 'insert', table, columns, source, onConflict };
  }

  parseValuesRow() {
    this.expectOp('(');
    const values = this.commaList(() => this.parseExpr());
    this.expectOp(')');
    return values;
  }

  parseOnConflict() {
    this.expectKw('on');
    this.expectKw('conflict');
    const columns = this.isOp('(') ? this.nameList() : null;
    this.expectKw('do');
    if (this.acceptKw('nothing')) return { columns, action: 'nothing', set: [], where: null };
    this.expectKw('update');
    this.expectKw('set');
    const set = this.parseAssignments();
    return { columns, action: 'update', set, where: this.acceptKw('where') ? this.parseExpr() : null };
  }

  parseAssignments() {
    return this.commaList(() => {
      const column = this.expectName('column name');
      this.expectOp('=');
      return { column, value: this.parseExpr() };
    });
  }

  parseUpdate() {
    this.next();
    const table = this.expectName('table name');
    const alias = this.parseAlias();
    this.expectKw('set');
    const set = this.parseAssignments();
    return { type: 'update', table, alias, set, where: this.acceptKw('where') ? this.parseExpr() : null };
  }

  parseDelete() {
    this.next();
    this.expectKw('from');
    const table = this.expectName('table name');
    const alias = this.parseAlias();
    return { type: 'delete', table, alias, where: this.acceptKw('where') ? this.parseExpr() : null };
  }

  // ---- queries ----

  parseQuery() {
    const withClause = this.isKw('with') ? this.parseWith() : null;
    let body = this.parseQueryTerm();
    while (this.isKw('union') || this.isKw('intersect') || this.isKw('except')) {
      const op = this.next().value;
      const all = op === 'union' && this.acceptKw('all');
      body = { type: 'compound', op, all, left: body, right: this.parseQueryTerm() };
    }
    let orderBy = [];
    if (this.acceptKw('order')) {
      this.expectKw('by');
      orderBy = this.commaList(() => this.parseOrderItem());
    }
    let limit = null;
    let offset = null;
    if (this.acceptKw('limit')) {
      limit = this.parseExpr();
      if (this.acceptKw('offset')) offset = this.parseExpr();
    }
    return { type: 'select', with: withClause, body, orderBy, limit, offset };
  }

  parseWith() {
    this.expectKw('with');
    const recursive = this.acceptKw('recursive');
    const ctes = this.commaList(() => {
      const name = this.expectName('CTE name');
      const columns = this.isOp('(') ? this.nameList() : null;
      this.expectKw('as');
      return { name, columns, query: this.parseParenQuery() };
    });
    return { recursive, ctes };
  }

  parseParenQuery() {
    this.expectOp('(');
    const query = this.parseQuery();
    this.expectOp(')');
    return query;
  }

  parseQueryTerm() {
    return this.isOp('(') ? this.parseParenQuery() : this.parseSelectCore();
  }

  parseSelectCore() {
    this.expectKw('select');
    const distinct = this.acceptKw('distinct');
    const columns = this.commaList(() => this.parseSelectItem());
    const from = this.acceptKw('from') ? this.parseFrom() : null;
    const where = this.acceptKw('where') ? this.parseExpr() : null;
    let groupBy = [];
    let having = null;
    if (this.acceptKw('group')) {
      this.expectKw('by');
      groupBy = this.commaList(() => this.parseExpr());
      if (this.acceptKw('having')) having = this.parseExpr();
    }
    return { type: 'selectCore', distinct, columns, from, where, groupBy, having };
  }

  parseSelectItem() {
    if (this.acceptOp('*')) return { type: 'star', table: null };
    if (this.isName() && this.isOp('.', 1) && this.isOp('*', 2)) {
      const table = this.next().value;
      this.pos += 2;
      return { type: 'star', table };
    }
    const expr = this.parseExpr();
    return { type: 'selectItem', expr, alias: this.parseAlias() };
  }

  parseOrderItem() {
    const expr = this.parseExpr();
    const direction = this.acceptKw('desc') ? 'desc' : (this.acceptKw('asc'), 'asc');
    let nulls = null;
    if (this.acceptKw('nulls')) {
      nulls = this.acceptKw('first') ? 'first' : 'last';
      if (nulls === 'last') this.expectKw('last');
    }
    return { expr, direction, nulls };
  }

  parseFrom() {
    let left = this.parseJoinChain();
    while (this.acceptOp(',')) left = { type: 'join', kind: 'cross', left, right: this.parseJoinChain(), on: null };
    return left;
  }

  parseJoinChain() {
    let left = this.parseTableRef();
    for (let kind = this.parseJoinKind(); kind; kind = this.parseJoinKind()) {
      const right = this.parseTableRef();
      let on = null;
      if (kind !== 'cross' && this.isKw('on') && !this.isKw('conflict', 1)) {
        this.next();
        on = this.parseExpr();
      }
      left = { type: 'join', kind, left, right, on };
    }
    return left;
  }

  parseJoinKind() {
    let kind = null;
    if (this.isKw('join')) kind = 'inner';
    else if (this.acceptKw('inner')) kind = 'inner';
    else if (this.acceptKw('cross')) kind = 'cross';
    else {
      kind = ['left', 'right', 'full'].find((word) => this.acceptKw(word)) ?? null;
      if (kind) this.acceptKw('outer');
    }
    if (kind) this.expectKw('join');
    return kind;
  }

  parseTableRef() {
    if (this.isOp('(') && this.startsQuery(1)) {
      const query = this.parseParenQuery();
      return { type: 'derived', query, alias: this.parseAlias() };
    }
    if (this.acceptOp('(')) {
      const inner = this.parseFrom();
      this.expectOp(')');
      return inner;
    }
    const name = this.expectName('table name');
    return { type: 'table', name, alias: this.parseAlias() };
  }

  // ---- expressions (Pratt) ----

  parseExpr(minBp = 0) {
    if (++this.depth > MAX_DEPTH) this.fail('Expression nested too deeply');
    let left = this.parsePrefix();
    for (let bp = this.infixBp(); bp > minBp; bp = this.infixBp()) left = this.parseInfix(left, bp);
    this.depth -= 1;
    return left;
  }

  parseParenExpr() {
    this.expectOp('(');
    const expr = this.parseExpr();
    this.expectOp(')');
    return expr;
  }

  infixBp() {
    const token = this.peek();
    if (token.type === 'OP') return OP_BP.get(token.value) ?? 0;
    if (token.type !== 'IDENT' || token.quoted) return 0;
    switch (token.value) {
      case 'or': return BP.or;
      case 'and': return BP.and;
      case 'is': case 'in': case 'between': case 'like': return BP.compare;
      case 'not': return ['in', 'between', 'like'].some((word) => this.isKw(word, 1)) ? BP.compare : 0;
      default: return 0;
    }
  }

  parseInfix(left, bp) {
    const token = this.next();
    if (token.type === 'OP') {
      const op = token.value === '!=' ? '<>' : token.value;
      return { type: 'binary', op, left, right: this.parseExpr(bp) };
    }
    if (token.value === 'or' || token.value === 'and') return { type: 'binary', op: token.value, left, right: this.parseExpr(bp) };
    if (token.value === 'is') return this.parseIs(left);
    const not = token.value === 'not';
    const word = not ? this.next().value : token.value;
    if (word === 'in') return this.parseIn(left, not);
    if (word === 'between') {
      const low = this.parseExpr(BP.compare);
      this.expectKw('and');
      return { type: 'between', expr: left, not, low, high: this.parseExpr(BP.compare) };
    }
    const pattern = this.parseExpr(BP.compare);
    const escape = this.acceptKw('escape') ? this.parseExpr(BP.compare) : null;
    return { type: 'like', expr: left, not, pattern, escape };
  }

  parseIs(left) {
    const not = this.acceptKw('not');
    if (this.acceptKw('null')) return { type: 'isNull', expr: left, not };
    if (!this.acceptKw('distinct')) this.fail(`Expected NULL or DISTINCT FROM after IS but found ${describe(this.peek())}`);
    this.expectKw('from');
    return { type: 'isDistinct', left, right: this.parseExpr(BP.compare), not };
  }

  parseIn(left, not) {
    this.expectOp('(');
    if (this.isKw('select') || this.isKw('with')) {
      const query = this.parseQuery();
      this.expectOp(')');
      return { type: 'in', expr: left, not, list: null, query };
    }
    const list = this.isOp(')') ? [] : this.commaList(() => this.parseExpr());
    this.expectOp(')');
    return { type: 'in', expr: left, not, list, query: null };
  }

  parsePrefix() {
    const token = this.peek();
    if (token.type === 'OP') {
      if (token.value === '(') return this.parseParenPrimary();
      if (token.value !== '-' && token.value !== '+') this.unexpected();
      this.next();
      return { type: 'unary', op: token.value, operand: this.parseExpr(BP.unary) };
    }
    if (token.type === 'INT_LIT' || token.type === 'REAL_LIT') {
      this.next();
      return { type: 'literal', literalType: token.type === 'INT_LIT' ? 'integer' : 'real', value: token.value };
    }
    if (token.type === 'STRING') {
      this.next();
      return { type: 'literal', literalType: 'text', value: token.value };
    }
    if (token.type === 'PARAM') return this.parseParam();
    if (token.type === 'IDENT') return this.parseIdentPrimary(token);
    return this.fail(`Expected expression but found ${describe(token)}`, token);
  }

  parseParenPrimary() {
    this.next();
    if (this.isKw('select') || this.isKw('with')) {
      const query = this.parseQuery();
      this.expectOp(')');
      return { type: 'scalarSubquery', query };
    }
    const expr = this.parseExpr();
    this.expectOp(')');
    return expr;
  }

  parseParam() {
    const token = this.next();
    const style = token.value === null ? '?' : '$';
    if (this.paramStyle && this.paramStyle !== style) this.fail('Cannot mix ? and $N parameters in one statement', token);
    this.paramStyle = style;
    const index = token.value === null ? this.paramCount + 1 : token.value;
    this.paramCount = Math.max(this.paramCount, index);
    return { type: 'param', index };
  }

  parseIdentPrimary(token) {
    const keywordExpr = token.quoted ? null : this.parseKeywordExpr(token.value);
    if (keywordExpr) return keywordExpr;
    const callable = !token.quoted && (!RESERVED.has(token.value) || CALLABLE_RESERVED.has(token.value));
    if (callable && this.isOp('(', 1)) return this.parseCall();
    const first = this.expectName('expression');
    if (this.acceptOp('.')) return { type: 'column', table: first, name: this.expectName('column name') };
    return { type: 'column', table: null, name: first };
  }

  parseKeywordExpr(word) {
    switch (word) {
      case 'null': this.next(); return { type: 'literal', literalType: 'null', value: null };
      case 'true': case 'false': this.next(); return { type: 'literal', literalType: 'boolean', value: word === 'true' };
      case 'not': this.next(); return { type: 'unary', op: 'not', operand: this.parseExpr(BP.not) };
      case 'case': return this.parseCase();
      case 'cast': return this.parseCast();
      case 'exists': this.next(); return { type: 'exists', query: this.parseParenQuery() };
      default: return null;
    }
  }

  parseCase() {
    this.next();
    const operand = this.isKw('when') ? null : this.parseExpr();
    const whens = [];
    while (this.acceptKw('when')) {
      const when = this.parseExpr();
      this.expectKw('then');
      whens.push({ when, then: this.parseExpr() });
    }
    if (whens.length === 0) this.fail(`Expected WHEN but found ${describe(this.peek())}`);
    const elseExpr = this.acceptKw('else') ? this.parseExpr() : null;
    this.expectKw('end');
    return { type: 'case', operand, whens, elseExpr };
  }

  parseCast() {
    this.next();
    this.expectOp('(');
    const expr = this.parseExpr();
    this.expectKw('as');
    const dataType = this.parseDataType();
    this.expectOp(')');
    return { type: 'cast', expr, dataType };
  }

  parseCall() {
    const name = this.next().value;
    this.expectOp('(');
    let distinct = false;
    let star = false;
    let args = [];
    if (this.acceptOp('*')) star = true;
    else if (!this.isOp(')')) {
      distinct = this.acceptKw('distinct');
      args = this.commaList(() => this.parseExpr());
    }
    this.expectOp(')');
    const over = this.isKw('over') && this.isOp('(', 1) ? this.parseOver() : null;
    return { type: 'call', name, args, distinct, star, over };
  }

  parseOver() {
    this.next();
    this.expectOp('(');
    let partitionBy = [];
    let orderBy = [];
    if (this.acceptKw('partition')) {
      this.expectKw('by');
      partitionBy = this.commaList(() => this.parseExpr());
    }
    if (this.acceptKw('order')) {
      this.expectKw('by');
      orderBy = this.commaList(() => this.parseOrderItem());
    }
    const frame = this.acceptKw('rows') ? this.parseFrame() : null;
    this.expectOp(')');
    return { partitionBy, orderBy, frame };
  }

  parseFrame() {
    if (!this.acceptKw('between')) return { start: this.parseFrameBound(), end: { kind: 'currentRow', offset: null } };
    const start = this.parseFrameBound();
    this.expectKw('and');
    return { start, end: this.parseFrameBound() };
  }

  parseFrameBound() {
    if (this.acceptKw('unbounded')) {
      if (this.acceptKw('preceding')) return { kind: 'unboundedPreceding', offset: null };
      this.expectKw('following');
      return { kind: 'unboundedFollowing', offset: null };
    }
    if (this.acceptKw('current')) {
      this.expectKw('row');
      return { kind: 'currentRow', offset: null };
    }
    const offset = this.parseExpr(BP.compare);
    if (this.acceptKw('preceding')) return { kind: 'preceding', offset };
    this.expectKw('following');
    return { kind: 'following', offset };
  }
}

function parseOne(parser) {
  parser.paramStyle = null;
  parser.paramCount = 0;
  const statement = parser.parseStatementBody();
  statement.paramCount = parser.paramCount;
  if (!parser.atEnd() && !parser.isOp(';')) parser.unexpected();
  return statement;
}

function skipSemicolons(parser) {
  while (parser.acceptOp(';'));
}

/** Parses exactly one statement; trailing semicolons are allowed, an empty input or a second statement is a SYNTAX_ERROR. */
export function parseStatement(sql) {
  const parser = new Parser(tokenize(sql));
  skipSemicolons(parser);
  if (parser.atEnd()) parser.fail('Empty statement');
  const statement = parseOne(parser);
  skipSemicolons(parser);
  if (!parser.atEnd()) parser.fail('Only one statement is allowed');
  return statement;
}

/** Parses a ';'-separated script into the list of its non-empty statements. */
export function parseScript(sql) {
  const parser = new Parser(tokenize(sql));
  const statements = [];
  for (skipSemicolons(parser); !parser.atEnd(); skipSemicolons(parser)) statements.push(parseOne(parser));
  return statements;
}
