const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRunFacts } = require('../electron/app/run-facts.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { guideMetadata } = require('../electron/features/routing/guide-format.cjs');
const { renderRoutingGuide } = require('../electron/features/routing/guide-render.cjs');
const { cleanConfig, resolveTeam, V1_DEFAULT_SEATS } = require('../electron/features/routing/team-roles.cjs');
const { roleIds, retiredRole } = require('../electron/features/routing/role-defaults.cjs');
const { normalizeRoleDefinition } = require('../electron/features/routing/role-definition.mjs');
const { readRouting } = require('../electron/features/routing/project-routing.cjs');
const modelSeats = require('../electron/features/routing/model-seats.cjs');
const factory = require('../electron/features/routing/role-defaults.json');

const guideFile = path.resolve(__dirname, '../resources/routing/model-routing.md');
const text = fs.readFileSync(guideFile, 'utf8');
const entry = guideMetadata(text, 'model-routing');
const installed = { claude: true, codex: true };
const catalog = modelSeats.catalog(installed, [{ model: 'gpt-6.2-sol', fast: true }]);
const defaults = modelSeats.defaultsFor(installed, catalog, roleIds(entry));
const defaultSeats = ['orchestrator'];
const v1DefaultSeats = ['orchestrator', ...V1_DEFAULT_SEATS];
const gameLibrary = ['game-designer', 'gameplay', 'engine-tools', 'game-qa', 'tech-art', 'level-content'];
const retired = ['researcher', 'desktop', 'database', 'ai', 'docs', 'a11y'];
const seat = model => ({ model, effort: 'high' });
const role = (info, id) => info.roles.find(row => row.id === id);

function fixture(t) {
  const output = path.resolve(__dirname, '../.test-output');
  fs.mkdirSync(output, { recursive: true });
  const root = fs.mkdtempSync(path.join(output, 'role-lineup-'));
  const dataDir = path.join(root, 'profile'), project = { id: 'project', path: path.join(root, 'project') };
  fs.mkdirSync(project.path);
  initMemoryTestGit(project.path);
  const agents = { claude: { installed: true }, codex: { installed: true } };
  const options = { dataDir, guideFile, getProjects: () => [project], getAgents: () => agents };
  const stores = [];
  const open = overrides => { const store = new RoutingStore({ ...options, ...overrides }); stores.push(store); return store; };
  t.after(() => {
    for (const store of stores) store.close();
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(output));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = path.join(project.path, '.agentrix', 'routing.json');
  fs.mkdirSync(path.dirname(file));
  return { open, project, file, settings: path.join(dataDir, 'routing-settings.json') };
}

function writeLegacy(file, config) {
  const bytes = JSON.stringify({ format: 'agentrix-routing', version: 1, ...config }, null, 2);
  fs.writeFileSync(file, bytes);
  return bytes;
}

test('the 18 factory roles have complete valid bilingual definitions', () => {
  const ids = [...v1DefaultSeats, 'devops', 'security', 'frontend', 'backend', 'performance', ...gameLibrary, 'concept-art'];
  assert.equal(ids.length, 19);
  assert.equal(entry.gameSeats, undefined);
  assert.deepEqual(Object.keys(factory).sort(), ids.sort());
  assert.deepEqual([...entry.seats, ...entry.library].sort(), ids);
  for (const id of ids) for (const lang of ['zh', 'en']) {
    assert.deepEqual(normalizeRoleDefinition(factory[id][lang]), { definition: factory[id][lang] }, id + '.' + lang);
  }
  assert.equal(factory['game-qa'].en.access, 'read');
  for (const id of ['reviewer', 'architect', 'product', 'designer', 'game-designer', 'concept-art']) {
    for (const language of ['en', 'zh']) {
      assert.equal(factory[id][language].access, 'read');
    }
  }
  for (const id of ['product', 'designer', 'game-designer', 'concept-art']) {
    assert.match(factory[id].zh.description, /\n命令只用来读取或搜索项目；不运行构建、测试、安装、启动或会改动任何东西的命令。$/);
    assert.match(factory[id].en.description, /\nUse commands only to read or search the project; run none that build, test, install, start or change anything\.$/);
  }
  for (const id of ['reviewer', 'architect', 'qa', 'game-qa', 'developer', 'backend']) {
    assert.doesNotMatch(factory[id].zh.description, /不要运行命令|命令只用来读取/);
    assert.doesNotMatch(factory[id].en.description, /Do not run commands|Use commands only to read/);
  }
});

test('fresh projects default to orchestrator only without creating a routing file and ignore legacy preset fields', t => {
  const { open, project, file, settings } = fixture(t), store = open();
  assert.equal(store.seedProjectRouting(project), false);
  assert.equal(fs.existsSync(file), false);
  const info = store.seatsInfo(project.id);
  assert.equal(info.routing.state, 'absent');
  assert.equal(info.routing.layer, 'template');
  assert.equal(info.conductor, false);
  assert.equal(Object.hasOwn(info, 'preset'), false);
  assert.equal(info.config, null);
  assert.equal(Object.hasOwn(info.template, 'preset'), false);
  assert.deepEqual(info.seats, defaultSeats);
  for (const id of retired) assert.equal(role(info, id), undefined);
  for (const id of [...V1_DEFAULT_SEATS, 'devops', 'security', 'frontend', 'backend', 'performance', ...gameLibrary, 'concept-art']) {
    assert.equal(role(info, id).source, 'library');
    assert.equal(role(info, id).enabled, false);
  }
  assert.equal(store.setRouting('project', project.id, {
    roles: { architect: { enabled: true, ...seat('haiku') }, gameplay: { enabled: true } },
  }, info.routing.digest).ok, true);
  const document = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(document.version, 2);
  assert.equal(Object.hasOwn(document, 'preset'), false);
  assert.equal(store.seatsInfo(project.id).effective.architect.model, 'haiku');
  assert.equal(role(store.seatsInfo(project.id), 'gameplay').enabled, true);

  for (const legacyPreset of ['software', 'game', 'other']) {
    const cleaned = cleanConfig({ roles: {}, preset: legacyPreset }, entry, catalog);
    assert.deepEqual(cleaned, { config: { roles: {} }, ignored: [] });
    assert.equal(Object.hasOwn(cleaned.config, 'preset'), false);
  }

  // Legacy trusted files and stored templates carrying preset stay trusted, strip preset, and omit preset on save.
  const legacyFile = { preset: 'game', roles: { architect: seat('haiku'), devops: seat('sonnet') } };
  writeLegacy(file, legacyFile);
  const parsed = readRouting(project.path, entry, catalog, defaults);
  assert.equal(parsed.error, undefined);
  assert.deepEqual(parsed.ignored, []);
  assert.equal(Object.hasOwn(parsed.config, 'preset'), false);
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({
    routing: { template: { preset: 'game', roles: {} }, trust: { [project.id]: { digest: parsed.digest, config: legacyFile } } },
  }));
  const migrated = open(), loaded = migrated.seatsInfo(project.id);
  assert.equal(loaded.routing.state, 'trusted');
  assert.equal(Object.hasOwn(loaded, 'preset'), false);
  assert.equal(Object.hasOwn(loaded.template, 'preset'), false);
  assert.equal(Object.hasOwn(loaded.config, 'preset'), false);
  assert.deepEqual(loaded.seats, v1DefaultSeats);
  assert.equal(role(loaded, 'devops').enabled, false);
  assert.equal((migrated.setRouting('project', project.id, loaded.config, loaded.routing.digest)).ok, true);
  const resaved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(resaved.version, 2);
  assert.equal(Object.hasOwn(resaved, 'preset'), false);
  assert.deepEqual(resaved.roles.devops, { enabled: false, ...seat('sonnet') });
  assert.equal(role(open().seatsInfo(project.id), 'devops').enabled, false);
});

test('enabling game library roles renders their provider defaults and game testing instructions', () => {
  const { roles, effective: map } = resolveTeam(entry, { roles: {
    architect: { enabled: true }, reviewer: { enabled: true },
    'game-designer': { enabled: true }, gameplay: { enabled: true }, 'engine-tools': { enabled: true }, 'game-qa': { enabled: true },
  } }, defaults);
  const rendered = renderRoutingGuide(text, { roles, map, installed, catalog });
  const [, table, , library] = rendered.split(/<!-- \/?agentrix:(?:team|library) -->/);
  const tableIds = [...table.matchAll(/^\| ([a-z][a-z-]*) \|/gm)].map(match => match[1]);
  assert.deepEqual(tableIds, ['orchestrator', 'architect', 'reviewer', 'game-designer', 'gameplay', 'engine-tools', 'game-qa']);
  assert.match(table, /\| gameplay \| Gameplay Dev .*\| gpt-6\.2-sol /);
  assert.match(table, /\| game-qa \| Game QA .*\| sonnet /);
  assert.doesNotMatch(table, /^\| qa \|/m);
  assert.doesNotMatch(library, /^\| game-qa \|/m);
  assert.match(rendered, /Use QA Tester for software and Game QA for games/);
  assert.match(rendered, /A worker does its own task and does not start another worker/);
});

test('retired seats survive explicit enablement and model changes while untouched retired seats leave the order on save', t => {
  const { project, file, open } = fixture(t);
  const bytes = writeLegacy(file, {
    roles: { researcher: {}, desktop: { enabled: true }, database: seat('haiku'), ai: { enabled: false } },
    order: ['researcher', 'ai', 'database', 'product'],
  });
  const store = open();
  const pending = store.seatsInfo(project.id);
  assert.deepEqual(store.resolveRouting(project.id, 'apply', pending.routing.digest), { ok: true });
  const info = store.seatsInfo(project.id);
  assert.deepEqual(role(info, 'desktop').deprecated, { replacement: 'backend' });
  assert.equal(role(info, 'desktop').name, retiredRole('desktop').name.zh);
  assert.equal(role(info, 'desktop').definition.access, retiredRole('desktop').definition.zh.access);
  assert.equal(role(info, 'desktop').enabled, true);
  assert.deepEqual(info.effective.database, seat('haiku'));
  assert.equal(role(info, 'researcher'), undefined);
  assert.equal(role(info, 'ai'), undefined);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  assert.equal((store.setRouting('project', project.id, info.config, info.routing.digest)).ok, true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.version, 2);
  assert.equal(Object.hasOwn(saved, 'preset'), false);
  assert.deepEqual(saved.roles, {
    ...Object.fromEntries(V1_DEFAULT_SEATS.map(id => [id, { enabled: true }])),
    desktop: { enabled: true }, database: { enabled: true, ...seat('haiku') },
  });
  assert.ok(saved.order.includes('database'));
  assert.ok(!saved.order.some(id => id === 'researcher' || id === 'ai'));
});

test('legacy copy sources fill missing definitions and detach on save with their model and freshness intact', t => {
  const { project, file, open } = fixture(t);
  const bytes = writeLegacy(file, { roles: {
    'x-docs': { from: 'docs', name: 'Build Notes', duty: 'Explain builds', outputs: 'Build guide' },
    'x-research': { from: 'researcher', name: 'Lab Review' },
    'x-unnamed': { name: 'Design Notes', duty: 'Guide the design' },
    'x-long': { from: 'researcher', name: 'Long Duty', duty: 'Inspect the build. '.repeat(7).trim() },
  } });
  const store = open(), candidate = store.seatsInfo(project.id, null, true).routing.review;
  assert.deepEqual(store.resolveRouting(project.id, 'apply', candidate.digest), { ok: true });
  const info = store.seatsInfo(project.id);
  assert.equal(role(info, 'x-docs').definition.description.split('\n')[0], 'Explain builds');
  assert.match(role(info, 'x-docs').definition.description, /Build guide/);
  assert.equal(role(info, 'x-docs').definition.access, retiredRole('docs').definition.zh.access);
  assert.match(role(info, 'x-unnamed').definition.description, /通读相关模块边界与现有实现/);
  assert.equal(info.effective['x-research'].model, 'sonnet');
  assert.ok(!info.seats.includes('docs'));
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  assert.equal((store.setRouting('project', project.id, info.config, info.routing.digest)).ok, true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')), current = store.seatsInfo(project.id);
  assert.equal(saved.roles['x-docs'].from, undefined);
  assert.equal(saved.roles['x-research'].from, undefined);
  assert.equal(saved.roles['x-long'].from, undefined);
  assert.equal(role(current, 'x-long').definition.description, role(info, 'x-long').definition.description);
  assert.equal(role(current, 'x-long').definition.access, role(info, 'x-long').definition.access);
  assert.deepEqual(current.effective, info.effective);
  assert.deepEqual(current.seats, info.seats);
});

test('stored relationships migrate all six retired IDs, deduplicate, and enforce the link limit', t => {
  const { project, file } = fixture(t);
  const definition = {
    objective: '制定架构边界。',
    upstream: [...retired, 'backend', 'product', 'owner', 'reviewer', 'designer'],
    downstream: ['a11y', 'qa', 'docs', 'developer'],
    doNot: ['不直接修改项目文件'], inputs: ['架构目标'], workflow: ['通读代码'], output: '输出方案。',
    tools: { write: 'none', commands: true }, doneWhen: '方案定稿。', escalateWhen: ['前提冲突'],
  };
  const bytes = writeLegacy(file, { roles: { architect: { definition }, 'x-links': { name: 'Linked Role', definition } } });
  const { config, error } = readRouting(project.path, entry, catalog, defaults);
  assert.equal(error, undefined);
  for (const id of ['architect', 'x-links']) {
    assert.match(config.roles[id].definition.description, /协作：从架构师、后端、开发、测试、产品、主人接活，结果交给测试、开发。/);
    assert.doesNotMatch(config.roles[id].definition.description, /研究|桌面端|数据库|人工智能|文档|无障碍|设计师/);
    assert.equal(config.roles[id].definition.access, 'read');
  }
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
});

test('library moves and retired definition migration keep trusted legacy files active across restart', t => {
  const { project, file, settings, open } = fixture(t);
  const config = { roles: { researcher: {}, devops: seat('haiku'), security: { enabled: true },
    'x-research': { name: 'Build Study', duty: 'Inspect builds' } } };
  const bytes = writeLegacy(file, config);
  const { digest } = readRouting(project.path, entry, catalog, defaults);
  const cached = structuredClone(config);
  cached.roles['x-research'].definition = { ...retiredRole('researcher').definition.zh, objective: 'Inspect builds' };
  fs.mkdirSync(path.dirname(settings));
  fs.writeFileSync(settings, JSON.stringify({ routing: { trust: { [project.id]: { digest, config: cached } }, local: { ssh: config } } }));
  const store = open();
  for (const current of [store, open()]) {
    const info = current.seatsInfo(project.id, null, true);
    assert.equal(info.routing.state, 'trusted');
    assert.equal(current.seedProjectRouting(project), false);
    assert.equal(info.effective.devops.model, 'haiku');
    assert.equal(role(info, 'security').enabled, true);
    assert.equal(role(info, 'researcher'), undefined);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  }
  const info = store.seatsInfo(project.id);
  const disabled = { ...info.config, roles: { ...info.config.roles, devops: seat('haiku') } };
  assert.equal((store.setRouting('project', project.id, disabled, digest)).ok, true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.hasOwn(saved, 'preset'), false);
  assert.deepEqual(saved.roles.devops, { enabled: false, ...seat('haiku') });
  assert.equal(role(store.seatsInfo(project.id), 'devops').enabled, false);
  assert.equal(role(store.seatsInfo(project.id), 'security').enabled, true);
});

test('history keeps unconfigured DevOps and Security enabled without changing the trusted file', t => {
  const { project, file, open } = fixture(t);
  const unrelated = { ...project, id: 'other', path: path.join(path.dirname(project.path), 'other') };
  fs.mkdirSync(unrelated.path);
  initMemoryTestGit(unrelated.path);
  const db = openMemoryDb(resolveDbPath(project.path, { create: true }).dbPath);
  assert.equal(db.available, true);
  try {
    const writer = createMemoryWriter(db);
    for (const id of ['devops', 'security', 'researcher']) {
      const { task_id } = writer.planTask({ title: 'Prior ' + id });
      assert.ok(writer.createRun({ task_id, seat: id, agent: 'claude', started_at: 20 }).run_id);
    }
  } finally { db.close(); }

  assert.equal((open().setRouting('project', project.id, { roles: {} }, null)).ok, true);
  const bytes = fs.readFileSync(file, 'utf8');
  const openWithHistory = () => open({ getUsedSeats: createRunFacts({}).readUsedSeats, getProjects: () => [project, unrelated] });
  const store = openWithHistory(), info = store.seatsInfo(project.id);
  assert.equal(info.routing.state, 'trusted');
  assert.deepEqual(info.config.roles, { devops: { enabled: true }, security: { enabled: true } });
  assert.ok(info.effective.devops && info.effective.security);
  assert.equal(role(info, 'researcher'), undefined);
  assert.equal(role(store.seatsInfo(unrelated.id), 'devops').enabled, false);
  assert.equal(role(store.seatsInfo(), 'security').enabled, false);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);

  // The dialog omits a library role it has disabled and keeps other enabled roles in the payload.
  const disabled = { roles: { security: { enabled: true } } };
  assert.equal((store.setRouting('project', project.id, disabled, info.routing.digest)).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).roles, { devops: { enabled: false }, security: { enabled: true } });
  const reopened = openWithHistory().seatsInfo(project.id);
  assert.equal(reopened.routing.state, 'trusted');
  assert.equal(role(reopened, 'devops').enabled, false);
  assert.equal(role(reopened, 'security').enabled, true);
});

