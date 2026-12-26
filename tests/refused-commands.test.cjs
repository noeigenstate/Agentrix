const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { refusedCommand, commandRefusal } = require('../electron/features/agents/refused-commands.cjs');
const { routingText } = require('../electron/features/agents/agent-command.cjs');
const { claudeCommands } = require('../electron/features/claude-sdk/commands.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { harness, opening, textBlock, finish } = require('./fixtures/claude-real.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

// Observed on Claude Code 2.1.358 with a throwaway profile: the first three write the global settings.json, the others only answer in English.
const WRITES = ['config', 'settings', 'autocompact'];
const UNAVAILABLE = ['rewind', 'resume', 'memory', 'permissions', 'login', 'help', 'hooks', 'export', 'plugin', 'skills', 'tasks', 'btw', 'agents', 'mcp', 'output-style'];
const WORKING = ['goal', 'reload-skills', 'doctor', 'review', 'insights', 'compact', 'context', 'cost', 'usage', 'status', 'init', 'clear', 'new', 'security-review'];
const names = rows => rows.map(row => row.name).sort();

test('a Claude command that writes global settings or cannot work is refused with one Chinese sentence; one that works is not', () => {
  for (const name of [...WRITES, ...UNAVAILABLE]) {
    const refused = refusedCommand('claude', `/${name} theme=dark`);
    assert.equal(refused?.code, 'command-refused', name);
    assert.match(refused.message, /^[^。]*[一-鿿][^。]*。$/, name);
    assert.equal(refused.message, commandRefusal('claude', name));
  }
  for (const name of WORKING) assert.equal(refusedCommand('claude', `/${name} x`), null, name);
  assert.equal(refusedCommand('claude', '/config\nverbose=true')?.code, 'command-refused', 'any white space ends the name');
  for (const text of ['config', 'use /config', '/config/file', '/configure', '/etc/hosts', '/constructor', '', undefined]) assert.equal(refusedCommand('claude', text), null, String(text));
  for (const agent of ['another', 'constructor', undefined]) assert.equal(refusedCommand(agent, '/config a=b'), null, 'a CLI without a table refuses nothing');
});

test('a model named through /config belongs to model routing, as /model does', () => {
  for (const text of ['/model opus', '/config model=opus', '/settings model=opus', '/config\tverbose=true Model=opus']) {
    assert.equal(routingText(text), true, text);
    assert.equal(refusedCommand('claude', text).code, 'routing-owned', text);
  }
  for (const text of ['/config theme=dark', '/config', '/goal model=opus', '/config mymodel=x']) assert.equal(routingText(text), false, text);
});

test('a repository command runs under any name; a personal one is refused unless the CLI itself lists it', () => {
  assert.equal(refusedCommand('claude', '/tasks all', [{ name: '/tasks', source: 'project' }]), null, 'the CLI runs the repository file, not its own command');
  assert.equal(refusedCommand('claude', '/tasks all', [{ name: '/tasks', source: 'builtin' }])?.code, 'command-refused');
  for (const name of WRITES) for (const source of ['project', 'skill']) {
    assert.equal(refusedCommand('claude', `/${name} x`, [{ name: '/' + name, source }])?.code, 'command-refused', 'global settings are never written');
  }
  const mine = { name: '/mine', source: 'user' };
  assert.match(refusedCommand('claude', '/mine now', [mine]).message, /个人命令.*\.claude\/commands/);
  assert.equal(refusedCommand('claude', '/mine now', [mine, { name: '/mine', source: 'skill' }]), null);
  assert.equal(refusedCommand('claude', '/mine now', []), null);
});

test('the early list offers no personal and no refused command', () => {
  const row = (name, source, view = 'reading') => ({ name: '/' + name, description: name, source, view });
  const files = [row('btw', 'builtin'), row('init', 'builtin'), row('config', 'builtin', 'terminal'), row('compact', 'builtin', 'terminal'),
    row('mine', 'user'), row('deploy', 'project'), row('share', 'project'), row('diff', 'skill'), row('plan', 'user')];
  assert.deepEqual(names(claudeCommands(null, files, null)), ['/compact', '/deploy', '/diff', '/init', '/share']);
});

test('the list the CLI reports, on a server too, loses its refused commands and keeps a repository command of the same name', () => {
  const reported = [...['config', 'autocompact', 'output-style', 'mcp', 'compact', 'goal'].map(name => ({ name, builtin: true })), { name: 'deploy' }];
  assert.deepEqual(names(claudeCommands(reported, [], [])), ['/compact', '/deploy', '/goal']);
  const own = claudeCommands([{ name: 'compact', builtin: true }, { name: 'tasks', description: 'Ours' }, { name: 'config', description: 'Ours' }], [], []);
  assert.deepEqual(own.map(row => [row.name, row.source]), [['/compact', 'builtin'], ['/tasks', 'project']]);
  assert.equal(refusedCommand('claude', '/tasks x', own), null);
  assert.deepEqual(names(claudeCommands([{ name: 'config' }, { name: 'goal' }], [], [])), ['/goal'], 'bare names say nothing about whose command it is');
  const both = claudeCommands([{ name: 'mine', description: 'Repository skill' }], [{ name: '/mine', source: 'user', view: 'reading' }], []);
  assert.deepEqual(both.map(row => row.source), ['skill'], 'what the CLI lists is not the personal file it never loads');
});

const skill = name => `---\nname: ${name}\ndescription: ${name}\n---\nREPO-${name}`;
function write(folder, files) {
  for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true }); fs.writeFileSync(path.join(folder, file), text); }
}
const claude = (spec, dependencies, events = []) => createClaudeSession({ agent: 'claude', owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: randomUUID(), env: {},
  model: 'claude-sonnet-4-5', permissions: 'ask', ...spec }, event => events.push(event), { credentials: { read: () => 'sk-ant-offline-refused-not-real' },
  usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }), summary: () => ({}) }, ...dependencies });

