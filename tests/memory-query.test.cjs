const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { codeFingerprint, createMemoryReader } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');

function memory(t) {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  return { read: createMemoryReader(db), write: createMemoryWriter(db) };
}

test('inferred checks remain visible but only observed code state can be reused', t => {
  const { read, write } = memory(t), code_fingerprint = 'fixture-state';
  write.recordChecks([
    { id: 'inferred-pass', command: 'test estimated', status: 'pass', code_fingerprint, code_fingerprint_inferred: 1 },
    { id: 'observed-fail', command: 'test observed', status: 'fail', code_fingerprint, recorded_at: 10 },
    { id: 'inferred-later-pass', command: 'test observed', status: 'pass', code_fingerprint, code_fingerprint_inferred: 1, recorded_at: 20 },
    { id: 'inferred-fail', command: 'test hint', status: 'fail', code_fingerprint, code_fingerprint_inferred: 1 },
  ]);
  assert.equal(read.findCheckResult({ command: 'test estimated', code_fingerprint }).reusable, false);
  const observed = read.findCheckResult({ command: 'test observed', code_fingerprint });
  assert.deepEqual([observed.id, observed.reusable], ['observed-fail', true]);
  const failures = read.recentFailedChecks({ code_fingerprint }).checks;
  assert.deepEqual(Object.fromEntries(failures.map(row => [row.id, row.reusable])), { 'observed-fail': true, 'inferred-fail': false });
  const { markdown } = read.buildBriefContext({ code_fingerprint });
  assert.match(markdown, /Failed check test hint[^\n]*inferred code state[^\n]*rerun/i);
  assert.match(markdown, /Failed check test observed[^\n]*observed code state/i);
});

test('workflow rules apply even with an empty file scope', t => {
  const { read, write } = memory(t);
  const rule = write.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:workflow' },
    { title: 'Keep the review order', body: 'Check evidence before handback', scope: 'workflow' });
  assert.deepEqual(read.listActiveRules([]).map(row => row.id), [rule.rule_id]);
  assert.match(read.buildBriefContext({ small: true }).markdown, /Keep the review order/);
});

test('role cards include the two newest findings without repeating a related search result', t => {
  const { read, write } = memory(t);
  for (const [index, body] of ['An older observation', 'The previous implementation finding', 'Matching text from the latest finding'].entries()) {
    write.appendTimeline({ id: 'finding-' + index, kind: 'role_finding', speaker_kind: 'role', body, provenance: 'finish_role', occurred_at: 100 + index });
  }
  for (const [small, cap] of [[true, 1536], [false, 4096]]) {
    const { markdown, bytes } = read.buildBriefContext({ small, brief: 'Matching text' });
    assert.equal(markdown.split('Matching text from the latest finding').length, 2);
    assert.match(markdown, /The previous implementation finding/);
    assert.doesNotMatch(markdown, /An older observation/);
    assert.ok(bytes <= cap);
  }
});

test('read-only cards take module rules from paths in their task description', t => {
  const { read, write } = memory(t);
  for (const group of ['target', 'other']) write.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:' + group },
    { title: group + ' module rule', body: 'Keep module evidence', scope: 'module', scope_paths: ['src/' + group + '/**'] });
  const { task_id: taskId } = write.planTask({ title: 'Review', description: 'Review src\\target\\sample.cjs', read_only: true });
  for (const [small, cap] of [[true, 1536], [false, 4096]]) {
    const { markdown, bytes } = read.buildBriefContext({ taskId, small });
    assert.match(markdown, /target module rule/);
    assert.doesNotMatch(markdown, /other module rule/);
    assert.match(markdown, /no file changes/);
    assert.ok(bytes <= cap);
  }
});

test('only fixes with protection commands use the protected-bug slots', t => {
  const { read, write } = memory(t), actor = { kind: 'orchestrator' };
  const add = (title, input) => {
    const bug = write.reportBug(actor, { title, description: 'Sample defect', files: ['src/sample.cjs'] });
    write.updateBug(actor, { ...bug, status: 'fixed', ...input });
    return bug.bug_id;
  };
  const protectedId = add('Protected fix', { protection_commands: ['test regression'] });
  add('Unprotected fix one');
  add('Unprotected fix two');
  const result = read.protectedBugs({ files: ['src/**'], limit: 1 });
  assert.deepEqual(result.bugs.map(row => row.id), [protectedId]);
  assert.equal(result.has_more, false);
  assert.match(read.buildBriefContext({ allow: ['src/**'] }).markdown, /Protected fix \| test regression/);
});

