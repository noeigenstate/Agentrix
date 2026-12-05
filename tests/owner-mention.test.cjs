const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  OWNER_MENTIONS, detectOwnerMention, hasOwnerMention, annotateConversationEntry, annotateRoomEntry,
} = require('../electron/features/agents/owner-mention.mjs');
const { REPORT_RULE, REPORT_RULES_SECTION } = require('../electron/features/agents/role-definition.cjs');
const { isLegacyDefaultDefinition } = require('../electron/features/routing/role-defaults.cjs');
const factory = require('../electron/features/routing/role-defaults.json');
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
const { ApprovalGuard } = require('../electron/features/terminal/approval-guard.cjs');
const { TerminalTitleTracker } = require('../electron/terminal-title.cjs');
const { observeOwnerTerminalWrites, registerApplicationIpc } = require('../electron/app/application-ipc.cjs');
const { registerAgentsIpc } = require('../electron/features/agents/ipc.cjs');
const { briefOf } = require('../integration/dispatch.cjs');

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
    REPORT_RULES_SECTION,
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
    output: REPORT_RULE.zh,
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
    output: REPORT_RULE.en,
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

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-owner-brief-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const agent of ['claude', 'codex', 'agy']) {
    const rendered = briefOf({ cwd, agent, readOnly: true, allow: [] }, Buffer.from('检查方案。')).toString('utf8');
    assert.ok(rendered.includes(REPORT_RULES_SECTION), `${agent} brief must carry the worker answer rule`);
    assert.match(rendered, /待决定的事和选项只放进 needsDecision/);
    assert.doesNotMatch(rendered, /@主人|@Owner/);
  }
});

