const { test } = require('node:test');
const assert = require('node:assert/strict');
const factory = require('../electron/features/routing/role-defaults.json');
const legacy = require('./fixtures/legacy-report-roles.json');
const { isLegacyDefaultDefinition } = require('../electron/features/routing/role-defaults.cjs');
const { cleanConfig } = require('../electron/features/routing/team-roles.cjs');
const retired = require('../electron/features/routing/retired-roles.json');

// The shipped roles with scoped writes: each carries the same rules against the self-made waste measured in team runs.
const BUILDERS = ['developer', 'frontend', 'backend', 'performance', 'devops', 'gameplay', 'engine-tools', 'tech-art', 'level-content'];
const LEAD_HANDOFF = {
  zh: '- 不在中途发进度消息。交回总指挥时正文只写一两句话，其余放进结构化字段。没有异常时只给总指挥一句话（60 字内），findings 留空，deadEnds 仍填 []。直接答复主人时遵循 Plain replies。',
  en: '- Do not post progress messages. Give the lead one or two sentences and put details in the fields. '
    + 'With no issue, give the lead one short sentence, empty findings and deadEnds: []. Follow Plain replies when answering the owner directly.',
};
// Earlier releases are reconstructed only from the frozen cards and wording below.
const BUILDER_RULES = {
  zh: [
    '- 不在自己那部分测试通过后继续：立即 finish_role，不在临时目录写耗时的穷举、暴力或模糊测试脚本，不做纯格式调整再重测',
    '- 不把约 300 行内的模块拆成多轮零散写：同一轮写出源码和精简测试，每条规格 1–2 个精准断言，测试代码不超过源码篇幅',
    '- 不等别的角色，也不为自检重写别人的部分或写很长的内联替身脚本：需要时在自己的测试文件里按写明的接口放几行假对象，跑不了的列为未验证',
    '- 不写超过约 40 行的一次性检查命令，更长的检查写进可写范围里的测试文件',
    '- 不在中途发进度消息；交回正文只写一两句话，其余放进结构化字段；没有异常时 answer 只写一句（60 字内），findings 留空，deadEnds 仍填 []',
  ],
  en: [
    "- Do not go on once your part's tests pass: call finish_role at once; no slow exhaustive, brute-force or fuzz scripts in temp folders, no format-only edits and reruns",
    '- Do not spread a module of up to ~300 lines over several turns: write its source and lean tests in one turn, 1–2 precise assertions per spec, tests no longer than the source',
    "- Do not wait for other roles, rewrite their parts or write long inline stand-in scripts to self-check: if needed, put a few lines of fakes built to the written interface in your own test file; list what cannot run as unverified",
    '- Do not write one-off check commands over about 40 lines; put longer checks in a test file in scope',
    '- Do not post progress messages; hand back in one or two sentences, the rest in the structured fields; '
      + 'with no issue, answer in one short sentence, leave findings empty and still send deadEnds: []',
  ],
};
// The builder rules as shipped in 1.6.12-beta.23, by index into BUILDER_RULES; null marks a rule added after it.
const BETA23_RULES = {
  zh: ['- 不在自己那部分测试通过后继续：不写穷举或模糊测试脚本，不做纯格式调整再重测', null, undefined, undefined,
    '- 不在中途发进度消息；交回正文只写一两句话，其余放进结构化字段'],
  en: ["- Do not go on once your part's tests pass: no exhaustive or fuzz scripts, no format-only edits and reruns", null, undefined, undefined,
    '- Do not post progress messages; hand back in one or two sentences, the rest in the structured fields'],
};
// A builder's stop rule, [before, now]: it once stopped on any ambiguity, so a minor unstated edge case sent it back empty-handed.
const STOP_RULE = {
  zh: ['缺接口、有歧义、范围不够或同一错误连败两次，立刻停下，在交回工具的 needsDecision 或 needsApproval 里交总指挥裁决，绝不靠猜硬写。',
    '只有缺接口、需求自相矛盾、范围不够或同一错误连败两次这类真正卡住干活的情况，才立刻停下，在交回工具的 needsDecision 或 needsApproval 里交总指挥裁决，不靠猜硬写；'
      + '需求没写明也不违背需求的普通小边界，直接按简单常规做法写完并在 findings 里注明，不要为此空手停工。'],
  en: ['On a missing interface, ambiguity, too narrow a scope or the same error twice, stop at once and put it in finish_role needsDecision or needsApproval for the Orchestrator; never guess.',
    'Only when a missing interface, a contradiction in the brief, too narrow a scope or the same error twice truly blocks the work, stop at once and put it in finish_role needsDecision '
      + 'or needsApproval for the Orchestrator; never guess past it. Settle an unstated minor edge case that breaks no requirement the simple usual way, note it in findings and finish; '
      + 'never stop empty-handed over it.'],
};
function broadStop(id, lang) {
  const { description, access } = legacy[id][lang];
  if (!BUILDERS.includes(id)) return { description, access };
  return { description: description.replace(STOP_RULE[lang][1], STOP_RULE[lang][0]), access };
}
// A builder card as shipped in 1.6.12-beta.23: one turn per small module and the one-sentence clean handback were not there yet.
function beta23(id, lang) {
  const { description, access } = broadStop(id, lang);
  if (!BUILDERS.includes(id)) return { description, access };
  let text = description;
  BUILDER_RULES[lang].forEach((rule, index) => {
    const before = BETA23_RULES[lang][index];
    if (before !== undefined) text = text.replace(before === null ? '\n' + rule : rule, before ?? '');
  });
  return { description: text, access };
}
const BETA23_BUILDER_RULES = Object.fromEntries(Object.entries(BUILDER_RULES).map(([lang, rules]) => [lang,
  rules.map((rule, index) => BETA23_RULES[lang][index] === undefined ? rule : BETA23_RULES[lang][index]).filter(Boolean)]));

