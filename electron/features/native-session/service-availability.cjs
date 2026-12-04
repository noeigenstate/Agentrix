const { adapters, adapterOf, defaultNativeAgent } = require('../cli-adapters/registry.cjs');
const { agentOfModel } = require('../routing/seat-rules.mjs');
const { workerOf } = require('../cli-adapters/workers.cjs');

const isPlainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const hasDualBilling = (resolveAdapter, agent) => resolveAdapter(agent)?.manifest?.usage?.apiSpend === true;
const usesClaudeApi = (resolveAdapter, agent) => resolveAdapter(agent)?.nativePolicy?.usesClaudeAvailability === true;
const ACCOUNT_FALLBACKS = Object.freeze({
  'claude-sdk': deps => deps.getClaudeAccounts?.()?.account ?? null,
  'codex-app-server': deps => [...(deps.getCodexAccounts?.()?.entries?.values?.() || [])][0]?.value ?? null,
});

function readClaudeApiFacts(claudeRuntime, projectId) {
  try {
    const facts = claudeRuntime?.facts?.(projectId || '') || [];
    return {
      keyFact: facts.find(item => item?.name === 'key') || null,
      limitFact: facts.find(item => item?.name === 'limit') || null,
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
      const state = deps.getAgents?.()?.getState?.()?.[agent];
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
        const invalid = keyFact && ['invalid_key', 'key_forbidden'].includes(keyFact.reason);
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
        if (limitFact && ['credits_exhausted', 'account_limit'].includes(limitFact.reason)) {
          return { exhausted: true, reason: limitFact.reason, resetsAtMs: null };
        }
        return null;
      }
      const limits = deps.readSubscriptionLimits?.(projectId)?.[agent];
      return isPlainObject(limits) ? limits : null;
    } catch { return null; }
  };

  return { getInstallState, getModelCatalog, getAccountState, getQuotaState };
}

function observeAgentsInstall(seen, onCliInstalled, state, listAdapters) {
  if (!isPlainObject(state)) return;
  for (const { manifest: { id: agent } } of listAdapters()) {
    const info = state[agent];
    if (!isPlainObject(info)) continue;
    const ready = info.installed === true && info.reason !== 'too_old' && info.status !== 'too_old';
    const sig = ready ? `ok:${info.version || ''}:${info.fileShown || info.file || ''}` : `bad:${info.reason || info.status || 'missing'}`;
    const prev = seen.get(agent);
    seen.set(agent, sig);
    if (ready && prev !== sig) onCliInstalled(agent);
  }
}

function observeCatalogTimestamps(seen, onCatalogRefreshed, timestamps) {
  if (!isPlainObject(timestamps)) return;
  for (const [agent, at] of Object.entries(timestamps)) {
    if (!Number.isFinite(at) || at <= 0) continue;
    const prev = seen.get(agent);
    seen.set(agent, at);
    if (prev === undefined || at > prev) onCatalogRefreshed(agent);
  }
}

function observeConnectionState(seen, onAuthRecovered, resolveAdapter, agent, connection, billingPath) {
  if (!agent || !isPlainObject(connection)) return;
  const key = `${agent}:${billingPath || 'default'}`;
  const loggedIn = connection.kind === 'subscription' || connection.kind === 'api';
  const prev = seen.get(key);
  seen.set(key, loggedIn ? connection.kind : 'none');
  if (loggedIn && prev !== connection.kind) {
    onAuthRecovered(agent, hasDualBilling(resolveAdapter, agent) ? (billingPath || connection.kind) : undefined);
  }
}

function observeQuotaState(seen, onQuotaRecovered, resolveAdapter, now, isQuotaExhausted, agent, limits, billingPath) {
  if (!agent || !isPlainObject(limits)) return;
  const key = `${agent}:${billingPath || 'default'}`;
  const exhausted = !!isQuotaExhausted(limits, { agent, now: now() });
  const at = Number.isFinite(limits.observedAtMs) ? limits.observedAtMs : now();
  const prev = seen.get(key);
  seen.set(key, { at, exhausted });
  const hasReading = limits.state === 'ready' || limits.ordinaryUsageAllowed === true || Object.keys(limits.limitsById || {}).length > 0;
  if (!exhausted && hasReading && (!prev || prev.exhausted || at > prev.at)) {
    onQuotaRecovered(agent, hasDualBilling(resolveAdapter, agent) ? billingPath : undefined);
  }
}

