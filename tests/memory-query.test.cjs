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

test('search exposes optional digests and read-only annotations, supports kind digest, and getEntry reads digest with sources', t => {
  const { rebuildConsolidation, wipeConsolidation } = require('../electron/features/memory/consolidate.cjs');
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const read = createMemoryReader(db), write = createMemoryWriter(db), now = Date.now();

  const t1 = write.planTask({ task_id: 't-alpha-1', title: 'Alpha cache invalidation', description: 'Fix src/cache/alpha.cjs', allow: ['src/cache/alpha.cjs'], at: now - 5000 }).task_id;
  const t2 = write.planTask({ task_id: 't-alpha-2', parent_task_id: t1, title: 'Alpha cache benchmark', description: 'Bench src/cache/alpha.cjs', allow: ['src/cache/alpha.cjs'], at: now - 4000 }).task_id;
  write.appendTimeline({ id: 'tl-alpha', task_id: t2, kind: 'role_finding', speaker_kind: 'role', speaker_seat: 'backend', body: 'Alpha cache lookup uses src/cache/alpha.cjs', provenance: 'finish_role', occurred_at: now - 3000 });
  write.recordChecks([
    { id: 'chk-alpha-fail', task_id: t2, command: 'node --test tests/alpha.test.cjs', status: 'fail', summary: 'Alpha cache miss', recorded_at: now - 2500 },
    { id: 'chk-alpha-pass', task_id: t2, command: 'node --test tests/alpha.test.cjs', status: 'pass', summary: 'Alpha cache ok', recorded_at: now - 2000 },
    { id: 'chk-beta-1', task_id: t2, command: 'node --test tests/alpha-dup.test.cjs', status: 'fail', summary: 'Alpha dup error 1', recorded_at: now - 1500 },
    { id: 'chk-beta-2', task_id: t2, command: 'node --test tests/alpha-dup.test.cjs', status: 'fail', summary: 'Alpha dup error 2', recorded_at: now - 1000 },
  ]);

  // Before consolidation tables exist: backward-compatible shape, no digests key, getEntry(digest) returns null.
  const before = read.search({ query: 'Alpha' });
  assert.equal(Object.hasOwn(before, 'digests'), false);
  assert.equal(before.items.every(item => !('stale' in item) && !('superseded_by' in item) && !('cluster_id' in item)), true);
  assert.equal(read.getEntry({ entity_type: 'digest', entity_id: 'missing' }), null);

  // Consolidate with repoFiles omitting src/cache/alpha.cjs so stale_path is annotated too.
  assert.equal(rebuildConsolidation(db, { now, repoHead: 'a'.repeat(40), repoFiles: ['src/other.cjs'] }).ok, true);

  const after = read.search({ query: 'Alpha' });
  assert.ok(Array.isArray(after.digests) && after.digests.length >= 1 && after.digests.length <= 3);
  for (const d of after.digests) {
    assert.ok(typeof d.id === 'string' && typeof d.kind === 'string' && typeof d.title === 'string' && typeof d.snippet === 'string');
    assert.ok(Number.isSafeInteger(d.source_count) && d.source_count >= 1);
  }
  const staleItem = after.items.find(item => item.entity_type === 'timeline' && item.entity_id === 'tl-alpha');
  assert.equal(staleItem?.stale, true);
  const supItem = after.items.find(item => item.entity_type === 'check' && item.entity_id === 'chk-alpha-fail');
  assert.equal(supItem?.superseded_by, 'chk-alpha-pass');
  const clusteredItem = after.items.find(item => item.entity_type === 'check' && item.entity_id === 'chk-beta-1');
  assert.match(clusteredItem?.cluster_id ?? '', /^digest:issue_cluster:check:/);
  // Clean passing check gets no stray markers.
  const cleanItem = after.items.find(item => item.entity_type === 'check' && item.entity_id === 'chk-alpha-pass');
  assert.equal('stale' in cleanItem || 'superseded_by' in cleanItem || 'cluster_id' in cleanItem, false);

  // Filtering by kinds: ['digest'] returns digests only and items: [].
  const digestOnly = read.search({ query: 'Alpha', kinds: ['digest'] });
  assert.deepEqual(digestOnly.items, []);
  assert.ok(digestOnly.digests.length >= 1 && digestOnly.digests.length <= 3);

  // getEntry with entity_type='digest' returns full digest + sources pointing back to raw records.
  const detail = read.getEntry({ entity_type: 'digest', entity_id: digestOnly.digests[0].id });
  assert.equal(detail.entity_type, 'digest');
  assert.equal(detail.entity_id, digestOnly.digests[0].id);
  assert.ok(Array.isArray(detail.data.sources) && detail.data.sources.length === digestOnly.digests[0].source_count);
  assert.ok(detail.data.sources.every(src => src.source_type && src.source_id && src.role));

  // Wiping consolidation restores original search shape and items.
  assert.equal(wipeConsolidation(db).ok, true);
  const wiped = read.search({ query: 'Alpha' });
  assert.equal(Object.hasOwn(wiped, 'digests'), false);
  assert.deepEqual(wiped.items, before.items);

  // Even when consolidation tables are completely absent (older v5 DB), search/getEntry/handoff work identically without throwing.
  db.exec(`DROP TABLE IF EXISTS memory_digest_sources; DROP TABLE IF EXISTS memory_digests;
    DROP TABLE IF EXISTS digest_search_index; DROP TABLE IF EXISTS memory_annotations; DROP TABLE IF EXISTS consolidation_state;`);
  const absent = read.search({ query: 'Alpha' });
  assert.equal(Object.hasOwn(absent, 'digests'), false);
  assert.deepEqual(absent.items, before.items);
  assert.equal(read.getEntry({ entity_type: 'digest', entity_id: 'missing' }), null);
  assert.deepEqual(read.search({ query: 'Alpha', kinds: ['digest'] }).digests, []);
});

