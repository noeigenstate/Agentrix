const path = require('node:path');
const { createSettings } = require('./settings.cjs');
const { createRouter } = require('./router.cjs');
const { registerIpc } = require('./ipc.cjs');
const { decide } = require('../claude-runtime/decide.cjs');
const { overlay, testFacts } = require('../claude-runtime/resolver.cjs');
const { accountChanged, retainConnection, retainLimits, quotaRead } = require('../agents/agent-usage.cjs');
const { support } = require('../cli-adapters/capabilities.mjs');
const { adapters } = require('../cli-adapters/registry.cjs');
const { expireQuotaWindows, fillUnmeasuredWindows, hasMeasuredWindows, unavailableLimits } = require('./usage.cjs');
const { createUsageCache } = require('./usage-cache.cjs');
// Nothing tells this module that a project was removed, so it holds the last usage of the most recently read ones.
const HELD_PROJECTS = 64;
const measured = limits => !!limits && quotaRead(limits);
const staleAfterMs = adapter => adapter.usage?.focusedInterval ?? 120000;
// Live account observations always outrank a persisted disk cache, regardless of wall-clock skew; an unnamed live
// observation of the same kind still preserves a named cache's identity so a later account switch is detected.
function mergeDiskConnection(disk, live) {
  if (!live) return disk;
  const unnamed = !!disk.scopeId && !live.scopeId && (live.kind === disk.kind || disk.kind === 'unknown' && live.kind === 'subscription');
  const knownLive = ['api', 'subscription', 'none'].includes(live.kind) && (live.kind !== 'none' || Number.isFinite(live.observedAt));
  if (!unnamed && (knownLive || accountChanged(disk, live) || !disk.scopeId && !!live.scopeId && Number.isFinite(live.observedAt))) return live;
  return { ...disk, ...(typeof live.active === 'boolean' ? { active: live.active } : {}) };
}

