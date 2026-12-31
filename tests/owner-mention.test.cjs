const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  OWNER_MENTIONS, detectOwnerMention, hasOwnerMention, annotateConversationEntry, annotateRoomEntry,
} = require('../electron/features/agents/owner-mention.mjs');
const { REPORT_RULE, reportRules } = require('../electron/features/agents/role-definition.cjs');
const { isLegacyDefaultDefinition } = require('../electron/features/routing/role-defaults.cjs');
const factory = require('../electron/features/routing/role-defaults.json');
const legacy = require('./fixtures/legacy-report-roles.json').orchestrator;
const { createOwnerDecisions, ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { createWindowHost } = require('../electron/app/window-host.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createRoomEntries } = require('../electron/app/room-entries.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { captureRoomSnapshot } = require('../electron/features/native-session/room-snapshot.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { validDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { ConversationLog } = require('../electron/conversation.cjs');
const { ActionLog } = require('../electron/agent-actions.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { InputGate, SubmissionTracker, isTerminalResponse } = require('../electron/terminal-input.cjs');
const { observeOwnerTerminalWrites, registerApplicationIpc } = require('../electron/app/application-ipc.cjs');
const { registerAgentsIpc } = require('../electron/features/agents/ipc.cjs');
const { briefOf } = require('../integration/dispatch.cjs');
const { beforeReadingCommands } = require('./helpers/role-texts.cjs');

function fakeNotifications() {
  const shown = [], clicks = [];
  class FakeNotification {
    static isSupported() { return true; }
    constructor(options) { this.options = options; this.handlers = {}; }
    on(event, fn) { this.handlers[event] = fn; }
    show() { shown.push(this.options); clicks.push(() => this.handlers.click?.()); }
  }
  return { FakeNotification, shown, clicks };
}

// Every method the tray code calls on any system: macOS scales the menu bar icon, the others use it as loaded.
const fakeNativeImage = { createFromPath: file => ({ file, resize: size => ({ file, size }) }) };
const fakeTray = () => ({ isDestroyed: () => false, images: [], tips: [], setImage(img) { this.images.push(img); }, setToolTip(tip) { this.tips.push(tip); } });

function fakeWindow(focused = false) {
  const flashes = [], titles = [];
  return {
    flashes, titles, focused,
    isDestroyed: () => false,
    isFocused() { return this.focused; },
    flashFrame(value) { flashes.push(value); },
    setTitle(value) { titles.push(value); },
    isFullScreen: () => false,
    show() {}, isMinimized: () => false, restore() {}, focus() {},
  };
}

function fakeNativeRuntime(eventsRef, { historyEvents = [] } = {}) {
  return {
    facts: () => [],
    usage: { summary: () => ({ month: '2026-12', todayUsdMicros: 0, monthUsdMicros: 0, estimated: true }) },
    credentials: { has: () => true },
    onAvailabilityChange: () => () => {},
    create(spec, emit) {
      let seq = 0;
      const publish = (type, payload, extra = {}) => emit({
        schemaVersion: 1, eventId: `e-${++seq}`, sequence: seq, connectionEpoch: 'ep-1',
        provider: spec.agent, transport: spec.agent === 'codex' ? 'codex-app-server' : spec.agent === 'agy' ? 'agy-acp' : 'claude-sdk',
        projectId: spec.projectId, terminalId: spec.terminalId, runtimeSessionId: spec.runtimeSessionId,
        providerSessionId: 'prov-1', runId: null, turnId: 'turn-1', itemId: extra.itemId ?? null,
        receivedAtMs: extra.at ?? Date.now(), occurredAtMs: extra.at ?? Date.now(), replay: !!extra.replay, type, payload,
      });
      eventsRef.publish = publish;
      return {
        async start() {
          publish('session.state', { state: 'starting' });
          publish('session.state', { state: 'idle' });
          return { providerSessionId: 'prov-1' };
        },
        async resume() { return this.start(); },
        async send() { return { status: 'delivered' }; },
        async interrupt() {},
        async close() {},
        snapshot: () => ({ state: 'idle', requests: [] }),
        historyCursor: () => (historyEvents.length ? 'ext-cur-1' : null),
        async loadOlderHistory() { return { events: historyEvents, nextCursor: null }; },
      };
    },
  };
}

test('owner-mention parser recognizes @主人 and @Owner at paragraph/line start and ignores code, quotes, lists, and mid-sentence prose', () => {
  assert.deepEqual(OWNER_MENTIONS, { zh: '@主人', en: '@Owner' });

  for (const [text, token] of [
    ['@主人 请决定采用方案 A 还是 B。', '@主人'],
    ['已完成检查。\n\n@主人：是否删除旧缓存？选项 A 删，选项 B 留，建议 A。', '@主人'],
    ['检查通过。\n@主人，请确认下一步。', '@主人'],
    ['   @主人\n请决定登录超时时间。', '@主人'],
    ['@Owner please choose option A or B.', '@Owner'],
    ['Checks passed.\n\n@Owner: ship now or wait? Recommend now.', '@Owner'],
    ['Done.\n  @Owner, confirm release target.', '@Owner'],
    ['```\n@主人 in fence\n```\n\n@主人 真正需要决定的是发布节奏。', '@主人'],
    ['> @Owner in quote\n\n@Owner real decision here.', '@Owner'],
  ]) {
    const match = detectOwnerMention(text);
    assert.ok(match?.matched, `expected match for: ${JSON.stringify(text)}`);
    assert.equal(match.token, token);
    assert.ok(match.excerpt.includes(token));
  }

  for (const text of [
    '全部通过，无需主人决定。',
    '这件事需要 @主人 拍板，但在句中不算。',
    'Please ask @Owner if anything changes.',
    '```markdown\n@主人 在代码块里不算\n```',
    '~~~\n@Owner in tilde fence\n~~~',
    '```\n@主人 未闭合代码块里不算',
    '    @主人 四个空格缩进代码块不算',
    '\t@Owner tab indented code does not count',
    '> @主人 引用里不算',
    '>> @Owner nested quote does not count',
    '`@主人` 行内代码不算',
    '"@Owner" quoted mention does not count',
    '- @主人 列表项里不算',
    '1. @Owner numbered list item does not count',
    '@主人的建议很有道理',
    '@Owners please review',
    '@OwnerId = 42',
    '@Owner.com',
    'mail@Owner.test',
    '@owner lowercase is not recognized',
    '@用户 请决定',
    '@User please decide',
    REPORT_RULE.zh,
    REPORT_RULE.en,
    reportRules('zh'),
    reportRules('en'),
  ]) {
    assert.equal(detectOwnerMention(text), null, `expected NO match for: ${JSON.stringify(text)}`);
    assert.equal(hasOwnerMention(text), false);
  }
});

test('1.6.10 orchestrator definitions upgrade silently and every CLI brief directs worker decisions to needsDecision', t => {
  const baseZh = {
    objective: '规划并调度团队角色完成主人目标，汇总验证结果并向主人交付清晰结论。',
    upstream: ['owner', 'reviewer', 'qa', 'game-qa', 'security'],
    downstream: ['owner', 'product', 'game-designer', 'architect', 'developer', 'gameplay'],
    doNot: [
      '不亲自编写业务代码、游戏逻辑、美术资产或直接修改项目文件',
      '不要求做事角色执行大范围回归、整套守卫或多环境反复验证',
      '不在未获得独立审查或测试结论前把高风险改动宣称为已验证完成',
      '不未经主人授权执行提交、推送、发版、重置仓库或动用密钥',
      '不把同一文件的可写范围同时派发给两个并发角色',
    ],
    inputs: ['主人的原始目标、约束、优先级与决策答复', '项目当前路由表与各角色职责定义', '审查、测试、游戏测试与安全角色返回的验证报告', '项目任务板与历史记忆中的关键结论'],
    workflow: [
      '拆解主人目标并按软件或游戏团队选出最少必要角色，明确各角色唯一目标与互不重叠的文件范围',
      '在群里直接 @角色 简短交代任务，并行派发互不依赖的角色，只要求做事角色完成简单功能测试',
      '角色执行期间随时回应主人并汇报进度，发现范围冲突、阻塞或需求歧义及时协调或请示',
      '在多个做事角色交回后合并派发审查、测试或游戏测试做完备验证，未通过项退回对应文件负责角色',
      '整合各角色产出与证据，直接向主人汇报结果、分工、验证结论与残留风险，不罗列改动文件',
    ],
    output: legacy.zh.description.split('交出：')[1].split('\n做完的标准：')[0],
    tools: { write: 'none', commands: false },
    doneWhen: '任务已由对应角色完成并通过与风险匹配的独立检查，已向主人直接汇报结果、分工、验证证据与残留限制。',
    escalateWhen: [
      '需求存在重大范围变更、不可逆操作或界面行为抉择需要主人拍板',
      '同一缺陷经两轮打回修复仍未通过审查或测试',
      '角色返回越界修改且涉及无法自动判断取舍的改动',
      '缺少外部凭证、目标环境或授权导致关键步骤受阻',
    ],
  };
  const baseEn = {
    objective: 'Plan and dispatch team roles to fulfill the owner\'s goal, integrate results, and deliver verified reports.',
    upstream: ['owner', 'reviewer', 'qa', 'game-qa', 'security'],
    downstream: ['owner', 'product', 'game-designer', 'architect', 'developer', 'gameplay'],
    doNot: [
      'Do not write product code, game logic, or assets directly yourself',
      'Do not ask builders to run full regressions or multi-env sweeps',
      'Do not claim risky work verified without independent review or QA',
      'Do not commit, push, release, reset git, or use secrets unapproved',
      'Do not assign overlapping writable file scopes to parallel roles',
    ],
    inputs: [
      'Owner goals, constraints, priorities, and explicit decisions',
      'Current project routing table and role definitions',
      'Verification verdicts from reviewer, qa, game-qa, and security',
      'Project task board and recorded project memory findings',
    ],
    workflow: [
      'Decompose the goal, pick minimal required roles, and assign disjoint writable file scopes',
      'Assign each @role briefly in the room and dispatch independent roles in parallel (simple checks)',
      'Stay available to answer the owner, track progress, and resolve conflicts or blockers',
      'Batch builder outputs for independent review and qa or game-qa testing; return failures',
      'Report the outcome, roles used, verification, and open limits directly without listing files',
    ],
    output: legacy.en.description.split('Output: ')[1].split('\nDone when:')[0],
    tools: { write: 'none', commands: false },
    doneWhen: 'All required roles have completed and passed risk-matched verification, and the owner has received a complete report with evidence and open limits.',
    escalateWhen: [
      'Scope changes, irreversible actions, or UX decisions need approval',
      'The same defect fails verification after two consecutive fix rounds',
      'An out-of-scope file change creates ambiguous ownership conflict',
      'Missing credentials, target hardware, or permissions block progress',
    ],
  };
  assert.equal(isLegacyDefaultDefinition('orchestrator', baseZh), true);
  assert.equal(isLegacyDefaultDefinition('orchestrator', baseEn), true);
  const prevZh = {
    ...baseZh,
    output: '这份汇报写给主人看，用主人能看懂的直白话先说结论；本规则优先于角色定义里自带的任何输出格式：\n'
      + '- 只说这几件事：做了或查了什么（按功能和行为说，不按文件说）；结果怎样、过没过；没过或没做成的每一项是什么现象、为什么；哪些能做、哪些不能做，各自为什么；需要主人决定什么。\n'
      + '- 正文不写文件路径和文件清单、测试文件名、命令、函数名、变量名、接口名、代码块和 JSON；唯一例外是给主人预览的本机图片、网页、视频路径。\n'
      + '- 不用“边界”“契约”“不变量”“接口”这类行话，改用直白话（例如“这个角色能改哪些部分”“两边约好的数据格式”）。\n'
      + '- 别的角色或总指挥开工需要的定位细节（文件、行号、命令、数据格式）只写进交回工具的发现字段（最多 20 条、每条最多 1000 字），不写进正文。',
  };
  const prevEn = {
    ...baseEn,
    output: 'Report to the owner in plain words, outcome first (overrides any role output format):\n'
      + '- Say only: work/checks by behavior (not files); result & pass/fail; each failure\'s symptom & why; what can/cannot be done & why; owner decisions.\n'
      + '- Omit file paths/lists, test filenames, commands, function/variable/interface names, code blocks, JSON (except local image/webpage/video preview paths).\n'
      + '- Avoid jargon (boundary/contract/invariant/interface); say "what it may change" or "agreed data format".\n'
      + '- Put files, lines, commands, data formats only in finish_role.findings (max 20x1000 chars).',
  };
  assert.equal(isLegacyDefaultDefinition('orchestrator', prevZh), true);
  assert.equal(isLegacyDefaultDefinition('orchestrator', prevEn), true);
  const preBrevityZh = {
    ...baseZh,
    output: '这份汇报写给主人看，用主人能看懂的直白话先说结论；本规则优先于角色定义里自带的任何输出格式：\n'
      + '- 只说这几件事：做了或查了什么（按功能和行为说，不按文件说）；结果怎样、过没过；没过或没做成的每一项是什么现象、为什么；哪些能做、哪些不能做，各自为什么；需要主人决定什么。\n'
      + '- 需要主人决定的事，单独成段，以 @主人 开头，写明要决定什么、有哪些选项、你的建议和理由；不需要主人决定时不要 @。\n'
      + '- 正文不写文件路径和文件清单、测试文件名、命令、函数名、变量名、接口名、代码块和 JSON；唯一例外是给主人预览的本机图片、网页、视频路径。\n'
      + '- 不用“边界”“契约”“不变量”“接口”这类行话，改用直白话（例如“这个角色能改哪些部分”“两边约好的数据格式”）。\n'
      + '- 别的角色或总指挥开工需要的定位细节（文件、行号、命令、数据格式）只写进交回工具的发现字段（最多 20 条、每条最多 1000 字），不写进正文。',
  };
  const preBrevityEn = {
    ...baseEn,
    output: 'Report to the owner in plain words, outcome first (overrides role output format):\n'
      + '- Say only: work/checks by behavior; result & pass/fail; each failure\'s symptom & why; what can/cannot be done & why; decisions.\n'
      + '- Start a separate paragraph with @Owner for any owner decision (choice, options, recommendation & why); never @ otherwise.\n'
      + '- Omit paths, file lists, test/symbol names, commands, code blocks, JSON (except local preview paths) & jargon (boundary/contract/invariant/interface).\n'
      + '- Put files, lines, commands & data formats only in finish_role.findings (max 20x1000).',
  };
  assert.equal(isLegacyDefaultDefinition('orchestrator', preBrevityZh), true);
  assert.equal(isLegacyDefaultDefinition('orchestrator', preBrevityEn), true);
  assert.equal(detectOwnerMention(factory.orchestrator.zh.description), null);
  assert.equal(detectOwnerMention(factory.orchestrator.en.description), null);
  // Prior 1.7.x orchestrator defaults (before quoting & anti-AI-speak rules) upgrade silently too.
  for (const prevReport of [
    ['用大白话先说结论，简述影响、验证结果、失败原因和限制。技术细节只放进交回工具的发现字段，可附本机预览路径。\n'
      + '需要主人决定的事单独成段，以 @主人 开头，写明选项、建议和理由。不需要主人决定时不要 @。\n'
      + 'Owner chat only. Exclude code, commit messages, files, role briefs and fixed formats.\n'
      + 'Prefer ```mermaid for flows/causes beyond 1–2 sentences. Use Markdown tables for comparing 3+ items, lists or before/after data.\n'
      + 'Quote line 1 is just > [!NOTE] (blue info), [!TIP] (green done), [!IMPORTANT] (accent key), [!WARNING] (amber risk) or [!CAUTION] (red block).\n'
      + 'Color key words only, tight on one line. ==key== !!risk!! ++done++ ??decide??. **Bold** is plain.',
    'Plain result first. Technical details in finish_role.findings.\n'
      + 'Start a paragraph with @Owner only for decisions (options, recommendation, why).\n'
      + 'Owner chat only. Exclude code, commit messages, files, role briefs and fixed formats.\n'
      + 'Prefer ```mermaid for flows/causes beyond 1–2 sentences. Use Markdown tables for comparing 3+ items, lists or before/after data.\n'
      + 'Quote line 1 is just > [!NOTE] (blue info), [!TIP] (green done), [!IMPORTANT] (accent key), [!WARNING] (amber risk) or [!CAUTION] (red block).\n'
      + 'Color key words only, tight on one line. ==key== !!risk!! ++done++ ??decide??. **Bold** is plain.'],
    ['用大白话先说结论或主人要做的事。只写影响决定的内容，不逐条复述细节和过程。技术细节只放进交回工具的发现字段，可附本机预览路径。\n'
      + '需要主人决定的事单独成段，以 @主人 开头，写明选项、建议和理由。不需要主人决定时不要 @。\n'
      + 'Owner chat only, except code/commits/files/briefs/fixed formats.\n'
      + 'Result or action first. No itemized recap.\n'
      + 'Only what affects decisions. 1 idea per short plain sentence. Numbers over adjectives.\n'
      + 'Short? Plain text. Tables only to compare 3+. ```mermaid only for flows >2 sentences.\n'
      + '≤1 callout. Line 1 just > [!NOTE] (or TIP/IMPORTANT/WARNING/CAUTION).\n'
      + 'Color few keywords, tight inline ==key== !!risk!! ++done++ ??decide??',
    'Technical details only in finish_role.findings. Local preview paths are OK.\n'
      + 'Start a paragraph with @Owner only for decisions (options, recommendation, why).\n'
      + 'Owner chat only, except code/commits/files/briefs/fixed formats.\n'
      + 'Result or action first. No itemized recap.\n'
      + 'Only what affects decisions. 1 idea per short plain sentence. Numbers over adjectives.\n'
      + 'Short? Plain text. Tables only to compare 3+. ```mermaid only for flows >2 sentences.\n'
      + '≤1 callout. Line 1 just > [!NOTE] (or TIP/IMPORTANT/WARNING/CAUTION).\n'
      + 'Color few keywords, tight inline ==key== !!risk!! ++done++ ??decide??'],
  ]) {
    const [zh, en] = [factory.orchestrator.zh, factory.orchestrator.en].map(beforeReadingCommands);
    const oldZh = { ...zh, description: zh.description.replace(REPORT_RULE.zh, prevReport[0]) };
    const oldEn = { ...en, description: en.description.replace(REPORT_RULE.en, prevReport[1]) };
    assert.equal(isLegacyDefaultDefinition('orchestrator', oldZh), true);
    assert.equal(isLegacyDefaultDefinition('orchestrator', oldEn), true);
  }

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-owner-brief-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const agent of ['claude', 'codex', 'agy']) {
    const rendered = briefOf({ cwd, agent, readOnly: true, allow: [] }, Buffer.from('检查方案。')).toString('utf8');
    assert.ok(rendered.includes(reportRules('zh')), `${agent} brief must carry the worker answer rule`);
    assert.match(rendered, /待定项和选项只放 needsDecision/);
    assert.doesNotMatch(rendered, /@主人|@Owner/);
  }
});

test('a project waiting on the owner turns the tray to the alert icon on every system; only macOS scales it to the menu bar', () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const sessions = new Map(), tray = fakeTray();
    const store = { projects: [{ id: 'p1', name: 'Demo', unread: 0 }], settings: { language: 'zh' } };
    const winHost = createWindowHost({ process: { platform }, nativeImage: fakeNativeImage, path, root: '/app', sessions, store, window: fakeWindow(false), tray,
      t: (s, v) => v ? s.replace(/\{(\w+)\}/g, (_, k) => v[k]) : s });
    ownerDecisionsOf(sessions).observe(null, 'p1', { key: 'r:1', at: 1, text: '@主人 请决定' });
    winHost.updateIndicators();
    const shownIcon = tray.images.at(-1);
    assert.equal(shownIcon.file, path.join('/app', 'assets', 'icon-alert.png'), platform);
    assert.deepEqual(shownIcon.size, platform === 'darwin' ? { width: 18, height: 18 } : undefined, platform);
    assert.equal(tray.tips.at(-1), 'Kapelo · 1 个项目待查看', platform);
  }
});

test('a question an earlier run of the app left open counts in the window title and the tray', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-owner-mention-')), file = path.join(directory, 'owner-questions.json');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(file, JSON.stringify([['p1:2', [{ id: 'old', at: 1, excerpt: 'Which one?' }]]]));
  const sessions = new Map(), tray = fakeTray(), store = { projects: [{ id: 'p1', name: 'Demo', unread: 0, terminals: [{ id: 'p1:2' }] }], settings: { language: 'zh' } };
  const winHost = createWindowHost({ process: { platform: 'win32' }, nativeImage: fakeNativeImage, path, root: '/app', sessions, store, window: fakeWindow(false), tray,
    t: (s, v) => v ? s.replace(/\{(\w+)\}/g, (_, k) => v[k]) : s });
  ownerDecisionsOf(sessions).keepIn({ file, has: () => true, closing: () => true, report: assert.fail });
  winHost.updateIndicators();
  assert.equal(tray.tips.at(-1), 'Kapelo · 1 个项目待查看');
});