function watchClaudeApiRuntime(claudeRuntime, apiAgent, onAuthRecovered, onQuotaRecovered, changed) {
  if (typeof claudeRuntime.credentials?.save === 'function' && !claudeRuntime.credentials._memorySeatWrapped) {
    const originalSave = claudeRuntime.credentials.save.bind(claudeRuntime.credentials);
    claudeRuntime.credentials.save = key => {
      const result = originalSave(key);
      onAuthRecovered(apiAgent, 'api');
      onQuotaRecovered(apiAgent, 'api');
      changed();
      return result;
    };
    claudeRuntime.credentials._memorySeatWrapped = true;
  }
  let keyOkPrev = null, limitedPrev = false;
  const check = () => {
    const saved = claudeRuntime.credentials?.status?.()?.saved === true;
    const { keyFact, limitFact } = readClaudeApiFacts(claudeRuntime, '');
    const keyOk = saved && !(keyFact && ['invalid_key', 'key_forbidden', 'no_key'].includes(keyFact.reason));
    const limited = !!(limitFact && ['credits_exhausted', 'account_limit'].includes(limitFact.reason));
    if (keyOk && keyOkPrev !== true) onAuthRecovered(apiAgent, 'api');
    if (saved && !limited && limitedPrev) onQuotaRecovered(apiAgent, 'api');
    if (keyOk !== keyOkPrev || limited !== limitedPrev) changed();
    keyOkPrev = keyOk;
    limitedPrev = limited;
  };
  check();
  return claudeRuntime.onAvailabilityChange?.(check) || null;
}

