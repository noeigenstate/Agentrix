// The two positions of a local project's lead: the panes as the saved choice has them, what a split and a join carry over, and who tells the owner what.
// The workspace, drafts, earlier conversations, turn activity and pane lifecycle are the app's own; routing, letters and the CLIs behind them are stand-ins.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { createLeadPositions } = require('../electron/app/lead-positions.cjs');
const { createTypedDrafts } = require('../electron/app/typed-drafts.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { createCloseRoles } = require('../electron/app/close-roles.cjs');
const { createCarryOn } = require('../electron/app/carry-on.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { registerAppTerminal } = require('../electron/app/application-ipc.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { isNoticeText } = require('../electron/features/agents/lead-runs.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');

const LEAD = '11111111-1111-4111-8111-111111111111', TALK = '22222222-2222-4222-8222-222222222222';
const tick = async () => { for (let turn = 0; turn < 30; turn++) await null; };

// One start of the app on a folder; the same folder again is the next start.
function app(t, { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'positions-')), conductor = true, enabled = false, state = 'ready', start = true } = {}) {
  const store = new WorkspaceStore(path.join(dir, 'workspace.json')), project = store.projects[0] ?? store.add(fs.mkdtempSync(path.join(dir, 'project-'))).project;
  const choice = { conductor, roles: { 'research-lead': { enabled, model: 'gpt-5.5' } } }, calls = [], reports = [], sessions = new Map(), nativeSpecs = new Map();
  const queue = [], tasks = [], owners = new Map(), Log = class { current() { return null; } };
  let now = 2000, alerts = 0, saves = true;
  const note = name => (...args) => { calls.push([name, ...args]); };
  const routing = { notice: undefined, endSession() {},
    seatsInfo: () => ({ config: choice, conductor: choice.conductor, leadAgent: 'claude', cliStates: { claude: 'ready', codex: state }, routing: { digest: 'd', state: 'trusted', notice: routing.notice },
      positions: !routing.notice && choice.conductor && choice.roles['research-lead'].enabled ? { researcher: 'research-lead', manager: 'orchestrator' } : null }),
    setRouting(_scope, id, config) { if (!saves) return { ok: false }; Object.assign(choice, config); host.leadPositions.matchSaved(id); return { ok: true }; } };
  const host = { macShell: () => ({ kind: 'zsh', file: 'zsh' }), linuxShell: () => ({ kind: 'bash', file: 'bash' }),
    store, sessions, nativeSpecs, routing, fs, path, adapterOf, startupErrors: new Map(), restorePlans: new Map(), quitting: false, PromptQueue, CompletionWork, ActionLog: Log, ConversationLog: Log,
    t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_all, key) => values[key]), report: error => reports.push(error.message), broadcast() {}, scheduleState() {}, send() {},
    now: () => now, Date: class extends Date { static now() { return now; } }, notifyCompletion() { alerts++; }, summarizeTask: () => '', scrubProjectSkills: async () => {},
    createNativeUsage: () => ({ apply() {}, snapshot: () => null }), app: { getVersion: () => 'test' }, getBranch: () => '', localShell: () => ({ kind: 'bash' }), dispatchedOnly: () => null, bindDispatchInbox() {}, disposeDispatchInbox() {}, dashboard: { run() {} }, AgentCalls: { forTerminal: () => null },
    nativeSessions: { forget: async id => { calls.push(['forget', id]); }, start: async (...args) => { calls.push(['start', ...args]); }, stop: async () => {}, tokenRate: () => null },
    renewPosition: note('renew'), startPosition: note('fresh'), deliverLetters: note('deliver'), handoffFile: id => path.join(dir, `${id}.md`),
    heldMessages: { unsent: id => id === store.projects[0].positions?.researcher ? [{ id: 'queued', text: 'not taken yet', pictures: [] }] : [] },
    closeRoles: { take(id, options) { calls.push(['roles', id, options.project?.id]); return null; }, keep() {} },
    typedDrafts: createTypedDrafts({ file: path.join(dir, 'typed-drafts.json'), has: id => !!store.findTerminal(id), report: assert.fail }) };
  host.rooms = createRoomHistory({ userData: dir, findTerminal: id => store.findTerminal(id), getSession: id => sessions.get(id), report: assert.fail,
    memory: { openProjectMemory: async () => ({ available: true, sessions: [] }) } });
  host.leadPositions = createLeadPositions(host);
  host.letters = host.leadPositions.hearLetters({ waiting: (_id, to) => queue.filter(letter => letter.to === to), ready: (_id, to) => queue.filter(letter => letter.to === to), paused: () => [], started: note('started'), tasks: () => tasks,
    ownerWords: (_id, no) => owners.get(no) ?? null, handOver: note('handOver') });
  Object.assign(host, createTurnActivity(host), createTerminalLifecycle(host), { closeRoles: host.closeRoles });
  Object.assign(host, createPublicState(host));
  const shell = createShellEvents(host);
  t.after(async () => {
    for (const s of sessions.values()) { s.completionWork.reset(); s.promptQueue.reset(); }
    await host.rooms.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  if (start) host.leadPositions.start();
  const emit = (id, type, payload, turnId) => shell.structuredEvent(id, { type, payload, turnId, runtimeSessionId: `rt-${id}`, providerSessionId: `p-${id}`, transport: 'claude-sdk', receivedAtMs: ++now });
  return { dir, store, project, host, choice, calls, reports, queue, tasks, owners, routing, emit, setSaves: value => { saves = value; },
    // A pane with an open conversation, kept under this number.
    live(id, threadId) {
      nativeSpecs.set(id, { owner: 'gui', terminalId: id, projectId: project.id, runtimeSessionId: `rt-${id}`, agent: 'claude', sessionId: `s-${id}`, cwd: project.path });
      emit(id, 'session.state', { state: 'starting' });
      store.setRestore(id, { terminal: true, codex: true, agent: 'claude', nativeTransport: 'claude-sdk', threadId });
      host.rooms.observe({ ...nativeSpecs.get(id), providerSessionId: threadId }, now);
    },
    begin: (id, turn, origin = 'user') => emit(id, 'turn.started', { origin, clientMessageId: turn }, turn),
    end: (id, turn, status = 'completed') => emit(id, 'turn.completed', { status }, turn),
    told: () => [project.unread, alerts, project.completionArmed], names: () => calls.map(([name]) => name),
    onDisk: () => JSON.parse(fs.readFileSync(path.join(dir, 'workspace.json'), 'utf8')).projects[0],
    drafts: () => Object.fromEntries(host.typedDrafts.all().kept.map(([id, { text, returned = [] }]) => [id, [text, ...returned.map(draft => draft.text)]])) };
}
// A project that is split, with both conversations open.
async function twoPositions(t) {
  const h = app(t);
  h.live(h.project.id, LEAD);
  assert.deepEqual(h.host.leadPositions.split(h.project.id), { ok: true });
  await tick();
  const { researcher, manager } = h.project.positions;
  h.live(researcher, TALK);
  h.calls.length = 0;
  return Object.assign(h, { researcher, manager });
}

test('a split keeps the running conversation as the manager, opens a fresh Researcher and moves the unsent words to it', async t => {
  const h = app(t), lead = h.project.id;
  h.live(lead, LEAD); h.begin(lead, 't1');
  h.host.typedDrafts.keep(lead, { text: 'half a thought', quote: null, revision: 1, returned: [{ id: 'm1', text: 'came back', quote: null }] });
  const s = h.host.sessions.get(lead);
  assert.deepEqual(h.host.leadPositions.split(lead), { ok: true });
  await tick();
  const { researcher, manager } = h.project.positions;
  assert.deepEqual([manager, h.host.sessions.get(lead) === s, s.codexActivity], [lead, true, 'working'], 'its turn, members and session are left alone');
  assert.deepEqual(h.calls, [['handOver', lead, true], ['renew', lead], ['fresh', lead, researcher]]);
  assert.deepEqual(h.drafts(), { [researcher]: ['half a thought', 'came back'] });
  assert.deepEqual(h.onDisk().positions, { researcher, manager });
  assert.deepEqual(h.host.publicState().projects[0].positions, { researcher, manager });
  // Codex, the CLI of the Researcher's model here, is the one a record does not name.
  assert.deepEqual(h.store.findTerminal(researcher).record.restore, { terminal: true, codex: true, cwd: h.project.path }, 'no conversation yet, so any start of the pane is a fresh one');
  assert.deepEqual([h.host.leadPositions.split(lead), h.project.terminals.length], [{ ok: true }, 1], 'asked again it changes nothing');
  assert.throws(() => h.store.addTerminal(lead), /不能再开一个/);
  assert.ok(h.store.addTerminal(lead, { ownerShell: true }));
});

test('a join ends the Researcher with its members and leaves its conversation, letters and unsent words to the lead', async t => {
  const h = await twoPositions(t), { researcher, manager } = h;
  h.begin(researcher, 'r1'); h.begin(manager, 'm1', 'automatic');
  h.host.typedDrafts.keep(manager, { text: 'mine', quote: null, revision: 1 });
  h.host.typedDrafts.keep(researcher, { text: 'typed', quote: null, revision: 1 });
  assert.deepEqual(h.host.leadPositions.join(h.project.id), { ok: true });
  assert.deepEqual(h.calls, [['handOver', h.project.id], ['roles', researcher, h.project.id], ['forget', researcher], ['renew', manager], ['deliver', h.project.id]]);
  assert.deepEqual([h.project.terminals, h.onDisk().positions, h.host.sessions.has(researcher), h.host.sessions.get(manager).codexActivity], [[], undefined, false, 'working']);
  assert.deepEqual(h.drafts(), { [manager]: ['mine', 'not taken yet', 'typed'] });
  assert.deepEqual((await h.host.rooms.earlier(h.project.id, manager, 'claude')).map(({ id }) => id), [TALK]);
  assert.equal((await h.host.rooms.history(h.project.id, manager)).activeSegment.providerSessionId, LEAD, 'its own conversation goes on');
  h.end(manager, 'm1');
  assert.deepEqual(h.told(), [0, 0, false], 'nothing of the owner’s was open');
});

test('the roles of a pane the workspace has let go are still ended', () => {
  const gone = { terminalId: 'r', nativeStructured: true, bootstrapFile: path.join(os.tmpdir(), 'no-such-pane.json') };
  const roles = createCloseRoles({ sessions: new Map([['r', gone]]), store: { findTerminal: () => null }, AgentCalls: { forTerminal: () => null } });
  assert.equal(roles.take('r'), null);
  assert.ok(roles.take('r', { project: { id: 'p', kind: 'local' } }));
});

test('a split is refused in words, with nothing saved: SSH, conductor off, a second conversation, a missing CLI, an unreviewed file', t => {
  const cases = { SSH: [{}, h => { h.project.kind = 'ssh'; }], 指挥家模式: [{ conductor: false }], 两个对话: [{}, h => { h.store.addTerminal(h.project.id); }], 没有找到: [{ state: 'missing' }],
    还没确认: [{}, h => { const { seatsInfo } = h.routing; h.routing.seatsInfo = () => ({ ...seatsInfo(), routing: { digest: 'd', state: 'pending' } }); }] };
  for (const [words, [options, arrange]] of Object.entries(cases)) {
    const h = app(t, options);
    arrange?.(h);
    const { ok, reason } = h.host.leadPositions.split(h.project.id);
    assert.deepEqual([ok, reason.includes(words), h.project.positions, h.choice.roles['research-lead'].enabled, h.calls], [false, true, undefined, false, []], words);
  }
});

test('with no program that can run, a split is refused before anything is split, with the reason and what to do', t => {
  const none = { claude: 'missing', codex: 'missing', agy: 'missing' }, agy = { ...none, agy: 'ready' }, lead = { lead: 'orchestrator', effective: { orchestrator: { model: 'opus' } } };
  const cases = [[{ cliStates: none }, /没有可以用的编码助手.*安装一个/], [{ cliStates: { ...none, codex: 'unknown' } }, /还在查找/],
    [{ cliStates: agy, catalogPending: { agy: true } }, /正在读取 Antigravity 的模型列表/],
    [{ cliStates: agy, catalogErrors: { agy: 'auth_required' } }, /Antigravity 还没有登录。先登录它/],
    [{ cliStates: agy, catalogErrors: { agy: 'probe_failed' } }, /刷新模型列表/], [{ ...lead, cliStates: { claude: 'outdated' } }, /Claude Code 版本过低.*升级/],
    [{ ...lead, cliStates: { claude: 'incomplete' } }, /Claude Code 安装不完整.*重新安装/],
    [{ ...lead, cliStates: { claude: 'ready' }, issues: [{ slot: 'orchestrator', unreadable: { field: 'model' } }] }, /总指挥的模型读不出来/]];
  for (const [patch, words] of cases) {
    const h = app(t), before = h.onDisk(), { seatsInfo } = h.routing;
    delete h.choice.roles['research-lead'].model;
    h.routing.seatsInfo = () => ({ ...seatsInfo(), leadAgent: null, ...patch });
    const { ok, reason } = h.host.leadPositions.split(h.project.id);
    assert.equal(ok, false);
    assert.match(reason, words);
    assert.deepEqual([h.onDisk(), h.choice.roles['research-lead'].enabled, h.calls, h.reports], [before, false, [], []], reason);
  }
});

test('a start that fails after the split leaves one lead as before, with its words and alert, and the page is told only that', async t => {
  // The save splits before the page asks; the answer is the same whether the start has failed by then or not.
  for (const late of [false, true]) {
    const h = app(t), lead = h.project.id, { leadPositions } = h.host;
    h.live(lead, LEAD); h.begin(lead, 't1');
    h.host.typedDrafts.keep(lead, { text: 'half a thought', quote: null, revision: 1 });
    const s = h.host.sessions.get(lead), starts = [];
    h.host.startPosition = async (_project, id) => { starts.push(id); h.host.startupErrors.set(id, '连接失败。'); throw new Error('start_failed'); };
    h.choice.roles['research-lead'].enabled = true;
    leadPositions.matchSaved(lead);
    assert.ok(h.project.positions);
    if (late) await tick();
    assert.deepEqual(await leadPositions.splitAndOpen(lead), { ok: false, reason: '研究员的对话没有开起来，项目还是原来的样子。原因：连接失败。' });
    assert.deepEqual([h.project.positions, h.project.terminals, h.choice.roles['research-lead'].enabled, h.project.completionArmed], [undefined, [], false, true]);
    assert.deepEqual([h.host.sessions.get(lead) === s, s.codexActivity, h.host.startupErrors.size, starts.length], [true, 'working', 0, 1]);
    assert.ok(h.drafts()[lead].includes('half a thought'));
    h.host.startPosition = async () => {};
    assert.deepEqual(await leadPositions.splitAndOpen(lead), { ok: true }, 'asked again it splits');
    assert.ok(h.project.positions);
  }
});

test('a manager that cannot open takes the split back too; a start called off by a join or a quit does not', async t => {
  const h = app(t), { leadPositions } = h.host;
  h.host.startPosition = async (_project, id) => { if (id === h.project.id) throw new TypeError('cannot read x'); };
  const { ok, reason } = await leadPositions.splitAndOpen(h.project.id);
  assert.deepEqual([ok, reason, h.project.positions], [false, '工程经理的对话没有开起来，项目还是原来的样子。请再试一次。', undefined]);
  for (const end of [() => leadPositions.join(h.project.id), () => { h.host.quitting = true; }]) {
    const gate = Promise.withResolvers();
    h.host.startPosition = () => gate.promise;
    const answer = leadPositions.splitAndOpen(h.project.id);
    await tick();
    end();
    const { enabled } = h.choice.roles['research-lead'], told = h.reports.length;
    gate.reject(new Error('session_closed'));
    await answer;
    assert.deepEqual([h.choice.roles['research-lead'].enabled, h.reports.length], [enabled, told]);
  }
});

test('a save that fails leaves the choice, the panes, the words and the conversations as they were', async t => {
  const one = app(t), before = one.onDisk();
  one.setSaves(false);
  assert.equal(one.host.leadPositions.split(one.project.id).ok, false);
  one.setSaves(true);
  const failing = h => { const { save } = h.store; h.store.save = () => { throw new Error('disk full'); }; return () => { h.store.save = save; }; };
  let mend = failing(one);
  assert.equal(one.host.leadPositions.split(one.project.id).ok, false);
  mend();
  assert.deepEqual([one.onDisk(), one.project.positions, one.project.terminals, one.choice.roles['research-lead'].enabled, one.calls], [before, undefined, undefined, false, []]);

  const two = await twoPositions(t), split = two.onDisk();
  two.host.typedDrafts.keep(two.researcher, { text: 'typed', quote: null, revision: 1 });
  mend = failing(two);
  assert.equal(two.host.leadPositions.join(two.project.id).ok, false);
  mend();
  assert.deepEqual([two.onDisk(), two.choice.roles['research-lead'].enabled, two.calls, two.drafts()], [split, true, [], { [two.researcher]: ['typed'] }]);
  assert.ok(two.host.sessions.has(two.researcher));
});

test('an app that ends in the middle of a split has both positions at its next start, and a join left half done is finished', async t => {
  // The choice was saved, the panes were not.
  const first = app(t, { start: false }), next = app(t, { dir: first.dir, enabled: true });
  await tick();
  const { positions } = next.project;
  assert.deepEqual([positions.manager, next.names().filter(name => name === 'fresh').length], [next.project.id, 2]);
  // The panes were saved, the Researcher never opened: it comes back as its own pane, and nothing is split again.
  const again = app(t, { dir: first.dir, enabled: true });
  assert.deepEqual([again.project.positions, again.project.terminals.length, again.calls], [positions, 1, [['handOver', next.project.id, true]]]);
  // The choice of one lead was saved, the panes were not.
  const joined = app(t, { dir: first.dir });
  assert.deepEqual([joined.project.positions, joined.project.terminals], [undefined, []]);
  // The panes were joined, the letters were not handed over.
  const late = app(t, { dir: first.dir, start: false });
  late.queue.push({ id: 'l1', to: 'researcher' });
  late.host.leadPositions.start();
  assert.deepEqual(late.names(), ['handOver']);
});

test('positions load only as two panes the project has; else, and in an older file, there is one lead and the panes stay', t => {
  const h = app(t), extra = h.store.addTerminal(h.project.id), file = h.store.filename;
  const load = positions => {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(data.projects[0], { positions });
    fs.writeFileSync(file, JSON.stringify(data));
    const [project] = new WorkspaceStore(file).projects;
    assert.equal(project.terminals.length, 1);
    return project.positions;
  };
  const both = { researcher: extra, manager: h.project.id };
  assert.deepEqual(load(both), both);
  for (const bad of [undefined, null, 'x', {}, { researcher: extra }, { researcher: extra, manager: extra }, { researcher: LEAD, manager: h.project.id }]) assert.equal(load(bad), undefined);
});

test('every save is matched to the panes: a refused one is told and taken back; an unreadable file joins nothing, conductor off does', async t => {
  const h = app(t), other = h.store.addTerminal(h.project.id), { leadPositions } = h.host;
  h.choice.roles['research-lead'].enabled = true;
  leadPositions.matchSaved(h.project.id); leadPositions.matchSaved(undefined);
  assert.deepEqual([h.project.positions, h.reports.length, h.choice.roles['research-lead'].enabled], [undefined, 1, false]);
  h.store.removeTerminal(other); h.choice.roles['research-lead'].enabled = true; leadPositions.matchSaved(undefined);
  assert.ok(h.project.positions);
  h.routing.notice = 'file-deleted'; leadPositions.matchSaved(undefined);
  assert.ok(h.project.positions, 'settings that are gone say nothing of the positions');
  h.routing.notice = undefined; h.choice.conductor = false; leadPositions.matchSaved(h.project.id);
  assert.equal(h.project.positions, undefined);
});

test('a save gives each position the model of its own seat', async t => {
  const h = await twoPositions(t), applied = {}, seat = { model: 'claude-opus-5-6', effort: 'high', fast: false };
  const own = { model: 'claude-sonnet-5-6', effort: 'low', fast: false };
  const routing = { seatsInfo: () => ({ lead: 'orchestrator', leadAgent: 'claude' }), leadOptions: (_project, _agent, { position }) => position === 'researcher' ? own : seat };
  createSessionPresentation({ ...h.host, routing, nativeSessions: { applyRouting: async (id, { model, effort }) => { applied[id] = [model, effort]; } } }).refreshRoutingNotes(new Set(), h.project.id);
  assert.deepEqual(applied, { [h.manager]: ['claude-opus-5-6', 'high'], [h.researcher]: ['claude-sonnet-5-6', 'low'] });
});

test('the pane of a position is not closed alone', async t => {
  const h = await twoPositions(t);
  let confirm;
  registerAppTerminal({ ...h.host, registerTerminalIpc: deps => { confirm = deps.confirmTerminalClose; }, confirmTerminalClose: async () => true }, {});
  for (const id of [h.researcher, h.manager]) assert.throws(() => confirm(id, '关闭'), /先合回一个总指挥/);
  assert.equal(await confirm(h.researcher, '重启'), true);
});

test('notice: the Researcher’s answer is told at once, also while the manager works', async t => {
  const h = await twoPositions(t);
  h.begin(h.manager, 'm1', 'automatic'); h.begin(h.researcher, 'r1'); h.end(h.researcher, 'r1');
  assert.deepEqual(h.told(), [1, 1, false]);
  h.begin(h.researcher, 'r2');
  assert.equal(h.project.unread, 0, 'a new message of the owner’s has read it');
});

test('notice: no turn of the manager gives one or takes the Researcher’s, however it began or ends', async t => {
  const h = await twoPositions(t);
  h.begin(h.manager, 'm1'); h.end(h.manager, 'm1');
  assert.deepEqual(h.told(), [0, 0, false]);
  h.begin(h.researcher, 'r1'); h.begin(h.manager, 'm2'); h.end(h.manager, 'm2', 'interrupted');
  assert.deepEqual(h.told(), [0, 0, true]);
  h.end(h.researcher, 'r1');
  assert.deepEqual(h.told(), [1, 1, false]);
});

test('notice: an alert the lead owed at the split is not left for a background turn of the Researcher', async t => {
  const h = app(t);
  h.live(h.project.id, LEAD); h.begin(h.project.id, 't1');
  h.host.leadPositions.split(h.project.id);
  const { researcher, manager } = h.project.positions;
  h.live(researcher, TALK);
  h.end(manager, 't1'); h.begin(researcher, 'bg', 'automatic'); h.end(researcher, 'bg');
  assert.deepEqual(h.told(), [0, 0, false]);
  assert.equal(new WorkspaceStore(h.store.filename).projects[0].owedBefore, true, 'an app that ends meanwhile still owes it');
  h.queue.push({ id: 'end', to: 'researcher', from: 'manager', kind: 'report', title: '' });
  for (const [turn, told] of [['relay', [1, 1, false]], ['later', [1, 1, false]]]) {
    h.begin(researcher, turn, 'automatic'); h.host.letters.started(h.project.id, ['end']); h.end(researcher, turn);
    assert.deepEqual(h.told(), told, 'the relayed end of the work begun before the split tells it, once');
  }
});

test('notice: the relayed end of a task of the owner’s is told once; other letters, wakes and background callbacks tell nothing', async t => {
  const h = await twoPositions(t), relay = (letter, turn) => {
    h.queue.splice(0, 1, { id: turn, to: 'researcher', from: 'manager', ...letter });
    h.begin(h.researcher, turn, 'automatic'); h.host.letters.started(h.project.id, [turn]); h.end(h.researcher, turn);
    return h.told();
  };
  h.owners.set(3, [{ text: 'please build it' }]);
  assert.deepEqual(relay({ kind: 'question', task: 3 }, 'q'), [0, 0, false]);
  assert.deepEqual(relay({ kind: 'report', task: 4 }, 'own'), [0, 0, false], 'a task no message of the owner’s led to');
  assert.deepEqual(relay({ kind: 'report', task: 3 }, 'end'), [1, 1, false]);
  h.host.replayCompletion(h.project, h.host.sessions.get(h.researcher));
  h.begin(h.researcher, 'wake', 'automatic'); h.end(h.researcher, 'wake');
  assert.deepEqual(h.told(), [1, 1, false]);
});

test('notice: after a join the lead tells the end of work of the owner’s that was still open', async t => {
  const h = await twoPositions(t);
  h.tasks.push({ no: 3, state: 'working' }); h.owners.set(3, [{ text: 'please build it' }]);
  h.begin(h.manager, 'm1', 'automatic');
  h.host.leadPositions.join(h.project.id);
  h.end(h.manager, 'm1');
  assert.deepEqual(h.told(), [1, 1, false]);
});

test('carry-on: both positions at work go on after a sudden end, the manager told its letters and arming nothing', async t => {
  const h = await twoPositions(t), file = path.join(h.dir, 'carry-on.json'), sent = [];
  h.queue.push({ id: 'l1', kind: 'task', no: 3, title: 'Faster start', to: 'manager', from: 'researcher' });
  h.begin(h.researcher, 'r1'); h.begin(h.manager, 'm1', 'automatic'); h.host.letters.started(h.project.id, ['l1']);
  Object.assign(h.host.nativeSessions, { isOwnerStopped: () => false, atWork: () => false, snapshot: () => ({ events: [] }), standsUnsent: () => false, keptFor: () => false,
    providerSessionId: id => id === h.manager ? LEAD : TALK,
    send: async (id, _runtime, { text }) => { sent.push([id, text, h.project.completionArmed]); return { status: 'consumed' }; } });
  let timers = [];
  const start = ended => createCarryOn({ host: h.host, heldMessages: { unsent: () => [], keep() {} }, file, version: '1.0.0', keeps: !ended, ended, closedAt: ended ? 0 : undefined, argv: [], now: () => 0,
    report: assert.fail, setTimer: run => { timers.push(run); }, clearTimer() {} });
  start(false).start();
  timers = [];
  h.end(h.researcher, 'r1'); h.end(h.manager, 'm1');
  start(true).start();
  await Promise.all(timers.map(run => run()));
  assert.deepEqual(sent.map(([id, text]) => [id, isNoticeText(text), text.includes('task 3 "Faster start"')]).sort(), [[h.researcher, true, false], [h.manager, true, true]].sort());
  assert.deepEqual([fs.existsSync(file), fs.existsSync(path.join(h.dir, 'carry-on-open.json'))], [false, false], 'told once');
});
