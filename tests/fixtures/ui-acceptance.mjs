import fs from 'node:fs/promises';
import path from 'node:path';
import { roleKind, roleLocks } from '../../electron/features/routing/role-rules.mjs';
import { progressOf, stepsFromEntries } from '../../electron/features/run-steps/run-steps.mjs';
import redaction from '../../electron/features/run-steps/redact.cjs';

// A compact, named team makes every status distinguishable in the actual sidebar.
export const members = [
  ['product', '产品', 'idle', '待命'], ['developer', '开发', 'working', '核对界面'],
  ['qa', '测试', 'awaiting', '等待确认'], ['architect', '架构师', 'stuck', '没有动静', 'silent'],
  ['designer', '设计师', 'stuck', '没能正常结束', 'not_ending'], ['reviewer', '审查', 'stuck', '没能启动', 'start_failed'],
  ['backend', '后端', 'offline', '还没给它配模型', 'no_model'], ['security', '安全', 'offline', '命令行工具没装', 'not_installed'],
  ['frontend', '前端', 'unread', '已交回'],
];
export const note = { call: 'remember', key: '发布前检查', summary: '检查两种窗口宽度', text: '逐项查看窗口里的文字和按钮。', quote: '小窗口也要看。', updated: false };
// The owner's earlier messages to roles, as the room recorded them with main's receipt for each: all reached, some reached, none reached, kept for an
// offline role (with 撤回), and queued behind another role's file changes. A delivery is [seat, status, reason, blockedBy].
// status: the words each receipt shows; failed: the warning words, with main's reason; withdraw: the role whose message 撤回 takes back.
export const receipts = [
  { id: 'all', text: '请一起看登录页。', deliveries: [['product', 'delivered'], ['developer', 'started']],
    status: '产品 已送达；开发 已启动', failed: '' },
  { id: 'some', text: '请核对接口说明。', deliveries: [['qa', 'delivered'], ['backend', 'failed', '还没给它配模型。']],
    status: '测试 已送达', failed: '后端 未送达：还没给它配模型。' },
  { id: 'none', text: '请检查安全设置。', deliveries: [['security', 'failed', '命令行工具没装。']], status: '', failed: '未送达：命令行工具没装。' },
  { id: 'waiting', text: '上线后请看接口说明。', deliveries: [['backend', 'waiting', '还没给它配模型。']], status: '等后端上线：还没给它配模型。', failed: '',
    withdraw: 'backend' },
  { id: 'queued', text: '请改登录页的按钮。', deliveries: [['developer', 'queued', null, { seat: 'qa', name: '测试' }]], status: '排队中：测试正在改文件', failed: '' },
];
// A role's long report (layout B): its opening, eight points (the last five folded), a picture it took and its report page, both in the test project,
// and a decision for the lead with main's question words. shot: the picture copied into the project; folded: the pieces behind 展开全文 (the last five
// points and the closing line that names the files).
export const report = { lead: '窗口检查：3 项通过，1 项没过。', points: 8, folded: 6, shot: 'window-dark.png', page: 'report.html', decisions: 2,
  decision: '报错提示挪到输入框上方还是窗口顶部？', source: new URL('../../docs/images/appearance-dark-reading.png', import.meta.url) };
const reportSummary = folder => [report.lead, '', ...Array.from({ length: report.points }, (_, index) => `- **第 ${index + 1} 项**：两种窗口宽度都看过。`), '',
  `截图 ${path.join(folder, report.shot)}，报告页 ${path.join(folder, report.page)}`].join('\n');
// A role that woke an idle colleague to ask it something: main marks the talk woke, and the room says one quiet line of who asked whom; 查看 opens the
// asked role's run. from/to: [seat, name, runId].
export const wake = { askId: 'wake', from: ['developer', '开发', 'developer'], to: ['product', '产品', 'product-answer'], question: '登录页的按钮用哪种颜色？' };
// The width of a narrow column the role's report must still fit: no line runs out of it and the picture stays a small thumbnail.
export const narrow = { width: 420, thumbHeight: 100 };
// The picture the owner attaches: the fixture's project image, drawn as a PNG by the page itself.
export const pictureFile = new URL('./project-images/rayrea-app.svg', import.meta.url);
// Main's refusals of a message to roles: thrown, as a send main cannot take; failed, as a receipt where no role got it.
export const refusals = {
  thrown: '这个角色收不了图片：远程项目暂不支持从群聊直接发送给角色。',
  failed: '这个角色收不了图片：当前使用的工具没有图片输入。',
};

