const path = require('node:path');
const fs = require('node:fs');
const { remoteGuide, modelRow } = require('../routing/store.cjs');
const { adapters } = require('../cli-adapters/registry.cjs');
const { expireQuotaWindows } = require('./usage.cjs');
const { createDiagnosticLog } = require('./diagnostics.cjs');
const { isLeadRun, isLeadRunRead, supersededLeadFailure, leadBatch, readLeadRoles, readLeadTurn, roleAnswerRead, roleEndText, sealLeadBatch } = require('../agents/lead-runs.cjs');
const { createRoleBatches, runProjectCheck } = require('./role-batches.cjs');
const { createRiskChecks } = require('./risk-checks.cjs');
const { ownerDecisionsOf } = require('../../app/owner-decisions.cjs');
const { wrapRemoteClaudeRuntime } = require('./ssh-disconnect.cjs');

// The repos whose test script timed out this session are remembered up to this many, the oldest forgotten first.
const SLOW_CHECK_LIMIT = 64;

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
// is sent on the owner's next turn or once the switch settles.
const noticeKeyOf = ({ event, system }) => system ? { id: system.key, kind: 'system' } : { id: event.id, kind: 'finished' };
const noticeName = ({ id, kind }) => `${kind}:${id}`;

// Codex takes one input of up to 1 MiB. A notice stays under this: past it each handback is cut to its share, and the cut one says
// to read the rest with role_result.
const NOTICE_BYTES = 960 * 1024;
function endsText(ends, note) {
  const notes = [...ends.map(end => end.risk), note].filter(Boolean);
  const join = texts => [...texts, ...notes].join('\n\n');
  const full = ends.map(end => roleEndText(end.event, end.result));
  if (Buffer.byteLength(join(full)) <= NOTICE_BYTES) return join(full);
  const texts = [...full];
  let room = NOTICE_BYTES - Buffer.byteLength(join(ends.map(() => ''))), left = ends.length;
  // Shortest first: one within its share stays whole and leaves the rest of it to the longer ones.
  for (const index of [...ends.keys()].sort((a, b) => Buffer.byteLength(full[a]) - Buffer.byteLength(full[b]))) {
    const share = Math.floor(room / left--);
    // A UTF-16 unit takes at most 3 bytes in UTF-8.
    if (Buffer.byteLength(full[index]) > share) texts[index] = roleEndText(ends[index].event, ends[index].result, Math.max(0, Math.floor(share / 3)));
    room -= Buffer.byteLength(texts[index]);
  }
  return join(texts);
}

// A batch let go again while its earlier ends still wait for the lead joins them in one notice; a lone end queued again replaces
// itself. Either way the earlier hold is freed.
function joinHeld(prior, next) {
  if (!next.members) { prior.release?.(true); return next; }
  const ids = new Set(next.members.map(end => end.event.id));
  return { ...next, members: [...prior.members.filter(end => !ids.has(end.event.id)), ...next.members],
    release: replay => { prior.release?.(replay); next.release?.(replay); } };
}

// The pane's own stuck check of a running role (agent-calls.cjs observeDispatchActivity), or nothing.
function roleStuck(deps, id, runId) {
  const call = (deps.sessions.get(id)?.calls || deps.AgentCalls?.forTerminal(deps.sessions, id))?.byId?.(`dispatch:${runId}`);
  return call && !call.done ? call.stuck ?? null : null;
}

// Whether the pane's own calls hold a role run not done other than `finishedIds` (a role the lead started since, maybe on an idle seat).
function roleRunning(deps, id, finishedIds) {
  const calls = (deps.sessions.get(id)?.calls || deps.AgentCalls?.forTerminal(deps.sessions, id))?.calls;
  return [...calls?.values() ?? []].some(call => call.dispatch && !call.done && !finishedIds.includes(call.key));
}