// Each later wording paired with the one shipped before it, so the earlier copy is rebuilt and must upgrade silently.
const REWORDED = {
  orchestrator: {
    zh: [
      ['1. 拆解主人目标并按软件或游戏团队选出最少必要角色，明确各角色唯一目标与互不重叠的文件范围',
        '1. 按体量拆解主人目标：一个角色做一个独立模块或约 300 行新代码，不为少开角色把几个大模块交给一个角色，同一席位可同时开多个；明确各角色唯一目标与互不重叠的文件范围'],
      ['2. 在群里直接 @角色 简短交代任务，并行派发互不依赖的角色，只要求做事角色完成简单功能测试',
        '2. 在群里直接 @角色 简短交代任务，接口已写明的部分连同依赖它的部分同批并行派发，只要求做事角色完成简单功能测试'],
      ['5. 整合各角色产出与证据，直接向主人汇报结果、分工、验证结论与残留风险，不罗列改动文件',
        '5. 整合各角色产出，向主人只汇报结论、验证结果和主人必须知道的事，不复述各角色的交回、不罗列改动文件，没有问题时保持很短'],
      ['做完的标准：任务已由对应角色完成并通过与风险匹配的独立检查，已向主人直接汇报结果、分工、验证证据与残留限制。',
        '做完的标准：任务已由对应角色完成并通过与风险匹配的检查，已向主人简短汇报结论、验证结果与残留限制。'],
    ],
    en: [
      ['1. Decompose the goal, pick minimal required roles, and assign disjoint writable file scopes',
        '1. Split the goal by size, one role per module or ~300 new lines (never bundle big modules), with disjoint file scopes'],
      ['2. Assign each @role briefly in the room and dispatch independent roles in parallel (simple checks)',
        '2. Assign each @role briefly in the room; start parts with written interfaces and their dependents in one batch (simple checks)'],
      ['5. Report the outcome, roles used, verification, and open limits directly without listing files',
        '5. Report only the outcome, verification, and what the owner must know, without retelling handbacks or listing files'],
      ['Done when: All required roles have completed and passed risk-matched verification, and the owner has received a complete report with evidence and open limits.',
        'Done when: All required roles have completed and passed risk-matched verification, and the owner has received a short report of the outcome, evidence, and open limits.'],
    ],
  },
  developer: {
    zh: [['3. 执行简单功能测试（改到的功能跑通一次、为新行为写的几条测试与类型检查通过）',
      '3. 执行简单功能测试（改到的功能跑通一次、为新行为写的几条测试通过；项目配了 TypeScript（有 tsconfig 或类型检查脚本）才做类型检查）']],
    en: [['3. Run simple functional checks (exercise changed flow once; pass new behavior tests)',
      '3. Run simple functional checks (exercise changed flow once; pass new behavior tests; typecheck only if the project has a tsconfig or typecheck script)']],
  },
  frontend: {
    zh: [
      ['3. 执行简单功能测试（类型检查通过、新增组件/状态单测通过、核心交互跑通一次）',
        '3. 执行简单功能测试（新增组件/状态单测通过、核心交互跑通一次；项目配了 TypeScript（有 tsconfig 或类型检查脚本）才做类型检查）'],
      ['做完的标准：允许范围内的界面与交互实现已完成并符合设计及无障碍要求，类型检查与简单功能测试已通过。',
        '做完的标准：允许范围内的界面与交互实现已完成并符合设计及无障碍要求，简单功能测试已通过（项目配了 TypeScript 时含类型检查）。'],
    ],
    en: [
      ['3. Run simple functional checks (typecheck, new behavior tests, one flow pass)',
        '3. Run simple functional checks (new behavior tests, one flow pass; typecheck only if the project has a tsconfig or typecheck script)'],
      ['Done when: Scoped UI changes satisfy design and accessibility specs, and typecheck plus simple functional checks pass.',
        'Done when: Scoped UI changes satisfy design and accessibility specs, and simple functional checks pass (with typecheck when the project uses TypeScript).'],
    ],
  },
  backend: {
    zh: [
      ['3. 执行简单功能测试（改动接口或迁移跑通一次、新增行为单测与类型检查通过）',
        '3. 执行简单功能测试（改动接口或迁移跑通一次、新增行为单测通过；项目配了 TypeScript（有 tsconfig 或类型检查脚本）才做类型检查）'],
      ['做完的标准：允许范围内的服务、接口或数据迁移已完成且符合契约，改动路径的简单功能测试与类型检查已通过。',
        '做完的标准：允许范围内的服务、接口或数据迁移已完成且符合契约，改动路径的简单功能测试已通过（项目配了 TypeScript 时含类型检查）。'],
    ],
    en: [
      ['3. Run simple functional checks (exercise changed endpoint/migration and new tests)',
        '3. Run simple functional checks (exercise changed endpoint/migration and new tests; typecheck only if the project has a tsconfig or typecheck script)'],
      ['Done when: Scoped service, API, and migration changes satisfy contracts and pass typecheck plus simple functional checks.',
        'Done when: Scoped service, API, and migration changes satisfy contracts and pass simple functional checks (with typecheck when the project uses TypeScript).'],
    ],
  },
};