// An error main reports while a native session is open, and the several lines the owner types under it.
export const nativeNotice = { error: '没能读取会话记录：文件正被另一个程序占用。', lines: ['第一行：按钮颜色。', '第二行：标题字号。', '第三行：间距。', '第四行：图标。'] };

function runRecord(item) {
  const entries = item.stuck?.reason === 'start_failed' ? [] : [{ id: 'update', role: 'assistant', at: item.startedAt, text: '正在核对窗口。' }];
  const steps = stepsFromEntries(entries, { redact: redaction.stepRedactor() });
  return { runId: item.runId, seat: item.seat, title: item.title, agent: 'codex', model: 'gpt-6.2-sol', state: item.awaiting ? 'waiting' : item.state,
    startedAt: item.startedAt, endedAt: item.endedAt, failure: null, steps, progress: progressOf(steps, { live: item.endedAt === null, failed: false }),
    result: null, report: null, missing: steps.length ? null : 'not-started', revision: 1, omitted: 0 };
}

async function routingFixture() {
  const team = JSON.parse(await fs.readFile(new URL('./team-seats.json', import.meta.url), 'utf8'));
  const authors = ['developer'], fresh = ['reviewer', 'qa'];
  for (const [id, name] of members.filter(([id]) => !team.defaults[id])) {
    team.roles.push({ id, name, duty: name, detail: name, outputs: '验收结果' });
    team.defaults[id] = team.defaults.developer;
  }
  const roles = team.roles.map(role => {
    const kind = roleKind(role.id, authors), member = members.find(([id]) => id === role.id);
    const presence = member?.[2] === 'offline' ? { state: 'offline', reason: member[4] } : { state: 'online' };
    return { ...role, kind, source: 'builtin', enabled: true, defaultEnabled: true, fresh: fresh.includes(role.id), defaultFresh: fresh.includes(role.id),
      presence, defaultSeat: team.defaults[role.id], locked: roleLocks(kind, 'builtin') };
  });
  team.catalog.find(row => row.model === team.defaults.developer.model).ultrafast = true;
  return { ...team, roles, seats: roles.map(role => role.id), lead: 'orchestrator', leadAgent: 'claude', authors, fresh, conductor: true,
    leads: { claude: team.defaults.orchestrator, codex: team.defaults.developer }, template: { roles: {}, conductor: true }, config: null, current: null, currentRoles: null,
    routing: { layer: 'template', state: 'absent', remote: false, path: null, digest: null, actions: [] },
    effective: team.defaults, installed: { claude: true, codex: true }, issues: [], catalogAt: { claude: null, codex: null } };
}

// One finished turn of the lead's native session, as main's snapshot gives it.
function leadEvents(projectId, terminalId) {
  const event = (sequence, type, payload, itemId = null) => ({ schemaVersion: 1, eventId: 'lead-' + sequence, sequence, connectionEpoch: 'fixture', provider: 'claude',
    transport: 'claude-sdk', projectId, terminalId, runtimeSessionId: 'fixture-lead', providerSessionId: null, runId: null, turnId: 'turn-1', itemId, replay: true, type, payload });
  return [event(1, 'session.state', { state: 'idle' }), event(2, 'turn.started', { origin: 'user', clientMessageId: 'c1' }),
    event(3, 'item.upsert', { kind: 'user-message', status: 'completed', content: { text: '请检查窗口。', clientMessageId: 'c1' } }, 'u1'),
    event(4, 'item.upsert', { kind: 'tool', status: 'completed', content: { name: 'memory_remember', server: 'agentrix',
      input: { key: note.key, summary: note.summary, text: note.text, quote: note.quote }, output: JSON.stringify({ key: note.key, updated: false }) } }, 'n1'),
    event(5, 'item.delta', { channel: 'text', text: '已派给测试核对窗口。' }, 'm1'),
    event(6, 'turn.completed', { status: 'completed', error: null })];
}