function createRoleDelivery(deps) {
  const risks = createRiskChecks(deps, id => roleRunning(deps, id, []));
  const ends = new Map(), systems = new Map(), inputs = new WeakMap(), sending = new WeakMap(), slowCheckCwds = new Set();
  const switching = id => {
    const change = deps.nativeSessions?.switchState?.(id);
    return change?.phase !== 'stable' ? change : null;
  };
  const batches = createRoleBatches({ readBatch: leadBatch, readReceipt: deps.readRoleReceipt, report: deps.report,
    told: (id, runId) => deps.hasRoleNotice?.(id, { id: runId, kind: 'finished' }) === true,
    readResult: (id, project, runId) => project?.kind !== 'ssh' && deps.readLeadHandback ? deps.readLeadHandback(deps.sessions.get(id), project, runId) : null,
    stuck: (id, runId) => roleStuck(deps, id, runId),
    bootstrapOf: id => deps.sessions.get(id)?.bootstrapFile, now: deps.now ?? Date.now,
    // A local batch's one check; role-batches.cjs never asks it for an SSH project. Once a repo's test script times out, skip it for this session.
    runBatchCheck: deps.runBatchCheck === undefined ? async (cwd, members, signal) => {
      if (slowCheckCwds.has(cwd)) return null;
      const result = await runProjectCheck(cwd, { signal });
      // A check stopped because its pane closed says nothing about how long the repo's tests take.
      if (result && result.exitCode === null && !signal?.aborted) {
        if (slowCheckCwds.size >= SLOW_CHECK_LIMIT) slowCheckCwds.delete(slowCheckCwds.values().next().value);
        slowCheckCwds.add(cwd);
      }
      return result;
    } : deps.runBatchCheck, autoCheckMs: deps.autoCheckMs, coalesceMs: deps.roleBatchCoalesceMs,
    hasActiveRoles: (id, finishedIds) => roleRunning(deps, id, finishedIds),
    turnOf: id => { const bootstrap = deps.sessions.get(id)?.bootstrapFile; return bootstrap ? readLeadTurn(bootstrap)?.id : null; },
    every: deps.everyRoleBatch ?? ((check, ms) => { const timer = setInterval(check, ms); timer.unref?.(); return () => clearInterval(timer); }) },
  (id, notice) => send(deps.sessions.get(id), notice));
  // Watches the pane's listed batches no end has reached yet (role-batches.cjs watch): one of each batch the lead has not read all
  // of, or only `turnId`'s. A batch unlisted though its turn is over (an app restart lost the turn's end) is listed first.
  async function watchBatches(terminalId, bootstrap, turnId, project = deps.store?.findTerminal?.(terminalId)?.project) {
    const runs = await readLeadRoles(bootstrap, { terminalId, recovery: true }), turn = readLeadTurn(bootstrap)?.id, first = new Map();
    for (const run of runs) {
      const batch = run.batch?.id;
      if (batch && !roleAnswerRead(run) && (turnId ? batch === turnId : batch !== turn) && !first.has(batch)) first.set(batch, run.id);
    }
    for (const [batch, member] of first) {
      if (!turnId) await sealLeadBatch(bootstrap, batch, deps.now).catch(deps.report);
      await batches.watch(terminalId, project, member);
    }
  }
  function holdSystem(id, notice) {
    if (!systems.has(id)) systems.set(id, new Map());
    const held = systems.get(id);
    held.set(notice.system.key, notice);
    if (held.size > 32) held.delete(held.keys().next().value);
  }
  // `notice`: a system notice, one role end, or a turn's batch of ends (`members`, role-batches.cjs), told in one input.
  async function deliver(s, notice, inherited = false) {
    const { project, event, release, system, members } = notice;
    if (!s || system?.expired?.() || !deps.routing?.seatsInfo(project.id)?.conductor) return release?.();
    const id = s.terminalId;
    const hold = shouldWait => {
      if (system) return holdSystem(id, notice);
      if (!shouldWait) return release?.();
      if (!ends.has(id)) ends.set(id, new Map());
      const pending = ends.get(id), key = members ? `batch:${notice.batch}` : event.id, prior = pending.get(key);
      pending.delete(key);
      pending.set(key, prior && prior !== notice ? joinHeld(prior, notice) : notice);
      if (pending.size > 128) {
        const oldest = pending.keys().next().value;
        pending.get(oldest).release?.(true);
        pending.delete(oldest);
      }
    };
    if (!members && deps.hasRoleNotice?.(id, noticeKeyOf(notice))) return release?.(true);
    const change = switching(id);
    if (change) return hold(change.fromAgent);
    if (!s.nativeStructured || !s.nativeRuntimeSessionId) {
      release?.(true);
      if (s.bootstrapFile) hold(true);
      return;
    }
    if (deps.nativeSessions?.awaitingLeadInput?.(id, s.nativeRuntimeSessionId)) return hold(true);
    const conversation = s.roleDeliveryId;
    // The role ends this lead has still to hear, each with its handback. One the lead already read is recorded as told, so no
    // other lead gets it either; one of another conversation is let go. A single end awaits only what it reads.
    const told = system ? [notice] : [];
    for (const end of system ? [] : members ?? [notice]) {
      const key = noticeKeyOf(end), runId = end.event.id;
      if (members && deps.hasRoleNotice?.(id, key)) { end.release?.(true); continue; }
      const result = end.result ?? (project.kind !== 'ssh' && deps.readLeadHandback ? await deps.readLeadHandback(s, project, runId) : null);
      if (!result && (inherited || s.nativeSpec?.leadScope) && !await isLeadRun(s.bootstrapFile, runId)) { end.release?.(); continue; }
      let risk;
      try { risk = risks.observe(s, project, end.event, result); } catch (error) { deps.report(error); }
      if (s.bootstrapFile && (await isLeadRunRead(s.bootstrapFile, runId) || await supersededLeadFailure(s, project, end.event, result, deps).catch(() => false))) {
        if (conversation !== s.roleDeliveryId || deps.sessions.get(id) !== s) return release?.();
        try { deps.markRoleNotice?.(id, key); } catch (error) { deps.report(error); }
        end.release?.(true);
        // A result already read wakes no turn whose end could remind the lead.
        if (risk) await risks.resume(s, project);
        continue;
      }
      told.push({ ...end, result, risk });
    }
    if (!told.length) return;
    if (!system && !members && !notice.alone && project.kind !== 'ssh' && s.bootstrapFile && await batches.hold(s, told[0])) return;
    if (conversation !== s.roleDeliveryId) return release?.();
    const next = switching(id);
    if (deps.sessions.get(id) !== s || next) return hold(next?.fromAgent);
    // A notice the lead still holds queued is not sent again: it is recorded once the lead takes it.
    if (!sending.has(s)) sending.set(s, new Set());
    const inFlight = sending.get(s), fresh = told.filter(end => !inFlight.has(noticeName(noticeKeyOf(end))) && !deps.hasRoleNotice?.(id, noticeKeyOf(end)));
    if (!fresh.length) return release?.(true);
    const names = fresh.map(end => noticeName(noticeKeyOf(end)));
    for (const name of names) inFlight.add(name);
    const text = system ? system.text : endsText(fresh, notice.note);
    const clientMessageId = system || members ? deps.randomUUID() : event.id;
    const settle = rememberRoleInput(inputs, s, clientMessageId, replay => {
      for (const name of names) inFlight.delete(name);
      try {
        if (!replay) for (const end of fresh) deps.markRoleNotice?.(id, noticeKeyOf(end));
        else if (system) holdSystem(id, notice);
      } catch (error) { deps.report(error); }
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
  // `batches: false` leaves the batches' waits alone: an owner's turn is no reason to tell a batch early.
  async function flushRoleEnds(id, { batches: waits = true } = {}) {
    const events = ends.get(id);
    ends.delete(id);
    for (const notice of events?.values() ?? []) await send(deps.sessions.get(id), notice, true);
    const held = systems.get(id);
    systems.delete(id);
    for (const notice of held?.values() ?? []) await send(deps.sessions.get(id), notice, true);
    if (waits) await batches.flush(id);
  }
  return {
    waiveCheck: risks.waiveCheck,
    // Wakes the pane's lead once with a system notice: { key } keeps it single across retries and restarts.
    deliverSystemNotice(s, project, { key, text, expired } = {}) {
      if (typeof key !== 'string' || !key || typeof text !== 'string' || !text) return;
      return send(s, { project, system: { key, text, expired } });
    },
    roleEnded(s, project, event, release) {
      return send(s, { project, event, release });
    },
    isRoleInput: (s, clientMessageId) => inputs.get(s)?.has(clientMessageId) ?? false,
    roleInputEvent(s, event) {
      settleRoleInput(inputs.get(s), event);
      if (event.type === 'turn.started' && event.payload.origin === 'user') void flushRoleEnds(s.terminalId, { batches: false });
    },
    // A local lead's turn has ended (router.cjs): the roles it started are listed as its batch, and their held ends look again.
    async leadTurnEnded(spec, turnId) {
      if (spec.kind === 'ssh' || !spec.bootstrapFile) return;
      let reminder;
      try { reminder = risks.turnEnded(spec, turnId)?.catch(deps.report); } catch (error) { deps.report(error); }
      await sealLeadBatch(spec.bootstrapFile, turnId, deps.now).catch(deps.report);
      await batches.sealed(spec.terminalId, turnId);
      await watchBatches(spec.terminalId, spec.bootstrapFile, turnId);
      await reminder;
    },
    // A pane's role delivery was bound again after its outbox replay (dispatch-intake.cjs bindRoleDelivery): an app restart lost the
    // waits, so each batch is looked after again.
    async resumeRoleBatches(s, project) {
      if (project?.kind === 'ssh' || !s?.bootstrapFile) return;
      await watchBatches(s.terminalId, s.bootstrapFile, null, project);
      await risks.resume(s, project);
    },
    pendingRoleEnds: id => ends.get(id),
    flushRoleEnds: id => flushRoleEnds(id),
    discardRoleEnds(id) {
      for (const notice of ends.get(id)?.values() ?? []) notice.release?.(false);
      ends.delete(id); systems.delete(id);
      batches.discard(id);
    },
    trackSystemInput: (s, clientMessageId) => rememberRoleInput(inputs, s, clientMessageId),
  };
}

// The owner switched a running session's mode, and the switch holds at once: a running turn is stopped and the session takes
// the mode before the note that tells it, and that note, its next message, starts the turn that carries the stopped work on.
// With work in the background the owner first chooses between stopping it and waiting for it (mode-change.cjs), so the note may be
// sent much later, or never: a change the owner took back, or one whose session ended meanwhile, tells nothing.
// `leaving`: the lead is being moved to another CLI, so its successor opens in the mode and this session is not told it.
function tellMode(deps, trackInput, s, project, leaving = false) {
  if (s.nativeStructured) switchMode(deps, trackInput, s, project, leaving).catch(deps.report);
}

async function switchMode(deps, trackInput, s, project, leaving) {
  const stopped = s.nativeRuntimeSessionId
    ? await Promise.resolve(deps.nativeSessions?.applyMode(s.terminalId, leaving)).catch(error => { deps.report(error); return false; }) : false;
  if (leaving || stopped === null) return;
  const text = deps.routing.modeNote(project, s.skillSessionId || s.nativeSpec?.skillSessionId || s.sessionId, s.agent, stopped === true);
  const delivery = deps.adapterOf(s.agent)?.notes.message(text);
  if (!delivery || !s.nativeRuntimeSessionId) return;
  const clientMessageId = deps.randomUUID();
  trackInput?.(s, clientMessageId);
  await deps.nativeSessions?.send(s.terminalId, s.nativeRuntimeSessionId, { clientMessageId, text: delivery.send }, 'system').catch(deps.report);
}

function tellRemoteRouting(deps, trackInput, s, project, modeChanged) {
  if (s.cliActive && s.nativeStructured && modeChanged) tellMode(deps, trackInput, s, project);
}

function nativeSubagent(deps, spec, signal, { runtimeSessionId, providerSessionId, folder }) {
  const s = deps.sessions.get(spec.terminalId), project = deps.store.findTerminal(spec.terminalId)?.project;
  if (deps.quitting || !project || deps.nativeSpecs.get(spec.terminalId) !== spec || !s?.nativeStructured || !s.cliActive
    || s.agent !== 'claude' || s.nativeRuntimeSessionId !== runtimeSessionId || s.claudeSessionId !== providerSessionId
    || signal.terminalId !== spec.terminalId) return;
  const calls = deps.callsOf(s, project);
  if (folder) calls.setFolder(folder);
  // An untyped SDK hook may belong to Claude's own helper.
  calls.subagent(signal, !signal.agentType);
  deps.scheduleState();
}

async function initializeNativeSessions(deps) {
  // Load optional provider composition after app.ready without opening a session.
  const createCodexRuntime = await deps.adapterOf('codex').native.load(), createClaudeRuntime = deps.adapterOf('claude').native.load();
  const { createDispatchControl } = await deps.loadDispatchControl();
  const { locateTeam } = deps.loadTeamLocator();
  const { resolveRegistration } = deps.loadDispatchRegistration();
  // Bind each lead request to the admitted session, even if the pane changes before the request arrives.
  deps.dispatchControl = createDispatchControl({ ciWatch: () => deps.ciWatch,
    async resolveRun(registration) {
      const s = deps.sessions.get(registration.projectId);
      const result = await resolveRegistration({ sessions: deps.sessions, store: deps.store, locateTeam, routing: deps.routing,
        callsOf: deps.callsOf }, registration);
      if (result.lead) result.lead.waiveCheck = payload => deps.waiveCheck(s, result.lead.project, payload);
      return result;
    } });
  // A role helper on an SSH server reaches this control over its pane's channel.
  deps.controlTunnels = deps.createControlTunnels?.({ accept: (...args) => deps.dispatchControl.accept(...args), createProcess: deps.createRemoteClaudeProcess });
  ({ address: deps.controlAddress } = await deps.dispatchControl.listen());
  const directory = deps.path.join(deps.app.getPath('userData'), 'native-session');
  deps.claudeRuntime = createClaudeProvider(deps, directory, createClaudeRuntime);
  // The first look at the CLI (already under way since the app was ready) seeds what later looks compare with.
  deps.checkClaude().catch(() => {});
  const codexFactory = createCodexProvider(deps, createCodexRuntime);
  const codex = { create(spec, emit) {
    const runtime = codexFactory.create(spec, emit), start = runtime.start, resume = runtime.resume, close = runtime.close, bindRemote = runtime.bindHost;
    let accountBinding, accountWatch, closed = false;
    // A runtime closed before its start returned or its bind came (a commit's bind follows an await) watches no account.
    const bindAccount = () => {
      if (closed) return;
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
    runtime.bindHost = () => { bindRemote?.(); bindAccount(); };
    runtime.start = value => attach(start, value); runtime.resume = value => attach(resume, value);
    runtime.close = async () => {
      closed = true;
      accountWatch?.dispose(); accountBinding?.dispose(); accountWatch = accountBinding = null;
      await close();
    };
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
      remoteContext: (spec, { context, roleServer, child }) => adapter.nativePolicy.ownerContext({ ...spec, context, roleServer, child }, adapter) });
    return [adapter.manifest.id, { ...runtime, create: (spec, emit) => runtime.create({ ...spec, ...adapter.nativePolicy.ownerContext(spec, adapter) }, emit) }];
  })));
  wireNativeSessions(deps, directory, codex, codexFactory, providers);
}

