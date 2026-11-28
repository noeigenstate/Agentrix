const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createProjectHandoff } = require('../electron/app/project-handoff.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { resolveDbPath, openMemoryDb } = require('../electron/features/memory/db.cjs');
const { startupNote } = require('../electron/features/agents/handoff.cjs');

test('each native provider gets a fresh database handoff before start and /new', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-handoff-'));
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
