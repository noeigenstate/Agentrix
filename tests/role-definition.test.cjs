const assert = require('node:assert/strict');
const { test } = require('node:test');
const { cleanConfig, compactConfig, resolveTeam } = require('../electron/features/routing/team-roles.cjs');
const { guideMetadata } = require('../electron/features/routing/guide-format.cjs');
const { readFileSync, mkdtempSync, writeFileSync, mkdirSync, promises: { rm } } = require('node:fs');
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
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');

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
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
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
  for (const version of [text, guide]) assert.match(version, /^\| orchestrator \| .+ \| full access, commands allowed \|/m);
  assert.doesNotMatch(text.split('\n')[2], /researcher|DevOps|security/i);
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
  assert.deepEqual(commandOf(options), ['-c', 'features.multi_agent=false', 'app-server', '--listen', 'stdio://']);
  assert.equal(workerRefusal(options, { operation: 'command', command: 'pwd' }), 'commands_disabled');
  const args = workerToolArgs(true, 'win32', undefined, undefined, false);
  assert.equal(args[args.indexOf('--disallowedTools') + 1].split(',').filter(tool => ['Bash', 'PowerShell'].includes(tool)).length, 2);
  const brief = briefOf(options, Buffer.from('The original brief'), null, { memoryContext: 'background '.repeat(600) }).toString();
  assert.match(brief, /^# Role: Code Audit\n\n## 1. Mission & Position[\s\S]*## 2. Strict Boundaries[\s\S]*## 3. Workflow[\s\S]*## 4. Output Contract/);
  assert.match(brief, /## Findings\n## Evidence[\s\S]*## Tool Permissions[\s\S]*## Completion and Escalation/);
  assert.match(brief, /keeps its command tool for file reads.*applies a read-only sandbox/);
  assert.ok(brief.endsWith('# Task\n\nThe original brief'));
});

test('start_role makes a Codex role with commands disabled read-only and explains the restriction', async t => {
  const cwd = temporary(t), bootstrap = path.join(cwd, 'dispatch.json');
  writeFileSync(bootstrap + '.mode', 'conductor');
  writeFileSync(bootstrap + '.seats', JSON.stringify({ 'x-audit': { ...defaults.orchestrator, tools: { write: 'scoped', commands: false }, fresh: true } }));
  const { tools } = createRoleTools({ cwd, tempRoot: cwd, env: { AGENTRIX_BOOTSTRAP: bootstrap }, ssh: true,
    engine: async (args, { onEvent }) => {
      assert.ok(args.includes('--read-only'));
      assert.ok(args.includes('review'));
      assert.ok(!args.includes('--allow'));
      onEvent({ type: 'dispatch.detached', id: 'run-1' });
    } });
  const result = await tools.start_role({ seat: 'x-audit', title: 'Audit', brief: 'Read the file', allow: ['src/**'] });
  assert.equal(result.readOnly, true);
  assert.match(result.permissionNotice, /keeps its command tool for file reads.*applies a read-only sandbox/);
});

test('read-only task cards give diff commands or a bounded list and excerpt', t => {
  const cwd = temporary(t);
  initMemoryTestGit(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  writeFileSync(path.join(cwd, 'changed.txt'), 'original\n');
  git('add', 'changed.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture');
  writeFileSync(path.join(cwd, 'changed.txt'), 'replacement\n' + 'trailing text\n'.repeat(400));
  writeFileSync(path.join(cwd, 'new.txt'), '');
  const card = { cwd, agent: 'codex', readOnly: true, allow: [], roleCard: '# Role' };
  const task = Buffer.from('Read the change');
  assert.match(briefOf(card, task).toString(), /diff --no-ext-diff --no-textconv HEAD/);
  const text = briefOf({ ...card, commands: false }, task).toString();
  assert.match(text, / M changed\.txt\r?\n\?\? new\.txt/);
  assert.match(text, /-original\r?\n\+replacement/);
  const excerpt = text.split('# Tracked changes (bounded excerpts)\n\n')[1].split('\n\n# ')[0];
  assert.ok(Buffer.byteLength(excerpt) < 2100);
  assert.match(excerpt, /truncated/);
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
  initMemoryTestGit(cwd);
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

test('orchestrator and builder role defaults report outcomes directly without file lists or boilerplate headings', () => {
  const factory = require('../electron/features/routing/role-defaults.json');
  const directRoles = [
    'orchestrator', 'developer', 'frontend', 'backend', 'devops',
    'performance', 'gameplay', 'engine-tools', 'tech-art', 'level-content',
  ];
  const forbidden = new RegExp([
    '## 改动文件', '## Changed Files', '改动文件：', 'Changed Files:', '<路径>：', '<path>:',
    '## 前端改动摘要', '## 后端改动摘要', '## 实现摘要', '## 玩法实现摘要',
    '## 引擎与工具变更', '## 技术美术改动摘要', '## 关卡与内容改动', '- 实现组件与交互行为：',
  ].join('|'));
  for (const id of directRoles) for (const lang of ['zh', 'en']) {
    const def = factory[id][lang];
    const combined = [...def.workflow, def.output, def.doneWhen].join('\n');
    assert.doesNotMatch(combined, forbidden, `${id}.${lang} must not require file lists or boilerplate headings`);
    assert.doesNotMatch(def.output, /^## /m, `${id}.${lang} output should report directly without markdown headings`);
    assert.match(def.output, /不列改动文件|without .*file lists/i, `${id}.${lang} output must omit changed-file lists`);
    if (id !== 'orchestrator') {
      assert.match(def.output, /不展开思考过程.*代码\/样式实现细节|skip thought process and code\/style implementation details/i,
        `${id}.${lang} output must skip thought process and implementation details`);
      assert.match(def.output, /做法最多简短带过|mention the approach briefly/i,
        `${id}.${lang} output must keep approach mentions brief`);
    }
  }
  assert.match(factory.orchestrator.zh.workflow[1], /在群里直接 @角色 简短交代任务/);
  assert.doesNotMatch(factory.orchestrator.zh.workflow[1], /先用一两句话向主人说明分工/);
  assert.match(factory.orchestrator.en.workflow[1], /@role briefly in the room/i);
  assert.doesNotMatch(factory.orchestrator.en.workflow[1], /Brief the owner briefly/i);
  for (const id of ['reviewer', 'qa', 'security', 'game-qa']) for (const lang of ['zh', 'en']) {
    assert.match(factory[id][lang].output, /^```json\n[\s\S]+\n```$/, `${id}.${lang} keeps its JSON report contract`);
  }
  const jsonRoles = new Set(['reviewer', 'qa', 'security', 'game-qa']);
  for (const [id, locales] of Object.entries(factory)) for (const lang of ['zh', 'en']) {
    const output = locales[lang].output;
    if (lang === 'zh') {
      assert.match(output, /自然人话/, `${id}.zh output must require plain language`);
      assert.match(output, /变量\/函数\/字段\/接口名.*长命令行或文件路径/, `${id}.zh output must forbid code/identifier/command/path clutter`);
      if (!jsonRoles.has(id)) assert.match(output, /预览.*本机图片\/网页\/视频路径|外部接口/, `${id}.zh output must note preview/contract exceptions`);
    } else {
      assert.match(output, /plain(?: language| sentences|-language )/i, `${id}.en output must require plain language`);
      assert.match(output, /variable\/function\/field\/interface names, long commands, or file paths/i,
        `${id}.en output must forbid code/identifier/command/path clutter`);
      if (!jsonRoles.has(id)) assert.match(output, /preview paths|external contract/i, `${id}.en output must note preview/contract exceptions`);
    }
  }
});