function createClaudeProvider(deps, directory, createClaudeRuntime) {
  const runtime = createClaudeRuntime({ directory, safeStorage: deps.safeStorage,
    loadSdk: deps.createSdkLoader({ packaged: deps.app.isPackaged }), request: deps.netRequest(deps.electronNet),
    inspectCli: () => deps.inspectClaude('refresh'), resolveExecutable: () => deps.resolveClaudeExecutable({ locator: deps.claudeLocator }),
    // A role of an SSH project runs on the channel its request came over (features/ssh/control-tunnel.cjs), never a new one.
    launchRemote: (spec, options) => spec.channel ? spec.channel.open(spec, options) : launchRemote(deps, spec, { ...options, spawner: true }),
    connectionSpec: deps.connectionSpec,
    // Settings → Claude Code 权限, read again by each owner session as it decides (claude-sdk/query.cjs ownerAsks).
    permissions: () => deps.store.settings?.claudePermissions,
    onCost: entry => {
      if (entry.spec.owner === 'dispatch') return;
      const project = deps.store.findTerminal(entry.spec.terminalId)?.project; if (!project) return;
      deps.dashboard.run(project, { source: 'native', sourceAgent: 'claude', title: 'Claude API', startedAt: Date.now(), model: entry.spec.model },
        { id: entry.usageRecordId, source: 'native', model: entry.spec.model, endedAt: Date.now(), reportedCostUsd: entry.deltaUsdMicros / 1e6,
          billingPath: 'api', usageRecordId: entry.usageRecordId, costCompleteness: 'estimated', reason: 'exit', exitCode: 0 });
    },
  });
  if (typeof runtime?.create !== 'function') return runtime;
  const baseCreate = runtime.create.bind(runtime);
  runtime.create = (spec, emit) => wrapRemoteClaudeRuntime(spec, emit, baseCreate, deps);
  return runtime;
}

