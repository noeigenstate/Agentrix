// Expressions over numbers and booleans, and a sheet of named cells that refer to each other.

export class ExprError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ExprError';
  }
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = new Set(['true', 'false']);
const OPERATORS = ['**', '<=', '>=', '==', '!=', '&&', '||', '+', '-', '*', '/', '%', '<', '>', '!', '(', ')', '?', ':', ','];
const FUNCTIONS = {
  abs: { min: 1, max: 1, run: x => Math.abs(x) },
  floor: { min: 1, max: 1, run: x => Math.floor(x) },
  ceil: { min: 1, max: 1, run: x => Math.ceil(x) },
  min: { min: 1, max: Infinity, run: (...xs) => Math.min(...xs) },
  max: { min: 1, max: Infinity, run: (...xs) => Math.max(...xs) },
  clamp: { min: 3, max: 3, run: (x, low, high) => {
    if (low > high) throw new ExprError('clamp: low is greater than high');
    return Math.min(Math.max(x, low), high);
  } },
};

function tokenize(source) {
  const tokens = [];
  let index = 0;
  while (index < source.length) {
    const rest = source.slice(index);
    const space = /^\s+/.exec(rest);
    if (space) { index += space[0].length; continue; }
    const number = /^\d+(?:\.\d+)?/.exec(rest);
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (number) tokens.push({ kind: 'num', value: Number(number[0]), text: number[0] });
    else if (word) tokens.push({ kind: word[0] === 'true' || word[0] === 'false' ? 'bool' : 'ident', value: word[0] === 'true', text: word[0] });
    else {
      const op = OPERATORS.find(candidate => rest.startsWith(candidate));
      if (!op) throw new ExprError(`unexpected character ${JSON.stringify(rest[0])}`);
      tokens.push({ kind: 'op', text: op });
    }
    index += tokens[tokens.length - 1].text.length;
  }
  return tokens;
}

const BINARY_LEVELS = [['||'], ['&&'], ['==', '!='], ['<', '<=', '>', '>='], ['+', '-'], ['*', '/', '%']];

function parse(source) {
  const tokens = tokenize(source);
  let position = 0;
  const peek = () => tokens[position];
  const isOp = text => peek()?.kind === 'op' && peek().text === text;
  const expect = text => {
    if (!isOp(text)) throw new ExprError(`expected ${text}`);
    position += 1;
  };
  const ternary = () => {
    const test = binary(0);
    if (!isOp('?')) return test;
    position += 1;
    const yes = ternary();
    expect(':');
    return { type: 'cond', test, yes, no: ternary() };
  };
  const binary = level => {
    if (level === BINARY_LEVELS.length) return unary();
    let left = binary(level + 1);
    while (peek()?.kind === 'op' && BINARY_LEVELS[level].includes(peek().text)) {
      const op = tokens[position++].text;
      left = { type: 'binary', op, left, right: binary(level + 1) };
    }
    return left;
  };
  const unary = () => {
    if (isOp('+') || isOp('-') || isOp('!')) {
      const op = tokens[position++].text;
      return { type: 'unary', op, operand: unary() };
    }
    const base = primary();
    if (!isOp('**')) return base;
    position += 1;
    return { type: 'binary', op: '**', left: base, right: unary() };
  };
  const primary = () => {
    const token = tokens[position++];
    if (!token) throw new ExprError('unexpected end of expression');
    if (token.kind === 'num' || token.kind === 'bool') return { type: 'lit', value: token.value };
    if (token.kind === 'ident') return isOp('(') ? call(token.text) : { type: 'var', name: token.text };
    if (token.text === '(') {
      const inner = ternary();
      expect(')');
      return inner;
    }
    throw new ExprError(`unexpected ${token.text}`);
  };
  const call = name => {
    position += 1;
    const args = [];
    if (!isOp(')')) {
      args.push(ternary());
      while (isOp(',')) { position += 1; args.push(ternary()); }
    }
    expect(')');
    const fn = Object.hasOwn(FUNCTIONS, name) ? FUNCTIONS[name] : null;
    if (!fn) throw new ExprError(`unknown function ${name}`);
    if (args.length < fn.min || args.length > fn.max) throw new ExprError(`wrong number of arguments for ${name}`);
    return { type: 'call', name, args };
  };
  if (!tokens.length) throw new ExprError('empty expression');
  const tree = ternary();
  if (position < tokens.length) throw new ExprError(`unexpected ${tokens[position].text}`);
  return tree;
}