// Each role's collaboration line before roles stopped conferring, [zh, en]: every shipped copy named roles it took work from
// and handed to.
const COLLABORATION = {
  orchestrator: ['协作：从主人、审查、测试、游戏测试、安全接活，结果交给主人、产品、游戏策划、架构师、开发、玩法程序。',
    'Collaboration: takes work from Owner, Reviewer, QA Tester, Game QA, Security; hands to Owner, Product, Game Design, Architect, Developer, Gameplay Dev.'],
  product: ['协作：从总指挥接活，结果交给架构师、设计师、开发、前端。',
    'Collaboration: takes work from Orchestrator; hands to Architect, Designer, Developer, Frontend.'],
  architect: ['协作：从总指挥、产品、游戏策划接活，结果交给开发、后端、玩法程序、引擎工具、运维、审查。',
    'Collaboration: takes work from Orchestrator, Product, Game Design; hands to Developer, Backend, Gameplay Dev, Engine Tools, DevOps, Reviewer.'],
  designer: ['协作：从产品、游戏策划接活，结果交给开发、前端、技术美术、测试。',
    'Collaboration: takes work from Product, Game Design; hands to Developer, Frontend, Tech Art, QA Tester.'],
  developer: ['协作：从总指挥、产品、架构师、设计师接活，结果交给审查、测试、安全、性能。',
    'Collaboration: takes work from Orchestrator, Product, Architect, Designer; hands to Reviewer, QA Tester, Security, Performance.'],
  reviewer: ['协作：从架构师、开发、前端、后端、玩法程序、引擎工具接活，结果交给总指挥。',
    'Collaboration: takes work from Architect, Developer, Frontend, Backend, Gameplay Dev, Engine Tools; hands to Orchestrator.'],
  qa: ['协作：从设计师、开发、前端、后端、运维、性能接活，结果交给总指挥。',
    'Collaboration: takes work from Designer, Developer, Frontend, Backend, DevOps, Performance; hands to Orchestrator.'],
  devops: ['协作：从架构师、引擎工具接活，结果交给测试、安全。',
    'Collaboration: takes work from Architect, Engine Tools; hands to QA Tester, Security.'],
  security: ['协作：从开发、后端、运维接活，结果交给总指挥。',
    'Collaboration: takes work from Developer, Backend, DevOps; hands to Orchestrator.'],
  frontend: ['协作：从产品、设计师、后端接活，结果交给审查、测试。',
    'Collaboration: takes work from Product, Designer, Backend; hands to Reviewer, QA Tester.'],
  backend: ['协作：从架构师接活，结果交给前端、玩法程序、审查、测试、安全、性能。',
    'Collaboration: takes work from Architect; hands to Frontend, Gameplay Dev, Reviewer, QA Tester, Security, Performance.'],
  performance: ['协作：从开发、后端、玩法程序、技术美术接活，结果交给测试、游戏测试。',
    'Collaboration: takes work from Developer, Backend, Gameplay Dev, Tech Art; hands to QA Tester, Game QA.'],
  'game-designer': ['协作：从总指挥接活，结果交给架构师、设计师、玩法程序、技术美术、关卡内容、游戏测试。',
    'Collaboration: takes work from Orchestrator; hands to Architect, Designer, Gameplay Dev, Tech Art, Level Design, Game QA.'],
  gameplay: ['协作：从总指挥、游戏策划、架构师、引擎工具、后端接活，结果交给关卡内容、审查、游戏测试、性能。',
    'Collaboration: takes work from Orchestrator, Game Design, Architect, Engine Tools, Backend; hands to Level Design, Reviewer, Game QA, Performance.'],
  'engine-tools': ['协作：从架构师接活，结果交给玩法程序、技术美术、关卡内容、审查、游戏测试、运维。',
    'Collaboration: takes work from Architect; hands to Gameplay Dev, Tech Art, Level Design, Reviewer, Game QA, DevOps.'],
  'game-qa': ['协作：从游戏策划、玩法程序、引擎工具、技术美术、关卡内容、性能接活，结果交给总指挥。',
    'Collaboration: takes work from Game Design, Gameplay Dev, Engine Tools, Tech Art, Level Design, Performance; hands to Orchestrator.'],
  'tech-art': ['协作：从游戏策划、设计师、引擎工具接活，结果交给关卡内容、游戏测试、性能。',
    'Collaboration: takes work from Game Design, Designer, Engine Tools; hands to Level Design, Game QA, Performance.'],
  'level-content': ['协作：从游戏策划、玩法程序、引擎工具、技术美术接活，结果交给游戏测试。',
    'Collaboration: takes work from Game Design, Gameplay Dev, Engine Tools, Tech Art; hands to Game QA.'],
  'concept-art': ['协作：从总指挥、产品、设计师、游戏策划接活，结果交给设计师、前端、技术美术。',
    'Collaboration: takes work from Orchestrator, Product, Designer, Game Design; hands to Designer, Frontend, Tech Art.'],
};