function createCodexProvider(deps, createCodexRuntime) {
  return createCodexRuntime({ resolveExecutable: deps.codexExecutable, renderImage: deps.generatedImages.render,
    settleImage: deps.generatedImages.settle, translate: deps.t, launchRemote: launchRemote.bind(null, deps),
    // The hook an owner's Codex thread runs before each command, to refuse a stop by program name (codex-app-server/process-guard.cjs).
    ...(deps.integrationDir && { processGuard: { command: process.execPath, args: [path.join(deps.integrationDir, 'dispatch.cjs'), 'guard-command'] } }),
    resetAtLimit: (spec, evidence) => deps.codexAccounts.resetAtLimit({ ...spec, remote: spec.kind === 'ssh', accountLaunch: 'project-open-v1' },
      { ...evidence, enabled: deps.nativeSessions?.getSettings().codexAutoReset === true,
        current: () => evidence.current() && deps.nativeSessions?.getSettings().codexAutoReset === true }) });
}

function wireNativeSessions(deps, directory, codex, codexFactory, providers) {
  deps.nativeSessions = deps.createNativeSessions(nativeRouterOptions(deps, directory, codex, codexFactory, providers));
  deps.memberAvailability?.observeClaudeRuntime(deps.claudeRuntime);
  deps.registerClaudeWorker({ control: deps.dispatchControl, claude: deps.claudeRuntime,
    roleResultServer: deps.roleResultServer,
    resolveBrokerImages: (run, refs) => deps.resolveBrokerImages?.(run, refs),
    env: () => deps.claudeBackgroundEnvironment(deps.withoutAppImage((deps.process ?? process).env), deps.store.settings?.claudeBackgroundTasks) });
}

