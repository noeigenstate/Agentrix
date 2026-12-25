const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { repoFiles, snapshot, changedBetween, boundariesFor, ownsOf, directTestsFor, MAX_AUTO_ALLOW_TESTS } = require('../electron/boundaries.cjs');

test('D2 Owns can be the first heading and does not match Ownership', () => {
  assert.deepEqual(ownsOf('## Owns\r\n- `src/**`\r\n## Interface\r\n- `ignored`'), ['src/**']);
  assert.deepEqual(ownsOf('# Boundary\n## Ownership\n- `ignored`'), []);
});

function repository(t) {
  // The long name, as Git and the app spell it (a CI runner's temp folder is an 8.3 name).
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-boundaries-')));
  t.after(async () => { await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  fs.mkdirSync(path.join(directory, 'src'));
  for (const file of ['a.js', 'b.js']) fs.writeFileSync(path.join(directory, 'src', file), 'base\n');
  fs.writeFileSync(path.join(directory, 'src/BOUNDARY.md'), '# Boundary: Src\n\n## Owns\n- `src/**`\n');
  const git = (...args) => execFileSync('git', args, { cwd: directory, stdio: 'ignore', windowsHide: true });
  git('init', '-q'); git('add', '-A'); git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base');
  return { directory, git };
}

test('cached repository listings preserve boundary and snapshot behavior without reading cwd again', t => {
  const { directory } = repository(t), repo = repoFiles(directory), missing = path.join(directory, 'missing');
  assert.deepEqual(boundariesFor(missing, ['src/**'], repo), boundariesFor(directory, ['src/**']));
  assert.equal(snapshot(missing), null);
  const cached = snapshot(missing, repo), ordinary = snapshot(directory);
  assert.equal(cached.root, ordinary.root); assert.equal(cached.head, ordinary.head); assert.deepEqual(cached.files, ordinary.files);
  assert.deepEqual(changedBetween(cached, ordinary), []);
});

test('snapshots retain staged working-tree untracked and rename status without changing file deltas', t => {
  const { directory, git } = repository(t);
  git('mv', 'src/a.js', 'src/renamed file.js');
  fs.writeFileSync(path.join(directory, 'src/b.js'), 'staged\n'); git('add', 'src/b.js');
  fs.writeFileSync(path.join(directory, 'src/b.js'), 'working\n');
  fs.writeFileSync(path.join(directory, 'new.txt'), 'new\n');
  const before = snapshot(directory);
  assert.deepEqual(before.status, [
    { status: 'MM', file: 'src/b.js' },
    { status: 'R ', file: 'src/renamed file.js', source: 'src/a.js' },
    { status: '??', file: 'new.txt' },
  ]);
  assert.deepEqual(changedBetween(before, { ...before, status: [] }), [], 'status metadata does not become a file change');
  fs.writeFileSync(path.join(directory, 'src/b.js'), 'changed again\n');
  assert.deepEqual(changedBetween(before, snapshot(directory, repoFiles(directory))), ['src/b.js']);
});

test('boundary helpers keep their existing outside-git results', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-no-boundary-'));
  t.after(async () => { await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  assert.equal(repoFiles(directory), null); assert.equal(snapshot(directory), null);
  assert.deepEqual(boundariesFor(directory, ['**']), []);
  assert.deepEqual(directTestsFor(directory, ['src/a.js']), { tests: [], skipped: 'no_sources', candidateCount: 0 });
});

function writeFiles(root, files) {
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

test('directTestsFor matches only 1-hop direct references and ignores indirect, comments, fixtures and helpers', t => {
  const { directory } = repository(t);
  writeFiles(directory, {
    'src/features/agents/team-directory.css': '.team-member { color: var(--warning); }\n',
    'src/features/agents/AgentSidebar.tsx': 'export const AgentSidebar = () => null;\n',
    'src/features/agents/helper.ts': "import './team-directory.css';\nexport const helper = 1;\n",
    'integration/remote-worker.py': 'VERSION = 1\n',
    'tests/direct-require.test.cjs': "const s = require('../src/features/agents/AgentSidebar');\n",
    'tests/direct-import.test.mjs': "import { AgentSidebar } from '../src/features/agents/AgentSidebar.tsx';\n",
    'tests/direct-export.test.mjs': "export { AgentSidebar } from '../src/features/agents/AgentSidebar';\n",
    'tests/direct-css-root.test.cjs': "const css = readCss('src/features/agents/team-directory.css');\n",
    'tests/direct-src-rel.test.cjs': "const mod = source('features/agents/AgentSidebar.tsx');\n",
    'tests/direct_python_test.py': 'MODULE = Path(__file__).resolve().parents[1] / "integration" / "remote-worker.py"\n',
    'tests/indirect.test.cjs': "const h = require('../src/features/agents/helper');\n",
    'tests/helpers/load-css.cjs': "module.exports = () => readCss('src/features/agents/team-directory.css');\n",
    'tests/via-helper.test.cjs': "const load = require('./helpers/load-css.cjs');\n",
    'tests/comment-only.test.cjs': [
      '// src/features/agents/team-directory.css',
      '/* ../src/features/agents/AgentSidebar.tsx */',
      "const r = /['\"]src\\/features\\/agents\\/team-directory\\.css['\"]/; const s = `x ${1} src/features/agents/team-directory.css`;",
    ].join('\n') + '\n',
    'tests/fixtures/nested.test.cjs': "require('../../src/features/agents/AgentSidebar');\n",
    'tests/not-a-test.cjs': "require('../src/features/agents/AgentSidebar');\n",
  });
  const repo = repoFiles(directory);
  const result = directTestsFor(directory, [
    'src/features/agents/team-directory.css',
    'src/features/agents/AgentSidebar.tsx',
    'integration/remote-worker.py',
  ], repo);
  assert.deepEqual(result, {
    tests: [
      'tests/direct-css-root.test.cjs',
      'tests/direct-export.test.mjs',
      'tests/direct-import.test.mjs',
      'tests/direct-require.test.cjs',
      'tests/direct-src-rel.test.cjs',
      'tests/direct_python_test.py',
    ],
    skipped: null,
    candidateCount: 6,
  });
});

test('directTestsFor excludes built-in guards, globalTests, peer-owned tests and already-allowed tests', t => {
  const { directory } = repository(t);
  const ref = "const a = require('../src/a.js');\n";
  writeFiles(directory, {
    'scripts/affected-tests-map.json': JSON.stringify({ globalTests: ['tests/listed-global.test.cjs'] }),
    'tests/module-boundaries.test.cjs': ref,
    'tests/boundary-custom.test.cjs': ref,
    'tests/affected-tests.test.cjs': ref,
    'tests/self-format-guard.test.cjs': ref,
    'tests/cli-branch-guard.test.cjs': ref,
    'tests/wire-format.test.cjs': ref,
    'tests/test-hygiene.test.cjs': ref,
    'tests/undeclared-names.test.cjs': ref,
    'tests/memory-fixture-isolation.test.cjs': ref,
    'tests/listed-global.test.cjs': ref,
    'tests/peer-owned.test.cjs': ref,
    'tests/already-allowed.test.cjs': ref,
    'tests/direct.test.cjs': ref,
  });
  const repo = repoFiles(directory);
  const result = directTestsFor(directory, ['src/a.js', 'tests/already-allowed.test.cjs'], repo, {
    peers: [{ allow: ['tests/peer-owned.test.cjs'] }],
  });
  assert.deepEqual(result, { tests: ['tests/direct.test.cjs'], skipped: null, candidateCount: 1 });
});

test('directTestsFor skips read-only, no-sources, broad globs, oversized source sets and cap_exceeded', t => {
  const { directory } = repository(t);
  writeFiles(directory, { 'tests/a.test.cjs': "require('../src/a.js');\n" });
  let repo = repoFiles(directory);
  assert.deepEqual(directTestsFor(directory, ['src/a.js'], repo, { readOnly: true }), { tests: [], skipped: 'read_only', candidateCount: 0 });
  assert.deepEqual(directTestsFor(directory, [], repo), { tests: [], skipped: 'no_sources', candidateCount: 0 });
  assert.deepEqual(directTestsFor(directory, ['tests/**', 'src/BOUNDARY.md'], repo), { tests: [], skipped: 'no_sources', candidateCount: 0 });
  for (const broad of ['**', '*', 'src/**', 'electron/**', 'integration/**']) {
    assert.deepEqual(directTestsFor(directory, [broad], repo), { tests: [], skipped: 'broad_scope', candidateCount: 0 }, broad);
  }
  const manySources = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`src/many/f${i}.js`, 'export default 1;\n']));
  writeFiles(directory, manySources);
  repo = repoFiles(directory);
  assert.deepEqual(directTestsFor(directory, ['src/many/**'], repo), { tests: [], skipped: 'broad_scope', candidateCount: 0 });

  const capTests = Object.fromEntries(Array.from({ length: MAX_AUTO_ALLOW_TESTS - 1 }, (_, i) => [`tests/cap-${i}.test.cjs`, "require('../src/a.js');\n"]));
  writeFiles(directory, capTests);
  repo = repoFiles(directory);
  const atCap = directTestsFor(directory, ['src/a.js'], repo);
  assert.equal(atCap.skipped, null);
  assert.equal(atCap.tests.length, MAX_AUTO_ALLOW_TESTS);
  assert.equal(atCap.candidateCount, MAX_AUTO_ALLOW_TESTS);

  writeFiles(directory, { 'tests/cap-over.test.cjs': "require('../src/a.js');\n" });
  repo = repoFiles(directory);
  assert.deepEqual(directTestsFor(directory, ['src/a.js'], repo), {
    tests: [],
    skipped: 'cap_exceeded',
    candidateCount: MAX_AUTO_ALLOW_TESTS + 1,
  });
});

test('snapshots leave out .agentrix and mark oversized dirty files by size and time', t => {
  const { directory } = repository(t);
  fs.mkdirSync(path.join(directory, '.agentrix'));
  fs.writeFileSync(path.join(directory, '.agentrix/memory.db'), 'db');
  const large = path.join(directory, 'big.bin');
  fs.writeFileSync(large, '');
  fs.truncateSync(large, 32 * 1024 * 1024 + 1);
  const before = snapshot(directory);
  assert.deepEqual([...before.files.keys()], ['big.bin']);
  assert.match(before.files.get('big.bin'), /^stat:33554433:/);
  fs.truncateSync(large, 32 * 1024 * 1024 + 2);
  assert.deepEqual(changedBetween(before, snapshot(directory)), ['big.bin']);
});

test('directTestsFor stops early when exactCount is false while preserving exact candidateCount by default', t => {
  const { directory } = repository(t);
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-dt-cap-'));
  t.after(() => fs.promises.rm(cacheDir, { recursive: true, force: true }));
  const files = {};
  for (let i = 0; i < 20; i++) files[`tests/m-${String(i).padStart(2, '0')}.test.cjs`] = "require('../src/a.js');\n";
  for (let i = 0; i < 5; i++) files[`tests/z-${i}.test.cjs`] = "require('../src/b.js');\n";
  writeFiles(directory, files);
  const repo = repoFiles(directory);
  let testReads = 0;
  const origRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).replace(/\\/g, '/').includes('/tests/')) testReads++;
    return origRead.call(fs, file, ...args);
  });
  const early = directTestsFor(directory, ['src/a.js'], repo, { exactCount: false, cacheDir });
  assert.deepEqual(early, { tests: [], skipped: 'cap_exceeded', candidateCount: MAX_AUTO_ALLOW_TESTS + 1 });
  assert.equal(testReads, MAX_AUTO_ALLOW_TESTS + 1, 'stops as soon as cap_exceeded is certain');
  const exact = directTestsFor(directory, ['src/a.js'], repo, { cacheDir });
  assert.deepEqual(exact, { tests: [], skipped: 'cap_exceeded', candidateCount: 20 });
});

