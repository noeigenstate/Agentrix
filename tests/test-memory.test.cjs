const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const script = pathToFileURL(path.join(__dirname, '../scripts/test-memory.mjs')).href;
let lib, runner;
before(async () => { lib = await import('../scripts/lib/test-memory.mjs'); runner = await import(script); });

const boundary = name => `# Boundary: ${name}\n\n## Owns\n- \`${name}/**\`\n\n## Interface\n\n## May import\n\n## Invariants\n- Holds.\n\n## Not ours\n`;
const passing = "require('node:test').test('passes', () => {});\n";
// near: a precise key over src; apart: a precise key over electron; far: starts programs, so the whole project counts.
const FILES = {
  '.gitignore': '.test-output/\n', 'package.json': '{}\n', 'package-lock.json': '{}\n', 'docs/guide.md': 'Guide\n',
  'scripts/affected-tests-map.json': JSON.stringify({ fullOn: ['tests/helpers/**'], globalTests: [], gui: {}, tests: { 'tests/apart.test.cjs': ['electron/BOUNDARY.md'] } }),
  'src/BOUNDARY.md': boundary('src'), 'electron/BOUNDARY.md': boundary('electron'),
  'src/direct.cjs': "module.exports = [require('./indirect.cjs'), process.env.NEAR_MODE];\n", 'src/indirect.cjs': 'module.exports = 1;\n',
  'tests/helpers/shared.cjs': 'module.exports = 1;\n',
  'tests/near.test.cjs': `require('../src/direct.cjs');\n${passing}`, 'tests/apart.test.cjs': passing,
  'tests/far.test.cjs': `require('node:child_process');\n${passing}`,
};
const [APART, FAR, NEAR] = ['tests/apart.test.cjs', 'tests/far.test.cjs', 'tests/near.test.cjs'];

function project(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix-test-memory-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
  for (const [file, text] of Object.entries({ ...FILES, ...extra })) write(file, text);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: root, windowsHide: true, stdio: 'ignore' });
  git('init'); git('add', '.'); git('commit', '-m', 'Start');
  const env = { ...process.env, AGENTRIX_SEATS: 'pane', HOME: root };
  for (const name of ['NODE_TEST_CONTEXT', 'NEAR_MODE', 'GITHUB_ACTIONS']) delete env[name];
  // The real program, on this project and without the app's own build steps.
  const run = (args = [], more = {}) => {
    const code = `const { main } = await import(${JSON.stringify(script)}); process.exitCode = main(${JSON.stringify(args)}, { root: process.cwd(), setup: [] });`;
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: root, env: { ...env, ...more }, encoding: 'utf8', windowsHide: true });
    return { status, output: stdout + stderr, count: Number(/(\d+) test file\(s\) to run/.exec(stdout)?.[1]) };
  };
  const remembered = () => Object.keys(lib.loadMemory(root)).sort();
  // The files that would run now, by the same decision.
  const due = (more = {}) => {
    const given = Object.fromEntries(Object.entries({ ...env, ...more }).filter(([name]) => !['AGENTRIX_SEATS', 'HOME'].includes(name)));
    const keys = lib.createKeys(root, given, lib.snapshot(root)), memory = lib.loadMemory(root);
    return runner.parseOptions([], root).tests.filter(file => lib.decide(file, memory[file], keys).run);
  };
  return { root, write, run, remembered, due };
}