// Without the native runtime no conversation can start; each request says so.
function registerUnavailableNative(deps, handle) {
  const unavailable = () => { throw new Error('原生会话暂不可用，请重启 Agentrix。'); };
  handle('native:settings-get', () => ({ codexAutoReset: false }));
  handle('native:snapshot', id => { deps.findProject(id); return null; });
  handle('native:usage', async projectId => {
    const connections = await deps.readNativeConnections(projectId);
    const limits = deps.readNativeSubscriptionLimits(projectId);
    const summary = deps.claudeRuntime?.usage.summary() || { month: new Date().toISOString().slice(0, 7),
      todayUsdMicros: null, monthUsdMicros: null, estimated: true, apiRecords: false };
    const now = Date.now(), reason = 'native_unavailable';
    const agents = Object.fromEntries(adapters().map(({ manifest: { id } }) =>
      [id, { path: null, reason, next: { path: null, reason }, limits: expireQuotaWindows(limits[id], now) ?? null, connection: connections[id] }]));
    return { ...summary, switches: { waiting: 0 }, agents };
  });
  for (const name of ['start', 'resume', 'send', 'interrupt', 'stop', 'answer', 'commands', 'history', 'history-page', 'remote-models', 'settings-set',
    'key-save', 'key-clear', 'key-status', 'test-connection']) handle(`native:${name}`, unavailable);
}