test('concept-art defaults to Codex when installed and falls back smoothly without Codex', () => {
  const both = resolveTeam(entry, { roles: { developer: seat('sonnet'), 'concept-art': { enabled: true } } }, defaults);
  assert.deepEqual(both.effective['concept-art'], { model: 'gpt-6.2-sol', effort: 'high', fast: true });
  assert.equal(both.roles.find(item => item.id === 'concept-art').inherits, undefined);
  assert.equal(both.roles.find(item => item.id === 'concept-art').definition.access, 'read');

  const claudeOnly = { claude: true, codex: false };
  const claudeCatalog = modelSeats.catalog(claudeOnly, []);
  const claudeAll = modelSeats.defaultsFor(claudeOnly, claudeCatalog, roleIds(entry));
  const claudeSeats = modelSeats.defaultsFor(claudeOnly, claudeCatalog, entry.seats);
  assert.deepEqual(resolveTeam(entry, { roles: { 'concept-art': { enabled: true } } }, claudeAll).effective['concept-art'], seat('opus'));
  assert.deepEqual(resolveTeam(entry, { roles: { 'concept-art': { enabled: true } } }, claudeSeats).effective['concept-art'], seat('sonnet'));

  const codexOnly = { claude: false, codex: true };
  const codexDefaults = modelSeats.defaultsFor(codexOnly, modelSeats.catalog(codexOnly, []), roleIds(entry));
  assert.deepEqual(resolveTeam(entry, { roles: { 'concept-art': { enabled: true } } }, codexDefaults).effective['concept-art'],
    { model: 'gpt-6.1-sol', effort: 'high', fast: true });
});