function insertExtraction(db, overrides = {}) {
  const now = overrides.now ?? Date.now();
  const row = {
    id: overrides.id ?? 'ext:' + Math.random().toString(16).slice(2, 12),
    category: overrides.category ?? 'owner_requirement',
    authority: overrides.authority ?? 'owner_said',
    status: overrides.status ?? 'active',
    scope_type: overrides.scope_type ?? 'project',
    scope_seat: overrides.scope_seat ?? null,
    scope_paths_json: JSON.stringify(overrides.paths ?? []),
    topic_key: overrides.topic_key ?? 'general',
    title: overrides.title ?? 'Sample extraction',
    summary: overrides.summary ?? 'Sample summary',
    verbatim_quote: overrides.verbatim_quote ?? 'Sample verbatim quote',
    source_type: overrides.source_type ?? 'timeline',
    source_id: overrides.source_id ?? 'tl-1',
    source_at: overrides.source_at ?? now,
    source_seat: overrides.source_seat ?? null,
    meta_json: JSON.stringify(overrides.meta ?? {}),
    ttl_policy: overrides.ttl_policy ?? 'permanent',
    expires_at: overrides.expires_at ?? null,
    created_at: overrides.created_at ?? now,
    updated_at: overrides.updated_at ?? now,
  };
  db.prepare(`INSERT INTO memory_extractions(
      id,category,authority,status,scope_type,scope_seat,scope_paths_json,topic_key,title,summary,
      verbatim_quote,source_type,source_id,source_at,source_seat,meta_json,ttl_policy,expires_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    row.id, row.category, row.authority, row.status, row.scope_type, row.scope_seat, row.scope_paths_json,
    row.topic_key, row.title, row.summary, row.verbatim_quote, row.source_type, row.source_id, row.source_at,
    row.source_seat, row.meta_json, row.ttl_policy, row.expires_at, row.created_at, row.updated_at,
  );
  const sources = overrides.sources ?? [{ source_type: row.source_type, source_id: row.source_id, role: 'primary', source_at: row.source_at }];
  const addSrc = db.prepare('INSERT INTO memory_extraction_sources(extraction_id,source_type,source_id,role,source_at) VALUES(?,?,?,?,?)');
  for (const src of sources) addSrc.run(row.id, src.source_type, src.source_id, src.role, src.source_at ?? row.source_at);
  return row.id;
}

test('listRelevantExtractions filters by scope and status, scores accurately, and returns exact contract fields', t => {
  const { retractExtraction } = require('../electron/features/memory/extract.cjs');
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const read = createMemoryReader(db), now = Date.now(), DAY = 24 * 60 * 60 * 1000;

  assert.deepEqual(read.listRelevantExtractions({ seat: 'backend', files: ['src/auth/login.cjs'] }), []);

  insertExtraction(db, {
    id: 'ext:seat-frontend', category: 'owner_correction', authority: 'owner_said', scope_type: 'seat', scope_seat: 'frontend',
    summary: 'Frontend only rule', verbatim_quote: 'Only for frontend seat', source_id: 'tl-fe', source_at: now, now,
  });
  insertExtraction(db, {
    id: 'ext:seat-backend', category: 'owner_requirement', authority: 'owner_said', scope_type: 'seat', scope_seat: 'backend',
    summary: 'Backend retry rule', verbatim_quote: 'Backend must cap retry attempts', source_id: 'tl-be', source_at: now - 1000, now,
  });
  insertExtraction(db, {
    id: 'ext:mod-exact', category: 'owner_correction', authority: 'owner_said', scope_type: 'module', paths: ['src/auth/login.cjs'],
    summary: 'Exact file retry correction', verbatim_quote: 'Do not swallow timeout in login retry', source_id: 'tl-exact', source_at: now - 500, now,
  });
  insertExtraction(db, {
    id: 'ext:mod-dir', category: 'owner_decision', authority: 'owner_said', scope_type: 'module', paths: ['src/auth'],
    summary: 'Auth directory decision', verbatim_quote: 'Keep auth session stateless', source_id: 'tl-dir', source_at: now - 2000, now,
  });
  insertExtraction(db, {
    id: 'ext:mod-other', category: 'owner_correction', authority: 'owner_said', scope_type: 'module', paths: ['src/billing'],
    summary: 'Unrelated billing module', verbatim_quote: 'Never round billing cents', source_id: 'tl-bill', source_at: now, now,
  });
  insertExtraction(db, {
    id: 'ext:project-fact', category: 'project_fact', authority: 'model_inferred', scope_type: 'project',
    summary: 'Retry queue uses WAL', verbatim_quote: 'Queue writes go through WAL mode', source_id: 'run-1', source_type: 'run', source_at: now - 30 * DAY, now,
  });
  insertExtraction(db, {
    id: 'ext:workflow', category: 'owner_requirement', authority: 'owner_said', scope_type: 'workflow',
    summary: 'Verify metrics before handback', verbatim_quote: 'Always verify numbers before handback', source_id: 'tl-wf', source_at: now - 5 * DAY, now,
  });
  // Inactive / expired entries must never appear.
  const retractedId = insertExtraction(db, {
    id: 'ext:retracted', category: 'owner_correction', authority: 'owner_said', scope_type: 'project',
    summary: 'Retracted note', verbatim_quote: 'This was retracted', source_id: 'tl-ret', source_at: now, now,
  });
  assert.equal(retractExtraction(db, { extractionId: retractedId, reason: 'No longer applies', now }).ok, true);
  insertExtraction(db, {
    id: 'ext:superseded', status: 'superseded', category: 'owner_decision', authority: 'owner_said', scope_type: 'project',
    summary: 'Superseded decision', verbatim_quote: 'Old decision', source_id: 'tl-sup', source_at: now, now,
  });
  insertExtraction(db, {
    id: 'ext:expired', status: 'active', category: 'open_commitment', authority: 'owner_said', scope_type: 'project',
    summary: 'Expired commitment', verbatim_quote: 'Do it yesterday', source_id: 'tl-exp', source_at: now - 2 * DAY, expires_at: now - 1000, now,
  });

  const results = read.listRelevantExtractions({
    seat: 'backend', files: ['src/auth/login.cjs'], brief: 'Fix login retry timeout', limit: 10, now,
  });
  const ids = results.map(item => item.id);
  assert.equal(ids.includes('ext:seat-frontend'), false, 'other seat extraction must not leak');
  assert.equal(ids.includes('ext:mod-other'), false, 'unrelated module must be excluded');
  assert.equal(ids.includes('ext:retracted'), false, 'retracted extraction must be excluded');
  assert.equal(ids.includes('ext:superseded'), false, 'superseded extraction must be excluded');
  assert.equal(ids.includes('ext:expired'), false, 'expired extraction must be excluded');
  assert.deepEqual(ids, ['ext:mod-exact', 'ext:seat-backend', 'ext:mod-dir', 'ext:workflow', 'ext:project-fact']);

  const expectedKeys = [
    'id', 'category', 'authority', 'scope_type', 'scope_seat', 'paths',
    'summary', 'verbatim_quote', 'source_type', 'source_id', 'source_at', 'score',
  ];
  for (const item of results) assert.deepEqual(Object.keys(item), expectedKeys);
  assert.ok(results[0].score > results[1].score && results[1].score > results[2].score);
  assert.ok(results[2].score > results[3].score && results[3].score > results[4].score);

  // Brief-mentioned path activates module scope even when files is empty; omitted seat excludes seat-scoped items.
  const fromBrief = read.listRelevantExtractions({ brief: 'Review src/auth/login.cjs timeout', now });
  assert.equal(fromBrief.some(item => item.id === 'ext:mod-exact'), true);
  assert.equal(fromBrief.some(item => item.id === 'ext:seat-backend'), false);
  assert.equal(fromBrief.some(item => item.id === 'ext:seat-frontend'), false);

  // Authority filter and limit.
  const ownerOnly = read.listRelevantExtractions({ seat: 'backend', files: ['src/auth/login.cjs'], authority: 'owner_said', limit: 2, now });
  assert.equal(ownerOnly.length, 2);
  assert.equal(ownerOnly.every(item => item.authority === 'owner_said'), true);
  assert.deepEqual(read.listRelevantExtractions({ limit: 0, now }), []);

  // Dropped extraction tables return [] cleanly.
  db.exec('DROP TABLE IF EXISTS memory_extraction_sources; DROP TABLE IF EXISTS memory_extractions; DROP TABLE IF EXISTS extraction_search_index;');
  assert.deepEqual(read.listRelevantExtractions({ seat: 'backend', files: ['src/auth/login.cjs'] }), []);
});

test('search, getEntry and fileHistory integrate active extractions and stay identical when empty or absent', t => {
  const { retractExtraction, wipeExtractions } = require('../electron/features/memory/extract.cjs');
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const read = createMemoryReader(db), write = createMemoryWriter(db), now = Date.now();

  const { task_id } = write.planTask({ title: 'Cache retry work', description: 'Touch src/cache/retry.cjs', allow: ['src/cache/retry.cjs'], at: now - 5000 });
  write.recordChange({ id: 'chg-cache', task_id, commit_subject: 'Tune cache retry', recorded_at: now - 4000, files: ['src/cache/retry.cjs'] });

  const searchBefore = read.search({ query: 'cache' });
  const historyBefore = read.fileHistory({ path: 'src/cache/retry.cjs' });
  assert.equal(Object.hasOwn(searchBefore, 'extractions'), false);
  assert.equal(Object.hasOwn(historyBefore, 'extractions'), false);
  assert.equal(read.getEntry({ entity_type: 'extraction', entity_id: 'ext:missing' }), null);

  for (let i = 1; i <= 4; i++) {
    insertExtraction(db, {
      id: `ext:cache-${i}`, category: i === 1 ? 'owner_correction' : 'owner_requirement',
      authority: i <= 3 ? 'owner_said' : 'model_inferred',
      scope_type: 'module', paths: i <= 2 ? ['src/cache/retry.cjs'] : ['src/cache'],
      title: `Cache policy ${i}`, summary: `Cache retry policy number ${i}`,
      verbatim_quote: `Keep cache retry bounded rule ${i}`,
      source_type: 'timeline', source_id: `tl-cache-${i}`, source_at: now - i * 1000, now,
      sources: [
        { source_type: 'timeline', source_id: `tl-cache-${i}`, role: 'primary', source_at: now - i * 1000 },
        { source_type: 'timeline', source_id: `reply-cache-${i}`, role: 'context', source_at: now - i * 1000 - 100 },
      ],
    });
  }
  insertExtraction(db, {
    id: 'ext:cache-fe', scope_type: 'seat', scope_seat: 'frontend', paths: [],
    title: 'Cache UI hint', summary: 'Cache spinner stays hidden', verbatim_quote: 'Hide cache spinner on frontend',
    source_id: 'tl-fe-cache', source_at: now, now,
  });
  const retId = insertExtraction(db, {
    id: 'ext:cache-retracted', scope_type: 'module', paths: ['src/cache/retry.cjs'],
    title: 'Cache retracted', summary: 'Cache retracted rule', verbatim_quote: 'Retracted cache quote',
    source_id: 'tl-cache-ret', source_at: now, now,
  });
  assert.equal(retractExtraction(db, { extractionId: retId, now }).ok, true);
  insertExtraction(db, {
    id: 'ext:cache-expired', scope_type: 'module', paths: ['src/cache/retry.cjs'],
    title: 'Cache expired', summary: 'Cache expired rule', verbatim_quote: 'Expired cache quote',
    source_id: 'tl-cache-exp', source_at: now - 5000, expires_at: now - 1000, now,
  });

  const searchAfter = read.search({ query: 'cache' });
  assert.ok(Array.isArray(searchAfter.extractions) && searchAfter.extractions.length === 3);
  assert.ok(Buffer.byteLength(JSON.stringify(searchAfter)) <= 12 * 1024);
  for (const item of searchAfter.extractions) {
    assert.ok(item.id && item.verbatim_quote && item.source_type && item.source_id);
    assert.notEqual(item.id, 'ext:cache-retracted');
    assert.notEqual(item.id, 'ext:cache-expired');
  }

  // kinds: ['extraction'] returns only extractions; seat filter blocks other seat's extraction.
  const onlyExt = read.search({ query: 'cache', kinds: ['extraction'] });
  assert.deepEqual(onlyExt.items, []);
  assert.equal(onlyExt.extractions.length, 3);
  const seatFiltered = read.search({ query: 'cache', kinds: ['extraction'], seat: 'backend' });
  assert.equal(seatFiltered.extractions.some(item => item.id === 'ext:cache-fe'), false);
  // Short query uses LIKE fallback and still finds active extractions.
  const shortSearch = read.search({ query: '规则', kinds: ['extraction'] });
  assert.deepEqual(shortSearch.extractions, []);
  insertExtraction(db, {
    id: 'ext:zh-short', scope_type: 'project', title: '缓存策略', summary: '缓存必须限流',
    verbatim_quote: '所有缓存必须限流', source_id: 'tl-zh', source_at: now, now,
  });
  assert.equal(read.search({ query: '缓存', kinds: ['extraction'] }).extractions[0]?.id, 'ext:zh-short');

  // getEntry returns full extraction row + all sources.
  const entry = read.getEntry({ entity_type: 'extraction', entity_id: 'ext:cache-1' });
  assert.equal(entry.entity_type, 'extraction');
  assert.equal(entry.entity_id, 'ext:cache-1');
  assert.equal(entry.data.verbatim_quote, 'Keep cache retry bounded rule 1');
  assert.deepEqual(entry.data.paths, ['src/cache/retry.cjs']);
  assert.equal(entry.data.sources.length, 2);
  assert.deepEqual(entry.data.sources.map(src => src.role), ['primary', 'context']);

  // fileHistory attaches at most 3 active path-matched extractions on page 0 and excludes inactive/unrelated ones.
  const historyAfter = read.fileHistory({ path: 'src/cache/retry.cjs' });
  assert.equal(historyAfter.entries.length, 1);
  assert.ok(Array.isArray(historyAfter.extractions) && historyAfter.extractions.length === 3);
  assert.equal(historyAfter.extractions[0].id, 'ext:cache-1');
  assert.equal(historyAfter.extractions.some(item => item.id === 'ext:cache-retracted' || item.id === 'ext:cache-expired' || item.id === 'ext:zh-short'), false);
  assert.equal(Object.hasOwn(read.fileHistory({ path: 'src/cache/retry.cjs', offset: 1 }), 'extractions'), false);

  // Wiping or dropping extraction tables restores original search and fileHistory output.
  assert.equal(wipeExtractions(db).ok, true);
  assert.equal(Object.hasOwn(read.search({ query: 'cache' }), 'extractions'), false);
  assert.deepEqual(read.fileHistory({ path: 'src/cache/retry.cjs' }), historyBefore);
  db.exec('DROP TABLE IF EXISTS memory_extraction_sources; DROP TABLE IF EXISTS memory_extractions; DROP TABLE IF EXISTS extraction_search_index;');
  assert.equal(Object.hasOwn(read.search({ query: 'cache' }), 'extractions'), false);
  assert.deepEqual(read.search({ query: 'cache', kinds: ['extraction'] }).extractions, []);
  assert.deepEqual(read.fileHistory({ path: 'src/cache/retry.cjs' }), historyBefore);
  assert.equal(read.getEntry({ entity_type: 'extraction', entity_id: 'ext:cache-1' }), null);
});