// The project's channel for a native SSH session, with the server's folder, startup note and role tools. `spawner`: the session
// starts its CLI's processes itself (the Agent SDK's spawn seam), so the channel comes with `spawn` and no child. A session's
// channel opens with the pane's mode and seats (`claudeLead`), as a local lead's bootstrap holds them, so its role tools are
// there from the start and follow later saves (session-presentation.cjs). `bindHost` makes the channel the pane's own once the
// pane's record is this runtime's: the record may be made only after the start (a resume replays first), so the router calls it
// again then (runtime.bindHost).
// The SSH channels of leads staged to take over, by runtime session.
const takeovers = new Map();
const pruneTakeovers = () => { for (const [id, open] of takeovers) if (open.closed) takeovers.delete(id); };
// The switch handoff this computer wrote, sent to the server's handoff file the taking-over lead's note names. A commit the busy
// source lead put off sends it again with the same warm channel, so the channel stays held until it closes.
async function sendSwitchHandoff(spec, file) {
  pruneTakeovers();
  const remote = takeovers.get(spec.runtimeSessionId);
  if (!remote) throw new Error('switch_target_exited');
  await remote.request('write-handoff', { text: fs.readFileSync(file, 'utf8') });
}

async function launchRemote(deps, spec, { signal, readOnly = false, purpose, spawner = false }) {
  const project = deps.findProject(spec.terminalId);
  const agent = spec.agent ?? deps.legacyRestoreAgent ?? 'codex';
  const processOptions = spawner ? null : deps.adapterOf(agent)?.nativePolicy.remoteProcessOptions?.(purpose);
  const named = !!processOptions || spawner;
  const launch = readOnly ? null : deps.routing.launch(project, true, spec.skillSessionId || spec.sessionId, { agent, started: true });
  const routing = readOnly ? null : deps.routing.seatsInfo(project.id);
  const remote = new deps.RemoteConnection({ ...project, id: spec.terminalId }, { integrationDir: deps.integrationDir, auth: deps.sshAuth,
    claudeLead: readOnly ? null : { conductor: routing?.conductor === true, seatsMap: deps.routing.dispatchSeats?.(project.id) ?? {}, launchSeatsMap: launch?.agentSeats ?? {} },
    sessionKey: spec.sessionKey, onEvent: deps.onEvent, onControl: (message, connection) => deps.controlTunnels?.receive(message, connection), codingPath: spec.cwd, askpassPath: deps.prepareAskpass(), native: true,
    ...(named && { nativeAgent: agent }),
    guide: remoteGuide(launch?.guide), readingNote: readOnly ? '' : deps.startupNote(deps.READING_NOTE, '{AGENTRIX_HANDOFF}',
      deps.path.posix.join(project.path, 'skills'), launch, '{AGENTRIX_DISPATCH}', spec.takeover) });
  // A lead taking over from another CLI reads the switch handoff at its note's path on the server, sent there at the commit.
  if (!readOnly && spec.takeover && spec.runtimeSessionId) {
    pruneTakeovers();
    takeovers.set(spec.runtimeSessionId, remote);
  }
  const cancel = () => remote.close();
  if (routing) remote.appliedRouting = { effective: routing.effective, roles: routing.roles, conductor: routing.conductor === true };
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const bindHost = () => {
    const host = deps.sessions.get(spec.terminalId);
    if (remote.closed || !host) return;
    if (host.nativeRuntimeSessionId === spec.runtimeSessionId || !named && !host.nativeRuntimeSessionId) {
      host.remoteConnection = remote;
      host.nativeSpec = spec;
      deps.nativeSpecs?.set(spec.terminalId, spec);
    }
  };
  if (!readOnly) bindHost();
  try {
    const info = await remote.ready;
    if (!readOnly && !signal?.aborted) await refreshNativeHandoff(deps, spec, remote, info.cwd || spec.cwd);
    if (signal?.aborted) throw new Error('session_closed');
    if (named && info.nativeAgent !== agent) throw Object.assign(new Error('Remote SSH worker does not support this CLI.'), { code: 'ssh_worker_outdated' });
    if (!readOnly && spawner) spec.onRemoteChannel?.(remote);
    // The host's alias and address are redacted from a failed start's reason.
    return { cwd: info.cwd || info.root, context: info.context, roleServer: info.roleServer, hosts: [project.ssh.host, project.ssh.host.split('@').at(-1)],
      ...(spawner ? { connection: remote, spawn: options => deps.createRemoteClaudeProcess(remote, options) }
        : { child: processOptions ? deps.createRemoteAgyProcess(remote, processOptions) : deps.createRemoteCodexProcess(remote) }),
      ...(!readOnly && { bindHost }) };
  } catch (error) { remote.close(); throw error; }
  finally { signal?.removeEventListener('abort', cancel); }
}

