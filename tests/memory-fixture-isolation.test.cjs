const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');
const { ROOT, walk } = require('./helpers/guard-baselines.cjs');

const memoryCalls = new Set(['openMemoryDb', 'openDispatchMemory', 'openProjectMemory', 'createMainMemory', 'DatabaseSync', 'resolveDbPath']);
const createsDirectory = /^(?:mkdtemp|mkdir)(?:Sync)?$/;
const nameOf = expr => ts.isPropertyAccessExpression(expr) ? expr.name.text : ts.isIdentifier(expr) ? expr.text : '';

function scan(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const calls = [], declarations = new Map();
  function visit(node, scope = tree) {
    if (ts.isFunctionLike(node)) scope = node;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) declarations.set(node.name.text, node.initializer);
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) calls.push({ node, scope, name: nameOf(node.expression) });
    ts.forEachChild(node, child => visit(child, scope));
  }
  visit(tree);
  if (!calls.some(({ name, node }) => memoryCalls.has(name) && node.arguments?.[0]?.getText(tree) !== "':memory:'"
    && node.arguments?.[0]?.getText(tree) !== '":memory:"')) return [];

  function insideCheckout(expr, seen = new Set()) {
    if (!expr || seen.has(expr)) return false;
    seen.add(expr);
    if (ts.isStringLiteralLike(expr)) return /(?:^|[\\/])\.test-output(?:[\\/]|$)/.test(expr.text);
    if (ts.isIdentifier(expr)) return expr.text === '__dirname' || insideCheckout(declarations.get(expr.text), seen);
    if (ts.isCallExpression(expr)) {
      if (expr.expression.getText(tree) === 'process.cwd') return true;
      return expr.arguments.some(arg => insideCheckout(arg, seen));
    }
    return ts.forEachChild(expr, child => insideCheckout(child, seen)) === true;
  }

  const helperImported = calls.some(({ name, node }) => name === 'require' && /\/memory-test-repo\.cjs['"]$/.test(node.arguments[0]?.getText(tree)));
  const initialized = new Set(calls.filter(({ name }) => helperImported && name === 'initMemoryTestGit').map(({ scope }) => scope));
  return calls.filter(({ name, node, scope }) => createsDirectory.test(name) && insideCheckout(node.arguments[0]) && !initialized.has(scope))
    .map(({ node }) => `${file}:${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1}`);
}

test('the scan finds direct temporary projects with a memory open and accepts the verified Git helper', () => {
  const source = "const base = path.join(process.cwd(), '.test-output');\n"
    + "function fixture() { const dir = fs.mkdtempSync(path.join(base, 'memory-')); openMemoryDb(path.join(dir, 'memory.db')); }";
  assert.deepEqual(scan('fixture.cjs', source), ['fixture.cjs:2']);
  assert.deepEqual(scan('fixture.cjs', source.replace('openMemoryDb(', 'initMemoryTestGit(dir); openMemoryDb(')), ['fixture.cjs:2']);
  assert.deepEqual(scan('fixture.cjs', source.replace('openMemoryDb(', 'initMemoryTestGit(dir); openMemoryDb(')
    + "\nconst { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');"), []);
  assert.deepEqual(scan('fixture.cjs', "const dir = fs.mkdtempSync('.test-output/db-'); openMemoryDb(':memory:');"), []);
  assert.deepEqual(scan('fixture.cjs', "const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-')); openMemoryDb(dir);"), []);
});

test('tests that create checkout-local temporary projects and open project memory use the verified Git helper', () => {
  const files = walk('tests', (file, entry) => entry.isDirectory() && entry.name === 'node_modules');
  const problems = files.filter(file => /\.[cm]?[jt]sx?$/.test(file) && file !== 'tests/memory-fixture-isolation.test.cjs').flatMap(file => {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    return [...memoryCalls].some(name => source.includes(name)) ? scan(file, source) : [];
  });
  assert.deepEqual(problems, [], 'Initialize and verify each checkout-local memory fixture with initMemoryTestGit');
});
