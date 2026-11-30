const assert = require('node:assert/strict');
const { test } = require('node:test');
const { cleanConfig, compactConfig, resolveTeam } = require('../electron/features/routing/team-roles.cjs');
const { guideMetadata } = require('../electron/features/routing/guide-format.cjs');
const { readFileSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { renderRoutingGuide } = require('../electron/features/routing/guide-render.cjs');
const { briefOf, argumentsOf, commandOf } = require('../integration/dispatch.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { roleDefinitionText, roleCardKey } = require('../electron/features/agents/role-definition.cjs');
const { readRouting, writeRouting } = require('../electron/features/routing/project-routing.cjs');
const { workerRefusal, workerToolArgs } = require('../electron/features/cli-adapters/workers.cjs');
const { createPolicy, workerTools } = require('../electron/features/claude-sdk/policy.cjs');

const text = readFileSync(require.resolve('../resources/routing/model-routing.md'), 'utf8');
const entry = { ...guideMetadata(text, 'model-routing'), text };
const defaults = Object.fromEntries(entry.seats.map(id => [id, { model: 'gpt-5.4', effort: 'high' }]));
const definition = {
  objective: '  Verify the component  ', upstream: ['owner'], downstream: ['reviewer'],
  doNot: ['Do not edit files'], inputs: [], workflow: ['Read the component'], output: '## Findings\n## Evidence',
  tools: { write: 'none', commands: false }, doneWhen: 'Evidence is recorded', escalateWhen: ['Evidence is missing'],
};
const custom = overrides => ({ roles: { 'x-audit': { name: 'Code Audit', definition, ...overrides } } });
function temporary(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'agentrix-role-definition-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test('a standalone custom role preserves its definition and derives classification from its permissions', () => {
  const { config } = cleanConfig(custom({ fresh: true }), entry);
  const team = resolveTeam(entry, config, defaults);
  const row = team.roles.find(role => role.id === 'x-audit');
  assert.equal(row.definition.objective, 'Verify the component');
  assert.equal(row.kind, 'reviewer');
  assert.equal(team.effective['x-audit'].model, defaults.orchestrator.model);
  assert.deepEqual(compactConfig(entry, config).roles['x-audit'].definition, row.definition);
  assert.ok([...entry.seats, ...entry.library].every(id => team.roles.find(role => role.id === id).definition.workflow.length >= 3));
});

test('field-specific errors identify invalid definition values and references', () => {
  for (const [field, value, path] of [['objective', ' ', 'objective'], ['upstream', ['x-missing'], 'upstream'],
    ['workflow', [], 'workflow'], ['tools', { write: 'all', commands: false }, 'tools.write']]) {
    assert.throws(() => cleanConfig(custom({ definition: { ...definition, [field]: value } }), entry),
      { code: 'role-definition', role: 'x-audit', field: 'definition.' + path });
  }
});

test('legacy roles keep their copy-source model and carry original duty and output into the definition', () => {
  const { config } = cleanConfig(custom({ definition: undefined, from: 'developer', duty: 'Inspect sources', outputs: 'Review notes' }), entry, undefined, { stored: true });
  const team = resolveTeam(entry, config, { ...defaults, developer: { model: 'sonnet', effort: 'high' } });
  const row = team.roles.find(role => role.id === 'x-audit');
  assert.equal(row.definition.objective, 'Inspect sources');
  assert.match(row.definition.output, /Review notes/);
  assert.equal(team.effective['x-audit'].model, 'sonnet');
  assert.equal(compactConfig(entry, config).roles['x-audit'].duty, undefined);
});

test('the guide renders role goals, relationships and permissions without losing the route', () => {
  const { config } = cleanConfig(custom(), entry);
  const team = resolveTeam(entry, config, defaults);
  const guide = renderRoutingGuide(text, { roles: team.roles.filter(role => role.enabled), map: team.effective,
    leadAgent: 'codex', installed: { codex: true }, catalog: [] });
  assert.match(guide, /\| x-audit \| Code Audit.*Verify the component.*owner.*reviewer.*read-only.*commands disabled.*start_role seat x-audit/);
});

test('dispatch pins restrictions from the accepted seat before checking the writable scope', t => {
  const cwd = temporary(t), cardText = roleDefinitionText({ name: 'Code Audit', definition });
  const card = roleCardKey(cardText);
  writeFileSync(path.join(cwd, card + '.md'), cardText);
  const options = argumentsOf(['codex', '--seat', 'x-audit', '--role', 'exec', '--title', 'Audit', '--cwd', cwd,
    '--small', '--allow', 'src/**', '--out', 'out', '--brief', 'task', '--resume', 'old-session'], {},
  { orchestrator: { roleDir: cwd }, 'x-audit': { model: 'gpt-5.4', effort: 'high', tools: definition.tools, card, fresh: true } });
  assert.equal(options.readOnly, true);
  assert.equal(options.commands, false);
  assert.deepEqual(options.allow, []);
  assert.equal(options.resume, undefined);
  assert.ok(commandOf(options).includes('features.shell_tool=false'));
  assert.equal(workerRefusal(options, { operation: 'command', command: 'pwd' }), 'commands_disabled');
  const args = workerToolArgs(true, 'win32', undefined, undefined, false);
  assert.equal(args[args.indexOf('--disallowedTools') + 1].split(',').filter(tool => ['Bash', 'PowerShell'].includes(tool)).length, 2);
  const brief = briefOf(options, Buffer.from('The original brief'), null, { memoryContext: 'background '.repeat(600) }).toString();
  assert.match(brief, /^# Role: Code Audit\n\n## 1. Mission & Position[\s\S]*## 2. Strict Boundaries[\s\S]*## 3. Workflow[\s\S]*## 4. Output Contract/);
  assert.match(brief, /## Findings\n## Evidence[\s\S]*## Tool Permissions[\s\S]*## Completion and Escalation/);
  assert.ok(brief.endsWith('# Task\n\nThe original brief'));
});

test('start_role ignores write globs for a read-only definition and explains the restriction', async t => {
  const cwd = temporary(t), bootstrap = path.join(cwd, 'dispatch.json');
  writeFileSync(bootstrap + '.mode', 'conductor');
  writeFileSync(bootstrap + '.seats', JSON.stringify({ 'x-audit': { ...defaults.orchestrator, tools: definition.tools, fresh: true } }));
  const { tools } = createRoleTools({ cwd, tempRoot: cwd, env: { AGENTRIX_BOOTSTRAP: bootstrap }, ssh: true,
    engine: async (args, { onEvent }) => {
      assert.ok(args.includes('--read-only'));
      assert.ok(args.includes('review'));
      assert.ok(!args.includes('--allow'));
      onEvent({ type: 'dispatch.detached', id: 'run-1' });
    } });
  const result = await tools.start_role({ seat: 'x-audit', title: 'Audit', brief: 'Read the file', allow: ['src/**'] });
  assert.equal(result.readOnly, true);
  assert.match(result.permissionNotice, /role definition.*read-only/);
});

test('the SDK role tool policy removes shell access and rejects a command request even on a writable assignment', t => {
  const cwd = temporary(t);
  const policy = createPolicy({ cwd, allow: ['src/**'], owner: 'dispatch', commands: false });
  assert.ok(!workerTools(false, false).includes('Bash'));
  for (const name of ['Bash', 'PowerShell']) {
    assert.equal(policy(name, { command: 'pwd' }).reasonCode, 'commands_disabled');
  }
});

test('reading a legacy routing file preserves its bytes and a save stores the normalized definition', t => {
  const cwd = temporary(t);
  execFileSync('git', ['init', '-q', cwd]);
  const common = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd, encoding: 'utf8' }).trim();
  assert.equal(path.resolve(common), path.join(cwd, '.git'));
  mkdirSync(path.join(cwd, '.agentrix'));
  const file = path.join(cwd, '.agentrix', 'routing.json');
  const previous = JSON.stringify({ format: 'agentrix-routing', version: 1, roles: {
    'x-audit': { name: 'Code Audit', duty: 'Inspect', outputs: 'Evidence' },
  } });
  writeFileSync(file, previous);
  const before = readRouting(cwd, entry, [], defaults);
  assert.equal(before.error, undefined);
  assert.equal(before.config.roles['x-audit'].definition.objective, 'Inspect');
  assert.equal(readFileSync(file, 'utf8'), previous);
  const config = compactConfig(entry, cleanConfig(custom(), entry).config);
  assert.equal(writeRouting(cwd, config, before.digest, [entry, [], defaults], () => () => {}).ok, true);
  assert.deepEqual(readRouting(cwd, entry, [], defaults).config, config);
});
