const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { ensureHandoff, startupNote, withoutEmptyHandoff } = require('../electron/features/agents/handoff.cjs');

const READS = /Before your first reply in this session, read the file .* for any recent development work in this folder\./;
const RULES = /Follow repository rules and Owner rules first\./;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-handoff-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = { id: 'project', kind: 'local', path: path.join(root, 'work') };
  fs.mkdirSync(project.path);
  const handoffFile = id => path.join(root, 'handoff', `${id}.md`);
  // What main's refresh leaves: the placeholder, or the earlier work the next start is to read.
  let earlier = null;
  const refreshHandoff = async (_project, id) => {
    fs.mkdirSync(path.dirname(handoffFile(id)), { recursive: true });
    if (earlier) fs.writeFileSync(handoffFile(id), earlier); else ensureHandoff(handoffFile(id), true);
  };
  const host = createNativeHost({ findProject: () => project, refreshHandoff, handoffFile, withoutEmptyHandoff });
  return { project, handoffFile, host, setEarlier: text => { earlier = text; } };
}

test('a local start and /new in a folder with no earlier work are not told to read the handoff; once it holds earlier work they are', async t => {
  const { project, handoffFile, host, setEarlier } = fixture(t);
  const note = id => startupNote('Fixture.', handoffFile(id), null);
  const contexts = [];
  const runtime = { facts: () => [], create(spec) {
    return { async start() { contexts.push(spec.context); return { providerSessionId: 'session-' + contexts.length }; },
      snapshot: () => ({ state: 'idle' }), async close() {} };
  } };
  const nativeSpec = (id, agent) => ({ agent, owner: 'gui', cwd: project.path, projectId: project.id, terminalId: id, context: note(id) });
  const { refreshHandoff } = host.nativeRouterOptions(null, runtime, runtime);
  // As host.cjs prepareConversation does, a new conversation's note is made again before its refresh.
  const router = createRouter({ codex: runtime, claude: runtime, agy: runtime, settings: { get: () => ({}) }, emit() {},
    resolveSpec: nativeSpec, refreshHandoff, prepareConversation: spec => { spec.context = note(spec.terminalId); } });
  t.after(() => router.close());
  const opened = await router.start('pane', { agent: 'codex' });
  const renewed = await router.newConversation('pane', opened.runtimeSessionId);
  assert.equal(contexts.length, 2);
  for (const context of contexts) {
    assert.doesNotMatch(context, READS); assert.doesNotMatch(context, RULES);
    assert.match(context, /^Fixture\. When you finish a task/, 'the rest of the note stays');
  }
  // The next start in this folder finds the earlier work in the refreshed handoff.
  setEarlier('# Earlier work\n\nThe parser was split in two.\n');
  await router.newConversation('pane', renewed.runtimeSessionId);
  await router.start('other', { agent: 'codex' });
  assert.equal(contexts.length, 4);
  for (const context of contexts.slice(2)) { assert.match(context, READS, 'a handoff with earlier work is read'); assert.match(context, RULES); }
});

test('a takeover and an SSH note keep their handoff reading while a local note beside them drops an empty one', async t => {
  const { project, handoffFile, host } = fixture(t);
  const { refreshHandoff } = host.nativeRouterOptions(null, null, null);
  const local = { kind: 'local', terminalId: 'local', cwd: project.path, context: startupNote('Fixture.', handoffFile('local'), null) };
  const switchFile = handoffFile('switch');
  const takeover = { kind: 'local', terminalId: 'taken', cwd: project.path, handoffFile: switchFile, takeover: { fromAgent: 'claude', fromModel: 'opus' },
    context: startupNote('Fixture.', handoffFile('taken'), null) };
  const ssh = { kind: 'ssh', terminalId: 'remote', cwd: '/srv/app',
    context: startupNote('Fixture.', '{AGENTRIX_HANDOFF}', '/srv/app/skills', null, '{AGENTRIX_DISPATCH}') };
  const before = { takeover: takeover.context, ssh: ssh.context };
  for (const spec of [local, takeover, ssh]) await refreshHandoff(spec);
  assert.doesNotMatch(local.context, READS);
  assert.equal(takeover.context, before.takeover, 'a lead taking over still reads what it was given');
  assert.match(takeover.context, READS);
  assert.equal(ssh.context, before.ssh, 'an SSH note is the server\'s to fill');
});