test('native orchestrator across claude, codex, and agy marks mentionsOwner on live & replayed items, flashes the taskbar once only on live without a desktop notification, and clears on owner send', async () => {
  for (const agent of ['claude', 'codex', 'agy']) {
    const sessions = new Map();
    const project = { id: 'p1', name: 'NativeProj', path: '/repo', unread: 0, lastCompletedAt: null, kind: agent === 'claude' ? 'local' : 'ssh', terminals: [] };
    const { FakeNotification, shown } = fakeNotifications();
    const win = fakeWindow(false);
    const decisions = ownerDecisionsOf(sessions);
    decisions.bindHost({
      window: win, Notification: FakeNotification, path, root: '/app',
      store: { settings: { notifications: true, sound: true, language: 'zh' } },
      t: (s, v) => v ? s.replace(/\{(\w+)\}/g, (_, k) => v[k]) : s,
      showWindow() {}, broadcast() {},
    });
    const eventsRef = {};
    const runtime = fakeNativeRuntime(eventsRef, {
      historyEvents: [{
        type: 'item.upsert', itemId: 'hist-1', turnId: 'turn-0', occurredAtMs: 1000,
        payload: { kind: 'agent-message', status: 'completed', content: { text: '@Owner historical question.' } },
      }],
    });
    const emitted = [];
    const deps = {
      sessions, store: { findTerminal: () => ({ project, record: project }), setRestore() {} },
      send: (ch, payload) => emitted.push([ch, payload]), scheduleState() {}, broadcast() {}, report: err => { throw err; },
      structuredEvent() {}, nativeSpec: () => ({ owner: 'gui', projectId: 'p1', terminalId: 'p1', agent, runtimeSessionId: 'rt-1', cwd: '/repo', kind: project.kind }),
      adapterOf: () => ({ nativePolicy: { transport: agent === 'codex' ? 'codex-app-server' : agent === 'agy' ? 'agy-acp' : 'claude-sdk', path: 'native', observationCommands: [] } }),
      routing: { seatsInfo: () => ({ conductor: true }), leadOptions: () => null, launch: () => ({}), endSession() {} },
      randomUUID: () => 'uuid-1', writeSeatMap: () => '', startupNote: () => '', READING_NOTE: '', handoffFile: () => '', path,
      findProject: () => project,
    };
    const nativeHost = createNativeHost(deps);
    const opts = nativeHost.nativeRouterOptions('/tmp', runtime, runtime, { agy: runtime });
    const router = createRouter({
      ...opts,
      settings: { get: () => ({ claudePath: 'api-only' }) },
      claude: runtime, codex: runtime, agy: runtime,
      resolveSpec: deps.nativeSpec,
      prepareConversation: () => () => {},
    });
    const started = await router.start('p1', { agent });
    const rtId = started.runtimeSessionId;

    // Replay event with @Owner marks content.mentionsOwner=true but does NOT trigger waiting state or a taskbar flash.
    eventsRef.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '@Owner from replay.' } }, { itemId: 'rep-1', replay: true });
    assert.equal(decisions.get('p1'), null);
    assert.equal(win.flashes.length, 0);
    const snap1 = router.snapshot('p1');
    assert.equal(snap1.events.find(e => e.itemId === 'rep-1').payload.content.mentionsOwner, true);

    // External history page also marks content.mentionsOwner=true without triggering waiting state.
    const page = await router.historyPage('p1', rtId, { cursor: snap1.historyCursor, limit: 10 });
    assert.equal(page.events[0].payload.content.mentionsOwner, true);
    assert.equal(decisions.get('p1'), null);
    assert.equal(win.flashes.length, 0);

    // Live item without @Owner (or inside code block) does not trigger waiting state.
    eventsRef.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '```\n@Owner in code\n```' } }, { itemId: 'live-0' });
    assert.equal(decisions.get('p1'), null);
    assert.equal(win.flashes.length, 0);

    // Live completed item with @Owner sets content.mentionsOwner=true, enters awaitingDecision, and flashes ONCE.
    eventsRef.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'Ready.\n\n@Owner choose option A or B; recommend A.' } }, { itemId: 'live-1' });
    const liveEvent = emitted.findLast(([ch, ev]) => ch === 'native:event' && ev.itemId === 'live-1')?.[1];
    assert.equal(liveEvent.payload.content.mentionsOwner, true);
    assert.equal(decisions.get('p1').id, `native:${rtId}:live-1`);
    assert.deepEqual(win.flashes, [true], 'an unfocused window flashes once');
    assert.equal(shown.length, 0, 'no desktop notification even with the old settings on');

    // Owner sending a reply clears awaitingDecision.
    await router.send('p1', rtId, { clientMessageId: 'msg-1', text: 'Go with A' }, 'owner');
    assert.equal(decisions.get('p1'), null);
    await router.close();
  }
});