test('directTestsFor caches per-file refs across calls and processes and re-reads only changed files', t => {
  const { directory } = repository(t);
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-dt-cache-'));
  t.after(() => fs.promises.rm(cacheDir, { recursive: true, force: true }));
  writeFiles(directory, {
    'tests/one.test.cjs': "require('../src/a.js');\n",
    'tests/two.test.cjs': "require('../src/b.js');\n",
    'tests/three.test.cjs': "const x = 'unrelated';\n",
  });
  const repo = repoFiles(directory);
  assert.deepEqual(directTestsFor(directory, ['src/a.js'], repo, { cacheDir }), {
    tests: ['tests/one.test.cjs'], skipped: null, candidateCount: 1,
  });

  const reads = [];
  const origRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const s = String(file).replace(/\\/g, '/');
    if (s.includes('/tests/')) reads.push(path.posix.basename(s));
    return origRead.call(fs, file, ...args);
  });
  assert.deepEqual(directTestsFor(directory, ['src/b.js'], repo, { cacheDir }), {
    tests: ['tests/two.test.cjs'], skipped: null, candidateCount: 1,
  });
  assert.deepEqual(reads, [], 'second call in-process reads no test files');

  const childProbe = `
    const fs = require('node:fs');
    let reads = 0;
    const orig = fs.readFileSync;
    fs.readFileSync = function(f, ...a) {
      if (String(f).replace(/\\\\/g, '/').includes('/tests/')) reads++;
      return orig.call(this, f, ...a);
    };
    const { repoFiles, directTestsFor } = require(process.argv[1]);
    const dir = process.argv[2], cacheDir = process.argv[3];
    const res = directTestsFor(dir, ['src/b.js'], repoFiles(dir), { cacheDir });
    console.log(JSON.stringify({ reads, res }));
  `;
  const child = JSON.parse(execFileSync(process.execPath, ['-e', childProbe, require.resolve('../electron/boundaries.cjs'), directory, cacheDir],
    { encoding: 'utf8', windowsHide: true }));
  assert.equal(child.reads, 0, 'fresh process reuses disk cache with zero test file reads');
  assert.deepEqual(child.res, { tests: ['tests/two.test.cjs'], skipped: null, candidateCount: 1 });

  const changedFile = path.join(directory, 'tests/three.test.cjs');
  fs.writeFileSync(changedFile, "require('../src/b.js'); // changed\n");
  assert.deepEqual(directTestsFor(directory, ['src/b.js'], repo, { cacheDir }), {
    tests: ['tests/three.test.cjs', 'tests/two.test.cjs'], skipped: null, candidateCount: 2,
  });
  assert.deepEqual(reads, ['three.test.cjs'], 'only the modified test file is re-read');
});