// A local, non-takeover note was made before this refresh: once the handoff holds only the placeholder, the note no
// longer asks to read it (handoff.cjs withoutEmptyHandoff). A local conductor lead's note then ends with the project's overview.
async function refreshNativeHandoff(deps, spec, remote, cwd = spec.cwd) {
  if (!deps.refreshHandoff || spec.kind === 'ssh' && !remote) return;
  await deps.refreshHandoff(deps.findProject(spec.terminalId), spec.terminalId, cwd, remote).catch(() => {});
  const prior = overviewBase.get(spec);
  if (prior && spec.context === prior.last) spec.context = prior.base;
  if (spec.kind !== 'ssh' && !spec.takeover && deps.withoutEmptyHandoff) {
    spec.context = deps.withoutEmptyHandoff(spec.context, deps.handoffFile(spec.terminalId));
  }
  if (spec.kind !== 'ssh' && typeof spec.context === 'string') {
    const base = spec.context, next = withProjectOverview(base, leadFacts(deps, spec, cwd));
    overviewBase.set(spec, { base, last: next });
    spec.context = next;
  }
}

// A local conductor lead starts knowing the project's files, small entry files and test command (deps.projectFacts, main's read of
// integration/project-facts.cjs), so its first turn dispatches without looking around first. The text is the same for the same
// files (no time in it) and bounded; each refresh replaces it, and a lead outside conductor mode, or without facts, has none.
const overviewBase = new WeakMap();
const OVERVIEW_HEADING = '\n\n# Project overview (written by Agentrix at this session\'s start)\n\n';
const OVERVIEW_BYTES = 8 * 1024;
function leadFacts(deps, spec, cwd) {
  const project = deps.findProject?.(spec.terminalId);
  if (!deps.projectFacts || !project || project.kind === 'ssh' || deps.routing?.seatsInfo?.(project.id)?.conductor !== true) return '';
  try { return String(deps.projectFacts(cwd || project.path, { maxTotalInlineBytes: 4096 }) ?? '').trim(); } catch { return ''; }
}

function withProjectOverview(base, facts) {
  if (!facts) return base;
  const bytes = Buffer.from(facts);
  if (bytes.length <= OVERVIEW_BYTES) return base + OVERVIEW_HEADING + facts;
  // Whole lines only, so no path or file is cut in two.
  const kept = bytes.subarray(0, OVERVIEW_BYTES).toString('utf8');
  return base + OVERVIEW_HEADING + kept.slice(0, Math.max(0, kept.lastIndexOf('\n'))) + '\n…';
}

