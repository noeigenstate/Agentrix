const path = require('node:path');
const { remoteGuide, modelRow } = require('../routing/store.cjs');
const { canLead, support } = require('../cli-adapters/capabilities.mjs');
const { adapters, adapterOf } = require('../cli-adapters/registry.cjs');
const { expireQuotaWindows } = require('./usage.cjs');
const { createDiagnosticLog } = require('./diagnostics.cjs');
const { isLeadRun, isLeadRunRead, roleEndText, roleWaitText } = require('../agents/lead-runs.cjs');
const { ownerDecisionsOf } = require('../../app/owner-decisions.cjs');

function rememberRoleInput(inputs, s, clientMessageId, release) {
  if (!inputs.has(s)) inputs.set(s, new Map());
  const known = inputs.get(s);
  if (known.size >= 256) {
    const oldest = known.keys().next().value;
    known.get(oldest)?.(true);
    known.delete(oldest);
  }
  const settle = replay => {
    if (known.get(clientMessageId) !== settle) return;
    known.set(clientMessageId, null);
    release?.(replay);
  };
  known.set(clientMessageId, release ? settle : null);
  return settle;
}

function settleRoleInput(pending, { type, payload }) {
  if (type === 'turn.started' || type === 'input.receipt' && payload.status === 'consumed') pending?.get(payload.clientMessageId)?.(false);
  if (type === 'input.receipt' && ['rejected', 'unknown'].includes(payload.status)) pending?.get(payload.clientMessageId)?.(true);
  if (type === 'session.state' && ['stopped', 'failed', 'disconnected'].includes(payload.state)) for (const settle of pending?.values() ?? []) settle?.(true);
}

// A system notice (a CI watch result) has no role run behind it: it waits out a switch or an unanswered handoff and
// is sent on the owner's next turn or once the switch settles, or typed into a Claude Code terminal lead.
const noticeKeyOf = ({ event, waiting, system }) => system ? { id: system.key, kind: 'system' }
  : waiting ? { id: event.id, kind: 'waiting', sequence: event.ownerWaitSequence } : { id: event.id, kind: 'finished' };
const noticeText = ({ event, waiting, system }, result) => system ? system.text : waiting ? roleWaitText(event) : roleEndText(event, result);
const noticeName = ({ id, kind, sequence }) => `${kind}:${id}:${sequence ?? ''}`;