test('untouched legacy JSON definitions on the four verification roles upgrade automatically without breaking trust', t => {
  const { project, file, settings, open } = fixture(t);
  const legacyQaZh = {
    objective: '执行完备的功能回归、守卫检查、边界与多环境验证并核对真实数据，输出可复现的 JSON 测试报告。',
    upstream: ['designer', 'developer', 'frontend', 'backend', 'devops', 'performance'], downstream: ['orchestrator'],
    doNot: [
      '不修改任何产品源码或配置文件，发现问题只记录并退回负责角色',
      '不跳过回归套件、边界场景、真实数据核对或无障碍/键盘检查',
      '不因做事角色已做过简单功能测试就免除独立完备验证',
      '不执行会干扰主人真实运行会话、剪贴板或外部生产环境的破坏性操作',
      '不输出缺少复现步骤、实际结果或命令证据的模糊缺陷报告',
    ],
    inputs: ['产品验收标准、设计师界面/无障碍规范与改动摘要', '相关做事角色交回的改动范围与简单测试说明', '项目测试套件、类型/构建守卫脚本与真实样例数据'],
    workflow: [
      '根据验收标准与改动影响面制定回归矩阵（核心路径、边界异常、无障碍/评测项与多环境）',
      '在隔离环境下依次运行自动化回归、全量守卫/类型构建检查与受影响的集成验证',
      '用真实样例数据与界面/接口边界输入核对实际输出，记录全部失败用例与复现步骤',
      '严格按 JSON 契约输出测试报告与放行结论，将缺陷指明责任角色并交回总指挥',
    ],
    output: '```json\n{\n  "status": "pass | fail | blocked",\n  "summary": "用自然人话一句话直说验收结论（不堆砌无关代码、变量/函数/字段/接口名、长命令行或文件路径）",\n'
      + '  "checks": [\n    { "name": "检查项", "command": "执行命令", "result": "pass | fail | skipped" }\n  ],\n  "issues": [\n    {\n'
      + '      "severity": "blocker | major | minor",\n      "ownerRole": "责任角色ID",\n      "repro": "复现步骤",\n      "expected": "预期",\n      "actual": "实际"\n    }\n  ]\n}\n```',
    tools: { write: 'none', commands: true },
    doneWhen: '回归、守卫、边界与真实数据核对已全部执行完毕，每个检查项均有结果证据，且 JSON 测试报告已清晰列出缺陷与责任角色。',
    escalateWhen: ['测试环境损坏、依赖缺失或外部服务不可用导致关键用例无法执行', '验收标准缺失或与现有系统行为矛盾，无法判定预期结果', '发现与本次改动无关但阻断发布的既有严重缺陷'],
  };
  const legacyReviewerEn = {
    objective: 'Independently audit code diffs for correctness, architecture compliance, and risk, returning actionable JSON findings.',
    upstream: ['architect', 'developer', 'frontend', 'backend', 'gameplay', 'engine-tools'], downstream: ['orchestrator'],
    doNot: [
      'Do not edit project files. Run only commands that leave files unchanged.',
      'Do not replace QA by running regression suites or dynamic tests',
      'Do not report speculative issues without exact file and line proof',
      'Do not trust author summaries without reading the actual diff',
      'Do not omit blockers such as crashes, races, leaks, or data loss',
    ],
    inputs: [
      'Code diff and full surrounding context of touched files',
      'Architecture boundaries, interface contracts, and code standards',
      'Task goals and acceptance bounds (independent of author verdict)',
    ],
    workflow: [
      'Inspect the full diff and surrounding module context against architecture contracts',
      'Check logic bugs, edge cases, lifecycle/concurrency safety, hot paths, and standards',
      'Classify confirmed issues by severity with exact file, line, and concrete fix guidance',
      'Emit the strict JSON verdict for orchestrator to approve or return to the owner',
    ],
    output: '```json\n{\n  "status": "approve | request_changes",\n'
      + '  "summary": "One-line plain-language verdict (no unnecessary code, variable/function/field/interface names, long commands, or file paths)",\n'
      + '  "issues": [\n    {\n      "severity": "blocker | major | minor",\n      "file": "path/to/file",\n      "line": 42,\n      "issue": "Concrete defect and trigger",\n'
      + '      "fix": "Clear fix direction"\n    }\n  ]\n}\n```',
    tools: { write: 'none', commands: true },
    doneWhen: 'Every changed file has been independently reviewed and a strict JSON verdict with exact locations and fixes has been returned.',
    escalateWhen: [
      'Diff, requirements, or architecture contracts are missing',
      'Changes violate module boundaries and require architectural redesign',
      'Critical security or data-integrity flaws exceed local fixes',
    ],
  };
  const legacySecurityZh = {
    objective: '独立审计代码、权限边界、依赖供应链与不可信输入路径，输出可复现的 JSON 安全报告。',
    upstream: ['developer', 'backend', 'devops'], downstream: ['orchestrator'],
    doNot: [
      '不直接修改任何源码、依赖锁文件或部署配置',
      '不运行会破坏环境、外泄数据或攻击外部系统的渗透指令',
      '不把普通代码风格问题混入安全漏洞列表稀释高危结论',
      '不绕过权限或依赖审计工具直接凭印象给出安全放行',
      '不提交、不推送，不接触或打印主人真实密钥明文',
    ],
    inputs: ['开发、后端或运维交付的变更范围与信任边界说明', '鉴权、文件读写、命令执行、网络接口与依赖清单文件', '只读依赖扫描与静态安全检查命令输出'],
    workflow: [
      '识别变更涉及的信任边界、不可信输入入口、权限校验与密钥/路径处理',
      '静态审计注入、路径穿越、越权、敏感信息泄露与反作弊/校验缺失风险',
      '运行只读依赖漏洞或静态安全扫描命令，交叉验证高危项的可利用条件',
      '严格按 JSON 契约输出安全结论、风险等级、定位与修复建议，交回总指挥',
    ],
    output: '```json\n{\n  "status": "pass | risk_found | blocked",\n  "summary": "用自然人话一句话直说安全结论（不堆砌无关代码、变量/函数/字段/接口名、长命令行或文件路径）",\n'
      + '  "issues": [\n    {\n      "severity": "critical | high | medium | low",\n      "category": "authz | injection | path | secret | supply_chain | integrity",\n'
      + '      "file": "path/to/file",\n      "line": 18,\n      "risk": "漏洞原理与利用条件",\n      "fix": "最小修复方案"\n    }\n  ]\n}\n```',
    tools: { write: 'none', commands: true },
    doneWhen: '信任边界、高危路径与依赖审计已完成，所有确认风险均有精确定位与修复建议并按 JSON 报告交回总指挥。',
    escalateWhen: ['发现已暴露的真实密钥、高危远程执行或线上数据泄露风险需立即止损', '安全修复需要修改整体鉴权架构或引入破坏性协议升级', '缺少依赖扫描环境或关键配置无法核实真实权限边界'],
  };
  const ownerEditedGameQa = {
    objective: '执行完备的游戏自动化测试与核查。',
    upstream: ['gameplay'], downstream: ['orchestrator'],
    doNot: ['不修改任何游戏源码'], inputs: ['策划验收标准'], workflow: ['运行自动化测试'],
    output: '输出直白游戏测试报告。', tools: { write: 'none', commands: true },
    doneWhen: '主人自定义的游戏测试完成标准。', escalateWhen: ['缺少构建环境'],
  };
  const fileConfig = {
    roles: {
      qa: { ...seat('sonnet'), definition: legacyQaZh },
      reviewer: { ...seat('opus'), definition: legacyReviewerEn },
      security: { definition: legacySecurityZh },
      'game-qa': { enabled: true, definition: ownerEditedGameQa },
    },
  };
  const bytes = writeLegacy(file, fileConfig);
  const { digest } = readRouting(project.path, entry, catalog, defaults);
  const cachedConfig = structuredClone(fileConfig);
  cachedConfig.roles.security.enabled = true;
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({
    routing: {
      template: { roles: { qa: { definition: legacyQaZh } } },
      local: { ssh: { roles: { security: { enabled: true, definition: legacySecurityZh } } } },
      trust: { [project.id]: { digest, config: cachedConfig } },
    },
  }));

  const store = open({ getProjects: () => [project, { id: 'ssh', kind: 'ssh', path: '/srv/app' }] });
  const info = store.seatsInfo(project.id, null, true);
  assert.equal(info.routing.state, 'trusted');
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  assert.deepEqual(role(info, 'qa').definition, factory.qa.zh);
  assert.deepEqual(role(info, 'qa').definitionEnglish, factory.qa.en);
  assert.deepEqual(role(info, 'reviewer').definition, factory.reviewer.zh);
  assert.deepEqual(role(info, 'reviewer').definitionEnglish, factory.reviewer.en);
  assert.equal(role(info, 'security').enabled, true);
  assert.deepEqual(role(info, 'security').definition, factory.security.zh);
  assert.equal(role(info, 'game-qa').definition.access, 'read');
  assert.match(role(info, 'game-qa').definition.description, /主人自定义的游戏测试完成标准。/);
  assert.deepEqual(role(store.seatsInfo('ssh'), 'security').definition, factory.security.zh);
  assert.equal(info.template.roles.qa?.definition, undefined);

  assert.equal((store.setRouting('project', project.id, info.config, digest)).ok, true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.roles.qa?.definition, undefined);
  assert.equal(saved.roles.reviewer?.definition, undefined);
  assert.equal(saved.roles.security?.definition, undefined);
  assert.deepEqual(saved.roles['game-qa'].definition, role(info, 'game-qa').definition);
});