function nativeRouterOptions(deps, directory, codex, codexFactory, providers = {}) {
  const catalogProviders = { codex: codexFactory, ...providers };
  let sdkLoader;
  const diagnosticLog = deps.diagnosticLog || (directory ? createDiagnosticLog({
    file: path.join(path.dirname(directory), 'logs', 'native-session.log'),
    ...(deps.stderrTail && { redact: deps.stderrTail }),
  }) : null);
  return { directory, diagnosticLog, claude: deps.claudeRuntime, codex, ...providers, resolveSpec: deps.nativeSpec,
    ...(deps.refreshHandoff && { refreshHandoff: spec => refreshNativeHandoff(deps, spec) }),
    ...(deps.prepareHandoff && { prepareHandoff: (session, target, options) => deps.prepareHandoff(session, target, {
      ...options, roleEnds: () => deps.pendingRoleEnds?.(session.spec.terminalId),
    }), reserveLeadHandoff: deps.reserveLeadHandoff,
      chooseSwitchTarget: deps.leadSwitchTarget, checkSwitchTarget: deps.checkLeadSwitch, switchOptions: deps.switchOptions, sendSwitchHandoff }),
    rememberNativeInput: deps.rememberNativeInput, observeNativeMemory: deps.observeNativeMemory,
    rooms: deps.rooms, roomError: deps.report, claimRoomNote: (...args) => deps.roomHost?.claimNote(...args),
    observeSubagents: (spec, nativePolicy) => nativePolicy.observeSubagents?.(spec, nativeSubagent.bind(null, deps)),
    onOwnerReply: (id, info) => ownerDecisionsOf(deps.sessions)?.clear(id, { forget: info?.forget === true }),
    roomRoles: (spec, host) => deps.routing.sessionSnapshot?.(spec.projectId, spec.skillSessionId ?? host?.skillSessionId ?? spec.sessionId)?.roles ?? [],
    // A lead's notice journal is keyed by its provider session; typed notice batches read as Agentrix's own words.
    roomNoticeSender: deps.roleNoticeSender
      ? (spec, entry) => spec.providerSessionId ? deps.roleNoticeSender(spec.providerSessionId, entry) : entry
      : null,
    settleLeadSwitch: id => deps.flushRoleEnds?.(id),
    leadTurnEnded: (spec, turnId) => deps.leadTurnEnded?.(spec, turnId),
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
      // An SSH pane continues only the conversation it saved; this computer's records say nothing of the server's.
      if (!provider) return project.kind === 'ssh' ? { [agent]: null } : deps.folderHistory(deps.folderOf(id));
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
    // Whether the server of an SSH project can run this CLI (its manifest's models.sshCheck): nothing, or its sentence why not.
    remoteCheck: async (id, agent) => {
      const project = deps.findProject(id), { nativePolicy, manifest } = deps.adapterOf(agent) || {};
      if (project?.kind !== 'ssh' || !manifest?.models.sshCheck || !nativePolicy?.remoteCheck) throw new Error('此 CLI 不检查远端安装。');
      const launched = await launchRemote(deps, { agent, kind: 'ssh', terminalId: id, cwd: project.path, sessionKey: deps.randomUUID() },
        { readOnly: true, spawner: true });
      try { await nativePolicy.remoteCheck(launched.connection); }
      catch (error) { throw new Error(deps.t(error.message)); }
      finally { launched.connection.close(); }
    },
    readCommands: spec => {
      // The command files of an SSH project are on the server: its session lists the commands its CLI reports there, with only the
      // CLI's built-in table from here (no folder is read: listAgentCommands reads files only for a project path).
      const env = spec.env || (deps.process ?? process).env;
      const value = name => Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
      return deps.listAgentCommands({ agent: spec.agent, projectPath: spec.kind === 'ssh' ? null : spec.cwd,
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
      // A live session there answers from its own CLI process (planUsage), without a turn.
      const result = await read(remote, { live: live ? () => deps.nativeSessions?.planUsage?.(live.terminalId) ?? null : null,
        loadSdk: deps.createSdkLoader && (sdkLoader ||= deps.createSdkLoader({ packaged: deps.app?.isPackaged === true })) });
      return channel() === remote && !remote.closed ? result : null;
    },
    validateProject: projectId => {
      const project = projectId && deps.store.projects.find(project => project.id === projectId);
      if (projectId && !project) throw new Error('项目已关闭。');
      return project || null;
    },
    activateNative: deps.activateNative,
    settleStart: (spec, reason) => settleNativeStart(deps, spec, reason),
    emit: event => deps.send('native:event', event), changed: (id, event) => {
      if (!event) { (id ? deps.broadcast || deps.scheduleState : deps.scheduleState)?.(); return; }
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
          const session = deps.sessions.get(id);
          decisions.observe(project, id, {
            key: `native:${event.runtimeSessionId}:${event.itemId}`, at: event.occurredAtMs ?? event.receivedAtMs,
            text: event.payload.content.text,
            speaker: { kind: 'agent', role: 'lead', agent: event.provider, model: session?.nativeObservedModel ?? session?.agentSettings?.model ?? null },
          });
        }
      };
      deps.structuredEvent(id, event);
      const current = deps.sessions.get(id);
      if (current?.nativeStructured && current.nativeRuntimeSessionId === event.runtimeSessionId && event.providerSessionId) {
        deps.bindRoleDelivery?.(current, deps.store.findTerminal(id)?.project, event.providerSessionId);
      }
      observeDecision();
      // The renderer needs the replacement binding now. Ordinary workspace updates are batched.
      if (event.type === 'switch.updated' && event.payload.fromAgent && ['switched', 'restored'].includes(event.payload.outcome)) deps.broadcast();
      if (event.type === 'session.state' && event.payload.state === 'disconnected') (deps.broadcast || deps.scheduleState)?.();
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
    saveInterrupted: (id, interrupted) => { if (!deps.quitting) deps.store.setRestore(id, { interrupted }); } };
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
    nativeSubagent: nativeSubagent.bind(null, deps),
  };
}

// A start that failed leaves the pane with no session and with its reason, so the pane is the conversation and its message box again;
// a start that worked clears an earlier reason. A host that belongs to another session is left alone.
function settleNativeStart(deps, spec, reason) {
  const id = spec.terminalId, s = deps.sessions.get(id);
  if (reason === null) { deps.startupErrors?.delete(id); return; }
  if (!s || s.nativeStructured && s.nativeRuntimeSessionId === spec.runtimeSessionId) deps.disposeTerminal(id, { preserveNative: true, preserveCalls: true });
  if (deps.store.findTerminal(id)) deps.startupErrors?.set(id, reason);
  deps.broadcast();
}

module.exports = { createNativeHost, settleNativeStart, launchRemote, sendSwitchHandoff };