function createRoleDelivery(deps) {
  const ends = new Map(), waits = new Map(), systems = new Map(), inputs = new WeakMap(), sending = new WeakMap();
  const switching = id => {
    const change = deps.nativeSessions?.switchState?.(id);
    return change?.phase !== 'stable' ? change : null;
  };
  function holdSystem(id, notice) {
    if (!systems.has(id)) systems.set(id, new Map());
    const held = systems.get(id);
    held.set(notice.system.key, notice);
    if (held.size > 32) held.delete(held.keys().next().value);
  }
  async function deliver(s, notice, inherited = false) {
    const { project, event, waiting, release, system } = notice;
    if (!s || !deps.routing?.seatsInfo(project.id)?.conductor) return release?.();
    const id = s.terminalId;
    const currentWait = () => !waiting || waits.get(id)?.get(event.id) === notice;
    const hold = shouldWait => {
      if (system) return holdSystem(id, notice);
      if (!shouldWait) return release?.();
      if (waiting) { notice.pending = true; return; }
      if (!ends.has(id)) ends.set(id, new Map());
      const pending = ends.get(id);
      pending.set(event.id, notice);
      if (pending.size > 128) {
        const oldest = pending.keys().next().value;
        pending.get(oldest).release?.(true);
        pending.delete(oldest);
      }
    };
    if (!currentWait()) return;
    const key = noticeKeyOf(notice);
    if (deps.hasRoleNotice?.(id, key)) return release?.(true);
    const change = switching(id);
    if (change) return hold(change.fromAgent);
    if (system && !s.nativeStructured) return deps.enqueueTerminalNotice?.(s, project, system);
    if (!s.nativeStructured || !s.nativeRuntimeSessionId) {
      release?.(true);
      if (s.bootstrapFile) hold(true);
      return;
    }
    if (deps.nativeSessions?.awaitingLeadInput?.(id, s.nativeRuntimeSessionId)) return hold(true);
    const conversation = s.roleDeliveryId;
    const result = !system && !waiting && project.kind !== 'ssh' && deps.readLeadHandback ? await deps.readLeadHandback(s, project, event.id) : null;
    if (!system && !result && (inherited || s.nativeSpec?.leadScope) && !await isLeadRun(s.bootstrapFile, event.id)) return release?.();
    // A result the lead already read is told; the notice is recorded as delivered so no other lead gets it either.
    if (!system && !waiting && s.bootstrapFile && await isLeadRunRead(s.bootstrapFile, event.id)) {
      try { deps.markRoleNotice?.(id, key); } catch (error) { deps.report(error); }
      return release?.(true);
    }
    if (!currentWait() || conversation !== s.roleDeliveryId) return release?.();
    const next = switching(id);
    if (deps.sessions.get(id) !== s || next) return hold(next?.fromAgent);
    // A notice the lead still holds queued is not sent again: it is recorded once the lead takes it.
    if (!sending.has(s)) sending.set(s, new Set());
    const inFlight = sending.get(s), name = noticeName(key);
    if (inFlight.has(name) || deps.hasRoleNotice?.(id, key)) return release?.(true);
    inFlight.add(name);
    const text = noticeText(notice, result), clientMessageId = system || waiting ? deps.randomUUID() : event.id;
    const settle = rememberRoleInput(inputs, s, clientMessageId, replay => {
      inFlight.delete(name);
      try { if (!replay) deps.markRoleNotice?.(id, key); else if (system) holdSystem(id, notice); }
      catch (error) { deps.report(error); }
      finally { release?.(replay); }
    });
    try {
      const receipt = await deps.nativeSessions?.send(id, s.nativeRuntimeSessionId, { clientMessageId, text }, 'system');
      if (receipt?.status === 'consumed') settle(false);
      else if (!['queued', 'delivered'].includes(receipt?.status)) settle(true);
    } catch (error) { settle(true); throw error; }
  }
  function send(s, notice, inherited) {
    return deliver(s, notice, inherited).catch(error => { notice.release?.(); deps.report(error); });
  }
  function roleWaiting(s, project, event) {
    if (!s || !Number.isSafeInteger(event.ownerWaitSequence) || event.ownerWaitSequence <= 0) return;
    const id = s.terminalId;
    if (!deps.routing?.seatsInfo(project.id)?.conductor) return;
    if (!waits.has(id)) waits.set(id, new Map());
    const runs = waits.get(id), previous = runs.get(event.id);
    if (!event.ownerWait) {
      if (previous && previous.event.ownerWaitSequence <= event.ownerWaitSequence) runs.set(event.id, { event });
      return;
    }
    if (previous?.event.ownerWaitSequence >= event.ownerWaitSequence) return;
    const notice = { project, event, waiting: true };
    runs.set(event.id, notice);
    return send(s, notice);
  }
  async function flushWaiting(id) {
    for (const notice of waits.get(id)?.values() ?? []) {
      if (!notice.pending) continue;
      notice.pending = false;
      await send(deps.sessions.get(id), notice, true);
    }
    const held = systems.get(id);
    systems.delete(id);
    for (const notice of held?.values() ?? []) await send(deps.sessions.get(id), notice, true);
  }
  async function flushRoleEnds(id) {
    const events = ends.get(id);
    ends.delete(id);
    for (const notice of events?.values() ?? []) await send(deps.sessions.get(id), notice, true);
    await flushWaiting(id);
  }
  return {
    roleWaiting,
    // Wakes the pane's lead once with a system notice: { key } keeps it single across retries and restarts.
    deliverSystemNotice(s, project, { key, text } = {}) {
      if (typeof key !== 'string' || !key || typeof text !== 'string' || !text) return;
      return send(s, { project, system: { key, text } });
    },
    roleEnded(s, project, event, release) {
      waits.get(s?.terminalId)?.delete(event.id);
      return send(s, { project, event, release });
    },
    isRoleInput: (s, clientMessageId) => inputs.get(s)?.has(clientMessageId) ?? false,
    roleInputEvent(s, event) {
      settleRoleInput(inputs.get(s), event);
      if (event.type === 'turn.started' && event.payload.origin === 'user') void flushRoleEnds(s.terminalId);
    },
    pendingRoleEnds: id => ends.get(id),
    flushRoleEnds,
    discardRoleEnds(id) {
      for (const notice of ends.get(id)?.values() ?? []) notice.release?.(false);
      ends.delete(id); waits.delete(id); systems.delete(id);
    },
    trackSystemInput: (s, clientMessageId) => rememberRoleInput(inputs, s, clientMessageId),
  };
}

// The owner switched a running session's mode. A native session hears it as its next message; Claude Code in a terminal
// with the owner's next prompt (hook-response.cjs), and a switch back before that prompt leaves nothing to tell.
function tellMode(deps, trackInput, s, project) {
  const text = deps.routing.modeNote(project, s.skillSessionId || s.nativeSpec?.skillSessionId || s.sessionId, s.agent);
  const delivery = deps.adapterOf(s.agent)?.notes.message(text, { native: s.nativeStructured });
  if (!delivery) return;
  if (!s.nativeStructured) { s.modeNote = delivery.hook && !s.modeNote ? text : null; return; }
  if (s.nativeRuntimeSessionId) {
    const clientMessageId = deps.randomUUID();
    trackInput?.(s, clientMessageId);
    deps.nativeSessions?.send(s.terminalId, s.nativeRuntimeSessionId, { clientMessageId, text: delivery.send }, 'system').catch(deps.report);
  }
}

function tellRemoteRouting(deps, trackInput, s, project, remote, modeChanged) {
  if (!s.cliActive) return;
  if (s.nativeStructured) { if (modeChanged) tellMode(deps, trackInput, s, project); return; }
  if (!deps.adapterOf(s.agent)?.notes.message(null).hook) return;
  const change = deps.routing.routingChange(project.id, s.skillSessionId || s.sessionId, s.toldSeats, s.agent);
  const mode = modeChanged ? deps.routing.modeNote(project, s.skillSessionId || s.nativeSpec?.skillSessionId || s.sessionId, s.agent) : null;
  if (!mode && !change) return;
  if (change) s.toldSeats = change.table;
  // The remote prompt hook hands over the mode and routing together with the owner's next prompt.
  remote.request('prompt-note', { ...(mode && { mode }), ...(change && { note: change.note }) }).catch(deps.report);
}

