const { adapterOf } = require('../cli-adapters/registry.cjs');
const { agentOfModel, baseSeatId, EFFORT, effortRuledOut, validModel } = require('../routing/seat-rules.mjs');
const { nameOf } = require('../claude-runtime/decide.cjs');

const isPlainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const usesClaudeApi = (resolveAdapter, agent) => resolveAdapter(agent)?.nativePolicy?.usesClaudeAvailability === true;
const reasonName = value => typeof value === 'string' ? value.replace(/^claude\./, '') : nameOf(value);
const ACCOUNT_FALLBACKS = Object.freeze({
  'claude-sdk': deps => deps.getClaudeAccounts?.()?.account ?? null,
  'codex-app-server': deps => [...(deps.getCodexAccounts?.()?.entries?.values?.() || [])][0]?.value ?? null,
});

function readClaudeApiFacts(claudeRuntime, projectId) {
  try {
    const facts = claudeRuntime?.facts?.(projectId || '', null, { billingPath: 'api' }) || [];
    const refusal = claudeRuntime?.route?.()?.refusal || null;
    const all = refusal ? [...facts, refusal] : facts;
    return {
      keyFact: all.find(item => item?.name === 'key') || null,
      limitFact: all.find(item => item?.name === 'limit') || null,
    };
  } catch {
    return { keyFact: null, limitFact: null };
  }
}

function readAccountFromSnapshot(account) {
  if (!isPlainObject(account)) return null;
  const conn = account.connection;
  if (conn?.kind === 'none' && Number.isFinite(conn.observedAt)) return { loggedIn: false, connectionKind: 'none' };
  if (account.reason === 'auth_required') return { loggedIn: false, connectionKind: 'none' };
  if (conn?.kind === 'subscription' || conn?.kind === 'api') {
    return { loggedIn: true, billingPath: conn.kind, connectionKind: conn.kind };
  }
  if (Array.isArray(account.limits) && account.limits.length > 0) {
    return { loggedIn: true, billingPath: 'subscription', connectionKind: 'subscription' };
  }
  return null;
}

function createStateReaders(deps) {
  const resolveAdapter = deps.adapterOf || adapterOf;
  const getInstallState = agent => {
    try {
      const state = deps.getAgents?.()?.cliStates?.()?.[agent];
      return isPlainObject(state) ? state : null;
    } catch { return null; }
  };

  const getModelCatalog = agent => {
    try {
      const catalog = deps.getRouting?.()?.modelCatalog;
      const refreshedAt = catalog?.timestamps?.()?.[agent] ?? null;
      if (!Number.isFinite(refreshedAt) || refreshedAt <= 0) return null;
      const models = (catalog.rows?.() || []).filter(row => row?.family === agent);
      return models.length ? { refreshedAt, models } : null;
    } catch { return null; }
  };

  const getAccountState = (agent, { projectId, billingPath } = {}) => {
    try {
      if (usesClaudeApi(resolveAdapter, agent) && billingPath === 'api') {
        const runtime = deps.getClaudeRuntime?.();
        const status = runtime?.credentials?.status?.();
        if (!status && !runtime) return null;
        const { keyFact } = readClaudeApiFacts(runtime, projectId);
        const invalid = ['invalid_key', 'key_forbidden'].includes(reasonName(keyFact?.reason));
        return {
          ...(typeof status?.saved === 'boolean' ? { hasApiKey: status.saved } : {}),
          ...(invalid ? { apiKeyValid: false } : {}),
          billingPath: 'api',
        };
      }
      const snapshot = deps.getProjectAccounts?.()?.snapshot?.(projectId);
      const transport = resolveAdapter(agent)?.nativePolicy?.transport;
      const account = snapshot?.[agent] || ACCOUNT_FALLBACKS[transport]?.(deps) || null;
      return readAccountFromSnapshot(account);
    } catch { return null; }
  };

  const getQuotaState = (agent, { projectId, billingPath } = {}) => {
    try {
      if (usesClaudeApi(resolveAdapter, agent) && billingPath === 'api') {
        const { limitFact } = readClaudeApiFacts(deps.getClaudeRuntime?.(), projectId);
        const reason = reasonName(limitFact?.reason);
        if (['credits_exhausted', 'account_limit'].includes(reason)) {
          return { exhausted: true, reason, resetsAtMs: null };
        }
        return null;
      }
      const limits = deps.readSubscriptionLimits?.(projectId)?.[agent];
      return isPlainObject(limits) ? limits : null;
    } catch { return null; }
  };

  return { getInstallState, getModelCatalog, getAccountState, getQuotaState };
}