test('nativeRouterOptions roomNoticeSender reads any lead’s notices by its provider session, never by CLI name', () => {
  const seen = [];
  const host = createNativeHost({
    roleNoticeSender: (thread, entry) => { seen.push([thread, entry.id]); return { ...entry, internal: true }; },
  });
  const { roomNoticeSender } = host.nativeRouterOptions();
  const entry = { id: 'u:1', role: 'user', text: 'wake' };
  for (const [agent, thread] of [['claude', 't1'], ['codex', 't2'], ['agy', 't3']]) {
    assert.deepEqual(roomNoticeSender({ agent, providerSessionId: thread }, entry), { ...entry, internal: true });
  }
  assert.equal(roomNoticeSender({ agent: 'codex' }, entry), entry, 'no provider session yet: nothing to look up');
  assert.deepEqual(seen, [['t1', 'u:1'], ['t2', 'u:1'], ['t3', 'u:1']]);
});

test('a group message that marks the lead clears its question once, and the room knows the conversation a change of the team was made in', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-team-question-')), log = [];
  const project = { id: 'p', kind: 'local', path: root }, session = { terminalId: 'pane', agent: 'claude', calls: { calls: new Map([['run', { key: 'run',
    dispatch: true, seat: 'backend', sourceAgent: 'claude', cwd: root, title: 'Work', startedAt: Date.now() }]]) } };
  const host = createRoomHost({ history: { context: () => ({ project, session, cwd: root, terminalId: 'pane', segmentId: 's', segmentIds: ['first', 's'], lead: { kind: 'agent', role: 'lead' } }) },
    memory: { openProjectMemory: async (_project, op) => op === 'write' ? { available: true, accepted: true, results: [] } : { available: true, entries: [], runs: [], rows: [] } },
    routing: () => ({ seatsInfo: () => ({ conductor: true, lead: 'lead', roles: [{ id: 'lead', name: '总指挥', enabled: true }, { id: 'backend', name: '后端', enabled: true }],
      effective: { backend: { model: 'sonnet' } } }) }),
    send() {}, report: assert.ifError, intervene: async () => ({ status: 'delivered' }) });
  t.after(async () => { await host.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  host.setOwnerDecisionObserver({ observe() {}, clear: (id, scope) => log.push(['cleared', id, scope]) });
  await host.send('p', 'pane', { text: '请看', targets: [{ seat: 'backend' }], withLead: true });
  assert.deepEqual(log, [['cleared', 'pane', { withLead: true }]]);
  assert.deepEqual(['first', 's', 'other'].map(segment => host.teamHolds('p', 'pane', segment)), [true, true, false]);
});