// The note a terminal's next prompt carries, handed over once.
function takeModeNote(deps, terminalId) {
  const s = deps.sessions.get(terminalId);
  const note = [s?.modeNote, s?.routingNote?.()].filter(Boolean).join(' ') || null;
  if (s) { s.modeNote = null; s.routingNote = null; }
  return note;
}

function nativeSubagent(deps, spec, signal, { runtimeSessionId, providerSessionId, folder }) {
  const current = deps.sessions.get(spec.terminalId), s = current?.switchPreviousHost || current, project = deps.store.findTerminal(spec.terminalId)?.project;
  if (deps.quitting || !project || deps.nativeSpecs.get(spec.terminalId) !== spec || !s?.nativeStructured || !s.cliActive
    || s.agent !== 'claude' || s.nativeRuntimeSessionId !== runtimeSessionId || s.claudeSessionId !== providerSessionId
    || signal.terminalId !== spec.terminalId) return;
  const calls = deps.callsOf(s, project);
  if (folder) calls.setFolder(folder);
  if (signal.kind === 'seat') calls.observeSeatInput(signal);
  // An untyped SDK hook may belong to Claude's own helper. Use the same hold as terminal hooks.
  else calls.subagent(signal, !signal.agentType);
  deps.scheduleState();
}

async function initializeNativeSessions(deps) {
  // Load optional provider composition after app.ready without opening a session.
  const createCodexRuntime = await deps.adapterOf('codex').native.load(), createClaudeRuntime = deps.adapterOf('claude').native.load();
  const { createDispatchControl } = await deps.loadDispatchControl();
  const { locateTeam } = deps.loadTeamLocator();
  const { resolveRegistration } = deps.loadDispatchRegistration();
  // A lead's CI watch request is admitted only for a conductor pane, so the resolver reads the current routing.
  deps.dispatchControl = createDispatchControl({ ciWatch: () => deps.ciWatch,
    resolveRun: registration => resolveRegistration({ sessions: deps.sessions, store: deps.store, locateTeam, routing: deps.routing }, registration) });
  deps.dispatchControl.onRequest('room.ask', (run, input) => {
    if (!run.local) return { ok: false, reason: 'remote_wake_unsupported' };
    const project = deps.store.findTerminal(run.projectId)?.project;
    return project && deps.roomHost ? deps.roomHost.askPeer(project.id, run.projectId, run.runId, input) : { ok: false, reason: 'room_unavailable' };
  });
  ({ address: deps.controlAddress } = await deps.dispatchControl.listen());
  const directory = deps.path.join(deps.app.getPath('userData'), 'native-session');
  deps.claudeRuntime = createClaudeProvider(deps, directory, createClaudeRuntime);
  // The first look at the CLI (already under way since the app was ready) seeds what later looks compare with.
  deps.checkClaude().catch(() => {});
  const codexFactory = createCodexProvider(deps, createCodexRuntime);
  const codex = { create(spec, emit) {
    const runtime = codexFactory.create(spec, emit), start = runtime.start, resume = runtime.resume, close = runtime.close;
    let accountBinding, accountWatch;
    const bindAccount = () => {
      const host = deps.sessions.get(spec.terminalId);
      if (spec.switchStaged && host?.nativeRuntimeSessionId !== spec.runtimeSessionId) return;
      if (host) host.nativeReadConnection = () => runtime.readAccount();
      if (spec.kind !== 'ssh' && !accountWatch) {
        const options = { cwd: spec.cwd, env: spec.env, projectId: spec.projectId };
        accountBinding = deps.codexAccounts.attachRuntime?.(options, runtime);
        accountWatch = deps.codexAccounts.watch(options, () => deps.scheduleState());
      }
    };
    const attach = async (open, value) => {
      const result = await open(value);
      bindAccount();
      return result;
    };
    runtime.bindHost = bindAccount;
    runtime.start = value => attach(start, value); runtime.resume = value => attach(resume, value);
    runtime.close = async () => { accountWatch?.dispose(); accountBinding?.dispose(); await close(); };
    return !deps.routing ? runtime : deps.routing.trackModelRuntime(runtime,
      { family: 'codex', local: spec.kind !== 'ssh', runtimes: deps.seatModelRuntimes.codex });
  } };
  const createClaude = deps.claudeRuntime.create.bind(deps.claudeRuntime);
  deps.claudeRuntime.create = (...args) => {
    const runtime = createClaude(...args);
    return !deps.routing ? runtime : deps.routing.trackModelRuntime(runtime,
      { family: 'claude', local: args[0]?.kind !== 'ssh', runtimes: deps.seatModelRuntimes.claude });
  };
  const providers = Object.fromEntries(await Promise.all(adapters().filter(adapter => adapter.nativePolicy?.ownerContext).map(async adapter => {
    const factory = await adapter.native.load();
    const runtime = factory({ dataDir: deps.app.getPath('userData'), clientVersion: deps.app.getVersion?.(), onTreeStopFailure: deps.report,
      launchRemote: launchRemote.bind(null, deps),
      remoteContext: (spec, { context, roleServer }) => adapter.nativePolicy.ownerContext({ ...spec, context, roleServer }, adapter) });
    return [adapter.manifest.id, { ...runtime, create: (spec, emit) => runtime.create({ ...spec, ...adapter.nativePolicy.ownerContext(spec, adapter) }, emit) }];
  })));
  wireNativeSessions(deps, directory, codex, codexFactory, providers);
}

