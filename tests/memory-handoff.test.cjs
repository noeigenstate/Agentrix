const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createProjectHandoff } = require('../electron/app/project-handoff.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { importLegacyProject } = require('../electron/features/memory/import-legacy.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { resolveDbPath, openMemoryDb } = require('../electron/features/memory/db.cjs');
const { startupNote } = require('../electron/features/agents/handoff.cjs');

test('handoff labels a captured session input without attributing it to the owner or system', t => {
  const db = openMemoryDb(':memory:'), write = createMemoryWriter(db);
  t.after(() => db.close());
  write.appendTimeline({ kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Confirmed owner prompt', occurred_at: 1 });
  write.appendTimeline({ kind: 'session_input', provenance: 'transcript_backfill', body: 'Observed transcript prompt', occurred_at: 2 });
  write.appendTimeline({ kind: 'system_notice', speaker_kind: 'system', provenance: 'transcript_backfill', body: 'Internal system notification', occurred_at: 3 });
  const handoff = createMemoryReader(db).buildHandoffContext({ maxBytes: 512 });
  assert.match(handoff.markdown, /### Owner\nConfirmed owner prompt\n### 输入（发送者未证实）\nObserved transcript prompt/);
  assert.doesNotMatch(handoff.markdown, /Internal system notification/);
  assert.ok(handoff.bytes <= 512);
});

test('each native provider gets a fresh database handoff before start and /new', async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'memory-handoff-'));
  const project = { id: 'project', kind: 'local', path: path.join(root, 'work') };
  fs.mkdirSync(project.path);
  execFileSync('git', ['init', '--quiet', '--template='], { cwd: project.path, windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'unused-global-config') } });
  const sessions = new Map(), memory = createMainMemory({ userData: root });
  t.after(async () => { await memory.flush(); fs.rmSync(root, { recursive: true, force: true }); });
  const { handoffFile, refreshHandoff } = createProjectHandoff({ app: { getPath: () => root }, memory, sessions });
  const location = resolveDbPath(project.path, { create: true }), db = openMemoryDb(location.dbPath);
  const writer = createMemoryWriter(db), text = '数据库交接，验证多字节字符不被切坏🙂'.repeat(200);
  writer.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:fixture' }, { title: 'Earlier rule', body: text, scope: 'project' });
  const now = Date.now();
  for (let i = 0; i < 10; i++) {
    writer.appendTimeline({ id: 'input-' + i, kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: `要求 ${i} ${text}`,
      turn_id: 'turn-' + i, occurred_at: now + i });
    writer.appendTimeline({ id: 'reply-' + i, kind: 'orchestrator_reply', speaker_kind: 'orchestrator', provenance: 'native_event',
      body: `回复 ${i} ${text}`, turn_id: 'turn-' + i, occurred_at: now + i });
  }
  db.close();
  const starts = [];
  const runtime = { facts: () => [], create(spec) {
    return { async start() {
      const content = fs.readFileSync(handoffFile(spec.terminalId));
      assert.ok(content.length <= 16384);
      assert.equal(content.toString().startsWith('\uFEFF'), process.platform === 'win32');
      assert.doesNotMatch(content.toString(), /\uFFFD/);
      assert.match(content.toString(), /Earlier rule/);
      assert.deepEqual([...content.toString().matchAll(/(?:要求|回复) \d+/g)].map(match => match[0]),
        ['要求 7', '回复 7', '要求 8', '回复 8', '要求 9', '回复 9']);
      assert.doesNotMatch(content.toString(), /stale fixture/);
      assert.ok(spec.context.includes(handoffFile(spec.terminalId).replace(/\\/g, '/')));
      starts.push([spec.agent, content.length]);
      return { providerSessionId: 'session-' + spec.agent };
    }, snapshot: () => ({ state: 'idle' }), async close() {} };
  } };
  const note = id => startupNote('Fixture', handoffFile(id), null);
  const deps = { findProject: () => project, refreshHandoff, nativeSpec: (id, agent) => ({ agent, owner: 'gui', cwd: project.path, projectId: project.id, terminalId: id, context: note(id) }) };
  const { refreshHandoff: beforeStart } = createNativeHost(deps).nativeRouterOptions(root, runtime, runtime);
  const router = createRouter({ claude: runtime, codex: runtime, agy: runtime, settings: { get: () => ({ claudePath: 'api-only' }) },
    emit() {}, resolveSpec: deps.nativeSpec, refreshHandoff: beforeStart });
  t.after(() => router.close());
  for (const agent of ['claude', 'codex', 'agy']) {
    fs.mkdirSync(path.dirname(handoffFile(agent)), { recursive: true });
    fs.writeFileSync(handoffFile(agent), 'stale fixture');
    const opened = await router.start(agent, { agent });
    fs.writeFileSync(handoffFile(agent), 'stale fixture');
    await router.newConversation(agent, opened.runtimeSessionId);
  }
  assert.deepEqual(starts.map(([agent]) => agent), ['claude', 'claude', 'codex', 'codex', 'agy', 'agy']);
  const shorter = await memory.openProjectMemory(project, 'handoff', { folderLabel: 'Fixture', maxBytes: 4096 });
  assert.ok(shorter.bytes <= 4096);
  assert.deepEqual([...shorter.markdown.matchAll(/(?:要求|回复) \d+/g)].map(match => match[0]), ['要求 8', '回复 8', '要求 9', '回复 9']);
  t.diagnostic('Actual SQLite handoff including Windows BOM: ' + starts[0][1] + ' bytes');
});