test('a pass holds until the test, something it depends on, the packages, Node or the environment changes', t => {
  const { root, write, run, remembered, due } = project(t);
  const first = run();
  assert.deepEqual([first.status, first.count, remembered()], [0, 3, [APART, FAR, NEAR]], first.output);
  assert.deepEqual(due(), []);
  const again = run();
  assert.deepEqual([again.status, again.count], [0, 0]);
  assert.doesNotMatch(again.output, /passes/, 'node --test is not called without files');

  const all = [APART, FAR, NEAR];
  for (const [file, expected] of Object.entries({ [NEAR]: [FAR, NEAR], 'src/direct.cjs': [FAR, NEAR], 'src/indirect.cjs': [FAR, NEAR],
    'tests/helpers/shared.cjs': all, 'package-lock.json': all, 'docs/guide.md': [FAR] })) {
    write(file, `${FILES[file]}\n`);
    assert.deepEqual(due(), expected, `changed: ${file}`);
    write(file, FILES[file]);
  }
  fs.rmSync(path.join(root, 'src/indirect.cjs'));
  assert.deepEqual(due(), all, 'a deleted file still imported: no list of dependencies can be trusted');
  write('src/direct.cjs', 'module.exports = 1;\n');
  assert.deepEqual(due(), [FAR, NEAR], 'a deleted file');
  for (const file of ['src/direct.cjs', 'src/indirect.cjs']) write(file, FILES[file]);
  write('docs/new.md', 'New\n');
  assert.deepEqual(due(), [FAR], 'a new file');
  fs.rmSync(path.join(root, 'docs/new.md'));
  write('tests/new.test.cjs', passing);
  assert.deepEqual(due(), [FAR, 'tests/new.test.cjs'], 'a new test');
  fs.rmSync(path.join(root, 'tests/new.test.cjs'));

  assert.deepEqual(due({ NEAR_MODE: 'on' }), [FAR, NEAR], 'a variable the code names');
  assert.deepEqual(due({ UNNAMED_VALUE: 'on' }), []);
  const version = Object.getOwnPropertyDescriptor(process, 'version');
  Object.defineProperty(process, 'version', { ...version, value: 'v0.0.0' });
  try { assert.deepEqual(due(), all, 'another Node'); } finally { Object.defineProperty(process, 'version', version); }
  assert.deepEqual(due(), []);
});

test('a file that failed, skipped, left work to do or ended badly is never remembered', t => {
  const { write, run, remembered } = project(t, {
    [NEAR]: "require('node:test').test('fails', () => { throw new Error('no'); });\n",
    'tests/skips.test.cjs': `require('node:test').test('skips', { skip: true }, () => {});\n${passing}`,
    'tests/suite.test.cjs': `require('node:test').describe('suite', { skip: true }, () => {});\n${passing}`,
    'tests/todo.test.cjs': `require('node:test').test('later', { todo: true }, () => {});\n${passing}`,
    'tests/exit.test.cjs': `process.on('exit', () => { process.exitCode = 3; });\n${passing}`,
    'tests/slow.test.cjs': `require('node:test').test('hangs', { timeout: 20 }, t => new Promise(() => {
      const alive = setInterval(() => {}, 1000);
      t.signal.addEventListener('abort', () => clearInterval(alive));
    }));\n${passing}`,
    'tests/empty.test.cjs': '\n',
    [FAR]: "require('node:child_process');\nrequire('node:test').test('clean', () => { if (process.env.HOME || process.env.AGENTRIX_SEATS) throw new Error('kept'); });\n",
  });
  const first = run();
  assert.notEqual(first.status, 0);
  assert.deepEqual(remembered(), [APART, FAR], first.output);
  write(NEAR, FILES[NEAR]);
  assert.equal(run([NEAR]).status, 0);
  assert.ok(remembered().includes(NEAR));
  write(NEAR, "require('node:test').test('fails', () => { throw new Error('no'); });\n");
  assert.notEqual(run([NEAR]).status, 0);
  assert.ok(!remembered().includes(NEAR), 'a failure forgets the earlier pass');
});

test('a pass on files that changed while it ran is not remembered', t => {
  const { run, remembered } = project(t, { [FAR]: `require('node:child_process');\nrequire('node:fs').appendFileSync('src/indirect.cjs', '//\\n');\n${passing}` });
  const result = run();
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(remembered(), [APART]);
});

test('GitHub Actions and --all run everything, --list only tells, and a damaged memory is empty', t => {
  const { root, run, remembered } = project(t), file = lib.memoryFile(root);
  assert.equal(run([], { GITHUB_ACTIONS: 'true' }).count, 3);
  assert.equal(fs.existsSync(file), false);
  const listed = run(['--list']);
  assert.match(listed.output, /run +tests\/near\.test\.cjs: no remembered pass/);
  assert.deepEqual(remembered(), []);
  run([NEAR]);
  assert.match(run(['--list']).output, /remembered tests\/near\.test\.cjs: its \d+ files are unchanged/);
  assert.equal(run(['--all', NEAR]).count, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)], 'nothing is left beside the memory');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const text of ['{"version":', JSON.stringify({ ...saved, version: 0 }), 'null']) {
    fs.writeFileSync(file, text);
    assert.deepEqual(remembered(), []);
  }
  assert.notEqual(run(['tests/missing.test.cjs']).status, 0);
  assert.notEqual(run(['--other']).status, 0);
});

test('a long list is split into command lines, and no files make none', () => {
  assert.deepEqual(runner.batches([]), []);
  assert.deepEqual(runner.batches(['aa', 'bb', 'cc'], 6), [['aa', 'bb'], ['cc']]);
});