function createClaudeProvider(deps, directory, createClaudeRuntime) {
  return createClaudeRuntime({ directory, safeStorage: deps.safeStorage,
    loadSdk: deps.createSdkLoader({ packaged: deps.app.isPackaged }), request: deps.netRequest(deps.electronNet),
    inspectCli: () => deps.inspectClaude('refresh'), resolveExecutable: () => deps.resolveClaudeExecutable({ locator: deps.claudeLocator }),
    connectionSpec: deps.connectionSpec,
    onCost: entry => {
      if (entry.spec.owner === 'dispatch' || entry.spec.owner === 'service') return;
      const project = deps.store.findTerminal(entry.spec.terminalId)?.project; if (!project) return;
      deps.dashboard.run(project, { source: 'native', sourceAgent: 'claude', title: 'Claude API', startedAt: Date.now(), model: entry.spec.model },
        { id: entry.usageRecordId, source: 'native', model: entry.spec.model, endedAt: Date.now(), reportedCostUsd: entry.deltaUsdMicros / 1e6,
          billingPath: 'api', usageRecordId: entry.usageRecordId, costCompleteness: 'estimated', reason: 'exit', exitCode: 0 });
    },
  });
}

function createCodexProvider(deps, createCodexRuntime) {
  return createCodexRuntime({ resolveExecutable: deps.codexExecutable, renderImage: deps.generatedImages.render,
    settleImage: deps.generatedImages.settle, translate: deps.t, launchRemote: launchRemote.bind(null, deps),
    resetAtLimit: (spec, evidence) => deps.codexAccounts.resetAtLimit({ ...spec, remote: spec.kind === 'ssh', accountLaunch: 'project-open-v1' },
      { ...evidence, enabled: deps.nativeSessions?.getSettings().codexAutoReset === true,
        current: () => evidence.current() && deps.nativeSessions?.getSettings().codexAutoReset === true }) });
}

function wireNativeSessions(deps, directory, codex, codexFactory, providers) {
  deps.nativeSessions = deps.createNativeSessions(nativeRouterOptions(deps, directory, codex, codexFactory, providers));
  deps.memorySeat?.observeClaudeRuntime?.(deps.claudeRuntime);
  deps.registerClaudeWorker({ control: deps.dispatchControl, claude: deps.claudeRuntime, settings: deps.nativeSessions.getSettings, terminals: deps.workerTerminals,
    roleResultServer: deps.roleResultServer,
    env: () => deps.claudeBackgroundEnvironment(deps.withoutAppImage((deps.process ?? process).env), deps.store.settings?.claudeBackgroundTasks) });
}

function registerUnavailableNative(deps, handle) {
  const settings = { claudePath: 'terminal-only', codexAutoReset: false };
  function start(id, options) {
    const adapter = deps.adapterOf(options?.agent);
    if (!options || typeof options !== 'object' || Object.keys(options).some(key => !['agent', 'resume'].includes(key)) ||
      !canLead(adapter?.manifest) || options.resume !== undefined && typeof options.resume !== 'boolean') throw new Error('无效的原生会话请求。');
    const project = deps.findProject(id), saved = deps.store.findTerminal(id).record.restore;
    if (!deps.support(adapter.manifest, 'terminal').ok) throw new Error(adapter.nativePolicy.restoreWithoutNative);
    if (project.kind === 'ssh') throw new Error('SSH 原生会话暂不可用，请重试。');
    const history = options.resume && saved?.agent === options.agent && /^[a-f\d-]{36}$/i.test(saved.threadId || '') ? { id: saved.threadId } : null;
    deps.launchPlans.set(id, { agent: options.agent, command: deps.launchCommand(options.agent, history), threadId: history?.id || null });
    deps.startTerminal(id, true); deps.broadcast();
    return { runtimeSessionId: deps.randomUUID() };
  }
  handle('native:start', start);
  handle('native:resume', (id, options) => start(id, { ...options, resume: true }));
  handle('native:settings-get', () => ({ ...settings }));
  handle('native:snapshot', id => { deps.findProject(id); return null; });
  handle('native:usage', async projectId => {
    // Codex is the project's reading, where a dispatched worker's report counts. Nothing reads a project's Claude account
    // without the native runtime, so Claude keeps the global reading.
    const connections = await deps.readNativeConnections(projectId);
    const globalLimits = deps.readNativeSubscriptionLimits(), projectLimits = deps.readNativeSubscriptionLimits(projectId);
    const summary = deps.claudeRuntime?.usage.summary() || { month: new Date().toISOString().slice(0, 7),
      todayUsdMicros: null, monthUsdMicros: null, estimated: true, apiRecords: false };
    const now = Date.now();
    const agents = Object.fromEntries(adapters().map(({ manifest }) => {
      const { id } = manifest, path = support(manifest, 'terminal').ok ? 'terminal' : null;
      const reason = 'native_unavailable', limits = expireQuotaWindows((path ? globalLimits : projectLimits)[id], now) ?? null;
      return [id, { path, reason, next: { path, reason }, limits, connection: connections[id] }];
    }));
    return { ...summary, switches: { waiting: 0 }, agents };
  });
  for (const name of ['send', 'interrupt', 'stop', 'answer', 'commands', 'history', 'history-page', 'remote-models', 'settings-set', 'key-save', 'key-clear', 'key-status']) {
    handle(`native:${name}`, () => { throw new Error('原生会话暂不可用，已保留终端模式。'); });
  }
  handle('native:test-connection', (...args) => {
    if (args.length > 1 || args[0] !== undefined && (typeof args[0] !== 'string' || !/^[\w:.-]{1,160}$/.test(args[0]))) throw new Error('无效的原生会话请求。');
    throw new Error('原生会话暂不可用，已保留终端模式。');
  });
}