function previous(id, lang) {
  const { description, access } = beta23(id, lang);
  let text = description;
  if (BUILDERS.includes(id)) for (const rule of BETA23_BUILDER_RULES[lang]) text = text.replace('\n' + rule, '');
  for (const [before, now] of REWORDED[id]?.[lang] ?? []) text = text.replace(now, before);
  text = text.replace(/^(?:协作：|Collaboration: ).*$/m, COLLABORATION[id][lang === 'zh' ? 0 : 1]);
  return { description: text, access };
}

test('every builder role carries the rules against self-made waste in both languages, after its other Do-not items', () => {
  for (const id of BUILDERS) for (const lang of ['zh', 'en']) {
    const { description, access } = factory[id][lang];
    assert.equal(access, 'scoped', `${id}.${lang}`);
    const lines = description.split('\n');
    const head = lines.indexOf(lang === 'zh' ? '不要做：' : 'Do not:'), next = lines.indexOf(lang === 'zh' ? '做法：' : 'Workflow:');
    assert.deepEqual(lines.slice(next - BUILDER_RULES[lang].length, next), [...BUILDER_RULES[lang].slice(0, -1), LEAD_HANDOFF[lang]], `${id}.${lang}`);
    assert.ok(head > 0 && head < next - BUILDER_RULES[lang].length, `${id}.${lang} keeps its own Do-not items first`);
  }
});

