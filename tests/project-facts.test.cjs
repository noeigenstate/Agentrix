const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const facts = require('../integration/project-facts.cjs');

// A clock that goes back leaves the reading all the time it needs: a slow machine is no failure here. The tests of the time limit bring their own clock.
function projectFacts(cwd, options) {
  let clock = 0;
  return facts.projectFacts(cwd, { now: () => (clock -= 60_000), ...options });
}

function project(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-facts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=check', '-c', 'user.email=check@example.invalid', ...args],
  { cwd, windowsHide: true, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });

test('a git project lists its source and test files and its test command, and the same files give the same bytes', t => {
  const root = project(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }), 'README.md': '# x',
    'src/b.js': '', 'src/a.ts': '', 'test/a.test.js': '', 'ignored/x.js': '', '.gitignore': 'ignored/\n',
    'node_modules/pkg/index.js': '', 'dist/bundle.js': '', '.cache/x.js': '',
  });
  git(root, 'init', '--quiet'); git(root, 'add', 'src', 'package.json', '.gitignore'); git(root, 'commit', '--quiet', '-m', 'start');
  const text = projectFacts(root);
  assert.equal(text, projectFacts(root), 'two calls give the same text');
  const listed = text.split('\n').filter(line => line.startsWith('- ')).map(line => line.slice(2));
  // Untracked but not ignored files count; ignored, dependency, build and hidden folders and non-source files do not.
  assert.deepEqual(listed, ['src/a.ts', 'src/b.js', 'test/a.test.js']);
  assert.match(text, /^Test command: npm test \(node --test\)$/m);
  assert.ok(!text.includes(root) && !text.includes(path.basename(root)), 'no absolute path');
  // A file deleted from the working tree is not listed though git still tracks it.
  fs.rmSync(path.join(root, 'src/b.js'));
  assert.ok(!projectFacts(root).includes('src/b.js'));
});

test('a folder that is no git project is walked, skipping dependency and build folders; npm\'s placeholder is no test command', t => {
  const root = project(t, { 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
    'lib/z.py': '', 'lib/a.go': '', 'build/out.js': '', 'node_modules/x.js': '', 'notes.txt': '' });
  const text = projectFacts(root);
  assert.deepEqual(text.split('\n').filter(line => line.startsWith('- ')), ['- lib/a.go', '- lib/z.py']);
  assert.doesNotMatch(text, /Test command/);
});

test('more than 200 files list only the top-level folders', t => {
  const files = { 'package.json': '{}' };
  for (let index = 0; index < 201; index++) files[`${index % 2 ? 'src' : 'tests'}/f${index}.js`] = '';
  const text = projectFacts(project(t, files));
  assert.doesNotMatch(text, /f\d+\.js/);
  assert.match(text, /201 source and test files/);
  assert.match(text, /^Top-level folders: src\/, tests\/$/m);
});

test('nothing to say, a missing folder or a broken package.json gives an empty string or no command, never an error', t => {
  assert.equal(projectFacts(path.join(os.tmpdir(), 'agentrix-facts-missing', 'nowhere')), '');
  assert.equal(projectFacts(undefined), '');
  assert.equal(projectFacts(project(t, { 'notes.md': '' })), '');
  const broken = project(t, { 'package.json': '{ not json', 'a.js': '' });
  assert.equal(projectFacts(broken), 'Project files (source and tests, relative to the project folder):\n- a.js');
});

test('the work stops at its time limit and returns what it has', t => {
  const root = project(t, { 'package.json': JSON.stringify({ scripts: { test: 'vitest' } }), 'a.js': '' });
  let clock = 0;
  // Each reading of the clock moves it past the limit: the file list is never finished, the test command still comes.
  const text = projectFacts(root, { now: () => (clock += 400) });
  assert.equal(text, 'Test command: npm test (vitest)');
});

test('the module type and the first lines of the first test file show how tests are written; entry files are inlined only when asked', t => {
  const sample = Array.from({ length: 20 }, (_, index) => `const line${index} = require('node:assert/strict');`).join('\n');
  const root = project(t, { 'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
    'tests/a.test.js': sample + '\n', 'tests/b.test.js': 'later\n', 'src/index.js': 'export * from "./api.js";\n', 'src/api.js': 'export const api = 1;\n',
    'src/main.js': 'm'.repeat(2000), 'lib/deep/index.js': 'deep\n' });
  const text = projectFacts(root);
  assert.equal(text, projectFacts(root), 'two calls give the same text');
  assert.match(text, /^Package type: module$/m);
  const shown = text.slice(text.indexOf('Test style (first lines of tests/a.test.js):\n```\n'));
  assert.equal(shown.split('\n').filter(line => line.startsWith('const line')).length, 15);
  assert.doesNotMatch(text, /later|Entry file/);
  const inlined = projectFacts(root, { maxTotalInlineBytes: 4096 });
  assert.match(inlined, /Entry file src\/index\.js:\n```\nexport \* from "\.\/api\.js";\n```/);
  assert.doesNotMatch(inlined, /Entry file (?:src\/main\.js|src\/api\.js|lib\/deep)/, 'only small entry files near the top');
  assert.ok(!inlined.includes(root), 'no absolute path');
  // The sample stays inside its byte bound; without the package facts neither the type nor the sample is said.
  const bounded = projectFacts(root, { maxInlineBytes: 120 });
  assert.equal(bounded.split('\n').filter(line => line.startsWith('const line')).length, 2);
  const plain = projectFacts(root, { includePackageMeta: false });
  assert.doesNotMatch(plain, /Package type|Test style/);
  assert.match(plain, /^Test command: npm test \(node --test\)$/m);
});