async function launchRemote(deps, spec, { signal, readOnly = false, purpose }) {
  const project = deps.findProject(spec.terminalId);
  const agent = spec.agent ?? deps.legacyRestoreAgent ?? 'codex';
  const processOptions = deps.adapterOf(agent)?.nativePolicy.remoteProcessOptions?.(purpose);
  const launch = readOnly ? null : deps.routing.launch(project, true, spec.skillSessionId || spec.sessionId, { agent, started: true });
  const routing = readOnly ? null : deps.routing.seatsInfo(project.id);
  const remote = new deps.RemoteConnection({ ...project, id: spec.terminalId }, { integrationDir: deps.integrationDir, auth: deps.sshAuth,
    allowBackgroundTasks: deps.store.settings?.claudeBackgroundTasks,
    claudeLead: readOnly ? null : { conductor: routing?.conductor === true, seatsMap: deps.routing.dispatchSeats(project.id) ?? {}, launchSeatsMap: launch?.agentSeats ?? {} },
    sessionKey: spec.sessionKey, onEvent: deps.onEvent, codingPath: spec.cwd, askpassPath: deps.prepareAskpass(), native: true,
    ...(processOptions && { nativeAgent: agent }),
    guide: remoteGuide(launch?.guide), readingNote: readOnly ? '' : deps.startupNote(deps.READING_NOTE, '{AGENTRIX_HANDOFF}',
      deps.path.posix.join(project.path, 'skills'), launch, '{AGENTRIX_DISPATCH}') });
  const cancel = () => remote.close();
  if (routing) remote.appliedRouting = { effective: routing.effective, roles: routing.roles, conductor: routing.conductor === true };
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const bindHost = () => {
    const host = deps.sessions.get(spec.terminalId);
    if (host && (!processOptions || host.nativeRuntimeSessionId === spec.runtimeSessionId)) host.remoteConnection = remote;
  };
  if (!readOnly) bindHost();
  try {
    const info = await remote.ready;
    if (!readOnly && !signal?.aborted) await refreshNativeHandoff(deps, spec, remote, info.cwd || spec.cwd);
    if (signal?.aborted) throw new Error('session_closed');
    if (processOptions && info.nativeAgent !== agent) throw Object.assign(new Error('Remote SSH worker does not support this CLI.'), { code: 'ssh_worker_outdated' });
    // The host's alias and address are redacted from a failed start's reason.
    return { cwd: info.cwd || info.root, context: info.context, roleServer: info.roleServer, hosts: [project.ssh.host, project.ssh.host.split('@').at(-1)],
      child: processOptions ? deps.createRemoteAgyProcess(remote, processOptions) : deps.createRemoteCodexProcess(remote),
      ...(processOptions && !readOnly && { bindHost }) };
  } catch (error) { remote.close(); throw error; }
  finally { signal?.removeEventListener('abort', cancel); }
}

function refreshNativeHandoff(deps, spec, remote, cwd = spec.cwd) {
  if (!deps.refreshHandoff || spec.kind === 'ssh' && !remote) return;
  return deps.refreshHandoff(deps.findProject(spec.terminalId), spec.terminalId, cwd, remote).catch(() => {});
}