test('terminal orchestrator (local and SSH) tags mentionsOwner, sets awaitingDecision once without completion notice, clears on reply, and stays quiet on history reload', async () => {
  const sessions = new Map();
  const projects = [{ id: 'p1', name: 'Demo', path: '/repo', unread: 0, lastCompletedAt: null, kind: 'ssh', ssh: { host: 'box' }, terminals: [] }];
  const store = {
    projects,
    settings: { notifications: true, sound: true, language: 'zh', theme: 'dark' },
    findTerminal: id => (id === 'p1' ? { project: projects[0], record: projects[0] } : null),
    expectCompletion() { completionArmed++; },
    setRestore() {},
  };
  let completionArmed = 0, completionNotified = 0, broadcasts = 0, focusedProject = null;
  const { FakeNotification, shown, clicks } = fakeNotifications();
  const win = fakeWindow(false);
  const tray = fakeTray();
  const sent = [];
  // The system is given, so the macOS path (the one with the most steps) runs on every machine that runs this test.
  const winHost = createWindowHost({
    process: { platform: 'darwin' },
    nativeTheme: { shouldUseDarkColors: true }, nativeImage: fakeNativeImage, app: { name: 'Agentrix' },
    Menu: { buildFromTemplate: x => x, setApplicationMenu() {} }, Notification: FakeNotification, path, root: '/app',
    t: (s, v) => v ? s.replace(/\{(\w+)\}/g, (_, k) => v[k]) : s, send: (ch, ...a) => sent.push([ch, ...a]),
    sessions, store, window: win, tray, attentionTimer: null,
  });
  const decisions = ownerDecisionsOf(sessions);
  decisions.bindHost({ broadcast: () => { broadcasts++; winHost.updateIndicators(); } });
  const { publicState } = createPublicState({
    store, app: { getVersion: () => '1.6.10' }, t: s => s, sessions, localShell: () => ({ kind: 'bash' }),
    startupErrors: new Map(), restorePlans: new Map(), readingHistory: { summary: () => null }, dispatchedOnly: () => null, getBranch: () => 'main',
  });
  const presentation = createSessionPresentation({
    sessions, readingHistory: { summary: () => ({ key: 'k1' }) }, send: (ch, ...a) => sent.push([ch, ...a]),
    setTimeout: fn => { fn(); return 1; }, clearTimeout() {},
  });
  const lifecycle = createTerminalLifecycle({
    sessions, store, broadcast: () => { broadcasts++; }, scheduleState: () => {},
    publishAction: () => {}, publishConversation: presentation.publishConversation,
    notifyCompletion: () => { completionNotified++; },
    ActionLog, ConversationLog, PromptQueue, CompletionWork, InputGate, SubmissionTracker, ApprovalGuard, TerminalTitleTracker, isTerminalResponse,
    isLocalAgentCommand: () => false, applyActivity: () => {}, publishCliState: () => {}, bindDispatchInbox() {},
    dashboard: { run() {}, quota() {} }, quotaScope: () => null, onPath: () => true,
    findProject: () => projects[0], folderOf: () => '/repo', localShell: () => ({ kind: 'bash' }),
    launchPlans: new Map(), restorePlans: new Map(), startupErrors: new Map(), readingHistory: { close() {} },
    routing: { launch: () => ({ conductor: true }), terminalLead: () => null, dispatchSeats: () => ({}), endSession() {} },
    RemoteConnection: class { constructor() {} onData() {} onExit() {} write() {} kill() {} },
    prepareAskpass: () => '', startupNote: () => '', READING_NOTE: '', remoteBranch() {}, sshAuth: {},
    randomUUID: () => 'pty-1', onEvent() {}, integrationDir: '/int', path, os, fs,
    createTerminalEnvironment: () => ({}), withoutAppImage: env => env, writeBootstrap: () => null, handoffFile: () => '',
    runtimeDir: '/tmp', eventServer: { address: '' }, hookServer: null, terminalHooks: () => null,
    claudeLocator: { peek: () => null }, codexLocator: { peek: () => null },
    stopUsageAccount() {}, endSkillSession() {}, captureBranch() {},
  });

  // Start a real SSH terminal session through createTerminalLifecycle so its real ConversationLog callback runs.
  lifecycle.startTerminal('p1');
  const now = Date.now();
  const s = sessions.get('p1');
  s.cliActive = true; s.agent = 'claude'; s.status = 'codex'; s.activitySince = now;

  // History backfill with @主人 must tag mentionsOwner on entries, without setting awaitingDecision or notifying.
  s.conversation.beginHistory();
  s.conversation.put({ id: 'old-1', at: now - 5000, role: 'assistant', text: '@主人 旧的历史消息里叫过你。' });
  s.conversation.endHistory();
  assert.equal(publicState().projects[0].awaitingDecision, null);
  assert.equal(shown.length, 0);
  const historyPacket = sent.findLast(([ch]) => ch === 'terminal:conversation')?.[1];
  assert.equal(historyPacket.list.find(e => e.id === 'old-1').mentionsOwner, true);

  // terminal:conversation IPC snapshot also carries mentionsOwner.
  const handlers = new Map();
  registerAgentsIpc({ handle: (ch, fn) => handlers.set(ch, fn), agents: {}, openExternal() {}, getSession: id => sessions.get(id),
    findProject: () => projects[0], listAgentCommands: async () => [], readingPage: async () => ({ entries: [] }), gradeDelivery() {}, interventions: {}, relayResult() {}, t: x => x });
  assert.equal(handlers.get('terminal:conversation')('p1')[0].mentionsOwner, true);

  // Assistant reply with @主人 inside code block or blockquote does not trigger waiting state.
  s.conversation.put({ id: 'a-code', at: now + 10, role: 'assistant', text: '```\n@主人 示例代码\n```\n> @Owner quoted' });
  assert.equal(publicState().projects[0].awaitingDecision, null);
  assert.equal(shown.length, 0);

  // Live assistant reply with @主人 enters awaitingDecision, notifies ONCE via waiting path (never completion).
  s.conversation.put({ id: 'a-live', at: now + 20, role: 'assistant', text: '已完成分析。\n\n@主人 请决定采用方案 A 还是方案 B，建议选 A。' });
  assert.equal(publicState().projects[0].awaitingDecision.id, 'terminal:pty-1:a-live');
  assert.equal(publicState().projects[0].terminals[0].awaitingDecision.id, 'terminal:pty-1:a-live');
  assert.equal(shown.length, 1);
  assert.equal(shown[0].title, 'Demo · 等你决定');
  assert.match(shown[0].body, /@主人 请决定采用方案 A 还是方案 B/);
  assert.equal(win.flashes.at(-1), true);
  assert.equal(win.titles.at(-1), '(1) Agentrix');
  assert.deepEqual(tray.images.at(-1), { file: path.join('/app', 'assets', 'icon-alert.png'), size: { width: 18, height: 18 } }, 'the macOS menu bar shows the alert icon at its size');
  assert.equal(completionNotified, 0);
  assert.equal(completionArmed, 0);
  assert.equal(projects[0].unread, 0);

  // Clicking the waiting notification focuses the project (not completion).
  clicks[0]();
  focusedProject = sent.findLast(([ch]) => ch === 'project:focus')?.[1];
  assert.equal(focusedProject, 'p1');

  // Re-putting the same entry id does not notify a second time.
  s.conversation.put({ id: 'a-live', at: now + 25, role: 'assistant', text: '已完成分析。\n\n@主人 请决定采用方案 A 还是方案 B，建议选 A。补充说明。' });
  assert.equal(shown.length, 1);

  // Owner reply via observeOwnerTerminalWrites clears awaitingDecision immediately.
  const listeners = new Map();
  const wrapped = observeOwnerTerminalWrites((ch, fn) => listeners.set(ch, fn), sessions, () => now + 30);
  wrapped('terminal:write', () => { s.submissions.sent = ['选方案 A']; });
  listeners.get('terminal:write')('p1', '选方案 A\r');
  assert.equal(publicState().projects[0].awaitingDecision, null);
  assert.equal(publicState().projects[0].terminals[0].awaitingDecision, null);
  assert.ok(broadcasts > 0);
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
    assert.equal(tray.tips.at(-1), 'Agentrix · 1 个项目待查看', platform);
  }
});