function createCooldownObserver({
  clearCooldown, now, isQuotaExhausted, readSubscriptionLimits, getProjectAccounts,
  resolveAdapter = adapterOf, listAdapters = adapters, changed = () => {},
}) {
  const seen = { install: new Map(), catalog: new Map(), auth: new Map(), quota: new Map() };
  let claudeUnsub = null;

  const onCliInstalled = agent => { if (agent) clearCooldown({ agent, reason: 'not_installed' }); };
  const onAuthRecovered = (agent, billingPath) => {
    if (agent) clearCooldown({ agent, ...(billingPath ? { billingPath } : {}), reason: 'not_logged_in' });
  };
  const onCatalogRefreshed = agent => { if (agent) clearCooldown({ agent, reason: 'model_unavailable' }); };
  const onQuotaRecovered = (agent, billingPath) => {
    if (agent) clearCooldown({ agent, ...(billingPath ? { billingPath } : {}), reason: 'quota_exhausted' });
  };

  const observeAgentsState = state => observeAgentsInstall(seen.install, onCliInstalled, state, listAdapters);
  const observeCatalog = timestamps => observeCatalogTimestamps(seen.catalog, onCatalogRefreshed, timestamps);
  const observeConnection = (agent, conn, bp) => observeConnectionState(seen.auth, onAuthRecovered, resolveAdapter, agent, conn, bp);
  const observeQuota = (agent, limits, bp) => observeQuotaState(seen.quota, onQuotaRecovered, resolveAdapter, now, isQuotaExhausted, agent, limits, bp);

  const observeClaudeRuntime = claudeRuntime => {
    claudeUnsub?.();
    claudeUnsub = null;
    if (!claudeRuntime) return;
    const apiAgent = listAdapters().find(item => item.nativePolicy?.usesClaudeAvailability)?.manifest?.id || defaultNativeAgent;
    claudeUnsub = watchClaudeApiRuntime(claudeRuntime, apiAgent, onAuthRecovered, onQuotaRecovered, changed);
  };

  const observeNativeEvent = event => {
    if (!event || event.replay || !event.provider) return;
    const agent = event.provider;
    if (event.type === 'limits.updated') {
      const bp = ['api', 'subscription'].includes(event.payload?.billingRoute) ? event.payload.billingRoute : undefined;
      observeQuota(agent, event.payload, bp);
      if (event.payload?.state === 'ready') observeConnection(agent, { kind: bp || 'subscription', observedAt: event.payload.observedAtMs ?? now() }, bp);
    } else if (event.type === 'turn.completed' && event.payload?.status === 'completed') {
      const apiNative = resolveAdapter(agent)?.nativePolicy?.path === 'api';
      onAuthRecovered(agent, apiNative ? 'api' : undefined);
      if (apiNative) onQuotaRecovered(agent, 'api');
    }
  };

  const observeUsageSnapshot = projectId => {
    const accounts = getProjectAccounts?.()?.snapshot?.(projectId) || {};
    const limits = readSubscriptionLimits?.(projectId) || {};
    for (const { manifest: { id: agent } } of listAdapters()) {
      const bp = hasDualBilling(resolveAdapter, agent) ? 'subscription' : undefined;
      if (accounts[agent]?.connection) observeConnection(agent, accounts[agent].connection, bp);
      if (limits[agent]) observeQuota(agent, limits[agent], bp);
    }
  };
  // The app shell hands every message it sends the window here; the seat alone knows which one reports a usage
  // change (sent by the dispatch intake and the native usage reader), so the shell stays unaware of that message.
  const observeWindowMessage = (channel, payload) => {
    if (channel === 'agents:usage-changed') observeUsageSnapshot(payload?.projectId);
    if (channel === 'agents:changed' || channel === 'agents:usage-changed') changed();
  };

  return {
    onCliInstalled, onAuthRecovered, onCatalogRefreshed, onQuotaRecovered,
    observeAgentsState, observeCatalog, observeConnection, observeQuota,
    observeClaudeRuntime, observeNativeEvent, observeUsageSnapshot, observeWindowMessage,
    dispose() { claudeUnsub?.(); claudeUnsub = null; },
  };
}

function withMemberPresence(info, project, terminalId, sessions, presence) {
  if (!info) return info;
  const localHosts = [...sessions.values()].map(session => session.switchPreviousHost || session)
    .filter(session => session.projectId === project?.id);
  const isLeadOnline = session => session?.status !== 'exited' && session?.cliActive === true;
  const leadHost = terminalId ? localHosts.find(session => session.terminalId === terminalId) : localHosts.find(isLeadOnline);
  const leadOnline = isLeadOnline(leadHost), hasLead = leadOnline && !!leadHost.bootstrapFile;
  const remote = project?.kind === 'ssh';
  const connected = remote && localHosts.some(session => {
    const channel = session.remoteConnection || session.terminal;
    return channel?.connected === true && !channel.closed;
  });
  const running = new Set(localHosts.flatMap(session => [...session.calls?.calls?.values() ?? []]
    .filter(call => call.dispatch && !call.done && !call.reviewed && !call.starting && !call.unconfirmed)
    .map(call => call.seat ?? call.declaredSpelling)));
  const decorate = (roles, seats) => roles?.map(role => {
    const lead = role.id === info.lead;
    const model = seats?.[role.id]?.model, agent = model && agentOfModel(model);
    const mode = workerOf(leadHost?.agent)?.leadMode?.(leadHost?.nativeStructured);
    const activity = presence({ projectId: project?.id, model, agent, running: running.has(role.id) || lead && leadOnline,
      remote, ssh: remote && !connected, noLead: !!project && !lead && !hasLead,
      billingPath: usesClaudeApi(adapterOf, agent) ? (mode === 'terminal' ? 'subscription' : 'api') : 'unknown' });
    return { ...role, presence: activity };
  }) ?? null;
  return { ...info, roles: decorate(info.roles, info.effective), currentRoles: decorate(info.currentRoles, info.current) };
}

module.exports = { createStateReaders, createCooldownObserver, withMemberPresence };