function nativeRouterOptions(deps, directory, codex, codexFactory, providers = {}) {
  const catalogProviders = { codex: codexFactory, ...providers };
  const diagnosticLog = deps.diagnosticLog || (directory ? createDiagnosticLog({
    file: path.join(path.dirname(directory), 'logs', 'native-session.log'),
    ...(deps.stderrTail && { redact: deps.stderrTail }),
  }) : null);
  return { directory, diagnosticLog, claude: deps.claudeRuntime, codex, ...providers, resolveSpec: deps.nativeSpec,
    ...(deps.refreshHandoff && { refreshHandoff: spec => refreshNativeHandoff(deps, spec) }),
    ...(deps.prepareHandoff && { prepareHandoff: (session, target, options) => deps.prepareHandoff(session, target, {
      ...options, roleEnds: () => deps.pendingRoleEnds?.(session.spec.terminalId),
    }), reserveLeadHandoff: deps.reserveLeadHandoff,
      chooseSwitchTarget: deps.leadSwitchTarget, checkSwitchTarget: deps.checkLeadSwitch, switchOptions: deps.switchOptions }),
    rememberNativeInput: deps.rememberNativeInput, observeNativeMemory: deps.observeNativeMemory,
    rooms: deps.rooms, roomError: deps.report, claimRoomNote: (...args) => deps.roomHost?.claimNote(...args),
    onOwnerReply: (id, info) => ownerDecisionsOf(deps.sessions)?.clear(id, { forget: info?.forget === true }),
    roomRoles: (spec, host) => deps.routing.sessionSnapshot?.(spec.projectId, spec.skillSessionId ?? host?.skillSessionId ?? spec.sessionId)?.roles ?? [],
    roomNoticeSender: deps.roleNoticeSender
      ? (spec, entry) => (deps.adapterOf ?? adapterOf)(spec.agent)?.terminal?.hookSession && spec.providerSessionId
        ? deps.roleNoticeSender(spec.providerSessionId, entry) : entry
      : null,
    roomTerminal: id => {
      const host = deps.sessions.get(id), found = deps.store.findTerminal(id);
      if (!found || !host?.cliActive || host.nativeStructured || host.switchPreviousHost || !host.agent) return null;
      const providerSessionId = host.claudeSessionId || host.cliProviderId;
      if (!providerSessionId) return null;
      return { identity: host, spec: { owner: 'gui', projectId: found.project.id, terminalId: id, agent: host.agent, providerSessionId,
        runtimeSessionId: host.nativeRuntimeSessionId || host.sessionId, cwd: host.agentCwd || found.project.path, sessionId: host.sessionId } };
    },
    settleLeadSwitch: id => deps.flushRoleEnds?.(id),
    savePendingLeadSwitch: (id, pendingLeadSwitch) => {
      if (!deps.quitting && (pendingLeadSwitch || deps.store.findTerminal?.(id)?.record.restore?.pendingLeadSwitch)) {
        deps.store.setRestore(id, { pendingLeadSwitch });
      }
    },
    async reopenHistory(start, { projectId, cwd }, { agent, providerSessionId }) {
      const id = deps.store.addTerminal(projectId);
      try {
        deps.store.setRestore(id, { terminal: true, codex: true, agent, cwd, threadId: providerSessionId });
        await start(id, { agent, resume: true });
        deps.broadcast();
        return id;
      } catch (error) {
        deps.disposeTerminal(id);
        deps.startupErrors.delete(id);
        deps.store.removeTerminal(id);
        deps.broadcast();
        throw error;
      }
    },
    prepareConversation: (spec, transition = {}) => {
      const project = deps.findProject(spec.terminalId), previous = spec.skillSessionId || spec.sessionId, skillSessionId = deps.randomUUID();
      const { nativePolicy } = deps.adapterOf(spec.agent);
      const lead = deps.routing.leadOptions(project.id, spec.agent, { remote: project.kind === 'ssh' && !!nativePolicy.rememberModelOptions });
      const launch = deps.routing.launch(project, project.kind === 'ssh', skillSessionId, { agent: spec.agent, started: true });
      const cleanBootstrap = transition.newConversation ? deps.prepareConversationBootstrap?.(spec, launch, lead || null) : null;
      if (transition.crossProvider) deps.prepareSwitchEnvironment(spec);
      Object.assign(spec, { skillSessionId, model: (transition.crossProvider ? spec.model : null) ?? lead?.model ?? null,
        effort: lead?.effort ?? null, fast: lead ? lead.fast ?? false : null,
        seatsMap: launch?.agentSeats,
        memorySeat: launch?.conductor ? launch.roles?.find(role => role.kind === 'lead')?.id : null,
        env: { ...spec.env, AGENTRIX_SEATS: project.kind === 'ssh' ? JSON.stringify(launch?.agentSeats ?? null) : deps.writeSeatMap(launch?.agentSeats) } });
      nativePolicy.observeSubagents?.(spec, nativeSubagent.bind(null, deps));
      if (project.kind !== 'ssh') spec.context = deps.startupNote(deps.READING_NOTE,
        spec.handoffFile || (!spec.takeover && deps.handoffFile(spec.terminalId)), deps.path.join(project.path, 'skills'), launch, null, spec.takeover);
      return committed => {
        if (!committed && cleanBootstrap) {
          try { cleanBootstrap(); } catch (error) { deps.report(error); }
        }
        if (committed && spec.bootstrapFile) {
          try { deps.updateDispatchLaunchSeats(spec.bootstrapFile, launch?.agentSeats); } catch (error) { deps.report(error); }
          try { deps.updateDispatchSeats(spec.bootstrapFile, deps.routing.dispatchSeats?.(spec.projectId) ?? launch?.agentSeats ?? {}); } catch (error) { deps.report(error); }
          if (nativePolicy.bootstrapLead) {
            try { deps.updateBootstrapLead(spec.bootstrapFile, lead); } catch (error) { deps.report(error); }
          }
        }
        // A new conversation does not inherit the previous one's CI watches.
        if (committed && transition.newConversation) deps.ciWatch?.cancelTerminal(spec.terminalId);
        deps.routing.endSession(project.id, committed ? previous : skillSessionId);
      };
    },
    readHistory: async (id, { signal, agent: requested, list = false } = {}) => {
      const project = deps.findProject(id);
      const spec = deps.nativeSpecs.get(id);
      const saved = deps.store.findTerminal(id).record.restore;
      const agent = requested ?? (project.kind === 'ssh' ? deps.legacyRestoreAgent : spec?.agent ?? saved?.agent);
      const { nativePolicy, manifest } = deps.adapterOf(agent) || {};
      const provider = providers[agent] || (nativePolicy?.structuredHistory && codexFactory);
      if (list && (!nativePolicy?.historyList || !provider)) throw new Error('此会话不提供历史列表。');
      if (!provider) return deps.folderHistory(deps.folderOf(id));
      if (project.kind === 'ssh' && !deps.support(manifest, 'ssh.native').ok) throw new Error('此 CLI 不支持 SSH 原生会话。');
      const bound = project.kind === 'ssh' || spec?.agent === agent ? spec : null;
      const history = await provider.history({ agent, kind: project.kind, owner: 'gui', projectId: project.id, terminalId: id,
        cwd: bound?.cwd || saved?.cwd || project.path, env: bound?.env, geminiDir: bound?.geminiDir,
        sessionId: deps.randomUUID(), sessionKey: deps.randomUUID(), providerSessionId: null }, { signal }).catch(error => {
        diagnosticLog?.record({ event: 'history_failed', agent, kind: project.kind, terminalId: id,
          code: error.code || error.message, reason: error.message,
          exitCode: error.ended?.exitCode ?? error.exitCode ?? null, signal: error.ended?.signal ?? error.signal ?? null,
          stderr: error.ended?.lastError ?? error.stderr ?? error.detail ?? null });
        const message = project.kind === 'ssh' && nativePolicy.remoteHistoryError?.(error);
        const detail = message || nativePolicy.startupMessage?.(error, { kind: project.kind });
        if (detail) throw Object.assign(new Error(deps.t(detail)), { code: error.code });
        throw error;
      });
      if (deps.findProject(id) !== project) throw new Error('项目已变化，请重试。');
      if (nativePolicy.historyList) return list ? history : { [agent]: history[0] ?? null };
      return { [agent]: history, [deps.defaultNativeAgent ?? 'claude']: null };
    },
    remoteModels: async (id, agent) => {
      const project = deps.findProject(id), { nativePolicy, manifest } = deps.adapterOf(agent) || {};
      const provider = catalogProviders[agent];
      if (project.kind !== 'ssh' || !(manifest?.models.remoteCatalog || manifest?.models.sshRoutingCatalog) || !provider?.models) throw new Error('此 CLI 不提供远端模型目录。');
      const rows = await provider.models({ agent, kind: project.kind, projectId: project.id, terminalId: id,
        cwd: project.path, sessionId: deps.randomUUID(), sessionKey: deps.randomUUID() }).catch(error => {
        throw Object.assign(new Error(deps.t(nativePolicy.startupMessage(error, { kind: project.kind }))), { code: error.code });
      });
      if (deps.findProject(id) !== project) throw new Error('项目已变化，请重试。');
      return manifest.models.sshRoutingCatalog ? rows.map(row => modelRow(row)).filter(row => row?.family === agent) : rows;
    },
    readCommands: spec => {
      if (spec.kind === 'ssh' && deps.adapterOf(spec.agent)?.nativePolicy.remoteProcessOptions) return Promise.resolve([]);
      const env = spec.env || (deps.process ?? process).env;
      const value = name => Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
      return deps.listAgentCommands({ agent: spec.agent, projectPath: spec.cwd,
        home: value('USERPROFILE') || value('HOME') || require('node:os').homedir(),
        claudeHome: value('CLAUDE_CONFIG_DIR'), codexHome: value('CODEX_HOME') })
        .then(rows => rows.map(row => ({ ...row, description: deps.t(row.description) })));
    },
    connections: deps.readNativeConnections, usageInputs: deps.readNativeUsageInputs,
    remoteLimits: async (projectId, agent, read) => {
      const live = deps.liveHost(projectId, agent);
      const project = deps.store.projects.find(entry => entry.id === projectId);
      if (!live && (!project || !deps.projectAccounts?.eligible?.(project, agent))) return undefined;
      const channel = () => {
        if (live) return deps.liveHost(projectId, agent) === live ? live.remoteConnection : null;
        try { return deps.remoteFor(projectId); } catch { return null; }
      };
      const remote = channel();
      if (!remote) return null;
      const result = await read(remote);
      return channel() === remote && !remote.closed ? result : null;
    },
    validateProject: projectId => {
      const project = projectId && deps.store.projects.find(project => project.id === projectId);
      if (projectId && !project) throw new Error('项目已关闭。');
      return project || null;
    },
    terminalSessions: deps.localSwitchSessions, observeTerminal: deps.observeSwitchTerminal, prepareTerminal: deps.prepareSwitchTerminal,
    retireTerminal: deps.retireTerminal, activateNative: deps.activateNative,
    settleStart: (spec, reason) => settleNativeStart(deps, spec, reason),
    emit: event => deps.send('native:event', event), changed: (id, event) => {
      if (!event) { deps.scheduleState(); return; }
      if (!event.replay) deps.memorySeat?.observeNativeEvent?.(event);
      const staged = deps.sessions.get(id), source = staged?.switchPreviousHost;
      const observeDecision = () => {
        if (event.replay) return;
        const decisions = ownerDecisionsOf(deps.sessions);
        if (!decisions) return;
        if (event.type === 'session.state' && ['stopped', 'failed', 'disconnected'].includes(event.payload?.state)) {
          decisions.clear(id, { forget: true });
          return;
        }
        if (event.type === 'item.upsert' && ['agent-message', 'plan'].includes(event.payload?.kind)
          && event.payload.status === 'completed' && event.payload.content?.mentionsOwner === true) {
          const project = deps.store?.findTerminal?.(id)?.project;
          const live = deps.sessions.get(id), session = live?.switchPreviousHost || live;
          decisions.observe(project, id, {
            key: `native:${event.runtimeSessionId}:${event.itemId}`, at: event.occurredAtMs ?? event.receivedAtMs,
            text: event.payload.content.text,
            speaker: { kind: 'agent', role: 'lead', agent: event.provider, model: session?.nativeObservedModel ?? session?.agentSettings?.model ?? null },
          });
        }
      };
      if (!source || source.nativeRuntimeSessionId !== event.runtimeSessionId) {
        deps.structuredEvent(id, event);
        const current = deps.sessions.get(id);
        if (current?.nativeStructured && current.nativeRuntimeSessionId === event.runtimeSessionId && event.providerSessionId) {
          deps.bindRoleDelivery?.(current, deps.store.findTerminal(id)?.project, event.providerSessionId);
        }
        observeDecision();
        // The renderer needs the replacement binding now. Ordinary workspace updates are batched.
        if (event.type === 'switch.updated' && event.payload.fromAgent && ['switched', 'restored'].includes(event.payload.outcome)) deps.broadcast();
        return;
      }
      // Terminal startup owns the shell slot. A native source keeps receiving its own turn events until commit.
      deps.sessions.set(id, source);
      try { deps.structuredEvent(id, event); observeDecision(); }
      finally { if (deps.sessions.get(id) === source) deps.sessions.set(id, staged); }
    },
    saveSession(id, saved) {
      deps.store.setRestore(id, { terminal: true, codex: true, agent: saved.agent, threadId: saved.providerSessionId,
        nativeTransport: deps.adapterOf(saved.agent).nativePolicy.transport, ...(saved.cwd && { cwd: saved.cwd }),
        ...(saved.interrupted !== undefined && { interrupted: saved.interrupted }) });
      const s = deps.sessions.get(id);
      if (s?.nativeStructured && s.agent === saved.agent) deps.bindRoleDelivery?.(s, deps.findProject(id), saved.providerSessionId);
    },
    saveModelOptions: (id, modelOptions) => deps.store.setRestore(id, { nativeModelOptions: modelOptions }),
    invalidateSession: (id, threadId, agent) => {
      const saved = deps.store.findTerminal(id)?.record.restore;
      if (threadId && saved?.threadId === threadId && (saved.agent || deps.legacyRestoreAgent) === agent) deps.store.setRestore(id, { threadId: null, interrupted: false });
    },
    saveInterrupted: (id, interrupted) => { if (!deps.quitting) deps.store.setRestore(id, { interrupted }, { nativeSource: true }); },
    terminal: async (spec, reason) => {
      const current = deps.sessions.get(spec.terminalId);
      if (current?.nativeStructured) deps.disposeTerminal(spec.terminalId, { preserveNative: true, preserveCalls: true });
      deps.nativeSpecs.delete(spec.terminalId);
      if (spec.bootstrapFile) deps.removeBootstrap(spec.bootstrapFile);
      const history = spec.providerSessionId ? { id: spec.providerSessionId } : null;
      deps.launchPlans.set(spec.terminalId, { agent: spec.agent, command: deps.launchCommand(spec.agent, history), threadId: history?.id || null });
      deps.store.setRestore(spec.terminalId, { nativeTransport: null });
      deps.startTerminal(spec.terminalId, true);
      const s = deps.sessions.get(spec.terminalId); if (s) { s.nativePathReason = reason; s.nativeRuntimeSessionId = spec.runtimeSessionId; }
    } };
}