test('task cards leave room for distinct recent failures still awaiting a passing check', t => {
  const { read, write } = memory(t), now = Date.now();
  const { task_id: taskId } = write.planTask({ title: 'Review failures', description: 'Find current failures' });
  const add = (id, command, status, recorded_at) => ({ id, command, status, recorded_at, task_id: taskId });
  write.recordChecks([
    add('expired', 'test expired', 'fail', now - 8 * 86_400_000),
    add('earlier-repeat', 'test repeat', 'fail', now - 3000),
    add('latest-repeat', 'test repeat', 'error', now - 2000),
    add('resolved', 'test resolved', 'fail', now - 1000),
    add('passing', 'test resolved', 'pass', now - 1000),
    add('other', 'test other', 'fail', now - 4000),
  ]);
  const result = read.recentFailedChecks({ task_id: taskId, code_fingerprint: null, limit: 2 });
  assert.deepEqual(result.checks.map(row => row.id), ['latest-repeat', 'other']);
  assert.equal(result.has_more, false);
  assert.equal(result.checks[0].reusable, false);
  const { markdown } = read.buildBriefContext({ taskId });
  assert.equal([...markdown.matchAll(/Failed check test repeat/g)].length, 1);
  assert.match(markdown, /Failed check test other/);
  assert.doesNotMatch(markdown, /test expired|test resolved/);
});

test('an unignored nested repository is included in the outer code fingerprint', t => {
  const base = fs.realpathSync.native(os.tmpdir()), root = fs.mkdtempSync(path.join(base, 'agentrix-memory-fingerprint-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(root)), base);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true, stdio: 'pipe',
    env: { ...process.env, GIT_CEILING_DIRECTORIES: base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'unused-config') } });
  const nested = path.join(root, 'nested');
  fs.mkdirSync(nested);
  git(root, 'init', '--quiet', '--template=');
  git(nested, 'init', '--quiet', '--template=');
  for (const cwd of [root, nested]) git(cwd, 'config', 'core.excludesFile', path.join(root, 'unused-config'));
  fs.writeFileSync(path.join(root, 'parent.cjs'), 'parent baseline');
  fs.writeFileSync(path.join(nested, 'child.cjs'), 'child baseline');
  fs.writeFileSync(path.join(nested, '.gitignore'), '/ignored.cjs\n');
  assert.match(git(root, 'ls-files', '--others', '--exclude-standard').toString(), /^nested\/$/m);
  const first = codeFingerprint(root);
  assert.match(first ?? '', /^sha256-v1:[a-f0-9]{64}$/);
  fs.writeFileSync(path.join(nested, 'ignored.cjs'), 'ignored content');
  assert.equal(codeFingerprint(root), first);
  fs.writeFileSync(path.join(nested, 'child.cjs'), 'child changed');
  const second = codeFingerprint(root);
  assert.match(second ?? '', /^sha256-v1:[a-f0-9]{64}$/);
  assert.notEqual(second, first);
  fs.writeFileSync(path.join(root, 'parent.cjs'), 'parent changed');
  assert.notEqual(codeFingerprint(root), second);
});

test('file history pages past the response limit and keeps the matching rename in view', t => {
  const { read, write } = memory(t), identifier = 'src/renamed.cjs';
  const files = Array.from({ length: 35 }, (_, i) => 'src/' + 'unrelated-component-name-'.repeat(5) + i + '.cjs');
  const { task_id } = write.planTask({ title: 'Track file revisions', description: 'History sample' });
  for (let i = 0; i < 24; i++) write.recordChange({ id: 'change-' + i, task_id, recorded_at: 1000, files: [
    ...files, { file_path: 'src/z-current.cjs', old_path: identifier, op: 'R' },
  ] });
  const args = { path: identifier, task_id, limit: 24 };
  const first = read.fileHistory(args);
  assert.ok(first.entries.length > 3);
  assert.equal(first.has_more, true);
  assert.equal(first.next_offset, first.entries.length);
  const ids = [];
  for (let page = first; ;) {
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 12 * 1024);
    for (const entry of page.entries) {
      assert.ok(entry.files.length <= 5);
      assert.equal(entry.files[0].old_path, identifier);
      assert.equal(entry.files_truncated, true);
      ids.push(entry.change_id);
    }
    if (!page.has_more) { assert.equal(page.next_offset, null); break; }
    assert.equal(page.next_offset, ids.length);
    page = read.fileHistory({ ...args, offset: page.next_offset });
  }
  assert.deepEqual(ids, Array.from({ length: 24 }, (_, i) => 'change-' + (23 - i)));
  assert.deepEqual(read.fileHistory({ task_id, limit: 1, offset: 24 }), { entries: [], has_more: false, next_offset: null });
});

