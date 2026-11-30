const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fork } = require('node:child_process');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { once } = require('node:events');
const { createProjectHandoff } = require('../electron/app/project-handoff.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { createTerminalLifecycle, isolateStagedRestore } = require('../electron/app/terminal-lifecycle.cjs');
const { createSwitchHost } = require('../electron/features/terminal/switch-host.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createClaudeActivity } = require('../electron/features/terminal-events/claude-activity.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { resolveDbPath } = require('../electron/features/memory/db.cjs');
const { DatabaseSync } = require('node:sqlite');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { writeBootstrap, removeBootstrap, updateDispatchSeats, updateDispatchLaunchSeats, updateBootstrapLead, updateBootstrapMode } =
  require('../electron/features/terminal-events/bootstrap-file.cjs');
const { startupNote, leadHandoffPrompt } = require('../electron/features/agents/handoff.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { started, running, ended } = require('./helpers/dispatch-events.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { writeFileAtomic } = require('../electron/atomic-write.cjs');
const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
const { ActionLog, TranscriptTail } = require('../electron/agent-actions.cjs');
const { PromptQueue, promptText } = require('../electron/prompt-queue.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { createTerminalEnvironment } = require('../electron/terminal-env.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { ApprovalGuard, approvalStamp } = require('../electron/features/terminal/approval-guard.cjs');
const { acceptShellEvent, InputGate, SubmissionTracker } = require('../electron/terminal-input.cjs');
const { TerminalTitleTracker } = require('../electron/terminal-title.cjs');

const CODEX = { model: 'gpt-6.2-sol', effort: 'high' };
const AGY = { model: 'gemini-3.1-pro', effort: 'high' };
const CLAUDE = { model: 'claude-sonnet-5-5', effort: 'high' };
const OWNER = 'Start here. ' + '版本和路径 keep exactly. '.repeat(55) + 'Owner message ends here.';
const NOTE = 'Parser work is complete.\n\n  Next, verify the Windows build at C:\\Users\\example\\work and connect to 10.20.30.40.\n'
  + 'Contact build@example.test.\nDEPLOY_TOKEN=handoff-fixture-secret\n\nLeave this blank line intact.\n'
  + '## Current goal\nComplete the migration.\n## Done\nThe parser.\n## In progress\nFixture checks.\n## Next steps\nRun the focused tests.\n'
  + '## Agreements and decisions with the owner\nKeep the records.\n## Open problems and questions for the owner\nNo questions.\n'
  + '## Cautions\nKeep the old fixtures.\n## Workspace state\nThe current branch.';
const limits = { timeout: 15000 * timeoutScale };
const isLeadHandoffRequest = text => text.startsWith('<agentrix-handoff> [Agentrix]');

function fakeProvider(fixture) {
  return { facts: () => [], usage: { summary: () => ({}) }, create(spec, receive) {
    const api = createEventStream(spec, receive), sent = [];
    const state = state => api.publish('session.state', { state, reason: null });
    const provider = spec.providerSessionId || randomUUID();
    const record = { spec, provider, sent, state, closed: false };
    function reply(text) {
      receive.captureReply?.(record.turn, 'answer', { text, final: true });
      api.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'Rendered preview' } }, { itemId: 'answer' });
      api.publish('turn.completed', { status: 'completed', durationMs: 1, tokens: null });
    }
    Object.assign(record, {
      finish(text) { reply(text); state('idle'); },
      async start() {
        state('starting');
        const stage = fixture.stage;
        if (stage?.agent === spec.agent) { stage.started.resolve(record); await stage.ready.promise; }
        api.provider(provider);
        state(fixture.restored && spec.agent === 'codex' ? 'running' : 'idle');
        return { providerSessionId: provider };
      },
      resume() { return this.start(); },
      activity: () => ({ known: true, count: 0 }), snapshot: api.snapshot,
      send(message) {
        sent.push(message);
        if (message.text.startsWith('[Agentrix] Role run ')) fixture.roleNotice?.resolve(message);
        const turn = record.turn = randomUUID();
        api.turn(turn);
        api.publish('turn.started', { origin: 'user', clientMessageId: message.clientMessageId });
        state('running');
        api.publish('item.upsert', { kind: 'user-message', status: 'completed',
          content: { text: message.text, clientMessageId: message.clientMessageId } }, { itemId: message.clientMessageId });
        if (fixture.silent && isLeadHandoffRequest(message.text)) {
          if (fixture.partial) api.publish('item.upsert', { kind: 'agent-message', status: 'in-progress', content: { text: fixture.partial } }, { itemId: 'answer' });
          fixture.noteSent?.resolve();
          return { status: 'delivered' };
        }
        record.finish(message.text === OWNER ? 'Original work is in the record.' : fixture.note ?? NOTE);
        return { status: 'delivered' };
      },
      close() { record.closed = true; state('stopped'); },
    });
    fixture.runtimes.push(record);
    return record;
  } };
}

function setupRoles(root, project) {
  const receipt = id => path.join(root, `fake-role-${id}.json`);
  const read = id => JSON.parse(fs.readFileSync(receipt(id), 'utf8'));
  const write = (id, run) => fs.writeFileSync(receipt(id), JSON.stringify(run), { mode: 0o600 });
  const roleTools = bootstrap => createRoleTools({ cwd: project.path, env: { AGENTRIX_BOOTSTRAP: bootstrap }, tempRoot: root,
    async engine(args, { onEvent }) {
      if (args.includes('--detach')) {
        const id = randomUUID();
        write(id, { out: args[args.indexOf('--out') + 1], ended: false });
        onEvent(started(id, 'codex')); return;
      }
      for (const id of args.slice(1, args.indexOf('--cwd'))) onEvent(read(id).ended ? ended(id) : running(id));
    },
  }).tools;
  return { roleTools, finishRole(id) {
    const run = read(id);
    fs.writeFileSync(run.out, 'The old role finished this work.', { mode: 0o600 });
    write(id, { ...run, ended: true });
  } };
}

async function detachedResult(f, id) {
  const child = fork(__filename, ['lead-role-peer', f.root, f.project.path, f.active().bootstrapFile, id],
    { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const [message, exit] = await Promise.all([once(child, 'message'), once(child, 'exit')]);
  assert.deepEqual(exit, [0, null]);
  return message[0];
}

function setupHost(f, project, root, runtimeDir, memory) {
  const sessions = new Map(), nativeSpecs = new Map(), record = { restore: {} };
  const store = { projects: [project], settings: { language: 'en' }, warning: null, findTerminal: () => ({ project, record }),
    setRestore(_id, patch) {
      record.restore = { ...record.restore, ...patch };
      if (patch.pendingLeadSwitch === null) delete record.restore.pendingLeadSwitch;
    },
    expectCompletion(_id, expected = true) { if (expected) f.completionArms++; },
    complete() { f.completionCalls++; return false; } };
  const host = {
    sessions, nativeSpecs, store: isolateStagedRestore(store, sessions), runtimeDir, fs, path, randomUUID, applyActivity() {}, scheduleState() {}, report: assert.fail,
    findProject: () => project, adapterOf, agents: { getState: () => ({ claude: { installed: true }, codex: { installed: true }, agy: { installed: true } }) },
    eventServer: { name: 'fixture', address: 'fixture' }, integrationDir: path.resolve(__dirname, '../integration'),
    createTerminalEnvironment, withoutAppImage: env => env, startupNote, READING_NOTE: 'Reading view.',
    writeSeatMap: JSON.stringify, writeBootstrap, removeBootstrap, updateDispatchSeats, updateDispatchLaunchSeats, updateBootstrapLead, updateBootstrapMode,
    updateBootstrapBackground() {}, writeFileAtomic, t: text => text, now: Date.now,
    readingHistory: { close() {} }, bindDispatchInbox() {}, disposeDispatchInbox() {}, stopUsageAccount() {},
    nativeSubagent() {}, endSkillSession() {}, CompletionWork, ConversationLog, ActionLog, PromptQueue, AgentCalls: { forTerminal: () => null },
    promptText,
    ApprovalGuard, approvalStamp, acceptShellEvent, InputGate, SubmissionTracker, TerminalTitleTracker,
    process: { platform: 'win32', env: {} }, powershellPath: 'fake-powershell', accountEnvironment: () => ({}),
    terminalHooks: () => null, claudeLocator: { peek: () => null }, codexLocator: { peek: () => null },
    launchPlans: new Map(), restorePlans: new Map(), startupErrors: new Map(), captureBranch() {}, broadcast() {},
    launchCommand: () => 'fake-claude', isTerminalResponse: () => false, acceptDispatchEvent: () => false,
    pty: { spawn: () => ({ onData() {}, onExit() {}, kill() {}, write() {} }) },
    dashboard: { run() {}, quota() {} }, createNativeUsage: () => ({ apply() {} }),
    refreshRemoteRouting: () => null, send(channel, event) {
      if (channel !== 'native:event') return;
      f.events.push(event);
      if (event.type !== 'switch.updated' || event.payload.phase !== 'preparing') return;
      queueMicrotask(() => host.nativeSessions.answer('pane', event.runtimeSessionId, 'draft', {
        handoff: { changeId: event.payload.changeId, draft: { version: 0, text: '', images: [], undelivered: [] } },
      }));
    },
  };
  Object.assign(host, createProjectHandoff({ app: { getPath: () => root }, getStore: () => store, sessions, memory,
    getNativeSessions: () => host.nativeSessions, noteTimeoutMs: (f.terminalSource ? 1000 : 35) * timeoutScale,
    readRoleReceipt: (_cwd, id) => f.roleReceipts?.get(id),
    execGit: async args => {
      if (args[0] === 'symbolic-ref') return 'fixture-branch\n';
      if (args[0] === 'rev-parse') return 'fedcba9876543210\n';
      if (args[0] === 'status') return ' M tracked.txt\0?? new.txt\0';
      if (args[0] === 'rev-list') return '3\n';
      assert.fail(args.join(' '));
    },
  }));
  Object.assign(host, createSwitchHost(host), createHostInputs(host), createTerminalLifecycle(host), createShellEvents(host), createNativeHost(host));
  return host;
}

async function fixture(t, { kind = 'local', conductor = true, silent = false, claudePath = 'api-only', terminalSource = false, initialSeat, restore } = {}) {
  const parent = path.resolve(__dirname, '../.test-output');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'cross-cli-main-')));
  const runtimeDir = fs.mkdtempSync(path.join(root, 'runtime-'));
  const project = { id: 'project', kind, name: 'Fixture', path: path.join(root, 'project') };
  fs.mkdirSync(project.path);
  initMemoryTestGit(kind === 'ssh' ? root : project.path);
  if (kind !== 'ssh') {
    const location = resolveDbPath(project.path, { userData: root, create: false });
    assert.equal(path.resolve(location.gitRoot), fs.realpathSync(project.path));
    assert.equal(path.resolve(location.dir), path.join(project.path, '.git', 'agentrix'));
  }
  const f = { runtimes: [], events: [], completionArms: 0, completionCalls: 0, silent, terminalSource, restored: !!restore, project, root, runtimeDir, memoryErrors: [] };
  const memory = createMainMemory({ userData: root, report: reason => f.memoryErrors.push(reason) });
  const host = setupHost(f, project, root, runtimeDir, memory);
  const provider = fakeProvider(f), presentation = createSessionPresentation(host), reconciles = [];
  let router;
  const routing = host.routing = new RoutingStore({ dataDir: root, guideFile: path.resolve(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => [project], getAgents: host.agents.getState, changed: presentation.refreshRoutingNotes, report: assert.fail });
  const save = (seat, enabled = true, roles = {}) => {
    const current = routing.seatsInfo(project.id);
    const config = { conductor: enabled, roles: { ...roles, orchestrator: seat } };
    assert.deepEqual(routing.setRouting('project', project.id, config, current.routing.digest ?? null), { ok: true });
  };
  t.after(async () => {
    routing.close();
    await router?.close();
    for (const session of host.sessions.values()) session.activityMonitor?.stop();
    await memory.flush();
    assert.equal(path.dirname(root), fs.realpathSync(parent));
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  save(initialSeat ?? (terminalSource ? CLAUDE : CODEX), conductor);
  router = createRouter({ ...host.nativeRouterOptions(root, provider, provider, { agy: provider }), claude: provider,
    settings: { get: () => ({ claudePath }) } });
  host.nativeSessions = { ...router, reconcileLead(id, terminals) { reconciles.push(id); return router.reconcileLead(id, terminals); } };
  if (restore) host.store.setRestore('pane', restore);
  const { runtimeSessionId } = restore ? await host.restoreTerminal('pane') :
    terminalSource ? setupTerminalSource(f, host, project, root) : await router.start('pane', { agent: 'codex' });
  const settle = async () => {
    await Promise.resolve();
    await router.settled();
  };
  return Object.assign(f, setupRoles(root, project), { host, memory, router, save, settle, reconciles, runtimeSessionId,
    active: () => host.sessions.get('pane'), source: f.runtimes[0],
    async switchToAgy() { save(AGY); await settle(); },
    getHandoff() {
      const file = this.active().nativeSpec.handoffFile;
      assert.equal(typeof file, 'string', 'the current conversation must receive the generated handoff');
      return fs.readFileSync(file, 'utf8');
    },
    rows() {
      const location = resolveDbPath(project.path, { userData: root, create: false });
      using db = new DatabaseSync(location.dbPath, { readOnly: true });
      return db.prepare('SELECT kind, speaker_kind, body FROM timeline ORDER BY seq').all();
    },
  });
}

function setupTerminalSource(f, host, project, root) {
  const provider = randomUUID(), transcript = path.join(root, `${provider}.jsonl`);
  const calls = { setFolder() {}, bindBackground() {}, backgroundRecord() {}, stopSubagents() {} };
  Object.assign(host, { claudeConversation, TranscriptTail, claudeConfigDir: () => root, prepareReading() {}, callsOf: () => calls,
    readEvery: () => 1000, usageHistory() {}, describeActions() {}, claudeRecord() {}, noteSettings() {}, refreshClaudeAccounts() {},
    summarizeTask: () => '', isLocalAgentCommand: () => false, publishAction() {}, publishConversation() {}, notifyCompletion: assert.fail,
    setTimeout: () => ({ unref() {} }), monitorActivity: (read, apply) => ({ async poll() {
      const snapshot = await read(); if (snapshot) apply(snapshot); return snapshot;
    }, stop() {} }),
  });
  const activity = createClaudeActivity(host);
  Object.assign(host, activity);
  host.startTerminal('pane');
  const source = f.oldTerminal = host.sessions.get('pane'), at = Date.now() - 100;
  Object.assign(source, { agent: 'claude', status: 'codex', cliActive: true, activitySince: at - 100,
    cliState: { state: 'idle', sessionId: source.sessionId, updatedAt: at }, memoryOwnerSubmissions: [{ text: OWNER, at }] });
  host.routing.launch(project, false, source.sessionId, { agent: source.agent, started: true });
  const append = (type, uuid, text, time) => fs.appendFileSync(transcript, JSON.stringify({ type, uuid, sessionId: provider, timestamp: new Date(time).toISOString(),
    message: { content: [{ type: 'text', text }], ...(type === 'assistant' && { model: CLAUDE.model, stop_reason: 'end_turn' }) },
  }) + '\n', { mode: 0o600 });
  append('user', 'last-owner', OWNER, at);
  append('assistant', 'last-answer', 'Fixture terminal reply just before the switch.', at + 1);
  host.followClaude(project, source, { sessionId: provider, transcriptPath: transcript });
  source.completionWork.reading = false;
  const submit = (prompt, id, reply, timestamp) => {
    host.claudeActivity(project, source, { state: 'working', hookEvent: 'UserPromptSubmit', prompt, promptId: id,
      sessionId: provider, transcriptPath: transcript, eventId: provider + ':' + id, sentAt: timestamp });
    append('user', id, prompt, timestamp);
    append('assistant', id + '-answer', reply, timestamp + 1);
    return source.activityMonitor.poll();
  };
  source.terminal.write = data => {
    const prompt = data.slice(6, -7);
    assert.ok(isLeadHandoffRequest(prompt));
    f.completionsBeforeHandoff = f.completionCalls;
    void submit(prompt, 'handoff', NOTE, Date.now()).catch(host.report);
  };
  f.submitTerminalOwner = async prompt => {
    const timestamp = Date.now();
    source.memoryOwnerSubmissions.push({ text: prompt, at: timestamp });
    await submit(prompt, 'quoted-handoff', 'The owner quoted an example.', timestamp);
  };
  return {};
}

async function startRole(f, title = 'Build a fixture') {
  const active = f.active(), tools = f.roleTools(active.bootstrapFile);
  const role = await tools.start_role({ seat: 'developer', title, brief: 'Fixture work.', allow: ['src/**'] });
  active.calls ??= { calls: new Map(), endSession() {}, dispose() {} };
  active.calls.calls.set(role.id, { key: role.id, id: 'dispatch:' + role.id, dispatch: true, roleSeat: role.seat, title });
  return { ...role, tools };
}

if (process.argv[2] === 'lead-role-peer') {
  const [, , , root, projectPath, bootstrap, id] = process.argv;
  const { roleTools } = setupRoles(root, { path: projectPath });
  roleTools(bootstrap).role_result({ id }).then(result => process.send(result, () => process.disconnect()), error => {
    process.send({ error: error.message }, () => process.disconnect());
  });
} else {
  test('saving a cross-CLI seat waits for the current turn and commits in the same pane', limits, async t => {
    const f = await fixture(t);
    f.source.state('running');
    f.save(AGY); await f.settle();
    assert.equal(f.router.switchState('pane')?.phase, 'waiting-turn');
    assert.equal(f.active().agent, 'codex');
    f.source.state('idle'); await f.settle();
    assert.equal(f.active().agent, 'agy');
    assert.equal(f.active().terminalId, 'pane');
    assert.equal(f.host.store.findTerminal().record.restore.threadId, f.runtimes.at(-1).provider);
    assert.equal(f.runtimes.at(-1).sent.length, 0);
  });

  test('the handoff contains the full old lead note, inherited roles, Git totals and the whole owner message', limits, async t => {
    const f = await fixture(t), role = await startRole(f);
    const waiting = await startRole(f, 'Waiting fixture'), unread = await startRole(f, 'Unread fixture'), read = await startRole(f, 'Read fixture');
    f.active().calls.calls.get(waiting.id).awaiting = 'owner';
    f.roleReceipts = new Map([[waiting.id, { ownerWait: 'waiting for a choice', menu: { title: 'Choose the release branch' } }]]);
    for (const finished of [unread, read]) {
      f.finishRole(finished.id);
      f.active().calls.calls.get(finished.id).done = true;
    }
    await read.tools.role_result({ id: read.id });
    await f.router.send('pane', f.runtimeSessionId, { clientMessageId: randomUUID(), text: OWNER }, 'owner');
    await f.switchToAgy();
    const text = f.getHandoff();
    assert.equal(text.startsWith('\uFEFF'), process.platform === 'win32');
    assert.ok(Buffer.byteLength(text) <= 32 * 1024);
    for (const value of ['> Parser work is complete.', '>   Next, verify', role.id, 'Build a fixture', 'fixture-branch', 'fedcba9876543210',
      'Uncommitted files: 2', 'Unpushed commits: 3', OWNER, 'Original work is in the record.',
      waiting.id, 'Choose the release branch', unread.id, 'Unread fixture | ended, result not read yet']) assert.ok(text.includes(value), value);
    assert.ok(!text.includes(read.id));
    assert.match(f.active().nativeSpec.context, /taking over work in progress/i);
  });

  test('a timed out old lead stays open and its late note is included after it becomes idle', limits, async t => {
    const f = await fixture(t, { silent: true });
    await f.switchToAgy();
    assert.equal(f.active().agent, 'codex');
    assert.equal(f.source.closed, false);
    assert.equal(f.router.switchState('pane').phase, 'handing-off');
    assert.ok(f.router.switchState('pane').requestId);
    f.source.finish(NOTE);
    await f.settle();
    assert.equal(f.active().agent, 'agy');
    assert.match(f.getHandoff(), /> Parser work is complete\./);
  });

  test('a routing save during a hung handoff gives the latest target its own handoff file', limits, async t => {
    const f = await fixture(t, { silent: true }), latest = { model: 'gemini-3-flash', effort: 'high' };
    f.noteSent = Promise.withResolvers();
    f.save(AGY);
    await f.noteSent.promise;
    f.save(latest);
    await f.settle();
    assert.equal(f.active().agent, 'codex');
    assert.equal(f.source.closed, false);
    f.source.state('idle');
    await f.settle();
    assert.equal(f.active().nativeSpec.model, latest.model);
    assert.equal(f.runtimes.length, 2);
    assert.equal(f.source.sent.length, 1);
    assert.match(f.getHandoff(), /previous lead wrote no handoff note:/i);
    assert.match(f.getHandoff(), /gemini-3-flash/);
    assert.doesNotMatch(f.getHandoff(), /gemini-3\.1-pro/);
    assert.equal(fs.readdirSync(path.join(f.root, 'handoff', 'lead-switch')).length, 1);
  });

  test('only the current Switch now choice can leave a busy old lead and keeps its partial note', limits, async t => {
    const f = await fixture(t, { silent: true });
    f.partial = 'Parser finished. The remaining check was still being written.';
    await f.switchToAgy();
    const { changeId, requestId } = f.router.switchState('pane');
    const answer = (id, action) => f.router.answer('pane', f.runtimeSessionId, id, { switch: { changeId, requestId: id, action } });
    assert.equal(answer('stale', 'now').accepted, false);
    assert.equal(answer(requestId, 'wait').accepted, false);
    assert.equal(f.source.closed, false);
    assert.equal(answer(requestId, 'now').accepted, true);
    await f.settle();
    assert.equal(f.active().agent, 'agy');
    assert.ok(f.getHandoff().includes(f.partial));
    assert.match(f.getHandoff(), /incomplete/i);
    assert.equal(f.router.switchState('pane').handoffIncomplete, true);
    assert.equal(f.runtimes.at(-1).sent.length, 0);
  });

  test('the refreshed handoff keeps this pane and conversation only and includes owner activity that arrived during the note', limits, async t => {
    const f = await fixture(t, { silent: true });
    f.noteSent = Promise.withResolvers();
    f.save(AGY);
    await f.noteSent.promise;
    const write = (id, body, pane, session, kind = 'owner_ask') => ({ id, kind, speaker_kind: kind === 'owner_ask' ? 'owner' : 'orchestrator',
      speaker_agent: 'codex', provider_session_id: session, body, turn_id: 'late-owner-turn', metadata: { terminalId: pane },
      occurred_at: Date.now(), provenance: 'native_event' });
    f.memory.record(f.project, f.project.path, { entries: [
      write('late-owner', 'Late owner instruction for this pane.', 'pane', f.source.provider),
      write('late-reply', 'Late old lead reply for this pane.', 'pane', f.source.provider, 'orchestrator_reply'),
      write('other-pane', 'Private instruction in another pane.', 'elsewhere', f.source.provider),
      write('other-session', 'Private instruction in an earlier conversation.', 'pane', randomUUID()),
    ] });
    f.source.finish(NOTE);
    await f.settle();
    const text = f.getHandoff();
    assert.match(text, /Late owner instruction for this pane/);
    assert.match(text, /Late old lead reply for this pane/);
    assert.doesNotMatch(text, /Private instruction/);
  });

  test('an owner turn completed in the old terminal during prewarm is included before switching', limits, async t => {
    const f = await fixture(t, { terminalSource: true });
    f.stage = { agent: 'agy', started: Promise.withResolvers(), ready: Promise.withResolvers() };
    const switching = f.switchToAgy();
    await f.stage.started.promise;
    const text = 'Keep the latest terminal instruction before switching.';
    await f.submitTerminalOwner(text);
    f.stage.ready.resolve();
    await switching;
    assert.ok(f.getHandoff().includes('> ' + text));
    assert.match(f.getHandoff(), /> The owner quoted an example\./);
  });

  test('the handoff lists each unavailable project memory section and where to recover it', limits, async t => {
    const f = await fixture(t);
    const read = f.memory.openProjectMemory;
    f.memory.openProjectMemory = (project, op, ...args) => ['handoff', 'lead-handoff'].includes(op)
      ? Promise.reject(new Error('synthetic read failure')) : read(project, op, ...args);
    await f.switchToAgy();
    const text = f.getHandoff();
    for (const [section, tool] of [['Owner rules', 'memory_search'], ['Tasks', 'task_board'], ['Open issues', 'memory_search'],
      ['Failed checks', 'check_result'], ['Recent conversation', 'memory_search'], ['Owner.s latest messages', 'memory_search']]) {
      assert.match(text, new RegExp(`Omitted: .*${section}.*${tool}`, 'i'));
    }
  });

  for (const stalled of [false, true]) test(stalled ? 'a project record still stalled after ten seconds is listed as omitted'
    : 'a project record taking more than a second is included in the switch handoff', limits, async t => {
    const f = await fixture(t), requested = Promise.withResolvers(), data = Promise.withResolvers();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const read = f.memory.openProjectMemory;
    f.memory.openProjectMemory = (project, op, args, ...rest) => {
      if (op !== 'handoff' || !args?.structured) return read(project, op, args, ...rest);
      requested.resolve();
      return data.promise;
    };
    const switching = f.switchToAgy();
    await requested.promise;
    t.mock.timers.tick(stalled ? 10000 : 1500);
    data.resolve({ available: true, sections: [{ title: 'Tasks', head: '## Tasks\n', items: ['- Delayed task\n'], total: 1 }] });
    await switching;
    assert.match(f.getHandoff(), stalled ? /Omitted: Tasks \(the record read timed out\).*task_board/ : /Delayed task/);
  });

  test('source limits and the file budget account for all omitted owner messages, tasks and issues', limits, async t => {
    const f = await fixture(t);
    const timestamp = Date.now() - 1000;
    const add = index => ({ id: 'fixture-owner-' + index, kind: 'owner_ask', speaker_kind: 'owner', speaker_agent: 'codex', provenance: 'ipc_send',
      provider_session_id: f.source.provider, occurred_at: timestamp + index, turn_id: 'fixture-turn-' + index, body: 'Owner instruction ' + index,
      metadata: { terminalId: 'pane' } });
    const records = Array.from({ length: 18 }, (_, index) => add(index));
    assert.equal((await f.memory.openProjectMemory(f.project, 'write', { entries: records })).available, true);
    const location = resolveDbPath(f.project.path, { userData: f.root, create: false });
    using db = new DatabaseSync(location.dbPath);
    const addTask = db.prepare(`INSERT INTO tasks (id,title,description,status,created_at,updated_at,created_by)
      VALUES (?,?,'Fixture task','accepted',?,?,'orchestrator')`);
    const addBug = db.prepare(`INSERT INTO bugs (id,title,description,found_by_kind,created_at,updated_at)
      VALUES (?,?,'Fixture issue','reviewer',?,?)`);
    for (let index = 0; index < 15; index++) {
      addTask.run('fixture-task-' + index, 'Task ' + index + ' 文'.repeat(500), timestamp, timestamp + index);
      addBug.run('fixture-bug-' + index, 'Bug ' + index + ' 症'.repeat(220), timestamp, timestamp + index);
    }
    await f.switchToAgy();
    const text = f.getHandoff();
    const keptIssues = text.match(/^- Bug /gm)?.length ?? 0;
    assert.match(text, /Omitted: 12 of 18 owner messages/);
    assert.match(text, /Omitted: 10 of 15 tasks of Tasks/);
    assert.match(text, /Omitted: part of 5 of 15 tasks of Tasks/);
    assert.match(text, new RegExp(`Omitted: ${15 - keptIssues} of 15 issues of Open issues`));
    assert.match(text, /Owner instruction 17/);
  });

  test('a short or unstructured previous lead note is retained and marked incomplete', limits, async t => {
    const f = await fixture(t);
    f.note = 'ok';
    await f.switchToAgy();
    assert.match(f.getHandoff(), /incomplete.*too short.*headings/i);
    assert.match(f.getHandoff(), /^> ok$/m);
    assert.equal(f.router.switchState('pane').handoffIncomplete, true);
  });

  test('an empty reply from an idle old lead still hands over the program record', limits, async t => {
    const f = await fixture(t);
    f.note = '';
    await f.switchToAgy();
    assert.match(f.getHandoff(), /previous lead wrote no handoff note/i);
    assert.equal(f.router.switchState('pane').handoffIncomplete, true);
    assert.equal(f.runtimes.at(-1).sent.length, 0);
  });

  test('an unwritable handoff file keeps the source conversation open with a reason', limits, async t => {
    const f = await fixture(t);
    fs.writeFileSync(path.join(f.root, 'handoff', 'lead-switch'), 'Fixture: obstruct handoff directory.');
    await f.switchToAgy();
    assert.equal(f.active().agent, 'codex');
    assert.equal(f.source.closed, false);
    assert.equal(f.router.switchState('pane')?.cause, 'handoff_file_unavailable');
  });

  test('the handoff input is a system record and never arms an owner completion', limits, async t => {
    const f = await fixture(t);
    await f.switchToAgy();
    const requests = f.rows().filter(row => row.body.includes('This is a handoff request from Agentrix'));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].speaker_kind, 'system');
    assert.equal(requests[0].kind, 'system_notice');
    assert.equal(f.completionArms, 0);
  });

  test('an owner quoting the handoff request keeps the owner identity in a native session', limits, async t => {
    const f = await fixture(t);
    const text = leadHandoffPrompt({ toAgent: 'agy', toModel: AGY.model, language: 'en' });
    await f.router.send('pane', f.runtimeSessionId, { clientMessageId: 'owner-quote', text }, 'owner');
    await f.memory.openProjectMemory(f.project, 'handoff', {});
    const item = f.events.find(event => event.type === 'item.upsert' && event.payload.content?.clientMessageId === 'owner-quote');
    assert.ok(item);
    assert.notEqual(item.payload.content.leadHandoff, true);
    assert.deepEqual(f.rows().filter(row => row.body === text && row.kind !== 'legacy_round').map(row => row.speaker_kind), ['owner']);
  });

  test('an owner quoting the handoff request keeps the owner identity in a Claude terminal', limits, async t => {
    const f = await fixture(t, { terminalSource: true });
    const text = leadHandoffPrompt({ toAgent: 'agy', toModel: AGY.model, language: 'en' });
    await f.submitTerminalOwner(text);
    await f.memory.openProjectMemory(f.project, 'handoff', {});
    assert.ok(f.oldTerminal.conversation.list.some(row => row.role === 'user' && row.original === text));
    assert.deepEqual(f.rows().filter(row => row.body === text).map(row => row.speaker_kind), ['owner']);
    assert.equal(f.completionArms, 1);
  });

  test('handoff redacts credentials and keeps useful contact, path and host text', limits, async t => {
    const f = await fixture(t);
    await f.switchToAgy();
    const text = f.getHandoff();
    assert.match(text, /DEPLOY_TOKEN=<secret>/);
    assert.doesNotMatch(text, /handoff-fixture-secret/);
    assert.ok(text.includes('C:\\Users\\example\\work') && text.includes('10.20.30.40') && text.includes('build@example.test'));
  });

  test('the replacement tool process can read the role dispatched by the old lead', limits, async t => {
    const f = await fixture(t), role = await startRole(f);
    f.finishRole(role.id);
    await f.switchToAgy();
    assert.equal(f.active().agent, 'agy');
    assert.equal((await detachedResult(f, role.id)).answer, 'The old role finished this work.');
  });

  test('a role ending while the destination warms appears as ended and reaches the new lead once', limits, async t => {
    const f = await fixture(t), role = await startRole(f);
    f.stage = { agent: 'agy', started: Promise.withResolvers(), ready: Promise.withResolvers() };
    f.roleNotice = Promise.withResolvers();
    const switching = f.switchToAgy(), target = await f.stage.started.promise;
    const old = f.active();
    f.finishRole(role.id);
    old.calls.calls.get(role.id).done = true;
    await f.host.roleEnded(old, f.project, { id: role.id, reason: 'exit', exitCode: 0 });
    assert.ok(!old.nativeSpec.handoffFile && !target.sent.length);
    f.stage.ready.resolve();
    await switching;
    assert.ok(f.getHandoff().includes(`${role.id} | developer | Build a fixture | ended, result not read yet`));
    assert.equal(target.sent.filter(input => input.text.includes(role.id)).length, 1);
    assert.equal(f.completionArms, 0);
  });

  test('a role ending during terminal warmup updates the handoff without writing to the new PTY', limits, async t => {
    const f = await fixture(t, { claudePath: 'terminal-only' }), role = await startRole(f);
    const old = f.active(), started = Promise.withResolvers(), launch = f.host.startTerminal;
    f.host.startTerminal = (...args) => { launch(...args); started.resolve(f.active()); };
    f.save(CLAUDE);
    const switching = f.settle(), staged = await started.promise;
    f.finishRole(role.id);
    old.calls.calls.get(role.id).done = true;
    await f.host.roleEnded(old, f.project, { id: role.id, reason: 'exit', exitCode: 0 });
    const file = staged.switchLaunch.handoffFile;
    staged.terminal.write = () => assert.fail('A terminal takes the role result through its handoff file.');
    Object.assign(staged, { agent: 'claude', cliActive: true, claudeSessionId: randomUUID(),
      cliState: { state: 'idle', sessionId: staged.sessionId } });
    await switching;
    assert.equal(f.active(), staged);
    assert.equal(f.router.switchState('pane').outcome, 'switched');
    assert.ok(fs.readFileSync(file, 'utf8').includes(`${role.id} | developer | Build a fixture | ended, result not read yet`));
    assert.equal(f.completionArms, 0);
  });

  test('a native pane with a saved pending switch continues it after restart when the source becomes idle', limits, async t => {
    const before = await fixture(t);
    before.source.state('running');
    before.save(AGY);
    await before.settle();
    const restore = structuredClone(before.host.store.findTerminal('pane').record.restore);
    assert.deepEqual(restore.pendingLeadSwitch, { fromAgent: 'codex', toAgent: 'agy' });
    await before.router.close();
    const f = await fixture(t, { initialSeat: AGY, restore });
    await f.settle();
    assert.equal(f.reconciles.length, 0);
    assert.equal(f.router.switchState('pane')?.phase, 'waiting-turn');
    f.source.state('idle');
    await f.settle();
    assert.equal(f.active().agent, 'agy');
    assert.equal(f.runtimes.at(-1).sent.length, 0);
    assert.equal(f.host.store.findTerminal('pane').record.restore.pendingLeadSwitch, undefined);
  });

  test('a manually launched non-lead CLI survives another routing save and application restart', limits, async t => {
    const before = await fixture(t, { initialSeat: AGY });
    before.save(AGY, true, { researcher: CLAUDE });
    await before.settle();
    before.save(CLAUDE);
    await before.settle();
    const restore = structuredClone(before.host.store.findTerminal('pane').record.restore);
    assert.equal(before.active().agent, 'codex');
    assert.equal(before.source.sent.length, 0);
    assert.equal(restore.pendingLeadSwitch, undefined);
    await before.router.close();
    const f = await fixture(t, { initialSeat: CLAUDE, restore });
    f.source.state('idle');
    await f.settle();
    assert.equal(f.active().agent, 'codex');
    assert.equal(f.source.provider, restore.threadId);
    assert.equal(f.router.switchState('pane'), null);
    assert.equal(f.source.sent.length, 0);
  });

  test('closing a pane and sweeping after startup remove only that pane and orphan switch handoffs', limits, async t => {
    const f = await fixture(t);
    await f.switchToAgy();
    const file = f.active().nativeSpec.handoffFile, directory = path.dirname(file);
    const orphan = path.join(directory, `closed-pane-${randomUUID()}.md`);
    const neighbor = path.join(directory, `pane-extra-${randomUUID()}.md`);
    const unrelated = path.join(directory, 'notes.md');
    for (const entry of [orphan, neighbor, unrelated]) fs.writeFileSync(entry, 'fixture');
    await f.host.sweepLeadHandoffs?.(new Set(['pane', 'pane-extra']));
    assert.ok(!fs.existsSync(orphan));
    f.host.disposeTerminal('pane');
    assert.ok(!fs.existsSync(file));
    assert.ok(fs.existsSync(neighbor) && fs.existsSync(unrelated));
  });

  test('recreating the terminal bootstrap keeps its scoped roles when the new native lead takes over', limits, async t => {
    const f = await fixture(t, { terminalSource: true });
    const old = f.active();
    old.leadScope = randomUUID();
    const bootstrap = JSON.parse(fs.readFileSync(old.bootstrapFile, 'utf8'));
    fs.writeFileSync(old.bootstrapFile, JSON.stringify({ ...bootstrap, leadScope: old.leadScope }));
    const role = await startRole(f);
    f.stage = { agent: 'agy', started: Promise.withResolvers(), ready: Promise.withResolvers() };
    const switching = f.switchToAgy();
    await f.stage.started.promise;
    fs.unlinkSync(old.bootstrapFile);
    f.stage.ready.resolve();
    await switching;
    const active = f.active();
    assert.equal(JSON.parse(fs.readFileSync(active.bootstrapFile, 'utf8')).leadScope, old.leadScope);
    assert.ok((await f.roleTools(active.bootstrapFile).roles_status({})).roles.some(run => run.id === role.id));
  });

  test('starting a new conversation in the same pane does not inherit the previous roles', limits, async t => {
    const f = await fixture(t), role = await startRole(f);
    await f.router.newConversation('pane', f.runtimeSessionId);
    assert.deepEqual((await f.roleTools(f.active().bootstrapFile).roles_status()).roles, []);
    await assert.rejects(f.roleTools(f.active().bootstrapFile).role_result({ id: role.id }), /No role run/);
  });

  test('switching keeps the pane manifest and actual pane disposal revokes it', limits, async t => {
    const f = await fixture(t);
    await startRole(f);
    const file = path.join(f.runtimeDir, 'lead-runs-pane.json');
    await f.switchToAgy();
    assert.ok(fs.existsSync(file));
    f.host.disposeTerminal('pane');
    assert.equal(fs.existsSync(file), false);
  });

  test('an SSH routing save publishes the new-seat notice for a future session', limits, async t => {
    const f = await fixture(t, { kind: 'ssh' });
    await f.switchToAgy();
    assert.deepEqual(f.reconciles, []);
    assert.equal(f.active().agent, 'codex');
    assert.equal(f.source.sent.length, 0);
    assert.match(f.host.routing.routingChange(f.project.id, f.active().sessionId, 'old table', 'codex').note, /takes effect in a new session/);
    const routingChange = f.host.routing.routingChange.bind(f.host.routing), calls = [];
    f.host.routing.routingChange = (...args) => { calls.push(args); return routingChange(...args); };
    const remote = { request(_channel, { note }) { assert.match(note, /takes effect in a new session/); return Promise.resolve(); } };
    f.host.tellRemoteRouting({ ...f.active(), nativeStructured: false, agent: 'claude', toldSeats: 'old table' }, f.project, remote, false);
    assert.equal(calls[0]?.[3], 'claude');
  });

  test('turning conductor mode off cancels the pending cross-CLI switch', limits, async t => {
    const f = await fixture(t);
    f.source.state('running');
    f.save(AGY); await f.settle();
    assert.equal(f.router.switchState('pane')?.phase, 'waiting-turn');
    f.save(AGY, false); await f.settle();
    f.source.state('idle'); await f.settle();
    assert.equal(f.router.switchState('pane')?.phase, 'stable');
    assert.equal(f.active().agent, 'codex');
    assert.equal(f.source.sent.length, 0);
    assert.equal(f.host.store.findTerminal('pane').record.restore.pendingLeadSwitch, undefined);
  });

  test('turning conductor mode on schedules the existing lead for the saved CLI', limits, async t => {
    const f = await fixture(t, { conductor: false });
    f.save(AGY, false); await f.settle();
    assert.equal(f.active().agent, 'codex');
    await f.switchToAgy();
    assert.equal(f.active().agent, 'agy');
    assert.equal(f.source.sent.length, 1, 'only the handoff request is sent');
  });

  test('a Claude terminal polls and saves the last owner round before requesting a system handoff', limits, async t => {
    const f = await fixture(t, { terminalSource: true });
    await f.switchToAgy();
    assert.equal(f.active().agent, 'agy', JSON.stringify(f.router.switchState('pane')));
    const file = f.getHandoff();
    assert.ok(file.includes('Fixture terminal reply just before the switch.') && file.includes(OWNER));
    assert.match(file, /> Parser work is complete\./);
    const prompts = f.rows().filter(row => isLeadHandoffRequest(row.body));
    assert.deepEqual(prompts.map(row => [row.kind, row.speaker_kind]), [['system_notice', 'system']]);
    assert.equal(f.completionArms, 0);
    assert.equal(f.completionCalls, f.completionsBeforeHandoff);
    const notice = f.oldTerminal.conversation.list.find(row => row.text === 'Agentrix 请求旧总指挥交接。');
    assert.equal(notice?.role, 'assistant');
  });

  test('a Claude CLI exit during PTY warmup leaves the native bootstrap and restart choice intact', limits, async t => {
    const f = await fixture(t, { claudePath: 'terminal-only' }), old = f.active();
    const boot = fs.readFileSync(old.bootstrapFile, 'utf8'), restore = f.host.store.findTerminal().record.restore;
    const warming = Promise.withResolvers(), startTerminal = f.host.startTerminal;
    f.host.startTerminal = (...args) => {
      startTerminal(...args);
      const staged = f.active();
      Object.assign(staged, { agent: 'claude', cliActive: true });
      warming.resolve(staged);
    };
    f.save(CLAUDE);
    const staged = await warming.promise;
    assert.notEqual(staged.bootstrapFile, old.bootstrapFile);
    assert.equal(fs.readFileSync(old.bootstrapFile, 'utf8'), boot);
    const pending = f.host.store.findTerminal().record.restore;
    assert.deepEqual(pending, { ...restore, pendingLeadSwitch: { fromAgent: 'codex', toAgent: 'claude' } });
    f.host.store.setRestore('pane', { agent: 'claude', threadId: randomUUID() });
    assert.equal(f.host.store.findTerminal().record.restore, pending);
    f.host.onEvent({ projectId: 'pane', sessionKey: staged.sessionKey, sequence: 1, type: 'agent-exited', agent: 'claude', exitCode: 2 });
    await f.settle();
    assert.equal(f.router.switchState('pane')?.cause, 'terminal_agent_exited');
    assert.equal(f.active(), old);
    assert.equal(f.source.closed, false);
    assert.deepEqual(f.host.store.findTerminal().record.restore, restore);
    assert.equal(fs.readFileSync(old.bootstrapFile, 'utf8'), boot);
    assert.equal(fs.existsSync(staged.bootstrapFile), false);
  });

  test('canceling a switch during terminal warmup clears the saved pending switch', limits, async t => {
    const f = await fixture(t, { claudePath: 'terminal-only' }), old = f.active();
    const warming = Promise.withResolvers(), startTerminal = f.host.startTerminal;
    f.host.startTerminal = (...args) => { startTerminal(...args); warming.resolve(f.active()); };
    f.save(CLAUDE);
    const staged = await warming.promise;
    assert.notEqual(staged, old);
    assert.equal(f.host.store.findTerminal('pane').record.restore.pendingLeadSwitch.toAgent, 'claude');
    f.save(CODEX);
    await f.settle();
    assert.equal(f.active(), old);
    assert.equal(f.host.store.findTerminal('pane').record.restore.pendingLeadSwitch, undefined);
    assert.equal(fs.existsSync(staged.bootstrapFile), false);
  });
}
