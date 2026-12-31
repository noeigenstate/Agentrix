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
const { queryOptions } = require('../electron/features/claude-sdk/query.cjs');
const { roleDefinitionText, roleCardKey, permissionWords, OWNER_CHAT_RULE, REPORT_RULE, ROLE_ANSWER_RULE, reportRules, briefLanguage } = require('../electron/features/agents/role-definition.cjs');
const { READING_NOTE } = require('../electron/features/agents/reading-note.cjs');
const { readRouting, writeRouting } = require('../electron/features/routing/project-routing.cjs');
const { workerRefusal, workerToolArgs, readOnlyNotice } = require('../electron/features/cli-adapters/workers.cjs');
const {
  ROLE_CARD_MAX_BYTES, ROLE_DEFINITION_LIMITS, normalizeLegacyRoleDefinition, mergeLegacyRoleDefinition, normalizeRoleDefinition,
} = require('../electron/features/routing/role-definition.mjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { beforeReadingCommands } = require('./helpers/role-texts.cjs');

const text = readFileSync(require.resolve('../resources/routing/model-routing.md'), 'utf8');
const entry = { ...guideMetadata(text, 'model-routing'), text };
const defaults = Object.fromEntries(entry.seats.map(id => [id, { model: 'gpt-5.4', effort: 'high' }]));
const definition = { description: '  Verify the component\nRead the component and report evidence.  ', access: 'read' };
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
  assert.equal(row.definition.description, 'Verify the component\nRead the component and report evidence.');
  assert.equal(row.definition.access, 'read');
  assert.equal(row.kind, 'reviewer');
  assert.equal(team.effective['x-audit'].model, defaults.orchestrator.model);
  assert.deepEqual(compactConfig(entry, config).roles['x-audit'].definition, row.definition);
  assert.ok([...entry.seats, ...entry.library].every(id => team.roles.find(role => role.id === id).definition.description.length > 0));

  for (const access of ['scoped', 'all']) {
    const writable = resolveTeam(entry, cleanConfig(custom({ definition: { description: 'Write code.', access } }), entry).config, defaults);
    assert.equal(writable.roles.find(role => role.id === 'x-audit').kind, 'author');
  }
});

test('field-specific errors identify invalid definition values, allow long descriptions up to 256 KiB, and reject legacy shape on save', () => {
  const [min, max] = ROLE_DEFINITION_LIMITS.description;
  assert.equal(min, 1);
  assert.equal(max, Infinity);
  assert.equal(ROLE_CARD_MAX_BYTES, 256 * 1024);
  for (const text of ['a'.repeat(20000), '说'.repeat(20000)]) {
    const cleaned = cleanConfig(custom({ definition: { description: text, access: 'scoped' } }), entry);
    assert.equal(cleaned.config.roles['x-audit'].definition.description, text);
  }
  assert.throws(() => cleanConfig(custom({ definition: { description: 'x'.repeat(ROLE_CARD_MAX_BYTES + 1), access: 'read' } }), entry),
    error => error.code === 'role-card-too-large' && error.role === 'x-audit' && error.field === 'definition.description'
      && error.bytes > ROLE_CARD_MAX_BYTES && error.limit === ROLE_CARD_MAX_BYTES);
  for (const [candidate, field] of [
    [{ description: '   ', access: 'read' }, 'description'],
    [{ description: 'bad\x00char', access: 'read' }, 'description'],
    [{ description: 'valid', access: 'admin' }, 'access'],
    [{ description: 'valid', access: 'read', extra: true }, ''],
    [{ objective: 'Old shape', upstream: [], downstream: [], doNot: ['No'], inputs: [], workflow: ['Go'], output: 'Out',
      tools: { write: 'none', commands: false }, doneWhen: 'Done', escalateWhen: ['Stop'] }, ''],
  ]) {
    assert.throws(() => cleanConfig(custom({ definition: candidate }), entry),
      { code: 'role-definition', role: 'x-audit', field: field ? 'definition.' + field : 'definition' });
  }
});

test('legacy roles keep their copy-source model and carry original duty and output into the definition', () => {
  const { config } = cleanConfig(custom({ definition: undefined, from: 'developer', duty: 'Inspect sources', outputs: 'Review notes' }), entry, undefined, { stored: true });
  const team = resolveTeam(entry, config, { ...defaults, developer: { model: 'sonnet', effort: 'high' } });
  const row = team.roles.find(role => role.id === 'x-audit');
  assert.equal(row.definition.description.split('\n')[0], 'Inspect sources');
  assert.match(row.definition.description, /Review notes/);
  assert.equal(row.definition.access, 'scoped');
  assert.equal(team.effective['x-audit'].model, 'sonnet');
  assert.equal(compactConfig(entry, config).roles['x-audit'].duty, undefined);
});

test('the guide renders role summary and permissions without losing the route', () => {
  const { config } = cleanConfig(custom(), entry);
  const team = resolveTeam(entry, config, defaults);
  const guide = renderRoutingGuide(text, { roles: team.roles.filter(role => role.enabled), map: team.effective,
    leadAgent: 'codex', installed: { codex: true }, catalog: [] });
  assert.match(guide, /\| x-audit \| Code Audit \(project role\) \| Verify the component \| read-only \|.*start_role seat x-audit/);
  for (const version of [text, guide]) assert.match(version, /^\| orchestrator \| .+ \| full access \|/m);
  assert.doesNotMatch(text.split('\n')[2], /researcher|DevOps|security/i);
});