function createNativeHost(deps) {
  const { trackSystemInput, ...roles } = createRoleDelivery(deps);
  return {
    initializeNativeSessions: initializeNativeSessions.bind(null, deps),
    createClaudeProvider: createClaudeProvider.bind(null, deps),
    createCodexProvider: createCodexProvider.bind(null, deps),
    wireNativeSessions: wireNativeSessions.bind(null, deps),
    nativeRouterOptions: nativeRouterOptions.bind(null, deps),
    registerUnavailableNative: registerUnavailableNative.bind(null, deps),
    ...roles,
    tellMode: tellMode.bind(null, deps, trackSystemInput),
    tellRemoteRouting: tellRemoteRouting.bind(null, deps, trackSystemInput),
    takeModeNote: takeModeNote.bind(null, deps),
    nativeSubagent: nativeSubagent.bind(null, deps),
  };
}

// A start that failed leaves the pane with no session and with its reason, so the pane is the conversation and its message box again;
// a start that worked clears an earlier reason. A host that belongs to another session (a terminal fallback) is left alone.
function settleNativeStart(deps, spec, reason) {
  const id = spec.terminalId, s = deps.sessions.get(id);
  if (reason === null) { deps.startupErrors?.delete(id); return; }
  if (!s || s.nativeStructured && s.nativeRuntimeSessionId === spec.runtimeSessionId) deps.disposeTerminal(id, { preserveNative: true, preserveCalls: true });
  if (deps.store.findTerminal(id)) deps.startupErrors?.set(id, reason);
  deps.broadcast();
}

module.exports = { createNativeHost, settleNativeStart };