// Tells the caller when a member's availability may have changed: the Claude API key was saved, its key or spending
// limit changed state, or the window was told of an install or usage change.
function watchClaudeApiRuntime(claudeRuntime, changed) {
  if (typeof claudeRuntime.credentials?.save === 'function' && !claudeRuntime.credentials._availabilityWatched) {
    const originalSave = claudeRuntime.credentials.save.bind(claudeRuntime.credentials);
    claudeRuntime.credentials.save = key => {
      const result = originalSave(key);
      changed();
      return result;
    };
    claudeRuntime.credentials._availabilityWatched = true;
  }
  let keyOkPrev = null, limitedPrev = false;
  const check = () => {
    const saved = claudeRuntime.credentials?.status?.()?.saved === true;
    const { keyFact, limitFact } = readClaudeApiFacts(claudeRuntime, '');
    const keyOk = saved && !['invalid_key', 'key_forbidden', 'no_key'].includes(reasonName(keyFact?.reason));
    const limited = ['credits_exhausted', 'account_limit'].includes(reasonName(limitFact?.reason));
    if (keyOk !== keyOkPrev || limited !== limitedPrev) changed();
    keyOkPrev = keyOk;
    limitedPrev = limited;
  };
  check();
  return claudeRuntime.onAvailabilityChange?.(check) || null;
}

// What a view shows of the members: the team as it runs, who is in it and whether each can work.
const presenceLine = info => JSON.stringify([info?.conductor, info?.current,
  ...[info?.roles, info?.currentRoles].map(roles => roles?.map(role => [role.id, role.enabled, role.presence]))]);

// The presence the window was told for each project and terminal it asked about since the last routing:changed, after which every view asks again.
function createToldPresence() {
  const told = new Map();
  return {
    tell(info, projectId = null, terminalId = null) {
      const question = JSON.stringify([projectId, terminalId]), line = presenceLine(info);
      // Another view of the same question may still show the earlier answer: null differs from every answer.
      told.set(question, told.has(question) && told.get(question) !== line ? null : line);
      return info;
    },
    // read(projectId, terminalId): the present answer. One that cannot be read counts as different, so the views ask themselves.
    toldDiffers(read) {
      try { return [...told].some(([question, line]) => line === null || presenceLine(read(...JSON.parse(question))) !== line); }
      catch { return true; }
    },
    forget: () => told.clear(),
  };
}

function watchAvailability(changed) {
  let claudeUnsub = null;
  const { tell, toldDiffers, forget } = createToldPresence();
  return {
    observeClaudeRuntime(claudeRuntime) {
      claudeUnsub?.();
      claudeUnsub = claudeRuntime ? watchClaudeApiRuntime(claudeRuntime, changed) : null;
    },
    tell, toldDiffers,
    observeWindowMessage(channel) {
      if (channel === 'routing:changed') forget();
      if (channel === 'agents:changed' || channel === 'agents:usage-changed') changed();
    },
  };
}

// A choice every start refuses: a value that means nothing, or a role's depth its model does not have. The lead opens without its depth.
const refusedSeat = ({ model, effort, fast }, row, lead) => !validModel(model) || effort !== undefined && !EFFORT.test(effort)
  || ![undefined, true, false, 'ultrafast'].includes(fast) || !lead && effort !== undefined && effortRuledOut(effort, row);

// Claude bills the route its runtime takes now (Settings → Claude 计费方式): the saved key through the API, or else the
// plan Claude Code is signed in to.
function withMemberPresence(info, project, terminalId, sessions, presence, takesKey = () => false) {
  if (!info) return info;
  const localHosts = [...sessions.values()]
    .filter(session => session.projectId === project?.id);
  const isLeadOnline = session => session?.status !== 'exited' && session?.cliActive === true;
  const leadHost = terminalId ? localHosts.find(session => session.terminalId === terminalId) : localHosts.find(isLeadOnline);
  const remote = project?.kind === 'ssh';
  const open = session => { const channel = session?.remoteConnection || session?.terminal; return channel?.connected === true && !channel.closed; };
  // A local lead starts roles through its bootstrap file; an SSH one (which has none) needs its pane's open channel.
  const leadConnected = !remote || open(leadHost);
  const leadOnline = isLeadOnline(leadHost) && leadConnected;
  const hasLead = leadOnline && (remote ? true : !!leadHost.bootstrapFile);
  const connected = remote && localHosts.some(open);
  const running = new Set(localHosts.flatMap(session => [...session.calls?.calls?.values() ?? []]
    .filter(call => call.dispatch && !call.done && !call.reviewed && !call.starting && !call.unconfirmed)
    .map(call => call.baseSeat ?? baseSeatId(call.seat ?? call.declaredSpelling))));
  const decorate = (roles, seats) => roles?.map(role => {
    const lead = role.id === info.lead;
    const seat = seats?.[role.id], model = seat?.model, agent = model && agentOfModel(model);
    const active = running.has(role.id) || lead && leadOnline;
    const activity = presence({ projectId: project?.id, model, agent, running: active,
      remote, ssh: remote && (!connected || lead && !leadConnected), noLead: !!project && !lead && !hasLead,
      billingPath: usesClaudeApi(adapterOf, agent) ? (takesKey() ? 'api' : 'subscription') : 'unknown' });
    // Told once the CLI itself could run it, before a lead that is not running: starting the lead does not help here.
    const refused = !active && model && (activity.state === 'online' || activity.reason === 'no_lead')
      && refusedSeat(seat, info.catalog?.find(row => row.model === model), lead);
    return { ...role, presence: refused ? { state: 'offline', reason: 'model_unavailable' } : activity };
  }) ?? null;
  return { ...info, roles: decorate(info.roles, info.effective), currentRoles: decorate(info.currentRoles, info.current) };
}

module.exports = { createStateReaders, watchAvailability, withMemberPresence };