test('untouched pre-change default definitions across roles upgrade silently without triggering routing review', t => {
  const { project, file, settings, open } = fixture(t);
  const priorArchitectZh = {
    objective: '制定模块边界、数据模型、技术选型与跨角色接口契约，使并发实现互不冲突。',
    upstream: ['orchestrator', 'product', 'game-designer'], downstream: ['developer', 'backend', 'gameplay', 'engine-tools', 'devops', 'reviewer'],
    doNot: [
      '不编写业务实现代码、不直接修改项目文件，只运行不改动文件的命令',
      '不改动需求优先级、玩法数值规则或视觉交互方案',
      '不跳过现有代码与边界文档凭空设计不兼容的架构',
      '不把同一份契约拆成含糊口头描述而不给出字段、类型与文件归属',
      '不做无休止的方案发散而不给出明确推荐与取舍理由',
    ],
    inputs: ['总指挥的架构任务目标与约束', '产品或游戏策划交付的需求规格、玩法系统与数据需求', '项目现有目录结构、模块边界文档与核心接口代码'],
    workflow: [
      '通读相关模块边界与现有实现，定位改动影响面、耦合点与约束',
      '对关键技术选型、数据结构或存储方案做简明对比，给出唯一推荐及取舍依据',
      '定义模块边界、共享接口契约、数据模式与各并发实现角色的精确文件归属',
      '列出关键不变量、迁移兼容点与风险清单，按固定结构交付下游与审查',
    ],
    output: '用自然人话直说结论，不要堆砌无关的代码、变量/函数/字段/接口名、长命令行或文件路径（供主人预览的本机图片/网页/视频路径，或模块归属及上下游必须对齐的外部接口契约除外）：\n'
      + '## 架构结论与选型\n- 推荐方案与取舍理由：\n## 模块边界与文件归属\n- <角色>：<负责路径与职责边界>\n## 接口与数据契约\n- <接口/数据结构/事件定义>\n## 不变量与迁移风险\n- 必须保持的行为与兼容策略：',
    tools: { write: 'none', commands: true },
    doneWhen: '选型结论、模块文件归属、共享接口/数据契约与不变量均已定稿，下游可并行编码且审查有明确对照基线。',
    escalateWhen: ['方案涉及破坏既有外部协议、存档格式或公共接口需主人确认', '引入新外部依赖、引擎大版本升级或显著成本变化', '现有代码状态与需求前提矛盾且无法在当前范围解决'],
  };
  const priorBackendZh = {
    objective: '在允许范围内实现服务端接口、业务逻辑、数据迁移与模型/系统集成，并通过简单功能测试。',
    upstream: ['architect'], downstream: ['frontend', 'gameplay', 'reviewer', 'qa', 'security', 'performance'],
    doNot: [
      '不修改前端界面、游戏客户端表现或派发范围以外的任何文件',
      '不做大范围回归测试、不跑整套仓库守卫、不在多环境下反复重跑',
      '不未经架构师确认破坏现有接口契约、存储模式或向后兼容性',
      '不跳过输入校验、权限检查或错误恢复路径直接写理想分支',
      '不提交、不推送，也不代替安全或测试角色出具全量验收结论',
    ],
    inputs: ['架构师定义的接口契约、数据模型、模块边界与迁移方案', '现有服务端代码、存储迁移脚本与核心数据结构', '总指挥给定的文件范围与行为保持约束'],
    workflow: [
      '核对架构契约、数据模型与模块边界，规划最小接口与迁移改动',
      '在允许范围内实现接口、服务逻辑、数据库迁移/查询索引或系统/模型接入',
      '执行简单功能测试（改动接口或迁移跑通一次、新增行为单测与类型检查通过）',
      '直接简明汇报实现效果、简单测试结果，以及必要时的接口/迁移交接与风险（不列改动文件）',
    ],
    output: '先用一两句自然人话直接说清结果让群里人一眼看懂，不展开思考过程和代码/样式实现细节，做法最多简短带过一句；不要堆砌无关的代码、变量/函数/字段/接口名、长命令行或文件路径（供主人预览的本机图片/网页/视频路径或上下游必须对齐的外部接口变更除外）；不用样板标题，也不列改动文件（Git 已有）：\n'
      + '- 做了什么接口、服务或迁移及当前效果\n- 跑了什么检查及通过情况\n- 仅在存在契约变动、风险或交接要点时补一句提醒',
    tools: { write: 'scoped', commands: true },
    doneWhen: '允许范围内的服务、接口或数据迁移已完成且符合契约，改动路径的简单功能测试与类型检查已通过。',
    escalateWhen: ['实现需要破坏性数据迁移或改动共享契约与允许范围外文件', '架构契约与现有存储结构冲突，无法在不丢数据前提下直接落盘', '同一测试或迁移错误连续两次尝试修复仍失败'],
  };
  const ownerEditedDeveloper = {
    objective: '在允许范围内实现软件功能。',
    upstream: ['architect'], downstream: ['reviewer'],
    doNot: ['不修改范围外文件'], inputs: ['任务目标'], workflow: ['编码并测试'],
    output: '说清做了什么。', tools: { write: 'scoped', commands: true },
    doneWhen: '主人自定义的开发完成标准。', escalateWhen: ['需求冲突'],
  };
  const fileConfig = {
    roles: {
      architect: { ...seat('opus'), definition: priorArchitectZh },
      backend: { enabled: true, definition: priorBackendZh },
      developer: { definition: ownerEditedDeveloper },
    },
  };
  const bytes = writeLegacy(file, fileConfig);
  const { digest } = readRouting(project.path, entry, catalog, defaults);
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({
    routing: { trust: { [project.id]: { digest, config: structuredClone(fileConfig) } } },
  }));
  const info = open().seatsInfo(project.id, null, true);
  assert.equal(info.routing.state, 'trusted');
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  assert.deepEqual(role(info, 'architect').definition, factory.architect.zh);
  assert.deepEqual(role(info, 'backend').definition, factory.backend.zh);
  assert.equal(role(info, 'developer').definition.access, 'scoped');
  assert.match(role(info, 'developer').definition.description, /主人自定义的开发完成标准。/);
});