function collectVars(node, names) {
  if (node.type === 'var') names.add(node.name);
  for (const child of [node.operand, node.left, node.right, node.test, node.yes, node.no, ...node.args ?? []]) {
    if (child) collectVars(child, names);
  }
  return names;
}

const sortedVars = tree => [...collectVars(tree, new Set())].sort();

function number(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new ExprError('expected a finite number');
  return value;
}

function boolean(value) {
  if (typeof value !== 'boolean') throw new ExprError('expected a boolean');
  return value;
}

function arithmetic(result) {
  if (!Number.isFinite(result)) throw new ExprError('result is not a finite number');
  return result === 0 ? 0 : result;
}

const ARITHMETIC = {
  '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b, '**': (a, b) => a ** b,
  '/': (a, b) => { if (b === 0) throw new ExprError('division by zero'); return a / b; },
  '%': (a, b) => { if (b === 0) throw new ExprError('modulo by zero'); return a % b; },
};
const COMPARE = { '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b };

function run(node, lookup) {
  switch (node.type) {
    case 'lit': return node.value;
    case 'var': return lookup(node.name);
    case 'cond': return boolean(run(node.test, lookup)) ? run(node.yes, lookup) : run(node.no, lookup);
    case 'call': return arithmetic(FUNCTIONS[node.name].run(...node.args.map(arg => number(run(arg, lookup)))));
    case 'unary': {
      const value = run(node.operand, lookup);
      if (node.op === '!') return !boolean(value);
      return arithmetic(node.op === '-' ? -number(value) : number(value));
    }
    default: return runBinary(node, lookup);
  }
}

function runBinary({ op, left, right }, lookup) {
  if (op === '&&') return boolean(run(left, lookup)) ? boolean(run(right, lookup)) : false;
  if (op === '||') return boolean(run(left, lookup)) ? true : boolean(run(right, lookup));
  const a = run(left, lookup), b = run(right, lookup);
  if (op === '==' || op === '!=') return (a === b) === (op === '==');
  if (Object.hasOwn(COMPARE, op)) return COMPARE[op](number(a), number(b));
  return arithmetic(ARITHMETIC[op](number(a), number(b)));
}

function varLookup(vars) {
  return name => {
    if (!Object.hasOwn(vars, name)) throw new ExprError(`unknown variable ${name}`);
    const value = vars[name];
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
    throw new ExprError(`variable ${name} must be a finite number or a boolean`);
  };
}

function checkSource(source) {
  if (typeof source !== 'string') throw new TypeError('source must be a string');
}

function checkVars(vars) {
  if (vars === undefined) return {};
  if (vars === null || typeof vars !== 'object') throw new TypeError('vars must be an object');
  return vars;
}

const finish = value => (value === 0 ? 0 : value);

export function compile(source) {
  checkSource(source);
  const tree = parse(source);
  const names = sortedVars(tree);
  return {
    evaluate: (vars = {}) => finish(run(tree, varLookup(checkVars(vars)))),
    vars: () => [...names],
  };
}

export function evaluate(source, vars = {}) {
  return compile(source).evaluate(vars);
}

export function extractVars(source) {
  return compile(source).vars();
}

function checkCells(cells) {
  if (cells === null || typeof cells !== 'object' || Array.isArray(cells)) throw new TypeError('cells must be an object');
  const trees = new Map();
  for (const [name, source] of Object.entries(cells)) {
    if (!IDENT.test(name) || RESERVED.has(name)) throw new ExprError(`invalid cell name ${name}`);
    if (typeof source !== 'string') throw new ExprError(`cell ${name} must hold a string`);
    trees.set(name, parse(source));
  }
  return trees;
}

function topoOrder(trees) {
  const order = [], state = new Map();
  const visit = name => {
    if (state.get(name) === 'done') return;
    if (state.get(name) === 'open') throw new ExprError(`cycle through cell ${name}`);
    state.set(name, 'open');
    for (const dep of sortedVars(trees.get(name))) if (trees.has(dep)) visit(dep);
    state.set(name, 'done');
    order.push(name);
  };
  for (const name of trees.keys()) visit(name);
  return order;
}

export function evaluateSheet(cells, baseVars = {}) {
  const trees = checkCells(cells);
  const base = varLookup(checkVars(baseVars));
  const results = {};
  const lookup = name => {
    if (!trees.has(name)) return base(name);
    return results[name];
  };
  for (const name of topoOrder(trees)) {
    Object.defineProperty(results, name, { value: finish(run(trees.get(name), lookup)), enumerable: true, writable: true, configurable: true });
  }
  return results;
}