test('snapshot reuses precomputed head and SHA-256 digests without re-reading unchanged dirty files', t => {
  const { directory } = repository(t);
  const aPath = path.join(directory, 'src/a.js'), bPath = path.join(directory, 'src/b.js');
  fs.writeFileSync(aPath, 'dirty-a\n');
  fs.writeFileSync(bPath, 'dirty-b\n');
  const repo = repoFiles(directory);
  const plain = snapshot(directory, repo);
  const keyOf = file => {
    const s = fs.lstatSync(file, { bigint: true });
    return `${s.dev}:${s.ino}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  };
  const sha = file => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const digests = new Map([
    ['src/a.js', { statKey: keyOf(aPath), hash: sha(aPath), safe: true }],
    ['src/b.js', { statKey: keyOf(bPath), hash: sha(bPath), safe: false }],
  ]);
  const readPaths = [];
  const origRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    readPaths.push(String(file));
    return origRead.call(fs, file, ...args);
  });
  const reused = snapshot(directory, repo, { head: plain.head, digests });
  assert.deepEqual(readPaths.filter(p => p === aPath || p === bPath), [], 'dirty files with matching digests are not re-read');
  assert.equal(reused.head, plain.head);
  assert.deepEqual(reused.status, plain.status);
  assert.deepEqual(changedBetween(plain, reused), []);
  const safeSnap = snapshot(directory, repo, { head: plain.head, digests, safeOnly: true });
  assert.deepEqual(readPaths.filter(p => p === aPath || p === bPath), [bPath], 'safeOnly re-reads racy entries while reusing safe ones');
  assert.deepEqual(changedBetween(plain, safeSnap), []);
  fs.writeFileSync(aPath, 'dirty-a-edited\n');
  assert.deepEqual(changedBetween(reused, snapshot(directory, repo)), ['src/a.js']);
});