test('dispatch pins restrictions from the accepted seat and hands description plus common rules to the role', t => {
  const cwd = temporary(t), cardText = roleDefinitionText({ name: 'Code Audit', definition });
  const card = roleCardKey(cardText);
  writeFileSync(path.join(cwd, card + '.md'), cardText);
  const options = argumentsOf(['codex', '--seat', 'x-audit', '--role', 'exec', '--title', 'Audit', '--cwd', cwd,
    '--small', '--allow', 'src/**', '--out', 'out', '--brief', 'task', '--resume', 'old-session'], {},
  { orchestrator: { roleDir: cwd }, 'x-audit': { model: 'gpt-5.4', effort: 'high', access: 'read', card, fresh: true } });
  assert.equal(options.readOnly, true);
  assert.deepEqual(options.allow, []);
  assert.equal(options.resume, undefined);
  assert.deepEqual(commandOf(options), ['-c', 'features.multi_agent=false', 'app-server', '--listen', 'stdio://']);
  assert.equal(workerRefusal(options, { operation: 'command', command: 'pwd' }), null);
  assert.equal(workerRefusal(options, { operation: 'command', command: 'git commit -m x' }), 'git_forbidden');
  assert.equal(workerRefusal(options, { operation: 'edit', paths: ['src/a.js'] }), 'read_only');
  const args = workerToolArgs(true, 'win32');
  assert.ok(args[args.indexOf('--allowedTools') + 1].split(',').includes('Bash'));
  const brief = briefOf(options, Buffer.from('The original brief'), null, { memoryContext: 'background '.repeat(600) }).toString();
  // The role card is the first part of the card that is this role's own, after what every role of the turn reads alike.
  assert.match(brief, /^# Standing rules\n/);
  assert.match(brief, /\n\n# Role: Code Audit\n\n  Verify the component\nRead the component and report evidence\.  \n\n## Permissions\nread-only\./);
  assert.ok(brief.indexOf('# Plain replies') < brief.indexOf('# Role: Code Audit'));
  assert.doesNotMatch(brief, /## 1\. Mission & Position|## 2\. Strict Boundaries|## 3\. Workflow|## 4\. Output Contract|## Completion and Escalation/);
  assert.match(brief, /^- Verify claims yourself\. Missing facts or interface, ambiguity or one issue failing twice: stop, hand back needsDecision\.$/m);
  assert.ok(brief.endsWith('# Task\n\nThe original brief' + require('../integration/dispatch.cjs').TASK_HANDBACK));
});

test('read-only task cards give Git inspection instructions', t => {
  const cwd = temporary(t);
  initMemoryTestGit(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  writeFileSync(path.join(cwd, 'changed.txt'), 'original\n');
  git('add', 'changed.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture');
  writeFileSync(path.join(cwd, 'changed.txt'), 'replacement\n');
  const card = { cwd, agent: 'codex', readOnly: true, allow: [], roleCard: '# Role' };
  const task = Buffer.from('Read the change');
  assert.match(briefOf(card, task).toString(), /diff --no-ext-diff --no-textconv HEAD/);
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
  assert.equal(before.config.roles['x-audit'].definition.description.split('\n')[0], 'Inspect');
  assert.equal(readFileSync(file, 'utf8'), previous);
  const config = compactConfig(entry, cleanConfig(custom(), entry).config);
  assert.equal(writeRouting(cwd, config, before.digest, [entry, [], defaults], () => () => {}).ok, true);
  assert.deepEqual(readRouting(cwd, entry, [], defaults).config, config);
});

test('stored default reports upgrade in both languages and edits to wording or access survive', () => {
  const legacy = require('./fixtures/legacy-report-roles.json');
  const current = require('../electron/features/routing/role-defaults.json');
  const { isLegacyDefaultDefinition } = require('../electron/features/routing/role-defaults.cjs');
  const stored = (id, definition) => cleanConfig({ roles: { [id]: { definition } } }, entry, undefined, { stored: true }).config;
  for (const [id, card] of Object.entries(legacy)) for (const lang of ['zh', 'en']) {
    const old = card[lang];
    if (id !== 'orchestrator' && old.access !== 'scoped') continue;
    const upgraded = resolveTeam(entry, stored(id, old), defaults).roles.find(role => role.id === id);
    assert.deepEqual(lang === 'zh' ? upgraded.definition : upgraded.definitionEnglish, current[id][lang], id);
    for (const edited of [{ ...old, description: old.description + '!' }, { ...old, access: 'all' }]) {
      assert.deepEqual(stored(id, edited).roles[id].definition, edited);
    }
  }
  const prevFormats = [
    'Owner chat only, except code/commits/files/briefs/fixed formats.',
    'Result or action first. No itemized recap.',
    'Decision facts only; 1 idea/plain line; numbers > adjectives.',
    'Short? Plain text. Tables: 3+, short cells. ```mermaid (>2 steps): simple flowchart/sequenceDiagram/stateDiagram, no init/HTML.',
    '≤1 callout: line 1 > [!NOTE]/TIP/IMPORTANT/WARNING/CAUTION only; body next.',
    '1-line tight, no inner space/outer A-Z0-9: ==key== !!risk!! ++done++ ??decide??',
  ].join('\n');
  const shipped = { zh: beforeReadingCommands(current.orchestrator.zh), en: beforeReadingCommands(current.orchestrator.en) };
  const prevOrchestrator = {
    zh: {
      ...shipped.zh,
      description: shipped.zh.description.replace(REPORT_RULE.zh.split('\n')[1],
        '需要主人决定的事单独成段，以 @主人 开头，写明选项、建议和理由。不需要主人决定时不要 @。').replace(OWNER_CHAT_RULE, prevFormats),
    },
    en: {
      ...shipped.en,
      description: shipped.en.description.replace(
        REPORT_RULE.en,
        'Plain everyday words; no paths/commands/code; local previews OK.\n'
          + 'Start a paragraph with @Owner only for decisions (options, recommendation, why).\n' + prevFormats,
      ),
    },
  };
  for (const lang of ['zh', 'en']) {
    const old = prevOrchestrator[lang];
    assert.equal(isLegacyDefaultDefinition('orchestrator', old), true, `previous orchestrator.${lang}`);
    assert.equal(isLegacyDefaultDefinition('orchestrator', current.orchestrator[lang]), false, `current orchestrator.${lang}`);
    const upgraded = resolveTeam(entry, stored('orchestrator', old), defaults).roles.find(role => role.id === 'orchestrator');
    assert.deepEqual(lang === 'zh' ? upgraded.definition : upgraded.definitionEnglish, current.orchestrator[lang], lang);
    const edited = { ...old, description: old.description + '!' };
    assert.deepEqual(stored('orchestrator', edited).roles.orchestrator.definition, edited);
  }
});

test('v1.7.1 shipped defaults for product, designer, reviewer, qa and security upgrade in both languages', () => {
  const current = require('../electron/features/routing/role-defaults.json');
  const { isLegacyDefaultDefinition } = require('../electron/features/routing/role-defaults.cjs');
  const stored = (id, definition) => cleanConfig({ roles: { [id]: { definition } } }, entry, undefined, { stored: true }).config;
  const v171Lines = {
    product: {
      zh: {
        17: '4. 整理面向用户的说明文案或变更摘要要点，按固定结构交付下游',
        18: '交出：说清需求目标和想解决的问题、本期做什么与不做什么（以及为什么）、每条功能的触发条件与验收方式，以及需要主人拍板的取舍。',
      },
      en: {
        17: '4. Draft user-facing guide or release-note points in the fixed output format',
        18: 'Output: State the goal and problem to solve, what is in or out of scope and why, how each feature works and can be verified, and any product trade-off for the owner.',
      },
    },
    designer: {
      zh: {
        17: '4. 按固定结构输出界面规范与视觉验收要点，交付实现角色与测试',
        18: '交出：说清页面怎么分区、主要操作流程、各种状态（默认、加载、空状态、报错等）怎么表现，以及字体、对比度和键盘操作要注意什么，加上验收核对要点。',
      },
      en: {
        17: '4. Deliver the structured UI spec and acceptance checklist to builders and QA',
        18: 'Output: Describe the layout areas, main user flows, how each state (default, loading, empty, error) behaves, readability and keyboard rules, and what to check during acceptance.',
      },
    },
    reviewer: {
      zh: {
        17: '4. 用直白话给出通过或不通过结论、核查统计与每条缺陷的现象、原因和责任角色，交由总指挥处理',
        18: '交出：先说审查通过还是不通过，说明查了哪些方面及各通过多少；有问题就按严重程度逐条写清现象、原因、修复方向和该交给哪个角色，具体文件行号写进交回工具的发现字段。',
        19: '做完的标准：已独立核查全部变更文件并用直白话给出通过或不通过结论，文件行号写入发现字段，每条缺陷含原因、修复方向与责任角色。',
      },
      en: {
        17: '4. Deliver a plain-language pass/fail verdict with check counts and defect owners for orchestrator',
        18: 'Output: Lead with Pass or Fail and list what areas were checked and how many passed; for each issue, state severity, symptom, cause, fix direction, and responsible role, '
          + 'putting file/line details in finish_role.findings.',
        19: 'Done when: Every changed file has been independently reviewed with a plain-language pass/fail report, locations in findings, and responsible roles.',
      },
    },
    qa: {
      zh: {
        17: '4. 用直白文字输出测试结论、各类检查通过情况与每条缺陷的原因和责任角色，交回总指挥',
        18: '交出：先说测试通过、不通过还是受阻，按类别写清测了什么、过没过；没过的每项写清现象、原因、怎么复现以及该交给哪个角色，命令与定位细节写进交回工具字段。',
        19: '做完的标准：验收标准涉及的回归、守卫、边界与真实数据核对已执行完毕，检查记录已写入交回工具字段，直白测试报告已写明结论、各类通过数与缺陷责任角色。',
      },
      en: {
        17: '4. Return a plain-language pass/fail test report with check counts and the owner role for each defect',
        18: 'Output: Lead with Pass, Fail, or Blocked, listing what was tested by category and whether it passed; for each failure, state symptom, cause, how to reproduce, '
          + 'and responsible role, putting commands and locations in finish_role fields.',
        19: 'Done when: The affected regressions, guards, edge cases, and real-data checks for the acceptance criteria have been executed, recorded in finish_role fields, '
          + 'and summarized in a plain-language report with defect owners.',
      },
    },
    security: {
      zh: {
        17: '4. 用直白文字输出安全结论、核查统计与每项风险的原因、定位和责任角色，交回总指挥',
        18: '交出：先说安全审计通过、不通过还是受阻，说明查了哪些安全方面及通过情况；有风险就按等级逐条说清现象、原因、触发条件、修复方向和负责角色，定位细节写进交回工具的发现字段。',
        19: '做完的标准：信任边界、高危路径与依赖审计已完成，检查与发现已写入交回工具字段，直白安全报告已列出每项风险的原因、定位、修复建议与责任角色。',
      },
      en: {
        17: '4. Deliver a plain-language security report with check counts, risk causes, locations, and owners',
        18: 'Output: Lead with Pass, Fail, or Blocked and summarize the security areas checked; for each risk, state severity, symptom, cause, trigger condition, fix direction, '
          + 'and responsible role, putting locations in finish_role.findings.',
        19: 'Done when: Trust boundaries, critical paths, and dependency scans are audited, recorded in finish_role fields, and summarized in plain language with risk causes, fixes, and owners.',
      },
    },
  };
  for (const [id, langs] of Object.entries(v171Lines)) for (const [lang, patches] of Object.entries(langs)) {
    const lines = beforeReadingCommands(current[id][lang]).description.split('\n');
    for (const [index, text] of Object.entries(patches)) lines[Number(index)] = text;
    const old = { ...current[id][lang], description: lines.join('\n') };
    assert.equal(isLegacyDefaultDefinition(id, old), true, `v1.7.1 ${id}.${lang}`);
    assert.equal(isLegacyDefaultDefinition(id, current[id][lang]), false, `current ${id}.${lang}`);
    const upgraded = resolveTeam(entry, stored(id, old), defaults).roles.find(role => role.id === id);
    assert.deepEqual(lang === 'zh' ? upgraded.definition : upgraded.definitionEnglish, current[id][lang], `${id}.${lang}`);
    const edited = { ...old, description: old.description + '!' };
    assert.deepEqual(stored(id, edited).roles[id].definition, edited, `edited ${id}.${lang}`);
  }
});

test('owner chat and worker replies lead with the outcome and limit detail and formatting', () => {
  assert.match(OWNER_CHAT_RULE, /^Owner chat, not code\/commits\/briefs\/fixed formats:$/m);
  const multiOwner = '2+ owner messages: answer each in order under a `>` line quoting it.';
  assert.equal(OWNER_CHAT_RULE.split(multiOwner).length, 2);
  const formats = [
    'Result or action first. No itemized recap.',
    'Coworker prose; no **label**: lists/slogans/extras.',
    'Picture if clearer: table to compare, ```mermaid (no block/packet/venn) for flows/schemes/numbers, ```3d (flowchart, subgraph=layer) for layers. Callout: real risk only.',
    '≤2/reply, no inner space/outer A-Z0-9: ==key== !!risk!! ++done++',
  ];
  for (const lang of ['zh', 'en']) {
    assert.equal(REPORT_RULE[lang].split(OWNER_CHAT_RULE).length, 2);
    const brief = reportRules(lang);
    assert.ok(!brief.includes(multiOwner), `${lang} worker brief omits the orchestrator multi-message rule`);
    for (const rule of [REPORT_RULE[lang], brief]) {
      for (const example of formats) assert.equal(rule.split(example).length, 2, example);
      assert.doesNotMatch(rule, /\[!NOTE\]|\[!TIP\]|\[!IMPORTANT\]|Decision facts only|Short\? Plain text|short bullets|at most one table|最多一张|代码块、JSON/);
    }
    assert.ok(Buffer.byteLength(brief) <= (lang === 'zh' ? 960 : 683), 'keep each brief within its earlier byte count');
  }
  assert.match(READING_NOTE, /local full path directly in your reply to render its card/);
  assert.doesNotMatch(READING_NOTE, /["\\\n\r]/);
  const plainReply = readFileSync(require.resolve('../resources/skills/plain-reply/SKILL.md'), 'utf8');
  assert.equal((plainReply.match(/官腔：[\s\S]*?→ 大白话：/g) ?? []).length, 2);
  assert.ok((plainReply.match(/AI 腔：[\s\S]*?→ 人话：/g) ?? []).length >= 2);
});

test('a role card or shared brief with the report rule keeps one copy of the owner formats', t => {
  const cwd = temporary(t), shared = path.join(cwd, 'shared.md');
  writeFileSync(shared, REPORT_RULE.en);
  for (const source of [{ shared }, { roleCard: REPORT_RULE.zh }]) {
    const brief = briefOf({ cwd, agent: 'codex', allow: [], toOwner: true, ...source }, Buffer.from('Explain.')).toString();
    assert.ok(brief.includes(OWNER_CHAT_RULE) && brief.includes(ROLE_ANSWER_RULE.en));
    for (const example of ['No itemized recap.', '```mermaid', 'Callout: real risk only.', '==key==']) assert.equal(brief.split(example).length, 2, example);
  }
});

test('orchestrator uses the single report rule and default roles omit file lists, path templates, and jargon', () => {
  const factory = require('../electron/features/routing/role-defaults.json');
  const retired = require('../electron/features/routing/retired-roles.json');
  const { factoryDefinition } = require('../electron/features/routing/role-defaults.cjs');
  assert.ok(factory.orchestrator.zh.description.includes(REPORT_RULE.zh));
  assert.ok(factory.orchestrator.en.description.includes(REPORT_RULE.en));
  assert.ok(factoryDefinition(entry, 'orchestrator', 'zh').description.includes(REPORT_RULE.zh));
  assert.ok(factoryDefinition(entry, 'orchestrator', 'en').description.includes(REPORT_RULE.en));
  assert.ok([...REPORT_RULE.zh].length <= 600 && [...REPORT_RULE.en].length <= 600, 'unified report rules stay within the 600-char limit');
  assert.match(REPORT_RULE.zh, /大白话先说结论.*只写影响决定的内容，不逐条复述过程.*不写路径、命令或代码名/);
  assert.doesNotMatch(REPORT_RULE.zh, /交回工具的发现字段|finish_role\.findings/);
  assert.match(REPORT_RULE.en, /No paths\/commands\/code; local previews OK\..*2\+ owner messages:.*Result or action first\. No itemized recap\./s);
  assert.doesNotMatch(REPORT_RULE.en, /finish_role\.findings/);
  assert.match(REPORT_RULE.zh, /单独成段.*@主人.*一段只问一个问题并写明理由；选项紧接在下面列成列表，建议的放第一个。不需要主人决定时不要 @/);
  assert.match(REPORT_RULE.en, /Start an @Owner paragraph only to ask: one question, why, options as a list right below, recommended first\./);
  assert.ok(text.replace(/\r\n/g, '\n').includes(`<!-- agentrix:report-rule -->\n${REPORT_RULE.en}\n<!-- /agentrix:report-rule -->`));
  for (const id of ['product', 'designer']) for (const lang of ['zh', 'en']) {
    assert.doesNotMatch(factory[id][lang].description, /按固定结构|fixed output format/i, `${id}.${lang} must not enforce rigid templates`);
  }
  assert.match(factory.product.zh.description, /needsDecision/);
  assert.match(factory.product.en.description, /needsDecision/);
  for (const id of ['reviewer', 'qa', 'security']) {
    assert.match(factory[id].zh.description, /verification/);
    assert.match(factory[id].en.description, /finish_role\.verification/);
    assert.doesNotMatch(factory[id].zh.description, /说明查了哪些方面及各通过多少|按类别写清测了什么、过没过/);
    assert.doesNotMatch(factory[id].en.description, /list what areas were checked and how many passed|listing what was tested by category/);
  }
  const pathTemplate = new RegExp([
    '## 改动文件', '## Changed Files', '改动文件：', 'Changed Files:', '<路径>', '<path>',
    '## 修改的文件', '## 修改的文档文件', '## Changed Doc Files', '## 模块边界', '## Module Ownership',
    '负责路径', 'allowed paths', '精确文件路径', 'exact file locations', '文件清单', 'file list',
    '产物位置', '代码位置', '迁移文件', 'migration files', '## 前端改动摘要', '## 后端改动摘要',
    '## 实现摘要', '## 玩法实现摘要', '## 引擎与工具变更', '## 技术美术改动摘要', '## 关卡与内容改动',
  ].join('|'), 'i');
  const jargon = /边界|契约|不变量|接口|\b(?:boundar(?:y|ies)|contracts?|invariants?|interfaces?)\b/i;
  const outputLine = desc => {
    const match = /^(?:交出：|Output: )(.+)$/m.exec(desc);
    return match ? match[1] : desc;
  };
  const nonOrchestrator = [
    ...Object.entries(factory).filter(([id]) => id !== 'orchestrator'),
    ...Object.entries(retired).map(([id, item]) => [id, item.definition]),
  ];
  for (const [id, locales] of nonOrchestrator) for (const lang of ['zh', 'en']) {
    const out = outputLine(locales[lang].description);
    assert.doesNotMatch(out, /^## /m, `${id}.${lang} output must not use boilerplate headings`);
    assert.doesNotMatch(out, pathTemplate, `${id}.${lang} output must not contain path templates or file lists`);
    assert.doesNotMatch(out, jargon, `${id}.${lang} output must not contain reporting jargon`);
    if (id !== 'concept-art') {
      assert.doesNotMatch(out, /文件路径|file paths?/i, `${id}.${lang} output must not ask for file paths`);
    }
  }
  for (const id of ['qa', 'reviewer', 'security', 'game-qa', 'custom-fallback']) {
    const fallback = outputLine(factoryDefinition({ seats: [], roles: [] }, id, 'en').description);
    assert.doesNotMatch(fallback, /^## /m, `${id} fallback must not use headings`);
    assert.doesNotMatch(fallback, pathTemplate, `${id} fallback must not contain path templates`);
    assert.doesNotMatch(fallback, jargon, `${id} fallback must not contain jargon`);
  }
  assert.match(factory.orchestrator.zh.description, /在群里直接 @角色 简短交代任务/);
  assert.doesNotMatch(factory.orchestrator.zh.description, /先用一两句话向主人说明分工/);
  assert.match(factory.orchestrator.en.description, /@role briefly in the room/i);
  assert.doesNotMatch(factory.orchestrator.en.description, /Brief the owner briefly/i);
  for (const lang of ['zh', 'en']) {
    const def = factory['concept-art'][lang];
    assert.equal(def.access, 'read');
    assert.match(def.description, /Codex/i, `concept-art.${lang} must target Codex image gen`);
    assert.match(def.description, /肉眼|inspect/i, `concept-art.${lang} must inspect generated outputs`);
    assert.match(def.description, /本机预览路径|local image paths/i, `concept-art.${lang} must attach local preview paths`);
  }
});

test('every role kind, CLI, and brief size carries the single unified reporting rule and shared rules', t => {
  assert.match(ROLE_ANSWER_RULE.zh, /首句限一句简短结论（约25字内、句号结尾），说做成或通过没有，细节放后句.*≤4条、每条一句、约300字内/);
  assert.match(ROLE_ANSWER_RULE.en, /Override templates\. Sentence 1: <=15-word pass\/fail; details next.*<=4 pts, ~150w/s);
  assert.doesNotMatch(ROLE_ANSWER_RULE.en, /300 Chinese chars/);
  for (const rule of Object.values(ROLE_ANSWER_RULE)) assert.match(rule, /Plain except reply_owner\/finish_role\.answer/);
  assert.match(ROLE_ANSWER_RULE.zh, /省过程.*路径\/命令\/代码名放 findings\/verification.*检查项与通过\/失败数只放 verification.*待定项和选项只放 needsDecision/);
  assert.match(ROLE_ANSWER_RULE.en, /findings: path\/cmd\/code; verification: \+check\/count; needsDecision: choices/);
  assert.match(ROLE_ANSWER_RULE.zh, /大白话.*不用自造标签\/内部名\/任务号\/模块名.*生僻术语首次即解释/);
  assert.match(ROLE_ANSWER_RULE.en, /Define jargon; no internal IDs\/names/);
  assert.match(ROLE_ANSWER_RULE.zh, /截图\/页面最多附2个完整路径，末尾各占一行/);
  assert.match(ROLE_ANSWER_RULE.en, /End <=2 full preview paths, 1\/line/);
  const cwd = temporary(t);
  const factory = require('../electron/features/routing/role-defaults.json');
  const direct = briefOf({ cwd, agent: 'codex', toOwner: true, allow: [] }, Buffer.from('Compare three choices.')).toString();
  assert.ok(direct.includes('# Your answer goes to the owner') && direct.includes(reportRules('en')));
  assert.ok(!direct.includes('2+ owner messages:'));
  const cards = [
    ['builtin-architect', roleDefinitionText({ name: '架构师', definition: factory.architect.zh })],
    ['library-backend', roleDefinitionText({ name: '后端', definition: factory.backend.zh })],
    ['custom-all', roleDefinitionText({ name: '全能改', definition: { description: '负责改项目内任意文件。', access: 'all' } })],
    ['no-role-card', ''],
  ];
  for (const [label, roleCard] of cards) {
    for (const agent of ['claude', 'codex', 'agy']) {
      for (const small of [false, true]) {
        const rendered = briefOf({ cwd, agent, readOnly: true, allow: [], small, ...(roleCard && { roleCard }) }, Buffer.from('检查功能。')).toString('utf8');
        assert.equal(rendered.split(reportRules('zh')).length, 2, `${label}/${agent}/small=${small} must include the Chinese rule exactly once`);
        assert.ok(!rendered.includes('2+ owner messages:'), `${label}/${agent}/small=${small} omits orchestrator multi-message rule`);
        assert.ok(!rendered.includes(ROLE_ANSWER_RULE.en), `${label}/${agent}/small=${small} must not repeat the rule in English`);
        assert.equal(rendered.split('# Plain replies').length, 2);
        assert.match(rendered, /^- Verify claims yourself\./m);
        // A wider task follows the owner's own words and never guesses another part's contract; a small one is not told so.
        const told = pattern => assert.equal(pattern.test(rendered), !small, `${label}/${agent}/small=${small} ${pattern}`);
        told(/^- Attached owner's message is the contract: follow its signatures, field names, error types and rules exactly; brief names only your part\. /m);
        told(/only your part\. Read named sections with their chapter notes and any full text named\.$/m);
        told(/^- Never guess another part's contract: needsDecision\. Open detail in your files: pick the conservative reading, note in findings, go on\. /m);
        told(/go on\. Test specified errors, invalid\/inactive states, repeat calls, limits \(full fixtures\)\.$/m);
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
    assert.doesNotMatch(locales[lang].description, jsonContract, `${id}.${lang} must not require JSON in the reply body`);
  }
  for (const id of [...verificationRoles, 'custom-fallback']) {
    const fallback = factoryDefinition({ seats: [], roles: [] }, id, 'en');
    assert.doesNotMatch(fallback.description, jsonContract, `${id} fallback definition must not require JSON in the reply body`);
  }
  for (const id of verificationRoles) {
    assert.match(factory[id].zh.description, /通过.*不通过/, `${id}.zh must lead with a pass/fail verdict`);
    assert.match(factory[id].zh.description, /哪个角色|负责角色/, `${id}.zh must name the responsible role for defects`);
    assert.match(factory[id].zh.description, /交回工具/, `${id}.zh must direct technical details to finish_role fields`);
    assert.match(factory[id].en.description, /Pass.*Fail/, `${id}.en must lead with a pass/fail verdict`);
    assert.match(factory[id].en.description, /responsible role/i, `${id}.en must name the responsible role for defects`);
    assert.match(factory[id].en.description, /finish_role/, `${id}.en must direct technical details to finish_role fields`);
  }
});

function writeCard(cwd, name, definition) {
  const cardText = roleDefinitionText({ name, definition });
  const card = roleCardKey(cardText);
  writeFileSync(path.join(cwd, card + '.md'), cardText);
  return card;
}

test('legacy merge preserves wording in original order, skips empty sections, and appends command note when off', () => {
  const zhLegacy = {
    objective: '根据后端接口代码整理并更新接口文档，保证文档与代码一致。',
    upstream: ['backend'], downstream: ['orchestrator'],
    inputs: ['派发时给的任务卡', '后端接口源码'],
    doNot: ['不修改接口代码', '不编造代码里没有的字段'],
    workflow: ['读接口源码和现有文档', '逐个接口核对参数和返回', '更新文档并标出改动处'],
    output: '列出更新了哪些接口文档、每处改了什么、还有哪些没核对上。',
    tools: { write: 'scoped', commands: false },
    doneWhen: '改动涉及的接口文档全部与代码一致并交回清单。',
    escalateWhen: ['接口代码和注释说法冲突', '需要改文档目录以外的文件'],
  };
  const { config } = cleanConfig({ roles: { 'x-docs': { name: '接口文档', definition: zhLegacy } } }, entry, undefined, { stored: true });
  const merged = config.roles['x-docs'].definition;
  assert.equal(merged.access, 'scoped');
  assert.equal(merged.description, [
    '根据后端接口代码整理并更新接口文档，保证文档与代码一致。',
    '',
    '协作：从后端接活，结果交给总指挥。',
    '只以这些材料为准：',
    '- 派发时给的任务卡',
    '- 后端接口源码',
    '不要做：',
    '- 不修改接口代码',
    '- 不编造代码里没有的字段',
    '做法：',
    '1. 读接口源码和现有文档',
    '2. 逐个接口核对参数和返回',
    '3. 更新文档并标出改动处',
    '交出：列出更新了哪些接口文档、每处改了什么、还有哪些没核对上。',
    '做完的标准：改动涉及的接口文档全部与代码一致并交回清单。',
    '遇到这些情况先停下来上报：',
    '- 接口代码和注释说法冲突',
    '- 需要改文档目录以外的文件',
    '不要运行命令。',
  ].join('\n'));

  const enSparse = {
    objective: 'Audit release notes.',
    upstream: [], downstream: ['owner'],
    inputs: [],
    doNot: ['Do not edit code'],
    workflow: ['Read changelog'],
    output: 'Plain summary.',
    tools: { write: 'none', commands: true },
    doneWhen: 'Checked.',
    escalateWhen: [],
  };
  const { legacy } = normalizeLegacyRoleDefinition(enSparse);
  const { definition: enMerged } = mergeLegacyRoleDefinition(legacy, { locale: 'en' });
  assert.equal(enMerged.access, 'read');
  assert.equal(enMerged.description, [
    'Audit release notes.',
    '',
    'Collaboration: hands to Owner.',
    'Do not:',
    '- Do not edit code',
    'Workflow:',
    '1. Read changelog',
    'Output: Plain summary.',
    'Done when: Checked.',
  ].join('\n'));
  assert.deepEqual(normalizeRoleDefinition(enMerged), { definition: enMerged });
});

test('three access tiers enforce read-only, scoped allow globs, and full-project writes on the same path', t => {
  const cwd = temporary(t);
  const readCard = writeCard(cwd, 'Reader', { description: 'Inspect only.', access: 'read' });
  const scopedCard = writeCard(cwd, 'Scoped', { description: 'Edit given files.', access: 'scoped' });
  const allCard = writeCard(cwd, 'Full', { description: 'Edit any project file.', access: 'all' });
  const seats = {
    orchestrator: { roleDir: cwd },
    'x-read': { model: 'sonnet', effort: 'high', access: 'read', card: readCard, fresh: false },
    'x-scoped': { model: 'gpt-5.4', effort: 'high', access: 'scoped', card: scopedCard, fresh: false },
    'x-all': { model: 'gpt-5.4', effort: 'high', access: 'all', card: allCard, fresh: false },
  };

  // 1. read: forces readOnly, clears allow, forces Claude permission to dontAsk, refuses edits, allows inspection commands, forbids git mutations.
  const readOpts = argumentsOf(['claude', '--seat', 'x-read', '--role', 'exec', '--permission', 'acceptEdits', '--title', 'Check',
    '--cwd', cwd, '--allow', 'src/**', '--out', 'out', '--brief', 'task'], {}, seats);
  assert.equal(readOpts.readOnly, true);
  assert.equal(readOpts.permission, 'dontAsk');
  assert.deepEqual(readOpts.allow, []);
  assert.equal(workerRefusal(readOpts, { operation: 'edit', paths: ['src/a.ts'] }), 'read_only');
  assert.equal(workerRefusal(readOpts, { operation: 'command', command: 'git status' }), null);
  assert.equal(workerRefusal(readOpts, { operation: 'command', command: 'cd x; git tag | tail -5; git --no-pager diff --stat v1 HEAD' }), null);
  assert.equal(workerRefusal(readOpts, { operation: 'command', command: 'git push origin main' }), 'git_forbidden');
  assert.match(readOnlyNotice('read'), /read-only/i);
  assert.equal(readOnlyNotice('scoped'), undefined);
  assert.equal(readOnlyNotice('all'), undefined);

  // 2. scoped: requires --allow for exec, allows inside scope, refuses outside scope and outside worktree.
  assert.throws(() => argumentsOf(['codex', '--seat', 'x-scoped', '--role', 'exec', '--title', 'Build',
    '--cwd', cwd, '--out', 'out', '--brief', 'task'], {}, seats), /requires --allow/);
  const scopedOpts = argumentsOf(['codex', '--seat', 'x-scoped', '--role', 'exec', '--title', 'Build',
    '--cwd', cwd, '--allow', 'src/**', '--out', 'out', '--brief', 'task'], {}, seats);
  assert.equal(scopedOpts.readOnly, false);
  assert.deepEqual(scopedOpts.allow, ['src/**']);
  assert.equal(workerRefusal(scopedOpts, { operation: 'edit', paths: ['src/a.ts'] }), null);
  assert.equal(workerRefusal(scopedOpts, { operation: 'edit', paths: ['README.md'] }), 'outside_scope');
  assert.equal(workerRefusal(scopedOpts, { operation: 'edit', paths: ['../escape.txt'] }), 'outside_worktree');
  assert.equal(workerRefusal(scopedOpts, { operation: 'command', command: 'git commit -m nope' }), 'git_forbidden');

  // 3. all: defaults allow to ['**'] when omitted, allows any project file, still refuses outside_worktree and git mutations.
  const allOpts = argumentsOf(['codex', '--seat', 'x-all', '--role', 'exec', '--title', 'Refactor',
    '--cwd', cwd, '--out', 'out', '--brief', 'task'], {}, seats);
  assert.equal(allOpts.readOnly, false);
  assert.deepEqual(allOpts.allow, ['**']);
  assert.equal(workerRefusal(allOpts, { operation: 'edit', paths: ['package.json'] }), null);
  assert.equal(workerRefusal(allOpts, { operation: 'edit', paths: ['electron/a/b/c.cjs'] }), null);
  assert.equal(workerRefusal(allOpts, { operation: 'edit', paths: ['../outside.txt'] }), 'outside_worktree');
  assert.equal(workerRefusal(allOpts, { operation: 'command', command: 'git reset --hard HEAD' }), 'git_forbidden');
  assert.match(briefOf(allOpts, Buffer.from('Do it')).toString(), /You may change any project file; stay inside the task\./);

  // Narrower explicit allow still applies to an all-access role.
  const narrowed = argumentsOf(['codex', '--seat', 'x-all', '--role', 'exec', '--title', 'Small edit',
    '--cwd', cwd, '--allow', 'docs/a.md', '--out', 'out', '--brief', 'task'], {}, seats);
  assert.deepEqual(narrowed.allow, ['docs/a.md']);
  assert.equal(workerRefusal(narrowed, { operation: 'edit', paths: ['src/b.ts'] }), 'outside_scope');
  assert.match(briefOf(narrowed, Buffer.from('Do it')).toString(), /# Files you may change\n\n- `docs\/a\.md`\n\nChange nothing else; other changes are rejected\./);
});

test('a brief gives the answer rule once, in the language of the task, and falls back to the role card and then English', t => {
  // CJK at a fifth of the letters, code, paths and links left out, decides; no letter left decides nothing.
  for (const [text, language] of [['修复登录按钮', 'zh'], ['Fix the login button', 'en'], ['把 dispatch 的 brief 改短，保留 finish_role 规则', 'zh'],
    ['Rename the "保存" label to "Save" in the settings dialog', 'en'], ['修改src/a.js里的按钮并运行测试。', 'zh'],
    ['```js\nconst x = 1;\n```', null], ['src/a.js https://example.test/x', null], ['', null], ['ログインを直す', 'zh'], ['로그인 수정', 'zh']]) {
    assert.equal(briefLanguage(text), language, text);
  }
  assert.equal(briefLanguage(Buffer.from('修复问题')), 'zh');
  const cwd = temporary(t);
  const zhCard = roleDefinitionText({ name: '后端', definition: { description: '实现服务端接口。', access: 'read' } });
  const enCard = roleDefinitionText({ name: 'Backend', definition: { description: 'Implement server endpoints.', access: 'read' } });
  for (const agent of ['claude', 'codex', 'agy']) for (const small of [false, true]) {
    const render = (task, roleCard) => briefOf({ cwd, agent, readOnly: true, allow: [], small, ...(roleCard && { roleCard }) }, Buffer.from(task)).toString();
    for (const [task, roleCard, language] of [['检查功能。', enCard, 'zh'], ['Check the feature.', zhCard, 'en'],
      ['`npm test`', zhCard, 'zh'], ['`npm test`', enCard, 'en'], ['`npm test`', '', 'en']]) {
      const brief = render(task, roleCard), other = language === 'zh' ? 'en' : 'zh';
      assert.equal(brief.split(reportRules(language)).length, 2, `${agent} small=${small} ${task}`);
      assert.ok(!brief.includes(ROLE_ANSWER_RULE[other]), `${agent} small=${small} ${task} carries one language only`);
    }
  }
  // A resumed run keeps the language its task set, whatever the owner's added words are written in.
  const resumed = briefOf({ cwd, agent: 'codex', allow: [], language: 'en' }, Buffer.from('The owner says: 继续。\n\nGo on with the current task.')).toString();
  assert.ok(resumed.includes(reportRules('en')) && !resumed.includes(ROLE_ANSWER_RULE.zh));
});

test('Claude SDK worker query keeps Bash enabled for read-only roles and removes the old commands switch', t => {
  const cwd = temporary(t);
  const abort = new AbortController();
  t.after(() => abort.abort());
  const opts = queryOptions({ owner: 'dispatch', cwd, readOnly: true, model: 'sonnet', effort: 'high' }, {
    key: 'test-key', executable: 'claude', abort, policy: () => ({ behavior: 'allow' }), canUseTool: async () => ({ behavior: 'allow' }),
  });
  assert.ok(opts.tools.includes('Bash'));
  assert.ok(!opts.disallowedTools.includes('Bash'));
  assert.ok(!opts.disallowedTools.includes('PowerShell'));
  assert.equal(permissionWords('read'), 'read-only');
  assert.equal(permissionWords('scoped'), 'scoped writes');
  assert.equal(permissionWords('all'), 'full project writes');
  const team = resolveTeam(entry, cleanConfig({ roles: { 'x-all': { name: 'All', definition: { description: 'Any file.', access: 'all' } } } }, entry).config, defaults);
  assert.ok(team.authors.includes('x-all'));
});

test('a card asks for a departure from the task in the answer itself, and the fixed rules of a writer stay within 1,600 bytes', t => {
  const cwd = temporary(t), departure = /^State in one sentence of the answer any departure from the task's words or choice between two readings\.$/m;
  const card = options => briefOf({ cwd, agent: 'codex', allow: ['src/a.js'], role: '执行', ledger: path.join(cwd, 'none.md'), ...options }, Buffer.from('Fix a.')).toString();
  for (const text of [card(), card({ small: true }), card({ role: '审查', allow: [], readOnly: true })]) assert.match(text, departure);
  const fixed = card().split(/\n\n(?=# )/), bytes = heading => Buffer.byteLength(fixed.find(part => part.startsWith(heading)));
  assert.ok(bytes('# Standing rules') <= 1600, 'standing rules');
  assert.ok(bytes('# Handing back') + bytes('# Plain replies') <= 1600, `${bytes('# Handing back') + bytes('# Plain replies')} bytes`);
});

test('the card of a checking role bounds its scripts and its time and tells a blocking fault from a suggestion; no other card does', t => {
  const cwd = temporary(t), read = { cwd, agent: 'claude', allow: [], readOnly: true };
  const card = options => briefOf({ ...read, ...options }, Buffer.from('Check a.')).toString();
  for (const text of [card({ role: '审查' }), card({ role: '审查', small: true, roleCard: '# Role: QA' })]) {
    const [section] = /# Checking\n\n[\s\S]*?(?=\n\n# )/.exec(text);
    assert.match(section, /Never sleep or wait for another role\. Keep each script you write to about 10 seconds\./);
    assert.match(section, /Blocking: .*breaks the task's own words or loses data.*else is a suggestion, three at most/);
    assert.match(section, /never start over for a change, name it/);
    assert.match(section, /about 10 minutes, hand back what you have and say what is open/);
  }
  for (const text of [card({ role: '调查' }), card({ role: '执行', readOnly: false, allow: ['src/a.js'] })]) assert.doesNotMatch(text, /# Checking/);
});