test('native orchestrator across claude, codex, and agy marks mentionsOwner on live & replayed items, notifies once only on live, and clears on owner send', async () => {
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

    // Replay event with @Owner marks content.mentionsOwner=true but does NOT trigger waiting state or notification.
    eventsRef.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '@Owner from replay.' } }, { itemId: 'rep-1', replay: true });
    assert.equal(decisions.get('p1'), null);
    assert.equal(shown.length, 0);
    const snap1 = router.snapshot('p1');
    assert.equal(snap1.events.find(e => e.itemId === 'rep-1').payload.content.mentionsOwner, true);

    // External history page also marks content.mentionsOwner=true without triggering waiting state.
    const page = await router.historyPage('p1', rtId, { cursor: snap1.historyCursor, limit: 10 });
    assert.equal(page.events[0].payload.content.mentionsOwner, true);
    assert.equal(decisions.get('p1'), null);
    assert.equal(shown.length, 0);

    // Live item without @Owner (or inside code block) does not trigger waiting state.
    eventsRef.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '```\n@Owner in code\n```' } }, { itemId: 'live-0' });
    assert.equal(decisions.get('p1'), null);
    assert.equal(shown.length, 0);

    // Live completed item with @Owner sets content.mentionsOwner=true, enters awaitingDecision, and notifies ONCE.
    eventsRef.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'Ready.\n\n@Owner choose option A or B; recommend A.' } }, { itemId: 'live-1' });
    const liveEvent = emitted.findLast(([ch, ev]) => ch === 'native:event' && ev.itemId === 'live-1')?.[1];
    assert.equal(liveEvent.payload.content.mentionsOwner, true);
    assert.equal(decisions.get('p1').id, `native:${rtId}:live-1`);
    assert.equal(shown.length, 1);

    // Owner sending a reply clears awaitingDecision.
    await router.send('p1', rtId, { clientMessageId: 'msg-1', text: 'Go with A' }, 'owner');
    assert.equal(decisions.get('p1'), null);
    await router.close();
  }
});