export async function installFixture(app, page, projectId) {
  const { value: workspace } = await page.evaluate(() => window.agentrix.getState());
  const project = workspace.projects.find(row => row.id === projectId);
  if (workspace.projects.length !== 1 || !project) throw new Error('验收窗口没有载入指定的测试项目');
  const terminal = project.terminals[0], now = Date.now(), routing = await routingFixture();
  const items = members.filter(([, , status]) => !['idle', 'offline'].includes(status)).map(([seat, name, status, word, reason]) => ({
    id: 'dispatch:' + seat, runId: seat, seat, seatName: name, seatSource: 'declared', title: status === 'working' || status === 'awaiting' ? word : '看窗口',
    state: status === 'unread' ? 'done' : 'running', startedAt: now - 360000, endedAt: status === 'unread' ? now : null,
    awaiting: status === 'awaiting' ? 'owner' : null, stuck: status === 'stuck' ? { since: now - 300000, reason, runId: seat } : null,
  }));
  const call = { agent: 'codex', model: 'gpt-6.2-sol', items, count: items.length };
  // The lead runs as a native session (no terminal session): its view draws the room, and main answers the session's snapshot with one finished turn.
  Object.assign(terminal, { agent: 'claude', status: 'running', cliActive: true, sessionId: null, nativeRuntimeSessionId: 'fixture-lead', shellReady: true, ownerShell: false,
    agentStartedAt: now - 360000, cliState: { sessionId: 'fixture-lead', state: 'idle', phase: 'ready', revision: 1, updatedAt: now },
    agentUsage: { provider: null, context: null, round: null, total: null, limits: [], ...terminal.agentUsage, model: 'opus', calls: [call] } });
  const roomMembers = routing.roles.map(role => {
    const item = items.find(row => row.seat === role.id), agent = role.id === 'orchestrator' ? 'claude' : 'codex';
    return { seat: role.id, name: role.name, presence: role.presence, model: routing.effective[role.id].model, agent, billing: 'subscription',
      lastRunId: item?.runId ?? null, running: item?.state === 'running' ? [{ runId: item.runId, title: item.title }] : [], awaiting: !!item?.awaiting, stuck: item?.stuck ?? null };
  });
  const conversation = [{ id: 'ask', role: 'user', at: now - 4000, text: '请记住发布前的检查。' },
    { id: 'note', role: 'tool', at: now - 3000, tool: { kind: 'mcp', tool: 'mcp__agentrix__memory_remember', target: '', detail: '', done: true, memory: note } },
    { id: 'reply', role: 'assistant', at: now - 2000, text: '已保存检查说明。' }];
  const speaker = { kind: 'agent', role: 'role', seatId: 'qa', seatName: '测试', runId: 'report', model: 'gpt-6.2-sol', modelVerified: true, agent: 'codex' };
  const entry = { roomId: projectId, segmentId: 'fixture', turnId: null, speaker, provenance: 'memory' };
  const side = ([seatId, seatName, runId]) => ({ ...speaker, seatId, seatName, runId });
  await fs.copyFile(report.source, path.join(project.path, report.shot));
  await fs.writeFile(path.join(project.path, report.page), '<!doctype html><meta charset="utf-8"><title>验收报告</title><h1>验收报告</h1>');
  const entries = [
    { ...entry, id: 'fixture:room:dispatch:report', at: now - 1000, blocks: [{ kind: 'dispatch', runId: 'report', seat: 'qa', title: '窗口检查', state: 'done',
      startedAt: now - 1000, endedAt: now, readOnly: true, speaker }] },
    { ...entry, id: 'fixture:room:handback:report', at: now, blocks: [{ kind: 'handback', runId: 'report', summary: reportSummary(project.path),
      changedFiles: 2, checks: { passed: 3, failed: 1 }, needsDecision: report.decisions }] },
    // Main's question to the lead, recorded with the handback that leaves decisions: the report says its words.
    { ...entry, id: 'fixture:room:question:report', at: now, blocks: [{ kind: 'role-question', runId: 'report', text: report.decision, awaiting: 'lead' }] },
    { ...entry, id: 'fixture:room:talk:' + wake.askId, at: now - 1500, speaker: side(wake.from), blocks: [{ kind: 'role-talk', askId: wake.askId,
      from: side(wake.from), to: side(wake.to), question: wake.question, answer: null, woke: true }] },
    ...receipts.map((sent, i) => ({ ...entry, id: 'fixture:room:owner:' + sent.id, at: now - 9000 + i * 1000, speaker: { kind: 'owner' }, provenance: 'owner_ipc',
      blocks: [{ kind: 'text', text: sent.text }], targets: sent.deliveries.map(([seat]) => ({ seat })),
      deliveries: sent.deliveries.map(([seat, status, reason, blockedBy]) => ({ target: { seat }, status, ...(reason ? { reason } : {}), ...(blockedBy ? { blockedBy } : {}) })),
      ...(sent.deliveries.every(([, status]) => status === 'failed') ? { delivery: 'failed' } : {}) })),
  ];
  await app.evaluate(({ ipcMain, BrowserWindow }, data) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents, send = wc.send.bind(wc);
    // Startup and telemetry can publish another workspace snapshot. Keep the model stable across those events and reloads.
    // The owner's own preferences (the activity pane's toggle) still pass through: main sends the whole state first, then only the fields that changed.
    wc.send = (channel, ...args) => {
      if (channel !== 'workspace:changed') return send(channel, ...args);
      const settings = args[0]?.settings ?? args[0]?.fields?.settings;
      if (settings) data.workspace.settings = settings;
      return send(channel, data.workspace);
    };
    const answer = (channel, value) => {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, () => ({ ok: true, value }));
    };
    for (const channel of ['routing:seats', 'routing:refresh']) answer(channel, data.routing);
    answer('native:snapshot', { lastSequence: data.lead.length, events: data.lead.map(event => ({ ...event, receivedAtMs: Date.now(), occurredAtMs: Date.now() })) });
    answer('workspace:state', data.workspace); answer('room:members', data.roomMembers); answer('room:entries', data.entries); answer('terminal:conversation', data.conversation);
    ipcMain.removeHandler('memory:run-view');
    ipcMain.handle('memory:run-view', (_event, _project, id) => ({ ok: true, value: data.runs.find(run => run.runId === id) ?? null }));
    globalThis.uiAcceptanceActions = [];
    for (const channel of ['agents:stop', 'agents:wait-stuck-role', 'room:stop-and-resume', 'room:withdraw']) {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (_event, ...args) => { globalThis.uiAcceptanceActions.push([channel, ...args]); return { ok: true, value: { status: 'accepted' } }; });
    }
    // The owner's messages to roles are recorded, never delivered. refusal: how main answers the next one (thrown, failed, or taken). The answer names
    // the message by the id the window gave it, as main does: under another id the window takes it for one sent before and drops its bubble.
    globalThis.uiAcceptanceSends = []; globalThis.uiAcceptanceRefusal = null;
    ipcMain.removeHandler('room:send');
    ipcMain.handle('room:send', (_event, _project, _terminal, input) => {
      globalThis.uiAcceptanceSends.push(input);
      const refusal = globalThis.uiAcceptanceRefusal;
      if (refusal === 'thrown') return { ok: false, error: data.refusals.thrown };
      const deliveries = input.targets.map(target => refusal === 'failed' ? { target, status: 'failed', reason: data.refusals.failed } : { target, status: 'delivered' });
      return { ok: true, value: { messageId: input.messageId, deliveries } };
    });
    globalThis.uiAcceptanceUnread = () => {
      data.workspace.projects[0].terminals[0].agentUsage.calls[0].items.find(item => item.state === 'done').endedAt = Date.now();
      send('workspace:changed', data.workspace);
    };
    // The stuck card opens its recovery dialog. The room's progress link opens the same member's window.
    globalThis.uiAcceptanceStuckRun = () => {
      const p = data.workspace.projects[0], original = data.entries[0], runId = 'architect', at = Date.now();
      const speaker = { ...original.speaker, runId, seatId: runId, seatName: '架构师' };
      const block = { ...original.blocks[0], runId, seat: runId, speaker, state: 'running', startedAt: at, endedAt: null, title: '核对卡住成员' };
      send('room:entries', { projectId: p.id, terminalId: p.terminals[0].id, entries: [{ ...original, id: 'fixture:room:dispatch:' + runId, speaker, at, blocks: [block] }] });
    };
  }, { workspace, routing, roomMembers, entries, conversation, runs: items.map(runRecord), refusals, lead: leadEvents(projectId, terminal.id) });
}
