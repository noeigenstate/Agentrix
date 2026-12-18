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
const remoteScope = s => s?.nativeSpec?.leadScope ?? s?.sessionId ?? s?.sessionKey;

// Codex takes one input of up to 1 MiB. A notice stays under this: past it each handback is cut to its share, and the cut one says
// to read the rest with role_result.
const NOTICE_BYTES = 960 * 1024;
function endsText(ends, notes) {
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
  function hold(id, notice) {
    if (notice.system) return holdSystem(id, notice);
    if (!ends.has(id)) ends.set(id, new Map());
    const pending = ends.get(id), key = notice.members ? `batch:${notice.batch}` : notice.event.id, prior = pending.get(key);
    pending.delete(key);
    pending.set(key, prior && prior !== notice ? joinHeld(prior, notice) : notice);
    // Local ends have a durable outbox to replay them. On SSH this is their only copy.
    if (pending.size > 128 && notice.project.kind !== 'ssh') {
      const oldest = pending.keys().next().value;
      pending.get(oldest).release?.(true);
      pending.delete(oldest);
    }
  }
  function discardPrevious(notice) {
    for (const end of notice.members ?? [notice]) {
      if (end.event) deps.dispatchRefused?.({ id: end.event.id, code: 'dispatch.conversation_changed' });
    }
    notice.release?.(false);
  }
  // `notice`: a system notice, one role end, or a turn's batch of ends (`members`, role-batches.cjs), told in one input.
  async function deliver(s, notice, inherited = false) {
    const { project, event, release, system, members } = notice;
    if (!s || system?.expired?.()) return release?.();
    const id = s.terminalId;
    const remote = project.kind === 'ssh';
    // The signed end belongs to the conversation that launched it, even after its mode changes. /new changes leadScope.
    if (remote && notice.scope !== undefined && notice.scope !== remoteScope(s)) return discardPrevious(notice);
    if (!members && deps.hasRoleNotice?.(id, noticeKeyOf(notice))) return release?.(true);
    if (remote && s.status === 'exited' || switching(id) || deps.nativeSessions?.awaitingLeadInput?.(id, s.nativeRuntimeSessionId)) return hold(id, notice);
    if ((!remote || system) && !(s.remoteConnection?.appliedRouting ?? deps.routing?.seatsInfo(project.id))?.conductor) return release?.();
    if (!s.nativeStructured || !s.nativeRuntimeSessionId) {
      release?.(true);
      if (s.bootstrapFile || remote) hold(id, notice);
      return;
    }
    // A held risk reminder can change or expire before delivery.
    const systemText = system?.text;
    if (system && (typeof systemText !== 'string' || !systemText)) return;
    const conversation = s.roleDeliveryId;
    // A handback read can span a complete switch or reconnect. Only the same bound conversation may inherit it.
    const forward = () => {
      const current = deps.sessions.get(id);
      const same = remote ? notice.scope && remoteScope(current) === notice.scope
        : conversation && current?.roleDeliveryId === conversation && current.sessionKey === s.sessionKey;
      return same ? send(current, notice, true) : discardPrevious(notice);
    };
    // The role ends this lead has still to hear, each with its handback. One the lead already read is recorded as told, so no
    // other lead gets it either; one of another conversation is let go. A single end awaits only what it reads.
    const told = system ? [notice] : [];
    let read = false;
    for (const end of system ? [] : members ?? [notice]) {
      const key = noticeKeyOf(end), runId = end.event.id;
      if (members && deps.hasRoleNotice?.(id, key)) { end.release?.(true); continue; }
      const result = end.result ?? (!remote && deps.readLeadHandback ? await deps.readLeadHandback(s, project, runId) : null);
      // While the pane has no session, its batch can still hold the end until the lead returns.
      const current = deps.sessions.get(id);
      if (current && current !== s) return forward();
      if (!remote && !result && (inherited || s.nativeSpec?.leadScope) && !await isLeadRun(s.bootstrapFile, runId)) { discardPrevious(end); continue; }
      let risky;
      try { risky = risks.observe(s, project, end.event, result); } catch (error) { deps.report(error); }
      if (!remote && s.bootstrapFile && (await isLeadRunRead(s.bootstrapFile, runId) || await supersededLeadFailure(s, project, end.event, result, deps).catch(() => false))) {
        if (deps.sessions.get(id) !== s) return forward();
        if (conversation !== s.roleDeliveryId) return discardPrevious(notice);
        try { deps.markRoleNotice?.(id, key); } catch (error) { deps.report(error); }
        end.release?.(true);
        read = true;
        continue;
      }
      told.push({ ...end, result, risky });
    }
    // A read result needs a separate wake only when no handback in the batch will start a turn.
    if (!told.length) return read ? risks.resume(s, project) : undefined;
    if (!system && !members && !notice.alone && !remote && s.bootstrapFile && await batches.hold(s, told[0])) return;
    if (conversation !== s.roleDeliveryId) return discardPrevious(notice);
    if (deps.sessions.get(id) !== s) return forward();
    if (switching(id)) return hold(id, notice);
    // A notice the lead still holds queued is not sent again: it is recorded once the lead takes it.
    if (!sending.has(s)) sending.set(s, new Set());
    const inFlight = sending.get(s), fresh = told.filter(end => !inFlight.has(noticeName(noticeKeyOf(end))) && !deps.hasRoleNotice?.(id, noticeKeyOf(end)));
    if (!fresh.length) return release?.(true);
    const text = systemText ?? endsText(fresh, [...risks.lines(s, project, fresh), notice.note].filter(Boolean));
    const names = fresh.map(end => noticeName(noticeKeyOf(end)));
    for (const name of names) inFlight.add(name);
    const clientMessageId = system || members ? deps.randomUUID() : event.id;
    const settle = rememberRoleInput(inputs, s, clientMessageId, replay => {
      for (const name of names) inFlight.delete(name);
      try {
        if (!replay) for (const end of fresh) deps.markRoleNotice?.(id, noticeKeyOf(end));
        else if ((system || remote) && deps.sessions.has(id)) hold(id, notice);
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
    if (!deps.sessions.has(id)) return;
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
    deliverSystemNotice(s, project, system = {}) {
      if (typeof system.key !== 'string' || !system.key) return;
      return send(s, { project, system });
    },
    roleEnded(s, project, event, release) {
      const scope = project.kind === 'ssh' ? remoteScope(s) : undefined;
      return send(s, { project, event, release, scope });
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
      // A session carried over from an older version can still have the retired completion hold.
      s?.completionWork?.notifications?.delete('agentrix-risk-check');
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
function tellMode(deps, trackInput, s, project, leaving = false, remote) {
  if (s.nativeStructured) return switchMode(deps, trackInput, s, project, leaving, remote).catch(deps.report);
}

async function switchMode(deps, trackInput, s, project, leaving, remote) {
  // The note describes the live mode. Overlapping changes finish in order and only the last one has a note to send.
  const history = s.routingHistory;
  const pending = s.routingMode ??= { revision: 0, stopped: false };
  if (remote !== undefined && !pending.applying && remote === history?.expected?.conductor) return;
  const revision = ++pending.revision;
  pending.applying = true;
  const stopped = s.nativeRuntimeSessionId
    ? await Promise.resolve(deps.nativeSessions?.applyMode(s.terminalId, leaving)).catch(error => { deps.report(error); return false; }) : false;
  pending.stopped ||= stopped === true;
  if (pending.revision !== revision) return;
  pending.applying = false;
  const change = deps.nativeSessions?.switchState?.(s.terminalId);
  if (leaving || stopped === null || deps.sessions && deps.sessions.get(s.terminalId) !== s || change?.fromAgent && change.phase !== 'stable') return;
  const info = remote === undefined ? deps.routing.seatsInfo?.(project.id) : s.remoteConnection?.appliedRouting;
  if (remote !== undefined && (remote === history?.expected?.conductor || remote !== info?.conductor)) return;
  const state = deps.routing.noticeState?.(project.id, s.nativeSpec, info);
  const text = deps.routing.modeNote(project, s.skillSessionId || s.nativeSpec?.skillSessionId || s.sessionId, s.agent, pending.stopped, s.nativeSpec, info);
  const delivery = deps.adapterOf(s.agent)?.notes.message(text);
  if (!delivery || !s.nativeRuntimeSessionId) return;
  const clientMessageId = deps.randomUUID();
  trackInput(s, clientMessageId);
  const settle = state && s.trackModeNotice?.(clientMessageId, history.submit(state));
  pending.stopped = false;
  const receipt = await deps.nativeSessions?.send(s.terminalId, s.nativeRuntimeSessionId, { clientMessageId, text: delivery.send }, 'system')
    .catch(error => { deps.report(error); return { status: 'rejected' }; });
  settle?.(receipt?.status);
}

function tellRemoteRouting(deps, trackInput, s, project, modeChanged, conductor) {
  if (s.cliActive && s.nativeStructured && modeChanged) return tellMode(deps, trackInput, s, project, false, conductor);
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
  // Keep the conversation's original seats, but render each channel's guide and startup note from the current team.
  const sessionId = spec.skillSessionId || spec.sessionId;
  const frozen = readOnly ? null : deps.routing.sessionSnapshot?.(project.id, sessionId);
  const launch = readOnly ? null : deps.routing.launch(project, true, frozen ? null : sessionId, { agent, started: !frozen, spec });
  const routing = readOnly ? null : deps.routing.seatsInfo(project.id);
  const seatsMap = readOnly ? null : deps.routing.dispatchSeats?.(project.id) ?? {};
  const guide = remoteGuide(launch?.guide);
  const remote = new deps.RemoteConnection({ ...project, id: spec.terminalId }, { integrationDir: deps.integrationDir, auth: deps.sshAuth,
    claudeLead: readOnly ? null : { conductor: routing?.conductor === true, seatsMap, launchSeatsMap: (frozen ?? launch)?.agentSeats ?? {} },
    sessionKey: spec.sessionKey, onEvent: deps.onEvent, onControl: (message, connection) => deps.controlTunnels?.receive(message, connection), codingPath: spec.cwd, askpassPath: deps.prepareAskpass(), native: true,
    ...(named && { nativeAgent: agent }),
    guide, readingNote: readOnly ? '' : deps.startupNote(deps.READING_NOTE, '{AGENTRIX_HANDOFF}',
      deps.path.posix.join(project.path, 'skills'), launch, '{AGENTRIX_DISPATCH}', spec.takeover) });
  // A lead taking over from another CLI reads the switch handoff at its note's path on the server, sent there at the commit.
  if (!readOnly && spec.takeover && spec.runtimeSessionId) {
    pruneTakeovers();
    takeovers.set(spec.runtimeSessionId, remote);
  }
  const cancel = () => remote.close();
  if (routing) {
    remote.openedSeats = seatsMap;
    remote.openedGuideKey = guide?.key;
    remote.appliedRouting = { effective: routing.effective, roles: routing.roles, conductor: routing.conductor === true };
  }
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

// Keep handoff order even when receipts arrive out of order. Only a delivery changes what the lead
// knows, but the next input also takes account of notes already on their way.
const MAX_ROUTING_NOTES = 256;
function noticeHistory() {
  const notes = [];
  return {
    get last() { return notes.findLast(note => note.delivered)?.state ?? this.baseline; },
    get expected() { return notes.at(-1)?.state ?? this.baseline; },
    submit(state) {
      if (notes.length === MAX_ROUTING_NOTES) {
        const oldest = notes.shift();
        if (oldest.delivered) this.baseline = oldest.state;
      }
      const note = { state, delivered: false };
      notes.push(note);
      return status => {
        if (status === 'delivered' || status === 'consumed') note.delivered = true;
        else if (status === 'rejected' || !note.delivered) {
          const index = notes.indexOf(note);
          if (index >= 0) notes.splice(index, 1);
        }
      };
    },
  };
}

// The provider's conversation outlives the pane binding, the channel and the frozen launch files.
// Some providers first name a new conversation in a later event, after its first input.
function createRoutingHistory(deps) {
  const conversations = new Map();
  function identify(s, providerId) {
    if (!providerId || !s.routingHistory || s.routingHistory.providerId) return;
    const key = JSON.stringify([s.projectId, s.agent, providerId]);
    s.routingHistory.providerId = providerId;
    if (conversations.has(key)) s.routingHistory = conversations.get(key);
    else conversations.set(key, s.routingHistory);
  }
  function bindRouting(spec, providerId, fresh, trackModeNotice) {
    const s = deps.sessions.get(spec.terminalId);
    if (!s || s.nativeRuntimeSessionId !== spec.runtimeSessionId || !deps.routing?.noticeState) return;
    s.trackModeNotice = trackModeNotice;
    s.routingHistory = noticeHistory();
    identify(s, providerId);
    if (!fresh) return;
    const launch = deps.routing.sessionSnapshot?.(spec.projectId, spec.skillSessionId || spec.sessionId);
    const info = spec.kind === 'ssh' && s.remoteConnection?.appliedRouting?.roles ? s.remoteConnection.appliedRouting : launch;
    if (info) s.routingHistory.baseline = deps.routing.noticeState(spec.projectId, spec, info);
  }
  function claimRoomNote(projectId, terminalId, spec) {
    const s = deps.sessions.get(terminalId);
    if (!s?.routingHistory) return deps.roomHost?.claimNote(projectId, terminalId);
    // The room combines several notices into one text and one restore function. Collect the routing
    // receipt during that synchronous claim so a later save cannot change what this input confirms.
    const input = s.routingInput = { spec };
    try {
      const note = deps.roomHost?.claimNote(projectId, terminalId);
      return input.state && note ? { ...note, receipt: s.routingHistory.submit(input.state), delivered: input.delivered } : note;
    } finally { delete s.routingInput; }
  }
  return { identify, bindRouting, claimRoomNote };
}

function nativeRouterOptions(deps, directory, codex, codexFactory, providers = {}) {
  const { identify, bindRouting, claimRoomNote } = createRoutingHistory(deps);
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
    rooms: deps.rooms, roomError: deps.report, claimRoomNote, bindRouting,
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
      const runOptions = { model: (transition.crossProvider ? spec.model : null) ?? lead?.model ?? null,
        effort: lead?.effort ?? null, fast: lead ? lead.fast ?? false : null, ultracode: lead?.ultracode === true };
      const launch = deps.routing.launch(project, project.kind === 'ssh', skillSessionId, { agent: spec.agent, started: true, spec: runOptions });
      const cleanBootstrap = transition.newConversation ? deps.prepareConversationBootstrap?.(spec, launch, lead || null) : null;
      if (transition.crossProvider) deps.prepareSwitchEnvironment(spec);
      Object.assign(spec, { skillSessionId, ...runOptions,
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
    // A local start keeps the original launch object in the pane. Only mirror options the bound runtime has taken.
    routingApplied({ terminalId, runtimeSessionId, model, effort, fast }) {
      const s = deps.sessions.get(terminalId);
      if (s?.nativeSpec && s.nativeRuntimeSessionId === runtimeSessionId) Object.assign(s.nativeSpec, { model, effort, fast });
    },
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
      const previous = deps.sessions.get(id);
      deps.structuredEvent(id, event);
      const current = deps.sessions.get(id);
      // Reconnect reuses the same launch and outbox, so bindRoleDelivery sees no change to bind again.
      if (current !== previous && current?.nativeSpec && current.nativeSpec === previous?.nativeSpec) current.roleDeliveryId ??= previous.roleDeliveryId;
      // A /new saves the thread while the old host is still present. Only its own runtime's events bind delivery.
      if (current?.nativeStructured && current.nativeRuntimeSessionId === event.runtimeSessionId && event.providerSessionId) {
        identify(current, event.providerSessionId);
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
      if (saved.keepOnStop && s?.nativeStructured) s.keepRestoreOnStop = true;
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