test('dispatched roles (local and SSH) and room messages mark mentionsOwner, trigger waiting once across duplicate paths, clear on room reply, and stay quiet on history reload', async t => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-room-owner-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const sessions = new Map();
  const project = { id: 'p1', name: 'RoomProj', path: '/repo', unread: 0, lastCompletedAt: null, kind: 'local', terminals: [] };
  const session = { terminalId: 'p1', projectId: 'p1', sessionId: 's1', sessionKey: 'k1', cliActive: true, agent: 'claude', nativeRuntimeSessionId: 'seg-1' };
  sessions.set('p1', session);

  const { FakeNotification, shown } = fakeNotifications();
  const win = fakeWindow(false);
  const decisions = ownerDecisionsOf(sessions);
  decisions.bindHost({
    window: win, Notification: FakeNotification, path, root: '/app',
    store: { settings: { notifications: true, sound: true, language: 'zh' } },
    t: (s, v) => v ? s.replace(/\{(\w+)\}/g, (_, k) => v[k]) : s,
    showWindow() {}, broadcast() {},
  });

  // In-memory room record store.
  const storedEntries = [];
  const handbacks = new Map();
  const memory = {
    async openProjectMemory(_project, op, data) {
      if (op === 'write') {
        for (const entry of data.entries) {
          if (entry.metadata?.roomEntry) storedEntries.push({ entry: entry.metadata.roomEntry, at: entry.occurred_at, seq: storedEntries.length + 1 });
        }
        return { available: true };
      }
      if (op === 'room-handback') return { available: true, run: handbacks.get(data.runId) ?? null, files: 0, checks: [] };
      if (op === 'room-records') {
        if (data.key) {
          const found = storedEntries.findLast(({ entry }) => entry.id === data.key || entry.id.endsWith(`:room:${data.key}`));
          return { available: true, entries: found ? [found.entry] : [] };
        }
        if (data.runSegments) return { available: true, runs: [], registered: [] };
        if (data.target) return { available: true, proved: true };
        return { available: true, rows: [...storedEntries].reverse() };
      }
      return { available: true, rows: [], matches: [] };
    },
  };

  const rooms = createRoomHistory({
    userData, memory, findTerminal: () => ({ project, record: project }), getSession: () => session,
    readRoomRecords: (p, filter, cwd) => memory.openProjectMemory(p, 'room-records', filter, cwd),
    report: err => { throw err; },
  });
  rooms.observe({ owner: 'gui', projectId: 'p1', terminalId: 'p1', agent: 'claude', providerSessionId: 'prov-1', runtimeSessionId: 'seg-1', cwd: '/repo' }, 1000, { model: 'sonnet' });

  const published = [];
  // The room's own report of a decision is the last step of a handback it records: the test waits for that, not for a time.
  let roomObserved = () => {};
  const roomHost = createRoomHost({
    history: rooms, memory, integrationDir: path.resolve(__dirname, '../integration'),
    routing: () => ({
      seatsInfo: () => ({
        conductor: true, lead: 'orchestrator',
        roles: [{ id: 'orchestrator', name: '总指挥', enabled: true }, { id: 'backend', name: '后端', enabled: true }],
        current: { orchestrator: { model: 'sonnet' }, backend: { model: 'gpt-5.4' } },
      }),
    }),
    send: (ch, pkt) => published.push([ch, pkt]),
    intervene: async () => ({ status: 'delivered' }),
    report: err => { throw err; },
    ownerDecision: { observe: (p, id, info) => { decisions.observe(p, id, info); roomObserved(info); }, clear: id => decisions.clear(id) },
  });

  // 1. Dispatched role handback via dispatch-intake + roomHost.observe (deduped so only 1 notification!).
  const runId = '11111111-1111-4111-8111-111111111111';
  const answer = '接口已完成。\n\n@主人 请确认默认超时是 30 秒还是 60 秒，建议 30 秒。';
  handbacks.set(runId, { answer_text: answer, needs_decision_json: null, answer_source: 'finish-role' });
  const calls = new AgentCalls({ terminalId: 'p1', changed() {} });
  session.calls = calls;
  const intake = createDispatchIntake({
    sessions, callsOf: () => calls, send() {}, broadcast() {}, rememberClaudeSource() {}, roomHost, report: err => { throw err; },
  });
  const baseDeclared = { type: 'dispatch-declared', id: runId, projectId: 'p1', sessionKey: 'k1', agent: 'codex', role: '执行', seat: 'backend',
    title: 'API', cwd: '/repo', worktree: '/repo', requested: { model: 'gpt-5.4', effort: 'high', fast: true }, helperPid: 123, source: 'dispatch', at: 1100 };
  const baseStart = { type: 'dispatch-start', id: runId, projectId: 'p1', sessionKey: 'k1', agent: 'codex', role: '执行', seat: 'backend',
    title: 'API', cwd: '/repo', brief: '/tmp/b', out: '/tmp/o', sessionId: 's-role', model: 'gpt-5.4', effort: 'high', fast: true, startedAt: 1100 };
  const baseEnd = { type: 'dispatch-end', id: runId, projectId: 'p1', sessionKey: 'k1', agent: 'codex', role: '执行', reason: 'exit', exitCode: 0,
    model: 'gpt-5.4', effort: 'high', fast: true, outputTokens: 100, activeMs: 500, endedAt: 1200,
    mentionsOwner: true, ownerMentionExcerpt: '@主人 请确认默认超时是 30 秒还是 60 秒，建议 30 秒。' };
  assert.equal(validDispatch(baseEnd), true);
  assert.equal(validDispatch({ ...baseEnd, mentionsOwner: 'yes' }), false);
  assert.equal(validDispatch({ ...baseEnd, ownerMentionExcerpt: 'line1\nline2' }), false);

  const handbackRecorded = new Promise(resolve => { roomObserved = info => { if (info.key === `role:handback:${runId}`) resolve(); }; });
  intake.acceptDispatchEvent(session, project, baseDeclared);
  intake.acceptDispatchEvent(session, project, baseStart);
  intake.acceptDispatchEvent(session, project, baseEnd);
  await handbackRecorded;

  assert.equal(decisions.get('p1').id, `role:handback:${runId}`);
  assert.equal(shown.length, 1, 'dispatch-intake + roomHost.observe must notify once only');
  const handbackEntry = published.findLast(([ch, pkt]) => ch === 'room:entries' && pkt.entries[0]?.blocks[0]?.kind === 'handback')?.[1].entries[0];
  assert.equal(handbackEntry.mentionsOwner, true);

  // 2. Owner replying in room (@后端) clears awaitingDecision and keeps @ role delivery working.
  const sentRoom = await roomHost.send('p1', 'p1', { text: '用 30 秒', targets: [{ seat: 'backend' }] });
  assert.ok(sentRoom.messageId);
  assert.equal(decisions.get('p1'), null);

  // 3. Reloading room history and room entries preserves mentionsOwner on agent entries (not owner entries) without re-notifying.
  const historyPage = await rooms.history('p1', 'p1');
  assert.equal(historyPage.activeEntries.find(e => e.blocks[0]?.kind === 'handback').mentionsOwner, true);
  assert.equal(historyPage.activeEntries.find(e => e.speaker.kind === 'owner').mentionsOwner, undefined);
  assert.equal(shown.length, 1);

  // 4. SSH dispatched role with no roomHost/SQLite still triggers waiting state from signed dispatch-end.
  const sshProject = { id: 'p-ssh', name: 'RemoteProj', path: '/remote', unread: 0, lastCompletedAt: null, kind: 'ssh', ssh: { host: 'srv' }, terminals: [] };
  const sshSession = { terminalId: 'p-ssh', projectId: 'p-ssh', sessionId: 's-ssh', sessionKey: 'k-ssh', cliActive: true, agent: 'agy' };
  sessions.set('p-ssh', sshSession);
  const sshCalls = new AgentCalls({ terminalId: 'p-ssh', changed() {}, local: false });
  sshSession.calls = sshCalls;
  const sshIntake = createDispatchIntake({ sessions, callsOf: () => sshCalls, send() {}, broadcast() {}, rememberClaudeSource() {}, report: err => { throw err; } });
  const sshRun = '22222222-2222-4222-8222-222222222222';
  sshIntake.acceptDispatchEvent(sshSession, sshProject, { ...baseDeclared, id: sshRun, projectId: 'p-ssh', sessionKey: 'k-ssh', agent: 'agy' });
  sshIntake.acceptDispatchEvent(sshSession, sshProject, { ...baseStart, id: sshRun, projectId: 'p-ssh', sessionKey: 'k-ssh', agent: 'agy' });
  sshIntake.acceptDispatchEvent(sshSession, sshProject, { ...baseEnd, id: sshRun, projectId: 'p-ssh', sessionKey: 'k-ssh', ownerMentionExcerpt: '@Owner pick remote region.' });
  assert.equal(decisions.get('p-ssh').id, `role:handback:${sshRun}`);
  assert.equal(shown.length, 2);
  assert.equal(shown[1].title, 'RemoteProj · 等你决定');

  // 5. Room snapshot preserves mentionsOwner on agent items across lead switches.
  const snap = captureRoomSnapshot({
    identity: { conversation: { snapshot: () => [{ id: 't1', at: 100, role: 'assistant', text: '@主人 切换前的问题' }, { id: 't2', at: 101, role: 'user', text: '@主人 主人自己说的不算' }] } },
    spec: {},
  });
  assert.equal(snap.entries[0].mentionsOwner, true);
  assert.equal(snap.entries[1].mentionsOwner, undefined);

  // 6. Room role-ask / owner-reply directly in createRoomEntries tags mentionsOwner and skips non-matching messages.
  const noticed = [];
  const entries = createRoomEntries({
    save: async () => true, load: async (_room, { key }) => key === 'ask-owner'
      ? [{ id: 'ask-owner', segmentId: 'seg-1', speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: '怎么样了' }] }] : [],
    publish() {}, ownerMention: (_room, info) => noticed.push(info),
  });
  const room = { project, terminalId: 'p1', segmentId: 'seg-1', provesTarget: async () => true };
  const speaker = { kind: 'agent', role: 'role', seatId: 'backend', seatName: '后端', agent: 'claude', model: 'sonnet', modelVerified: true, runId: 'r1' };
  await entries.message(room, { id: 'm1', kind: 'owner-reply', replyTo: 'ask-owner', at: 200, text: '还没问题，无需拍板。' }, speaker, { kind: 'owner' });
  assert.equal(noticed.length, 0);
  await entries.message(room, { id: 'm2', kind: 'owner-reply', replyTo: 'ask-owner', at: 201, text: '@Owner please choose A or B.' }, speaker, { kind: 'owner' });
  assert.equal(noticed.length, 1);
  assert.equal(noticed[0].key, 'role:message:m2');
  // The room's segment journal writes in the background; it finishes before the test removes its folder.
  await rooms.flush();
});