test('handoff imports archive replies written after the first handoff', async t => {
  const base = fs.realpathSync.native(os.tmpdir()), root = fs.mkdtempSync(path.join(base, 'memory-handoff-late-'));
  const project = { id: 'example', kind: 'local', path: path.join(root, 'work') };
  fs.mkdirSync(project.path);
  const memory = createMainMemory({ userData: root });
  t.after(async () => {
    await memory.flush();
    assert.equal(path.dirname(path.resolve(root)), base);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const archiveDir = path.join(root, 'memory');
  fs.mkdirSync(archiveDir);
  const folder = process.platform === 'win32' ? project.path.toLowerCase() : project.path;
  const file = path.join(archiveDir, createHash('sha1').update(folder).digest('hex').slice(0, 20) + '.jsonl');
  await memory.openProjectMemory(project, 'handoff', {});
  fs.writeFileSync(file, JSON.stringify({ key: 'late-round', at: 10, reply: 'A reply written after the first handoff' }) + '\n');
  await memory.openProjectMemory(project, 'handoff', {});
  await memory.openProjectMemory(project, 'handoff', {});
  const db = openMemoryDb(resolveDbPath(project.path).dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM timeline WHERE kind='legacy_round' AND body=?")
      .get('A reply written after the first handoff').n, 1);
  } finally { db.close(); }
});

test('reopening a previously imported archive fills in absolute project paths once', async t => {
  const base = fs.realpathSync.native(os.tmpdir()), profile = fs.mkdtempSync(path.join(base, 'agentrix-memory-upgrade-'));
  const root = path.join(profile, 'work'), cwd = path.join(root, 'src');
  fs.mkdirSync(cwd, { recursive: true });
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(profile)), base);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  execFileSync('git', ['init', '--quiet', '--template='], { cwd: root, windowsHide: true, stdio: 'pipe',
    env: { ...process.env, GIT_CEILING_DIRECTORIES: base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(profile, 'unused-config') } });
  const project = { id: 'example', kind: 'local', path: fs.realpathSync.native(root) };
  const folder = process.platform === 'win32' ? project.path.toLowerCase() : project.path;
  const archive = createHash('sha1').update(folder).digest('hex').slice(0, 20) + '.jsonl';
  const archiveFile = path.join(profile, 'memory', archive);
  fs.mkdirSync(path.dirname(archiveFile));
  const rounds = [
    { key: 'mixed-paths', at: 10, ask: 'Prior changes', files: ['src/existing.cjs', path.join(project.path, 'README.md')] },
    { key: 'absolute-paths', at: 11, reply: 'More changes', files: [path.join(project.path, 'src/new.cjs'), path.join(profile, 'other/private.cjs')] },
  ];
  fs.writeFileSync(archiveFile, rounds.map(row => JSON.stringify(row)).join('\n') + '\n');
  const info = fs.statSync(archiveFile, { bigint: true });
  const previousStamp = JSON.stringify([info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String));
  const { dbPath } = resolveDbPath(project.path, { create: true }), db = openMemoryDb(dbPath);
  try {
    const first = await importLegacyProject(db, { archiveFile });
    assert.deepEqual([first.changes, first.change_files], [1, 1]);
    db.prepare('INSERT INTO meta(key,value,updated_at) VALUES(?,?,?)').run('desktop.legacy:' + archive, previousStamp, 12);
  } finally { db.close(); }
  for (let opening = 0; opening < 2; opening++) {
    const memory = createMainMemory({ userData: profile });
    try {
      const operation = opening === 0 ? 'git' : 'handoff';
      await memory.openProjectMemory(project, operation, {}, fs.realpathSync.native(cwd), project.path);
      const reopened = openMemoryDb(dbPath, { readOnly: true });
      try {
        assert.deepEqual(reopened.prepare('SELECT file_path FROM change_files ORDER BY file_path').all().map(row => row.file_path),
          ['README.md', 'src/existing.cjs', 'src/new.cjs']);
        assert.equal(reopened.prepare('SELECT count(*) AS n FROM changes').get().n, 2);
        assert.equal(reopened.prepare('SELECT count(*) AS n FROM timeline').get().n, 2);
        assert.equal(createMemoryReader(reopened).search({ query: 'new.cjs', kinds: ['change'] }).items.length, 1);
      } finally { reopened.close(); }
    } finally { await memory.flush(); }
  }
});

test('the exact same byte cap applies before a handoff file is written on another machine', async t => {
  const project = { id: 'ssh', kind: 'ssh', ssh: { host: '<host>' }, path: '/fixture' };
  let saved;
  const host = createProjectHandoff({ app: { getPath: () => '<profile>' }, sessions: new Map(), memory: {
    async openProjectMemory(received, operation, data, cwd, label) {
      assert.equal(received, project);
      assert.equal(operation, 'handoff');
      assert.equal(cwd, '/fixture');
      assert.equal(label, 'ssh://<host>/fixture');
      assert.ok(data.maxBytes <= 16384);
      return { empty: false, markdown: '🙂'.repeat(8000) };
    },
  } });
  await host.refreshHandoff(project, 'terminal', project.path, { async request(name, data) { assert.equal(name, 'write-handoff'); saved = data.text; } });
  assert.doesNotMatch(saved, /\uFFFD/);
  const bytes = Buffer.byteLength(saved);
  assert.ok(bytes > 16370 && bytes <= 16384);
  t.diagnostic(`Oversized UTF-8 input clamped to ${bytes} bytes before SSH delivery`);
});