test('a builder typechecks only a TypeScript project, and the orchestrator splits by size and reports briefly', () => {
  for (const id of BUILDERS) for (const lang of ['zh', 'en']) {
    for (const line of factory[id][lang].description.split('\n').filter(line => /类型检查|typecheck/i.test(line) && !/^- /.test(line))) {
      assert.match(line, /TypeScript|tsconfig/, `${id}.${lang}: ${line}`);
    }
  }
  for (const lang of ['zh', 'en']) {
    const text = factory.orchestrator[lang].description;
    assert.doesNotMatch(text, /最少必要|minimal required|分工、验证|roles used/, lang);
    assert.match(text, lang === 'zh' ? /约 300 行新代码/ : /~300 new lines/, lang);
    assert.match(text, lang === 'zh' ? /不复述各角色的交回/ : /without retelling handbacks/, lang);
    assert.doesNotMatch(text, /互不依赖|independent roles/, `${lang}: dependents start with what they use`);
  }});

test('the definitions shipped before these rules still upgrade silently', () => {
  for (const id of Object.keys(factory)) for (const lang of ['zh', 'en']) {
    const before = previous(id, lang);
    assert.notEqual(before.description, factory[id][lang].description, `${id}.${lang} changed`);
    assert.equal(isLegacyDefaultDefinition(id, before), true, `${id}.${lang}`);
    assert.equal(isLegacyDefaultDefinition(id, factory[id][lang]), false, `${id}.${lang} current`);
  }
});

test('builder cards shipped in 1.6.12-beta.23 upgrade silently to one turn per small module and a one-sentence clean handback', () => {
  for (const id of BUILDERS) for (const lang of ['zh', 'en']) {
    const before = beta23(id, lang);
    assert.notEqual(before.description, factory[id][lang].description, `${id}.${lang} changed`);
    assert.equal(isLegacyDefaultDefinition(id, before), true, `${id}.${lang}`);
  }
});