test('registerApplicationIpc binds roomHost observer and decision:notify shares the waiting-owner path without touching completion', async () => {
  const sessions = new Map();
  const project = { id: 'p1', name: 'AppProj', path: '/repo', unread: 0, terminals: [] };
  const { FakeNotification, shown } = fakeNotifications();
  const win = fakeWindow(false);
  const handlers = new Map();
  const roomObservers = [];
  const stuckActions = [];
  let readingPageFn = null;
  const decisions = createOwnerDecisions();
  assert.equal(decisions.get('p1'), null);
  registerApplicationIpc({
    createIpcAdapter: () => ({ handle: (ch, fn) => handlers.set(ch, fn), listen() {} }),
    ipcMain: {}, devUrl: null, t: (s, v) => v ? s.replace(/\{(\w+)\}/g, (_, k) => v[k]) : s, report() {},
    registerUnavailableNative() {}, registerRoutingIpc() {}, routing: {}, dialog: {},
    store: { settings: { notifications: true, sound: false }, projects: [project], findTerminal: () => ({ project, record: project }) },
    workerTerminals: { register() {} }, registerAgentsIpc(opts) { readingPageFn = opts.readingPage; }, agents: {}, shell: {}, sessions, findProject: () => project,
    dashboard: {}, readingHistory: { page: async () => ({ key: 'k', entries: [{ id: 'h1', at: 1, role: 'assistant', text: '@主人 历史里的决定' }] }), summary: () => ({ key: 'k', agent: 'codex' }) },
    listAgentCommands: async () => [], interventions: {}, registerSshIpc() {}, getSSHInfo: async () => ({}), sshAuth: {},
    startTerminal() {}, startupErrors: new Map(), broadcast() {}, registerUpdatesIpc() {}, updateManager: {}, updateStoreSettings() {},
    allowEditorClose: async () => true, liveTerminalCount: () => 0, registerFilesIpc() {}, remoteFor() {}, fileOperations: {},
    clipboardWrites: {}, clipboard: {}, previewResources: {}, affectsEditor: () => false, send() {}, registerGitIpc() {}, projectGit: {},
    setBranch() {}, registerVoiceIpc() {}, voiceManager: {}, registerEditorIpc() {}, registerNativeIpc() {}, registerClipboardIpc() {},
    registerWindowIpc() {}, registerWorkspaceIpc() {}, requestQuit: async () => {}, AgentCalls, publicState: () => ({}),
    projectImageAuto: { enqueue() {} }, fs, getEditorFile: () => null, confirmTerminalClose: async () => true, disposeProjectTerminals() {},
    projectAccounts: { close() {} }, codexAccounts: { closeProject() {} }, clearDispatchAccount() {}, forgetBranch() {}, reorderTerminals() {},
    projectImageCandidates: async () => [], restorePlans: new Map(), fileCard: async () => ({}), folderOf: () => '/repo',
    remoteImage: async () => Buffer.alloc(0), registerImageIpc() {}, app: { getPath: () => '/tmp' }, nativeImage: {}, isGeneratedImage: () => false,
    documentText: async () => '', Notification: FakeNotification, path, root: '/app', showWindow() {}, saveDialogOptions: () => ({}),
    saveTarget: x => x, launchPlans: new Map(), adapterOf: () => ({}), folderHistory: async () => ({}), launchCommand: () => '',
    registerTerminalIpc: () => ({ write() {} }), nativeSpecs: new Map(), claudeConfigDir: () => '/tmp', writeFileAtomic() {},
    handoffFile: () => '', disposeTerminal() {}, scheduleState() {}, applyActivity() {}, pollAfterSubmission() {},
    roomHost: { members() {}, send() {}, entries() {}, setOwnerDecisionObserver(obs) { roomObservers.push(obs); },
      stopAndResume(...args) { stuckActions.push(args); } },
    waitStuckRole(...args) { stuckActions.push(args); },
    window: win, attentionTimer: null,
  });

  assert.equal(roomObservers.length, 1);
  handlers.get('agents:wait-stuck-role')('p1', 'run');
  handlers.get('room:stop-and-resume')('p1', 'pane', 'run');
  assert.deepEqual(stuckActions, [['p1', 'run'], ['p1', 'pane', 'run']]);
  // readingPage (terminal:conversationPage) marks mentionsOwner on history without triggering notifications.
  const page = await readingPageFn('p1', { key: 'k', cursor: null });
  assert.equal(page.entries[0].mentionsOwner, true);
  assert.equal(ownerDecisionsOf(sessions).get('p1'), null);
  assert.equal(shown.length, 0);

  // Trigger via bound roomHost observer -> notifies via waiting path.
  roomObservers[0].observe(project, 'p1', { key: 'r:1', at: 10, text: '@主人 请决定' });
  assert.equal(ownerDecisionsOf(sessions).get('p1').id, 'r:1');
  assert.equal(shown.length, 1);
  assert.equal(shown[0].title, 'AppProj · 等你决定');
  assert.equal(shown[0].silent, true);

  // decision:notify IPC still works through the shared helper.
  const ok = handlers.get('decision:notify')('p1', 'Allow Bash?', '需要审批');
  assert.equal(ok, true);
  assert.equal(shown.length, 2);
  assert.equal(shown[1].title, 'AppProj · 需要审批');

  // Clear via roomHost observer clears awaitingDecision.
  roomObservers[0].clear('p1');
  assert.equal(ownerDecisionsOf(sessions).get('p1'), null);
});

test('nativeRouterOptions roomNoticeSender checks the CLI adapter hookSession facet instead of branching on CLI names', () => {
  const seen = [];
  const host = createNativeHost({
    roleNoticeSender: (thread, entry) => { seen.push([thread, entry.id]); return { ...entry, internal: true }; },
  });
  const { roomNoticeSender } = host.nativeRouterOptions();
  const entry = { id: 'u:1', role: 'user', text: 'wake' };
  assert.deepEqual(roomNoticeSender({ agent: 'claude', providerSessionId: 't1' }, entry), { ...entry, internal: true });
  assert.equal(roomNoticeSender({ agent: 'codex', providerSessionId: 't2' }, entry), entry);
  assert.equal(roomNoticeSender({ agent: 'agy', providerSessionId: 't3' }, entry), entry);
  assert.deepEqual(seen, [['t1', 'u:1']]);
});