test('search, memory_get and file history read evidence records only and know no digest, extraction or keyed memory', t => {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const read = createMemoryReader(db), write = createMemoryWriter(db), now = Date.now();
  const task = write.planTask({ task_id: 't-alpha', title: 'Alpha cache invalidation', description: 'Fix src/cache/alpha.cjs',
    allow: ['src/cache/alpha.cjs'], at: now - 5000 }).task_id;
  write.appendTimeline({ id: 'tl-alpha', task_id: task, kind: 'role_finding', speaker_kind: 'role', speaker_seat: 'backend',
    body: 'Alpha cache lookup uses src/cache/alpha.cjs', provenance: 'finish_role', occurred_at: now - 3000 });
  write.recordChecks([{ id: 'chk-alpha', task_id: task, command: 'node --test tests/alpha.test.cjs', status: 'fail', summary: 'Alpha cache miss',
    recorded_at: now - 2500 }]);

  const found = read.search({ query: 'Alpha' });
  assert.deepEqual(Object.keys(found).sort(), ['has_more', 'items', 'mode', 'took_ms']);
  assert.deepEqual(found.items.map(item => item.entity_type).sort(), ['check', 'task', 'timeline']);
  assert.deepEqual(Object.keys(found.items[0]).sort(),
    ['entity_id', 'entity_type', 'model', 'occurred_at', 'paths', 'seat', 'snippet', 'task_id', 'title']);
  for (const kind of ['digest', 'extraction', 'memory']) {
    assert.deepEqual(read.search({ query: 'Alpha', kinds: [kind] }).items, [], kind);
    assert.equal(read.getEntry({ entity_type: kind, entity_id: 'tl-alpha' }), null, kind);
  }
  assert.equal(read.getEntry({ entity_type: 'timeline', entity_id: 'tl-alpha' }).data.body, 'Alpha cache lookup uses src/cache/alpha.cjs');
  assert.deepEqual(Object.keys(read.fileHistory({ path: 'src/cache/alpha.cjs' })).sort(), ['entries', 'has_more', 'next_offset']);
  for (const name of ['catalog', 'recall', 'listActiveDigests', 'listRelevantExtractions', 'readAnnotations', 'countPendingRuleCandidates']) {
    assert.equal(read[name], undefined, name);
  }
});

test('code fingerprints skip the .agentrix folder and stop at a time or size budget', t => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-memory-fingerprint-')));
  t.after(() => fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
  git('init', '-q');
  fs.writeFileSync(path.join(cwd, 'a.js'), 'one\n');
  const before = codeFingerprint(cwd);
  fs.mkdirSync(path.join(cwd, '.agentrix'));
  fs.writeFileSync(path.join(cwd, '.agentrix/memory.db'), 'db');
  git('add', '-A');
  assert.equal(codeFingerprint(cwd), before);
  assert.equal(codeFingerprint(cwd, undefined, { maxBytes: 3 }), null);
  assert.equal(codeFingerprint(cwd, undefined, { maxMs: -1 }), null);
  assert.equal(codeFingerprint(cwd, undefined, { maxBytes: 4, maxMs: 60_000 }), before);
});

function fingerprintRepo(t, prefix) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
  execFileSync('git', ['init', '-q'], { cwd, stdio: 'ignore', windowsHide: true });
  return cwd;
}

test('every Git call of a bounded code fingerprint ends within the time its budget has left', t => {
  const childProcess = require('node:child_process'), real = childProcess.execFileSync, timeouts = [];
  t.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    if (file === 'git') timeouts.push(options.timeout);
    return real(file, args, options);
  });
  const modulePath = require.resolve('../electron/features/memory/query.cjs'), loaded = require.cache[modulePath];
  delete require.cache[modulePath];
  t.after(() => { require.cache[modulePath] = loaded; });
  const query = require(modulePath), cwd = fingerprintRepo(t, 'agx-fingerprint-git-');
  fs.writeFileSync(path.join(cwd, 'a.js'), 'one\n');
  assert.match(query.codeFingerprint(cwd, undefined, { maxMs: 60_000 }), /^sha256-v1:/);
  assert.ok(timeouts.length >= 2 && timeouts.every(ms => Number.isInteger(ms) && ms > 0 && ms <= 60_000), String(timeouts));
  timeouts.length = 0;
  query.codeFingerprint(cwd);
  assert.deepEqual(timeouts, [undefined, undefined], 'an unbounded fingerprint leaves Git unbounded');
});