test('roles take work only from the orchestrator and never confer; builders make the smallest change and stop to escalate', () => {
  for (const [id, locales] of Object.entries(factory)) for (const lang of ['zh', 'en']) {
    const line = locales[lang].description.split('\n').find(text => /^(?:协作：|Collaboration: )/.test(text));
    assert.doesNotMatch(line, /结果交给(?!总指挥)|hands to (?!Orchestrator)/, `${id}.${lang}: ${line}`);
    if (id === 'orchestrator') {
      assert.match(line, lang === 'zh' ? /没有商量通道.*协调与设计决断由你做.*接口与精确可改文件/ : /no channel to each other.*design decision is yours.*exact interfaces and files/);
      continue;
    }
    assert.match(line, lang === 'zh' ? /只听总指挥分派、只交回总指挥，不与其他角色商量/ : /only from the Orchestrator and hands back only to it; never confers/, `${id}.${lang}`);
    if (!BUILDERS.includes(id)) continue;
    assert.match(line, lang === 'zh' ? /最小直接实现，不过度设计、不自造多余抽象、不做未要求的重构或扩范围/
      : /smallest direct change .* no over-design, extra abstractions, unrequested refactors or scope growth/, `${id}.${lang}`);
    assert.match(line, /needsDecision 或 needsApproval|needsDecision or needsApproval/, `${id}.${lang}`);
    assert.ok(line.includes(STOP_RULE[lang][1]), `${id}.${lang} stops only when blocked and settles a minor edge case itself`);
  }
});

test('builder cards that stopped on any ambiguity upgrade silently to the narrower stop rule', () => {
  for (const id of BUILDERS) for (const lang of ['zh', 'en']) {
    const before = broadStop(id, lang);
    assert.notEqual(before.description, factory[id][lang].description, `${id}.${lang} changed`);
    assert.equal(isLegacyDefaultDefinition(id, before), true, `${id}.${lang}`);
  }
});

// The two lines of the Product card that forbade every command, as shipped before: a CLI that reads files by commands read nothing.
const READING = {
  zh: ['命令只用来读取或搜索项目；不运行构建、测试、安装、启动或会改动任何东西的命令。', '不要运行命令。', '不直接修改仓库文件', '不直接修改仓库文件、不执行终端命令'],
  en: ['Use commands only to read or search the project; run none that build, test, install, start or change anything.', 'Do not run commands.',
    'Do not edit files or write code', 'Do not edit files, write code, or execute terminal commands'],
};
const NO_COMMANDS = ['orchestrator', 'product', 'designer', 'game-designer', 'concept-art', 'researcher', 'docs'];

test('no shipped role is told to run no command: those that only read may read and search by commands', () => {
  const all = { ...factory, ...Object.fromEntries(Object.entries(retired).map(([id, role]) => [id, role.definition])) };
  for (const [id, locales] of Object.entries(all)) for (const lang of ['zh', 'en']) {
    const { description } = locales[lang];
    assert.doesNotMatch(description, /不要运行命令|不执行终端命令|(?:run|execute) (?:shell |terminal )?commands(?! that)/i, `${id}.${lang}`);
    assert.equal(description.endsWith('\n' + READING[lang][0]), NO_COMMANDS.includes(id), `${id}.${lang}`);
  }
});

test('a saved role or copy with the old text gets the new one and keeps its access; a text the owner changed stays', () => {
  const entry = { seats: ['orchestrator', 'product'], library: [], roles: [] };
  for (const lang of ['zh', 'en']) {
    const [now, before, nowRule, beforeRule] = READING[lang], current = factory.product[lang];
    const old = { ...current, description: current.description.replace(now, before).replace(nowRule, beforeRule) };
    const own = { ...old, description: old.description + '\nMy rule.' };
    const read = definition => cleanConfig({ roles: { product: { definition }, 'x-one': { name: 'One', from: 'product', definition },
      'x-two': { name: 'Two', definition } } }, entry, [], { stored: true }).config.roles;
    const upgraded = read(old), kept = read(own);
    assert.equal(upgraded.product?.definition, undefined, 'the role follows the shipped text');
    for (const id of ['x-one', 'x-two']) assert.deepEqual(upgraded[id].definition, current, `${id}.${lang}`);
    for (const id of ['product', 'x-one', 'x-two']) assert.deepEqual(kept[id].definition, own, `${id}.${lang}`);
    assert.equal(read({ ...old, access: 'scoped' })['x-one'].definition.access, 'scoped');
  }
});
