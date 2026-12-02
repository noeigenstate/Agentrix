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
const { roleDefinitionText, roleCardKey, REPORT_RULE, REPORT_RULES_SECTION } = require('../electron/features/agents/role-definition.cjs');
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

test('orchestrator uses the single report rule and default roles omit file lists, path templates, and jargon', () => {
  const factory = require('../electron/features/routing/role-defaults.json');
  const retired = require('../electron/features/routing/retired-roles.json');
  const { factoryDefinition } = require('../electron/features/routing/role-defaults.cjs');
  assert.equal(factory.orchestrator.zh.output, REPORT_RULE.zh);
  assert.equal(factory.orchestrator.en.output, REPORT_RULE.en);
  assert.equal(factoryDefinition(entry, 'orchestrator', 'zh').output, REPORT_RULE.zh);
  assert.equal(factoryDefinition(entry, 'orchestrator', 'en').output, REPORT_RULE.en);
  assert.ok([...REPORT_RULE.zh].length <= 600 && [...REPORT_RULE.en].length <= 600, 'unified report rules stay within the 600-char limit');
  assert.match(REPORT_RULE.zh, /言简意赅.*短要点.*只讲关键信息.*不讲技术细节/s);
  assert.match(REPORT_RULE.en, /concisely.*short bullets.*key info only.*no technical details.*finish_role\.findings/is);
  assert.match(REPORT_RULE.zh, /单独成段.*@主人.*选项.*建议和理由.*不需要主人决定时不要 @/);
  assert.match(REPORT_RULE.en, /separate paragraph.*@Owner.*options.*recommendation.*never @ otherwise/i);
  assert.ok(text.replace(/\r\n/g, '\n').includes(`<!-- agentrix:report-rule -->\n${REPORT_RULE.en}\n<!-- /agentrix:report-rule -->`));
  const pathTemplate = new RegExp([
    '## 改动文件', '## Changed Files', '改动文件：', 'Changed Files:', '<路径>', '<path>',
    '## 修改的文件', '## 修改的文档文件', '## Changed Doc Files', '## 模块边界', '## Module Ownership',
    '负责路径', 'allowed paths', '精确文件路径', 'exact file locations', '文件清单', 'file list',
    '产物位置', '代码位置', '迁移文件', 'migration files', '## 前端改动摘要', '## 后端改动摘要',
    '## 实现摘要', '## 玩法实现摘要', '## 引擎与工具变更', '## 技术美术改动摘要', '## 关卡与内容改动',
  ].join('|'), 'i');
  const jargon = /边界|契约|不变量|接口|\b(?:boundar(?:y|ies)|contracts?|invariants?|interfaces?)\b/i;
  const nonOrchestrator = [
    ...Object.entries(factory).filter(([id]) => id !== 'orchestrator'),
    ...Object.entries(retired).map(([id, item]) => [id, item.definition]),
  ];
  for (const [id, locales] of nonOrchestrator) for (const lang of ['zh', 'en']) {
    const def = locales[lang];
    assert.doesNotMatch(def.output, /^## /m, `${id}.${lang} output must not use boilerplate headings`);
    assert.doesNotMatch(def.output, pathTemplate, `${id}.${lang} output must not contain path templates or file lists`);
    assert.doesNotMatch(def.output, jargon, `${id}.${lang} output must not contain reporting jargon`);
    if (id !== 'concept-art') {
      assert.doesNotMatch(def.output, /文件路径|file paths?/i, `${id}.${lang} output must not ask for file paths`);
    }
  }
  for (const id of ['qa', 'reviewer', 'security', 'game-qa', 'custom-fallback']) {
    const fallback = factoryDefinition({ seats: [], roles: [] }, id, 'en');
    assert.doesNotMatch(fallback.output, /^## /m, `${id} fallback output must not use headings`);
    assert.doesNotMatch(fallback.output, pathTemplate, `${id} fallback output must not contain path templates`);
    assert.doesNotMatch(fallback.output, jargon, `${id} fallback output must not contain jargon`);
  }
  assert.match(factory.orchestrator.zh.workflow[1], /在群里直接 @角色 简短交代任务/);
  assert.doesNotMatch(factory.orchestrator.zh.workflow[1], /先用一两句话向主人说明分工/);
  assert.match(factory.orchestrator.en.workflow[1], /@role briefly in the room/i);
  assert.doesNotMatch(factory.orchestrator.en.workflow[1], /Brief the owner briefly/i);
  for (const lang of ['zh', 'en']) {
    const def = factory['concept-art'][lang];
    assert.deepEqual(def.tools, { write: 'none', commands: false });
    assert.match([...def.workflow, def.doneWhen].join('\n'), /Codex/i, `concept-art.${lang} must target Codex image gen`);
    assert.match([...def.workflow, def.doneWhen].join('\n'), /肉眼|inspect/i, `concept-art.${lang} must inspect generated outputs`);
    assert.match(def.output, /本机预览路径|local image paths/i, `concept-art.${lang} output must attach local preview paths`);
  }
});

test('every role kind, CLI, and brief size carries the single unified reporting rule overriding role output formats', t => {
  const cwd = temporary(t);
  const factory = require('../electron/features/routing/role-defaults.json');
  const legacySaved = {
    ...factory.architect.zh,
    output: '## 模块边界与文件归属\n- <角色>：<负责路径>\n## 接口与数据契约\n- JSON',
  };
  const customJson = {
    ...definition,
    output: 'Output strict JSON with file paths:\n```json\n{"files":[]}\n```',
  };
  const cards = [
    ['builtin-architect', roleDefinitionText({ name: '架构师', definition: factory.architect.zh })],
    ['library-backend', roleDefinitionText({ name: '后端', definition: factory.backend.zh })],
    ['custom-json', roleDefinitionText({ name: '自定义审计', definition: customJson })],
    ['legacy-saved', roleDefinitionText({ name: '架构师', definition: legacySaved })],
    ['no-role-card', ''],
  ];
  for (const [label, roleCard] of cards) {
    for (const agent of ['claude', 'codex', 'agy']) {
      for (const small of [false, true]) {
        const rendered = briefOf({ cwd, agent, readOnly: true, allow: [], small, ...(roleCard && { roleCard }) }, Buffer.from('检查功能。')).toString('utf8');
        assert.ok(rendered.includes(REPORT_RULES_SECTION), `${label}/${agent}/small=${small} must include the unified reporting rules`);
        assert.equal(rendered.split(REPORT_RULES_SECTION).length, 2, `${label}/${agent}/small=${small} must include the rule exactly once`);
        if (roleCard) {
          assert.match(rendered, /Follow the Reporting rules below first; they override anything here\./,
            `${label}/${agent} must mark Reporting rules as overriding the role output contract`);
        }
      }
    }
  }
});

test('no default or retired role requires JSON in its reply body and verification roles use plain-language reports', () => {
  const factory = require('../electron/features/routing/role-defaults.json');
  const retired = require('../electron/features/routing/retired-roles.json');
  const { factoryDefinition } = require('../electron/features/routing/role-defaults.cjs');
  const verificationRoles = ['reviewer', 'qa', 'security', 'game-qa'];
  const jsonContract = new RegExp([
    '```json', '\\{\\s*"status"\\s*:', '(?:严格按|按)\\s*JSON\\s*(?:契约|格式|报告)',
    'JSON\\s*(?:测试报告|安全报告|游戏测试报告|报告|契约)', 'strict JSON',
    'returning (?:actionable )?JSON', 'delivering a reproducible JSON',
    'JSON (?:test |security |game test )?report', 'JSON verdict', 'JSON findings', 'JSON format',
  ].join('|'), 'i');
  const allRoles = [...Object.entries(factory), ...Object.entries(retired).map(([roleId, item]) => [roleId, item.definition])];
  for (const [id, locales] of allRoles) for (const lang of ['zh', 'en']) {
    const def = locales[lang];
    const combined = [def.objective, ...def.workflow, def.output, def.doneWhen].join('\n');
    assert.doesNotMatch(combined, jsonContract, `${id}.${lang} must not require JSON in the reply body`);
  }
  for (const id of [...verificationRoles, 'custom-fallback']) {
    const fallback = factoryDefinition({ seats: [], roles: [] }, id, 'en');
    const combined = [fallback.objective, ...fallback.workflow, fallback.output, fallback.doneWhen].join('\n');
    assert.doesNotMatch(combined, jsonContract, `${id} fallback definition must not require JSON in the reply body`);
  }
  for (const id of verificationRoles) {
    assert.match(factory[id].zh.output, /通过.*不通过/, `${id}.zh must lead with a pass/fail verdict`);
    assert.match(factory[id].zh.output, /哪个角色|负责角色/, `${id}.zh must name the responsible role for defects`);
    assert.match(factory[id].zh.output, /交回工具/, `${id}.zh must direct technical details to finish_role fields`);
    assert.match(factory[id].en.output, /Pass.*Fail/, `${id}.en must lead with a pass/fail verdict`);
    assert.match(factory[id].en.output, /responsible role/i, `${id}.en must name the responsible role for defects`);
    assert.match(factory[id].en.output, /finish_role/, `${id}.en must direct technical details to finish_role fields`);
  }
});