test('a fingerprint reads again only files whose stat changed and always equals a fresh reading', t => {
  const cwd = fingerprintRepo(t, 'agx-fingerprint-cache-'), past = Date.now() / 1000 - 3600, now = Date.now;
  // Read an hour later, so neither the restored mtime nor the ctime the writes just set is within the racy window.
  t.mock.method(Date, 'now', () => now() + 3_600_000);
  const write = (name, text) => { fs.writeFileSync(path.join(cwd, name), text); fs.utimesSync(path.join(cwd, name), past, past); };
  write('a.js', 'one\n'); write('b.js', 'two\n');
  // A copy is read in full: its root is new to the cache and its files were just written.
  const fresh = () => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-fingerprint-copy-'));
    try { fs.cpSync(cwd, copy, { recursive: true }); return codeFingerprint(copy); } finally { fs.rmSync(copy, { recursive: true, force: true }); }
  };
  const first = codeFingerprint(cwd), reads = [], readFile = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => { reads.push(String(file)); return readFile(file, ...rest); });
  assert.equal(codeFingerprint(cwd), first);
  assert.deepEqual(reads.filter(file => file.startsWith(cwd)), [], 'an unchanged tree reads no file');
  write('a.js', 'ONE\n');
  const changed = codeFingerprint(cwd);
  assert.notEqual(changed, first, 'same size and restored mtime still change the state');
  assert.equal(changed, fresh());
  fs.rmSync(path.join(cwd, 'b.js')); write('c.js', 'three\n');
  assert.equal(codeFingerprint(cwd), fresh());
});

test('a fingerprint reads a file again when its ctime is racy or its stat mode changed', t => {
  const cwd = fingerprintRepo(t, 'agx-fingerprint-edges-'), file = path.join(cwd, 'a.js'), past = Date.now() / 1000 - 3600;
  fs.writeFileSync(file, 'one\n'); fs.utimesSync(file, past, past);
  const reads = [], readFile = fs.readFileSync, lstat = fs.lstatSync, now = Date.now;
  t.mock.method(fs, 'readFileSync', (name, ...rest) => { reads.push(String(name)); return readFile(name, ...rest); });
  codeFingerprint(cwd); reads.length = 0;
  codeFingerprint(cwd);
  assert.deepEqual(reads.filter(name => name === file), [file], 'an old mtime with a ctime set just now is not reused');
  t.mock.method(Date, 'now', () => now() + 3_600_000);
  codeFingerprint(cwd); reads.length = 0;
  codeFingerprint(cwd);
  assert.deepEqual(reads.filter(name => name === file), [], 'once both times are old the digest is reused');
  t.mock.method(fs, 'lstatSync', (name, ...rest) => {
    const stat = lstat(name, ...rest);
    return String(name) === file ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mode: stat.mode ^ 0o200n }) : stat;
  });
  codeFingerprint(cwd);
  assert.deepEqual(reads.filter(name => name === file), [file], 'a changed mode alone reads the file again');
});

test('codeFingerprint strips inherited GIT_* repo overrides and hashes the requested repository', t => {
  const repoA = fingerprintRepo(t, 'agx-fp-a-'), repoB = fingerprintRepo(t, 'agx-fp-b-');
  fs.writeFileSync(path.join(repoA, 'a.js'), 'repo-a\n');
  fs.writeFileSync(path.join(repoB, 'b.js'), 'repo-b\n');
  const expectedA = codeFingerprint(repoA), expectedB = codeFingerprint(repoB);
  assert.notEqual(expectedA, expectedB);
  const overrides = {
    GIT_DIR: path.join(repoB, '.git'),
    GIT_WORK_TREE: repoB,
    GIT_COMMON_DIR: path.join(repoB, '.git'),
    GIT_INDEX_FILE: path.join(repoB, '.git', 'index'),
    GIT_NAMESPACE: 'other',
    GIT_OBJECT_DIRECTORY: path.join(repoB, '.git', 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(repoB, '.git', 'objects'),
  };
  const saved = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    assert.equal(codeFingerprint(repoA), expectedA);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
