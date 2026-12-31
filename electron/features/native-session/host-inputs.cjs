const { subscriptionLimits } = require('./usage.cjs');
const { claudeBackgroundEnvironment } = require('../../shared/claude-background.cjs');
const { adapters, adapterOf, defaultNativeAgent, legacyRestoreAgent, support, supportsNative } = require('../cli-adapters/registry.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readJson, writeJson } = require('./storage.cjs');
const { SEAT_OF, positionOf } = require('../../shared/positions.mjs');

function roleInputDirectory(deps, id) {
  const root = deps.directory ?? deps.app?.getPath?.('userData');
  return root && path.join(root, 'native-session', 'role-inputs', createHash('sha256').update(String(id)).digest('hex'));
}

// The position of a pane in its project's split lead (shared/positions.mjs), null for one lead, and the seats its conversation runs on: the
// Researcher's are its own, everyone else's the project's. `spec`: what its runtime is told; the Researcher's only reads.
function positionSeat({ store, routing }, id, project = store?.findTerminal?.(id)?.project) {
  const position = positionOf(project, id);
  return { position, seats: () => position === 'researcher' ? routing?.seatsInfo?.(project.id, id) : routing?.seatsInfo?.(project.id),
    option: position && { position }, spec: position && { position, readOnly: position === 'researcher' } };
}

// A lead switch carries the scope into its new thread. Only a separate launch uses the
// recorded provider and thread to distinguish a resume from opening different history.
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const scopeBinding = (spec, thread) => thread && digest([spec.projectId, spec.terminalId, spec.agent, thread]);
const scopeId = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const bindingId = value => typeof value === 'string' && /^[a-f\d]{64}$/.test(value);
const recorded = new WeakMap(), launches = new WeakMap();
function remoteScopeProof(deps, spec) {
  const proof = launches.get(deps)?.get(spec?.terminalId);
  if (proof && proof.projectId === spec.projectId && proof.sessionId === spec.sessionId && proof.scope === spec.leadScope) return proof;
}

function restoreRemoteScope(deps, spec) {
  const { projectId, terminalId, sessionId, providerSessionId: thread } = spec;
  const directory = roleInputDirectory(deps, terminalId), binding = scopeBinding(spec, thread);
  if (!launches.has(deps)) launches.set(deps, new Map());
  const proof = { projectId, sessionId, binding };
  launches.get(deps).set(terminalId, proof);
  try {
    // A pending copy and the evidence linking its original thread to the successor survive the same restart.
    const pending = directory && readJson(path.join(directory, 'pending-scope'), null);
    if (scopeId(pending?.scope) && bindingId(pending.binding)
      && (binding && [pending.binding, pending.successor].includes(binding) || spec.leadScopePending && spec.leadScope === pending.scope)) {
      proof.binding = pending.binding;
      proof.pending = pending.scope;
    }
    const row = directory && readJson(path.join(directory, 'lead-scope'), null);
    if (scopeId(row)) {
      spec.leadScope = row;
      if (thread) proof.legacy = digest([projectId, terminalId, spec.agent, thread, null, row]);
    } else if (scopeId(row?.leadScope) && bindingId(row.binding)) {
      const same = row.binding === proof.binding || row.binding === binding;
      spec.leadScope = same ? row.leadScope : sessionId;
      if (same && bindingId(row.legacy)) proof.legacy = row.legacy;
      if (same && scopeId(row.pending)) proof.pending ??= row.pending;
    } else if (spec.leadScopePending || directory && fs.existsSync(directory) && fs.readdirSync(directory).some(name => name.endsWith('.json'))) {
      spec.leadScopePending = true;
      return;
    } else spec.leadScope = sessionId;
    if (proof.pending) spec.verifiedPendingScope = proof.pending;
    delete spec.leadScopePending;
  } catch (error) {
    spec.leadScopePending = true;
    deps.report?.(error);
  } finally {
    proof.scope = spec.leadScope;
    if (spec.leadScopePending) {
      proof.scope = spec.leadScope = proof.pending ?? sessionId;
      try { saveRemoteScope(deps, spec); } catch (error) { deps.report?.(error); }
    }
  }
}

function saveRemoteScope(deps, spec, thread = spec?.providerSessionId) {
  if (spec?.kind !== 'ssh' || !spec.leadScope || !thread) return;
  const prior = recorded.get(spec);
  if (prior?.thread === thread && prior.scope === spec.leadScope && prior.pending === spec.leadScopePending) return;
  const directory = roleInputDirectory(deps, spec.terminalId);
  if (!directory) return;
  const proof = remoteScopeProof(deps, spec), binding = scopeBinding(spec, thread);
  const file = path.join(directory, 'pending-scope');
  if (spec.leadScopePending) {
    writeJson(file, { binding: proof?.binding ?? binding, scope: spec.leadScope, successor: binding });
  } else {
    writeJson(path.join(directory, 'lead-scope'), { leadScope: spec.leadScope, binding, legacy: proof?.legacy, pending: proof?.pending });
    fs.rmSync(file, { force: true });
  }
  recorded.set(spec, { thread, scope: spec.leadScope, pending: spec.leadScopePending });
}

// The team's one row of kind lead is the manager's: the Researcher's seat goes by the position.
const leadMemorySeat = launch => !launch?.conductor ? null
  : launch.position === 'researcher' ? SEAT_OF.researcher : launch.roles?.find(role => role.kind === 'lead')?.id ?? null;

// What the native sessions read from the app shell: each agent's connection and subscription limits as the running
// sessions and the account reads give them, the CLI checks, the spec a connection test runs with, and a native
// session's environment and spec. `deps` is the app shell (main.cjs), read on every call so its late values are current; these
// functions are among its members and reach each other through it too.
function createHostInputs(deps) {
  let pendingUsage;
  async function readNativeConnections(projectId) {
    const { sessions, projectAccounts, claudeRuntime, liveHost } = deps;
    const result = {}, observed = new Map();
    for (const { manifest: { id: agent }, nativePolicy } of adapters()) {
      const host = liveHost(projectId, agent);
      if (!host) { result[agent] = projectAccounts.snapshot(projectId)?.[agent]?.connection || { kind: 'none', source: null, observedAt: null };
        result[agent] = { ...result[agent], active: false }; continue; }
      observed.set(agent, host);
      const unknown = { kind: 'unknown', source: null, observedAt: null };
      if (!host.nativeStructured) result[agent] = unknown;
      else if (nativePolicy.readNativeConnection) result[agent] = await nativePolicy.readNativeConnection(host);
      else result[agent] = nativePolicy.nativeConnection?.(host, claudeRuntime) ?? unknown;
    }
    for (const agent of observed.keys()) result[agent] = { ...result[agent], active: true };
    for (const [agent, host] of observed) if (sessions.get(host.terminalId) !== host || !host.cliActive || host.status === 'exited') result[agent] = { kind: 'none', active: false, source: null, observedAt: null };
    return result;
  }

  // The agent's running session in a project (any project without one), the latest started.
  function liveHost(projectId, agent) {
    const { sessions } = deps;
    return [...sessions.values()].reverse().find(s => (!projectId || s.projectId === projectId) && s.agent === agent && s.cliActive === true && s.status !== 'exited');
  }

  function readNativeSubscriptionLimits(projectId) {
    const { projectAccounts, claudeAccounts, codexAccounts, dispatchReading } = deps;
    const latest = candidates => candidates.filter(Boolean).sort((a, b) => (b.observedAtMs ?? -Infinity) - (a.observedAtMs ?? -Infinity))[0] || null;
    const account = projectAccounts.snapshot(projectId);
    const claude = [subscriptionLimits(account?.claude || (!projectId ? claudeAccounts.account : null), 'claude-account', 120000)];
    const codex = projectId ? [subscriptionLimits(account?.codex, 'codex-account', 2 * codexAccounts.interval), dispatchReading(projectId, account?.codex, 2 * codexAccounts.interval)]
      : [...codexAccounts.entries].map(([key, entry]) => subscriptionLimits(entry.value, key, 2 * codexAccounts.interval));
    const fallback = { claude: latest(claude), codex: latest(codex) };
    const focused = projectAccounts.focusedLimits?.(projectId);
    return Object.fromEntries(adapters().map(({ manifest: { id } }) => [id, focused?.[id] ?? fallback[id] ?? null]));
  }

  async function readNativeUsageInputs(projectId) {
    const { shellPathReady, checkClaude, codexExecutable, projectAccounts, nativeEnvironment, readNativeSubscriptionLimits } = deps;
    const early = projectId && !deps.quitting && deps.store?.projects?.find(project => project.id === projectId);
    if (early && early.kind !== 'ssh' && pendingUsage?.project === early) {
      return { cli: pendingUsage.cli, ...await (pendingUsage.latest || pendingUsage.first) };
    }
    if (projectId) await shellPathReady;
    const [claudeCli, codexFile] = await Promise.all([checkClaude(), codexExecutable()]);
    const cli = { claude: claudeCli, codex: { status: codexFile ? 'ok' : 'missing' } };
    // Read after the checks: the app can start quitting, or the project close, while they run.
    const { store } = deps, project = store.projects.find(project => project.id === projectId);
    const snapshot = () => readNativeSubscriptionLimits(projectId);
    if (!project || project.kind === 'ssh' || deps.quitting) return { cli, limits: snapshot() };
    // A notification can trigger another read while a slower provider is still working.
    if (pendingUsage?.project === project) {
      return { cli, ...await (pendingUsage.latest || pendingUsage.first) };
    }
    const env = nativeEnvironment('');
    const first = Promise.withResolvers(), reading = pendingUsage = { project, cli, first: first.promise };
    const current = () => pendingUsage === reading && !deps.quitting && deps.store.projects.includes(project);
    const publish = (limits, focused) => {
      const previous = reading.latest;
      reading.latest = { limits, focused };
      first.resolve(reading.latest);
      if (previous && JSON.stringify(limits) !== JSON.stringify(previous.limits)) deps.send?.('agents:usage-changed', { projectId });
    };
    void Promise.resolve().then(() => projectAccounts.read(project, { cli, env, onCached: () => {
      if (!current()) return;
      const limits = snapshot();
      if (reading.latest || Object.values(limits).some(value => Object.keys(value?.limitsById || {}).length)) publish(limits, true);
    } })).then(accounts => {
      if (!accounts || !current()) return;
      publish(snapshot(), true);
      for (const { manifest: { id }, usage } of adapters()) {
        const limits = accounts[id]?.limits;
        if (usage?.focusedLimits && limits?.length) deps.dashboard.quota(id, limits, deps.quotaScope(id, project, { usageEnv: env }));
      }
    }).then(() => {
      if (!reading.latest) first.resolve({ limits: snapshot(), focused: false });
    }).catch(error => first.reject(error)).finally(() => {
      if (pendingUsage === reading) pendingUsage = null;
    });
    return { cli, ...await first.promise };
  }
  readNativeUsageInputs.notify = projectId => deps.send?.('agents:usage-changed', { projectId });

  function connectionSpec(projectId) {
    const { store } = deps;
    const project = projectId && store.projects.find(project => project.id === projectId);
    if (projectId && (!project || project.kind === 'ssh')) throw new Error('原生会话仅支持本地项目。');
    return { agent: defaultNativeAgent, owner: 'gui', projectId, cwd: project?.path || process.cwd(), effort: 'high', fast: false };
  }

  // The environment a native session's CLI runs with, and an account read: a pane shell's, pointed at the session's
  // bootstrap file, with the Codex home its launch names. A planner's env has the shims; the owner's own commands
  // (`planner: false`) run without them. On Windows (`deps.platform`) an agent whose manifest declares
  // `shell.windowsBashEnv: false` gets no BASH_ENV hook of Agentrix's (withShims bashEnv).
  function nativeEnvironment(bootstrapFile, codexHome, { planner = true, agent = null } = {}) {
    const { createTerminalEnvironment, withoutAppImage } = deps;
    // Settings decide whether a Claude Code process Agentrix starts may run background tasks (shared/claude-background.cjs).
    let env = claudeBackgroundEnvironment(createTerminalEnvironment(withoutAppImage(process.env), bootstrapFile), deps.store?.settings?.claudeBackgroundTasks);
    if (planner && bootstrapFile && fs.existsSync(bootstrapFile)) {
      const { shims } = JSON.parse(fs.readFileSync(bootstrapFile, 'utf8'));
      const bashEnv = deps.platform !== 'win32' || adapterOf(agent)?.manifest.shell?.windowsBashEnv !== false;
      if (shims) env = require(path.join(shims, 'intercept.cjs')).withShims(env, { depth: 0, bashEnv });
    }
    if (codexHome) {
      for (const key of Object.keys(env)) if (key.toUpperCase() === 'CODEX_HOME') delete env[key];
      env.CODEX_HOME = codexHome;
    }
    return env;
  }

  // The permissions Settings give a session of this CLI and, where the owner can choose others for one conversation, the choices kept by thread.
  // The router decides between the two once it knows the thread (openingPermissions).
  function sessionPermissions(agent) {
    const { manifest, nativePolicy } = adapterOf(agent), { store } = deps;
    return { ...nativePolicy.permissions?.(store.settings), ...(support(manifest, 'permissionChoice').ok && { permissionChoices: {
      get: thread => store.threadPermissions?.get(thread), keep: (thread, value) => store.keepThreadPermissions(thread, value) } }) };
  }

  // The spec a native session starts with, the router's resolveSpec: it clears the terminal's ended host, asks the
  // routing store for the launch note, writes the bootstrap file and keeps the spec in nativeSpecs.
  function nativeSpec(id, agent, resume, validateOnly = false, launch = null) {
    const { findProject, sessions, nativeSpecs, store, randomUUID, routing } = deps;
    const project = findProject(id), old = sessions.get(id);
    if (project.kind === 'ssh' && !supportsNative(agent, project.kind)) throw new Error('此 CLI 在 Kapelo 中不提供 SSH 原生会话。');
    if (validateOnly) return;
    if (old?.nativeStructured && old.status !== 'exited') return old.nativeSpec;
    if (old?.cliActive && old.status !== 'exited') throw new Error('请先停止当前会话。');
    const stale = nativeSpecs.get(id);
    if (old) deps.disposeTerminal(id, { preserveNative: !!old.nativeStructured, preserveCalls: true });
    // A spec whose start failed before the pane took it up froze a launch that no pane ends.
    if (stale?.sessionId && stale.sessionId !== old?.sessionId) routing?.endSession?.(stale.projectId, stale.sessionId);
    const { nativePolicy } = adapterOf(agent);
    const saved = store.findTerminal(id).record.restore;
    const cwd = launch?.cwd || (resume ? saved?.cwd || project.path : project.path);
    const savedThread = resume && (saved?.agent || legacyRestoreAgent) === agent ? saved?.threadId || null : null;
    const providerSessionId = launch?.latest ? null : launch?.providerSessionId || savedThread;
    const modelOptions = nativePolicy.rememberModelOptions;
    const pane = positionSeat(deps, id, project), seats = pane.seats();
    const lead = routing?.leadOptions?.(project.id, agent, { remote: project.kind === 'ssh' && !!modelOptions, ...pane.option });
    const runOptions = { model: lead?.model ?? null, effort: lead?.effort ?? null, fast: lead ? lead.fast ?? false : null, ultracode: lead?.ultracode === true,
      ...sessionPermissions(agent) };
    // The owner's seat decides. What the conversation last ran with counts only where no seat names this CLI.
    if (modelOptions && !lead && savedThread && providerSessionId === savedThread && saved.nativeModelOptions) {
      const { model, effort } = saved.nativeModelOptions;
      Object.assign(runOptions, { model, effort });
    }
    const launchModelOptions = modelOptions ? { model: runOptions.model, effort: runOptions.effort } : null;
    const sessionId = randomUUID(), sessionKey = randomUUID(), controlCapability = randomUUID();
    // A launch is frozen for the session as the spec is made: a spec that fails to be made ends it again.
    try {
      const launchInfo = routing?.launch?.(project, project.kind === 'ssh', sessionId, { agent, started: true, spec: runOptions, ...pane.option });
      if (project.kind === 'ssh') {
        const spec = { agent, owner: 'gui', kind: 'ssh', projectId: project.id, terminalId: id,
          sessionId, sessionKey, cwd, env: claudeBackgroundEnvironment({}, store.settings?.claudeBackgroundTasks), ...runOptions, memorySeat: leadMemorySeat(launchInfo),
          providerSessionId, ...(launchModelOptions && { launchModelOptions }) };
        restoreRemoteScope(deps, spec);
        nativePolicy.observeSubagents?.(spec, (session, signal, binding) => deps.nativeSubagent(session, signal, binding));
        nativeSpecs.set(id, spec); return spec;
      }
      // The outbox is beside this file and outlives a host process restart.
      const bootstrapFile = path.join(deps.runtimeDir, `${id}.json`);
      const conductor = seats?.conductor === true;
      const dispatchSnapshot = deps.writeBootstrap({ file: bootstrapFile, eventServer: deps.eventServer, projectId: id, projectPath: project.path,
        ...deps.teamFolders?.open(project), sessionKey, controlAddress: deps.controlAddress, controlCapability, claudeBackgroundTasks: store.settings?.claudeBackgroundTasks,
        lead: nativePolicy.bootstrapLead ? lead : undefined, dispatchSeats: launchInfo?.agentSeats ?? null, conductor });
      // The owner's own ! commands run without the shims: a typed claude or codex is the real CLI.
      const env = deps.nativeEnvironment(bootstrapFile, launch?.codexHome, { agent });
      const shellEnv = deps.nativeEnvironment(bootstrapFile, launch?.codexHome, { planner: false });
      const context = deps.startupNote(deps.READING_NOTE, deps.handoffFile(id), path.join(project.path, 'skills'), launchInfo);
      const spec = { agent, owner: 'gui', projectId: project.id, terminalId: id, cwd, env, shellEnv, context,
        sessionId, sessionKey, bootstrapFile, controlCapability, ...runOptions, memorySeat: leadMemorySeat(launchInfo), seatsMap: launchInfo?.agentSeats, providerSessionId,
        roleServer: roleServer(env, agent), ...(launchModelOptions && { launchModelOptions }), ...pane.spec };
      const encodeSeats = seats => JSON.stringify({ format: 'agentrix.seat-map', version: 1, seats: seats ?? null });
      env.AGENTRIX_SEATS = nativePolicy.envSeats?.(dispatchSnapshot ?? encodeSeats(null)) ?? encodeSeats(spec.seatsMap);
      nativePolicy.observeSubagents?.(spec, (session, signal, binding) => deps.nativeSubagent(session, signal, binding));
      const running = s => s.cliActive && [s.claudeSessionId, s.reportedThreadId].includes(spec.providerSessionId);
      if (spec.providerSessionId && [...sessions.values()].some(running)) throw new Error('该会话正在其他终端运行。');
      nativeSpecs.set(id, spec); return spec;
    } catch (error) {
      routing?.endSession?.(project.id, sessionId);
      throw error;
    }
  }

  // The conductor's role tools, served by the worker engine over MCP stdio. Every lead has them and they refuse in native
  // mode, so a session started in native mode can call roles once the owner switches it.
  function roleServer(env, agent) {
    return { command: process.execPath, args: [path.join(deps.integrationDir, 'dispatch.cjs'), 'mcp', agent], env: { ...env, ELECTRON_RUN_AS_NODE: '1' } };
  }

  function leadSwitchTarget({ spec }, select) {
    const { position, seats: read } = positionSeat(deps, spec.terminalId);
    const seats = position ? read() : deps.routing?.seatsInfo(spec.projectId), agent = seats?.leadAgent;
    const policy = adapterOf(agent)?.nativePolicy;
    if (!policy || agent === spec.agent) return null;
    const seat = seats.leads?.[agent];
    // A staged CLI has already taken its startup note and, on SSH, its own copy of the seats.
    const team = seats.roles && JSON.stringify([seats.conductor, seats.roles, seats.effective]);
    return { agent, path: select(agent).path ?? policy.path, model: seat?.model ?? null, effort: seat?.effort ?? null, fast: seat?.fast ?? false,
      ...(seat?.ultracode === true && { ultracode: true }), ...(team && { team }) };
  }

  // An SSH lead moves to the server's CLI on the server's sign-in: this computer's CLIs and saved key are no fact of it.
  function checkLeadSwitch(session, { agent, path: targetPath }) {
    if (session.spec.kind === 'ssh') return;
    if (deps.agents?.getState?.()?.[agent]?.installed === false) throw new Error('cli_not_installed');
    // A saved key that is refused or cannot pay is found here, before the lead starts: it then starts on Claude Code's own
    // sign-in, as it does with no saved key.
    if (agent === defaultNativeAgent && targetPath === 'api') return deps.claudeRuntime?.checkKey?.();
  }

  function prepareSwitchEnvironment(spec) {
    const permissions = sessionPermissions(spec.agent);
    if (spec.kind === 'ssh') {
      Object.assign(spec, { env: claudeBackgroundEnvironment({}, deps.store.settings?.claudeBackgroundTasks), ...permissions });
      return;
    }
    const env = nativeEnvironment(spec.bootstrapFile || '', null, { agent: spec.agent });
    Object.assign(spec, { env, shellEnv: nativeEnvironment(spec.bootstrapFile || '', null, { planner: false }),
      roleServer: roleServer(env, spec.agent), ...permissions });
  }

  function prepareConversationBootstrap(spec, launch, lead) {
    if (!spec.bootstrapFile || spec.kind === 'ssh') return;
    const bootstrapFile = path.join(path.dirname(spec.bootstrapFile), `${spec.terminalId}-${spec.runtimeSessionId}.json`);
    const { eventServer, controlAddress, store } = deps, project = deps.findProject(spec.terminalId);
    try {
      deps.writeBootstrap({ file: bootstrapFile, eventServer, projectId: spec.terminalId, projectPath: project.path, ...deps.teamFolders?.open(project),
        sessionKey: spec.sessionKey, controlAddress, controlCapability: spec.controlCapability, leadScope: spec.leadScope, paneOutbox: true,
        claudeBackgroundTasks: store.settings?.claudeBackgroundTasks, conductor: launch?.conductor === true,
        dispatchSeats: launch?.agentSeats ?? null, lead: adapterOf(spec.agent).nativePolicy.bootstrapLead ? lead : undefined });
    } catch (error) {
      deps.removeBootstrap?.(bootstrapFile);
      throw error;
    }
    const env = { ...spec.env, AGENTRIX_BOOTSTRAP: bootstrapFile };
    const shellEnv = { ...spec.shellEnv, AGENTRIX_BOOTSTRAP: bootstrapFile };
    Object.assign(spec, { bootstrapFile, env, shellEnv, roleServer: roleServer(env, spec.agent) });
    return () => deps.removeBootstrap(bootstrapFile);
  }

  return { readNativeConnections, liveHost, readNativeSubscriptionLimits, readNativeUsageInputs, connectionSpec, nativeEnvironment, nativeSpec,
    leadSwitchTarget, checkLeadSwitch, prepareSwitchEnvironment, prepareConversationBootstrap };
}

module.exports = { createHostInputs, positionSeat, leadMemorySeat, roleInputDirectory, restoreRemoteScope, saveRemoteScope, remoteScopeProof,
  forgetRemoteScope: (deps, id) => launches.get(deps)?.delete(id) };