function createNativeSessions(options) {
  // Per project: its read counter, the last usage sent and, per agent, the time a quota that names no account must be newer than.
  const projects = new Map();
  const usageCache = createUsageCache(options.directory ? path.join(options.directory, 'usage-cache.json') : null);
  // Projects present in the persisted cache at startup; each hydrates at most once on its first usage() call.
  const startupKeys = new Set(usageCache.keys());
  const apiBillingAgent = adapters().find(({ nativePolicy }) => nativePolicy?.usesClaudeAvailability)?.manifest.id ?? null;
  const apiBillingActive = () => options.claude?.route?.()?.billing === 'api';
  const notifyUsage = projectId => { if (projectId && !closed) (options.notifyUsageChanged ?? options.usageInputs?.notify)?.(projectId); };
  let closed = false;
  const storedSettings = createSettings(path.join(options.directory, 'settings.json'));
  // Settings → Claude 计费方式 bills the owner's sessions and the Claude roles alike (claude-sdk/index.cjs).
  options.claude.setBilling?.(storedSettings.get().claudeBilling ?? null);

  function clearApiBilledCache() {
    if (!apiBillingAgent || !apiBillingActive()) return;
    usageCache.clearAgent(apiBillingAgent, 'local:');
    for (const [key, project] of projects) {
      if (!key.startsWith('local:')) continue;
      project.diskCache?.delete(apiBillingAgent);
      project.futureDisk?.delete(apiBillingAgent);
      const state = project.usage?.agents?.[apiBillingAgent];
      if (state && (state.connection?.kind === 'subscription' || state.limits?.billingRoute === 'subscription')) {
        state.connection = { kind: 'api', active: false, source: null, observedAt: null };
        state.limits = null;
      }
    }
  }

  const settings = { ...storedSettings, set(patch) {
    const result = storedSettings.set(patch);
    if (Object.hasOwn(patch, 'claudeBilling')) {
      options.claude.setBilling?.(result.claudeBilling);
      clearApiBilledCache();
      router.policyChanged();
    }
    if (Object.keys(patch).some(key => key !== 'codexAutoReset')) { options.claude.resetAvailability?.(); router.reconcile(true); }
    return result;
  } };
  const router = createRouter({ ...options, settings });
  // A session answers /usage with what the usage view shows. The saved quotas count from the start, before that view first asks.
  const holdLimits = (projectId, agents) => router.holdLimits(projectId,
    Object.fromEntries(Object.entries(agents).map(([agent, { limits }]) => [agent, structuredClone(limits)])));
  for (const key of startupKeys) holdLimits(key.slice(key.indexOf(':') + 1), usageCache.get(key));

  async function testConnection(projectId) {
    if (options.validateProject?.(projectId)?.kind === 'ssh') projectId = undefined;
    const result = await options.claude.testConnection({ projectId });
    // What a new session in this scope is billed to, decided from the held facts with what this test itself saw of the CLI
    // and of the key's billing in place of them. A key the test saw refused stops nothing (the session runs on Claude
    // Code's own sign-in), so it is only the reason told when nothing else is.
    const { billing, refusal } = options.claude.route(), seen = testFacts(result);
    const chosen = decide(overlay(options.claude.facts(projectId), seen.filter(value => value.name === 'cli' || billing === 'api' && value.name === 'billing')));
    const key = seen.find(value => value.name === 'key' && value.reason) || refusal;
    router.reconcile();
    return { ...result, path: chosen.path && billing, reason: chosen.wire ?? (key ? decide([key]).wire : null) };
  }

  function hydrateFromCache(projectId, remote, key) {
    const cached = usageCache.get(key);
    if (!cached) return null;
    const now = Date.now(), apiBilled = !remote && apiBillingActive(), eligible = {};
    for (const adapter of adapters()) {
      const agent = adapter.manifest.id;
      if (!cached[agent]) continue;
      if (remote && !support(adapter.manifest, 'ssh.native').ok) continue;
      if (apiBilled && adapter.nativePolicy?.usesClaudeAvailability) continue;
      eligible[agent] = cached[agent];
    }
    if (apiBilled && apiBillingAgent && cached[apiBillingAgent]) usageCache.update(key, { [apiBillingAgent]: null });
    if (!Object.keys(eligible).length) return null;
    const usage = router.usage({}, projectId), diskCache = new Map();
    for (const adapter of adapters()) {
      const { manifest, nativePolicy } = adapter, agent = manifest.id, state = usage.agents[agent];
      if (remote) {
        const next = support(manifest, 'ssh.native').ok ? { path: 'native', reason: null } : { path: null, reason: null };
        if (!next.path) {
          usage.agents[agent] = { path: null, reason: null, next, limits: null, connection: { kind: 'none', active: false, source: null, observedAt: null } };
          continue;
        }
        state.next = next;
      }
      if (apiBilled && nativePolicy?.usesClaudeAvailability) {
        state.connection = { kind: 'api', active: false, source: null, observedAt: null };
        if (state.limits?.billingRoute !== 'api') state.limits = null;
        continue;
      }
      if (!eligible[agent]) { state.connection = { kind: 'unknown', active: false, source: null, observedAt: null }; continue; }
      const hydrated = usageCache.hydrate(eligible[agent], { staleAfterMs: staleAfterMs(adapter), now });
      const sameLiveAccount = !!(state.limits?.accountScopeId && hydrated.limits.accountScopeId
        && state.limits.accountScopeId === hydrated.limits.accountScopeId);
      if (state.limits && !sameLiveAccount) {
        // Keep unconfirmed startup cache aside until the live account matches, never merging it into an unnamed session reading.
        state.connection = { kind: 'unknown', active: false, source: null, observedAt: null };
        diskCache.set(agent, eligible[agent]);
      } else if (state.limits) {
        state.connection = hydrated.connection;
        const merged = hydrated.limits.observedAtMs > now && measured(state.limits)
          ? state.limits : retainLimits(hydrated.limits, state.limits);
        state.limits = fillUnmeasuredWindows(merged, [hydrated.limits], {
          now, grouped: !!manifest.usage?.quotaGroup, staleAfterMs: staleAfterMs(adapter), accountScopeId: state.limits.accountScopeId,
        });
      } else {
        state.connection = hydrated.connection;
        state.limits = hydrated.limits;
        diskCache.set(agent, eligible[agent]);
      }
    }
    if (remote) usage.switches = { waiting: 0 };
    const project = { revision: 1, floor: {}, usage: structuredClone(usage), diskCache, futureDisk: new Set() };
    projects.delete(key); projects.set(key, project);
    if (projects.size > HELD_PROJECTS) projects.delete(projects.keys().next().value);
    holdLimits(projectId, usage.agents);
    for (const state of Object.values(usage.agents)) state.limits = expireQuotaWindows(state.limits, now);
    return { project, wire: usage };
  }

  function mergeRemoteAgentUsage({ manifest, nativePolicy, agent, project, usage, connections, remoteResults, cachePatch }) {
    const next = support(manifest, 'ssh.native').ok ? { path: 'native', reason: null } : { path: null, reason: null };
    if (!next.path) {
      usage.agents[agent] = { path: null, reason: null, next, limits: null, connection: { kind: 'none', active: false, source: null, observedAt: null } };
      project.diskCache?.delete(agent); project.futureDisk?.delete(agent); cachePatch[agent] = null; return { done: true, unreadReason: null };
    }
    usage.agents[agent].next = next;
    // The account signed in on the server is read over the project's channel (nativePolicy.remoteLimits). A server without
    // the CLI, or not signed in, says so in its sentence. When the read gives nothing, what the CLI's own sessions observed
    // there stands, as below; with nothing observed either, the panel says the quota could not be read.
    if (!nativePolicy?.remoteLimits) return { done: false, unreadReason: null };
    const state = usage.agents[agent], session = connections?.[agent], remoteLimits = remoteResults[agent];
    const read = measured(remoteLimits) ? remoteLimits : null;
    if (read || remoteLimits?.reason) {
      state.limits = read ?? remoteLimits;
      state.connection = { kind: read ? 'subscription' : 'unknown', active: !!session?.active, source: read?.source ?? null, observedAt: read?.observedAtMs ?? null };
      project.diskCache?.delete(agent);
      project.futureDisk?.delete(agent);
      cachePatch[agent] = read && hasMeasuredWindows(read) ? { connection: state.connection, limits: state.limits } : null;
      return { done: true, unreadReason: null };
    }
    return { done: false, unreadReason: remoteLimits !== undefined || session?.active ? nativePolicy.remoteQuotaUnavailable : null };
  }

  function mergeAgentUsage({ adapter, remote, project, previous, usage, inputs, connections, remoteResults, apiBilled, now, cachePatch }) {
    const { manifest, nativePolicy } = adapter, agent = manifest.id, grouped = !!manifest.usage?.quotaGroup;
    let unreadReason = null;
    if (remote) {
      const remoteState = mergeRemoteAgentUsage({ manifest, nativePolicy, agent, project, usage, connections, remoteResults, cachePatch });
      if (remoteState.done) return;
      unreadReason = remoteState.unreadReason;
    }
    const state = usage.agents[agent], held = previous?.agents[agent];
    const cachedRaw = project.diskCache?.get(agent) || null;
    const cached = cachedRaw ? usageCache.hydrate(cachedRaw, { staleAfterMs: staleAfterMs(adapter), now }) : null;
    const cachedScope = cached?.connection?.scopeId || cached?.limits?.accountScopeId || null;
    const session = connections?.[agent], account = inputs?.limits?.[agent]?.accountConnection;
    if (apiBilled && nativePolicy?.usesClaudeAvailability) {
      state.connection = session?.kind === 'api' ? session : { kind: 'api', active: !!session?.active, source: null, observedAt: null };
      state.limits = state.limits?.billingRoute === 'api' ? state.limits : null;
      project.diskCache?.delete(agent); project.futureDisk?.delete(agent); cachePatch[agent] = null; return;
    }
    if (inputs?.focused && manifest.usage?.hideWithoutUsage && !inputs.limits?.[agent] && !session?.active) { state.limits = null; return; }
    // What the account reader named and what main read from the session, oldest first: each is an observation of its
    // own, so the session's (which may name no account) does not hide the reader's by being the later of the two.
    const observed = (session?.kind === 'api' && session.active) || !Number.isFinite(account?.observedAt) ? [session]
      : [{ ...account, active: session?.active ?? false }, session].sort((a, b) => (a?.observedAt ?? -Infinity) - (b?.observedAt ?? -Infinity));
    const liveConnection = observed.reduce((connection, next) => retainConnection(connection, next), null);
    const baselineConnection = cached ? cached.connection : held?.connection;
    const mergedConnection = (cached ? mergeDiskConnection(cached.connection, liveConnection)
      : observed.reduce((connection, next) => retainConnection(connection, next), baselineConnection))
      || { kind: 'unknown', active: false, source: null, observedAt: null };
    const liveScope = liveConnection?.scopeId || inputs?.limits?.[agent]?.accountScopeId || state.limits?.accountScopeId || null;
    const changed = accountChanged(baselineConnection, mergedConnection)
      || !!cachedScope && !!mergedConnection.scopeId && mergedConnection.scopeId !== cachedScope;
    const dropUnnamedCache = !!cached && !cachedScope && !!liveScope;
    const confirmedCache = !!cached && !changed && !!cachedScope && !['none', 'api'].includes(mergedConnection.kind)
      && (liveConnection?.scopeId === cachedScope && Number.isFinite(liveConnection.observedAt)
        || inputs?.limits?.[agent]?.accountScopeId === cachedScope);
    if (confirmedCache) project.diskCache.delete(agent);
    const unconfirmedCache = !!cached && !confirmedCache && !changed && !dropUnnamedCache;
    const futureDisk = cached ? cached.limits.observedAtMs > now : !!project.futureDisk?.has(agent);
    // Quota is shown only for the account now observed. A reading that names its account must name this one. One
    // that names none (a session's, which the router may hold from before the change) must be newer than the change
    // and than what the earlier account showed; the account's own read then stands in for it.
    if (changed) {
      const priorAt = futureDisk || cached && held?.limits?.observedAtMs === cached.limits.observedAtMs ? -Infinity : (held?.limits ?? cached?.limits)?.observedAtMs ?? -Infinity;
      project.floor[agent] = Math.max(mergedConnection.observedAt ?? -Infinity, priorAt);
    }
    const floor = project.floor[agent], scopeForOwn = unconfirmedCache ? liveConnection?.scopeId : mergedConnection.scopeId;
    const own = limits => limits && (limits.accountScopeId && scopeForOwn ? limits.accountScopeId === scopeForOwn
      : floor == null || limits.observedAtMs > floor) ? limits : null;
    const routed = own(state.limits), read = own(inputs?.limits?.[agent]);
    const confirmedScope = confirmedCache ? cachedScope : unconfirmedCache ? (liveConnection?.scopeId || null) : (mergedConnection.scopeId || null);
    state.connection = unconfirmedCache && (routed || hasMeasuredWindows(read))
      ? liveConnection || { kind: 'unknown', active: false, source: null, observedAt: null } : mergedConnection;
    // The session's reading leads. Only an empty one that names no billing route (Codex said the account changed)
    // gives way, and only to the reader's newer reading of this subscription account's quota: an API connection
    // keeps its own payload.
    const standIn = routed?.billingRoute === 'unknown' && !quotaRead(routed) && state.connection.kind === 'subscription'
      && !!read?.accountScopeId && read.accountScopeId === state.connection.scopeId && quotaRead(read)
      && read.observedAtMs > (routed.observedAtMs ?? -Infinity);
    const liveLimits = standIn ? read : routed || read;
    // On SSH, an unconfirmed disk-cached entry must not hide the reason why the remote quota could not be read.
    const dropDisk = remote && unreadReason && unconfirmedCache && !routed;
    const signedOut = state.connection.kind === 'none' && Number.isFinite(state.connection.observedAt);
    const baseHeld = changed || dropDisk || dropUnnamedCache || state.connection.kind === 'api'
      || futureDisk && measured(liveLimits) || unconfirmedCache && (routed || hasMeasuredWindows(read))
      ? null : cached ? cached.limits : held?.limits;
    const merged = retainLimits(baseHeld, liveLimits) || null;
    const donors = unconfirmedCache || dropUnnamedCache ? [read] : [read, baseHeld ? own(baseHeld) : null];
    state.limits = fillUnmeasuredWindows(merged, donors, { now, grouped, staleAfterMs: staleAfterMs(adapter), accountScopeId: confirmedScope });
    if (signedOut) state.limits = null;
    if (unreadReason && !measured(state.limits)) state.limits = unavailableLimits(`${agent}-ssh-account`, unreadReason);
    if (changed || dropDisk || dropUnnamedCache || state.connection.kind === 'api' || signedOut
      || hasMeasuredWindows(read) && (!cachedScope || !!read?.accountScopeId)) project.diskCache?.delete(agent);
    if (futureDisk && (baseHeld === null || signedOut)) project.futureDisk?.delete(agent);
    else if (confirmedCache && cached.limits.observedAtMs > now && baseHeld === cached.limits) project.futureDisk?.add(agent);
    const cleared = state.connection.kind === 'api' || signedOut || (changed || dropUnnamedCache) && !hasMeasuredWindows(state.limits);
    if (cleared) cachePatch[agent] = null;
    else if (hasMeasuredWindows(state.limits) && state.limits.billingRoute !== 'api' && state.limits.state !== 'unavailable'
      && !project.diskCache?.has(agent) && (!confirmedCache || routed || hasMeasuredWindows(read))) cachePatch[agent] = { connection: state.connection, limits: state.limits };
  }

  async function computeUsage(projectId, remote, key) {
    const project = projects.get(key) || { revision: 0, floor: {}, diskCache: new Map(), futureDisk: new Set() };
    projects.delete(key); projects.set(key, project);
    if (projects.size > HELD_PROJECTS) projects.delete(projects.keys().next().value);
    const revision = ++project.revision;
    const inputs = remote ? {} : await Promise.resolve().then(() => options.usageInputs?.(projectId)).catch(() => undefined);
    const usage = router.usage(inputs, projectId);
    const [connections, remoteResults] = await Promise.all([
      Promise.resolve().then(() => options.connections?.(projectId)).catch(() => null),
      remote ? Promise.all(adapters().map(async ({ manifest, nativePolicy }) => {
        const agent = manifest.id;
        if (!support(manifest, 'ssh.native').ok || !nativePolicy?.remoteLimits) return [agent, undefined];
        const value = await Promise.resolve().then(() => options.remoteLimits?.(projectId, agent, nativePolicy.remoteLimits)).catch(() => null);
        return [agent, value];
      })).then(Object.fromEntries) : null,
    ]);
    const previous = project.usage;
    if (project.revision !== revision && previous) for (const { manifest: { id: agent } } of adapters()) {
      usage.agents[agent] = { ...previous.agents[agent], limits: usage.agents[agent].limits };
    }
    const now = Date.now(), cachePatch = {}, apiBilled = !remote && apiBillingActive();
    for (const adapter of adapters()) {
      mergeAgentUsage({ adapter, remote, project, previous, usage, inputs, connections, remoteResults, apiBilled, now, cachePatch });
    }
    if (remote) usage.switches = { waiting: 0 };
    if (!closed && projects.get(key) === project) {
      project.usage = structuredClone(usage);
      holdLimits(projectId, usage.agents);
      if (projectId && Object.keys(cachePatch).length) usageCache.update(key, cachePatch);
    }
    for (const state of Object.values(usage.agents)) state.limits = expireQuotaWindows(state.limits, now);
    return usage;
  }

  const facade = { ...router, testConnection,
    keySave(key) {
      const result = router.keySave(key);
      clearApiBilledCache();
      return result;
    },
    forgetProject(projectId) {
      for (const key of [`local:${projectId}`, `ssh:${projectId}`]) {
        projects.delete(key);
        startupKeys.delete(key);
        usageCache.forget(key);
      }
      router.forgetProject?.(projectId);
    },
    async close() { closed = true; projects.clear(); startupKeys.clear(); await router.close(); },
    async usage(projectId) {
      const remote = options.validateProject?.(projectId)?.kind === 'ssh';
      const key = `${remote ? 'ssh' : 'local'}:${projectId || ''}`;
      if (projectId && startupKeys.delete(key)) {
        const hydrated = hydrateFromCache(projectId, remote, key);
        if (hydrated) {
          const before = JSON.stringify(hydrated.wire.agents);
          void computeUsage(projectId, remote, key).then(fresh => {
            if (!fresh || closed || projects.get(key) !== hydrated.project) return;
            if (JSON.stringify(fresh.agents) !== before) notifyUsage(projectId);
          }).catch(() => {});
          return hydrated.wire;
        }
      }
      return computeUsage(projectId, remote, key);
    },
  };
  // The window speaks to this very object, so that whoever wraps its ways (schedules, carry-on.cjs) hears the window too.
  const sessions = { ...facade, remoteModels: options.remoteModels, remoteCheck: options.remoteCheck, getSettings: settings.get,
    register: (handle, listen) => registerIpc({ handle, listen, router: sessions, settings, claude: options.claude, remoteModels: options.remoteModels }) };
  return sessions;
}
module.exports = { createNativeSessions, createNativeUsage: require('./agent-usage.cjs').createNativeUsage };