test('a skill or command of the repository is sent as the first message although nobody listed it; a personal or built-in one is refused', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'refused-commands-')), cwd = path.join(root, 'project'), home = path.join(root, 'home');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  write(cwd, { '.claude/skills/diff/SKILL.md': skill('diff'), '.claude/skills/plan/SKILL.md': skill('other'), '.claude/commands/branch.md': 'REPO',
    '.claude/skills/one/SKILL.md': skill('tasks'), '.claude/skills/two/SKILL.md': skill('config'), '.claude/skills/config/SKILL.md': skill('config'),
    '.claude/skills/help/SKILL.md': skill('help').replace('\n---\nREPO', '\npaths:\n  - src/**\n---\nREPO') });
  write(home, { 'skills/export/SKILL.md': skill('export') });
  for (const text of ['/diff now', '/one', '/branch']) {
    const fake = fakeSdk({ auto: false }), session = claude({ cwd, env: { CLAUDE_CONFIG_DIR: home } }, { loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath });
    t.after(() => session.close());
    await session.start();
    for (const refused of ['/export', '/vim', '/tasks', '/help', '/config theme=light']) await assert.rejects(session.send({ clientMessageId: refused, text: refused }), { code: 'command-refused' }, refused);
    await session.commands([{ name: '/mine', description: '', source: 'user', view: 'reading' }]);
    for (const refused of ['/export', '/mine']) await assert.rejects(session.send({ clientMessageId: refused, text: refused }), { code: 'command-refused' }, refused);
    assert.equal((await session.send({ clientMessageId: 'first', text })).status, 'queued', text);
  }
});

const realCli = process.env.AGENTRIX_REAL_CLAUDE;
test('real Claude Code runs a repository skill of a refused name first in a new and in a reopened conversation', { skip: !realCli && 'set AGENTRIX_REAL_CLAUDE', timeout: 60000 }, async t => {
  const seen = [], h = await harness(t, data => { seen.push(JSON.stringify(data.messages.at(-1))); return [opening(data), ...textBlock(0, 'OK'), ...finish('end_turn')]; });
  write(h.cwd, { '.claude/skills/diff/SKILL.md': skill('diff'), '.claude/skills/plan/SKILL.md': skill('plan') });
  const first = async (text, providerSessionId) => {
    const events = [], session = claude({ cwd: h.cwd, env: h.env, providerSessionId }, { loadSdk: async () => h.sdk, resolveExecutable: async () => realCli, credentials: { read: () => h.env.ANTHROPIC_API_KEY } }, events);
    try {
      const { providerSessionId: id } = await (providerSessionId ? session.resume() : session.start()) ?? {};
      await assert.rejects(session.send({ clientMessageId: randomUUID(), text: '/export' }), { code: 'command-refused' });
      await session.send({ clientMessageId: randomUUID(), text });
      await waitFor(() => events.some(event => event.type === 'turn.completed' && !event.replay), 'the turn ends');
      return id ?? events.findLast(event => event.providerSessionId).providerSessionId;
    } finally { await session.close(); } // before the harness removes the folder the CLI runs in
  };
  const id = await first('/diff');
  assert.match(seen.at(-1), /REPO-diff/);
  await first('/plan', id);
  assert.match(seen.at(-1), /REPO-plan/);
});
