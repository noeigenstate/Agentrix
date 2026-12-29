const path = require('node:path');
const { createCredentials, apiEnvironment } = require('./credentials.cjs');
const { createSdkLoader } = require('./runtime.cjs');
const { resolveClaudeExecutable, inspectClaudeExecutable } = require('./executable.cjs');
const { createConnectionTest, probeBillingIdentity, netRequest, listModels } = require('./connection.cjs');
const { createUsage, batchedWrite } = require('./usage.cjs');
const { CREDITS_LOW } = require('./identity.cjs');
const { createClaudeSession } = require('./session.cjs');
const { listSavedSessions } = require('./history.cjs');
const { remoteSessions } = require('./remote.cjs');
const { readJson, writeJson } = require('../native-session/storage.cjs');
const { rememberClaudeSource } = require('../../prompt-queue.cjs');
const { createResolver } = require('../claude-runtime/resolver.cjs');
const { readClaudeAccountCache } = require('../agents/agent-usage.cjs');
const { decide, nameOf } = require('../claude-runtime/decide.cjs');
const { CLAUDE_BILLING } = require('../../claude-billing.mjs');
function createClaudeRuntime({ directory, safeStorage, loadSdk = createSdkLoader(), resolveExecutable = resolveClaudeExecutable,
  now = Date.now, timers = globalThis, onCost, onSession, audit, request, inspectCli = inspectClaudeExecutable, initializationTimeoutMs, launchRemote, permissions,
  readAccount = readClaudeAccountCache, translate, connectionSpec = () => ({ agent: 'claude', owner: 'gui', cwd: process.cwd(), effort: 'high', fast: true }) } = {}) {
  const sessions = new Set(), leases = new Map(), secretListeners = new Set();
  let credentialVersion = 0;
  // Settings → Claude 计费方式 (native-session/index.cjs sets it): 'subscription' leaves a saved key unused; 'api' or never
  // chosen (null) bills the saved key while it can be used.
  let billing = null;
  const keyInUse = () => billing !== 'subscription' && credentials.status().saved;
  // What the path is decided from: the key, its limits, billing per project, a card's own rate limit and the CLI.
  const resolver = createResolver({ keySaved: keyInUse, keyVersion: () => credentialVersion, inspectCli, now, timers });
  const credentials = createCredentials({ file: path.join(directory, 'credentials.json'), safeStorage, onChange: () => {
    credentialVersion++;
    if (secretListeners.size) {
      let saved = null;
      try { saved = credentials.read(); } catch {}
      if (saved) for (const notify of secretListeners) notify(saved);
    }
    resolver.reset();
  } });
  const usage = createUsage({ file: path.join(directory, 'usage.json'), now, timers });
  const ownerFile = path.join(directory, 'owner-sessions.json');
  const owners = readJson(ownerFile, []);
  const ownerSessions = new Map((Array.isArray(owners) ? owners.slice(-10000) : []).filter(row => row && typeof row.id === 'string' && /^[\w-]{1,100}$/.test(row.id) && typeof row.cwd === 'string').map(row => [row.id, row.cwd]));
  for (const [id, cwd] of ownerSessions) rememberClaudeSource(id, 'gui', cwd);
  // The API route's facts. A session already runs its Claude Code, so the CLI's fact is not one of them.
  const apiFacts = (projectId = '', card = null, options) => resolver.facts(projectId, card, options).filter(value => value.name !== 'cli');
  const auditFile = path.join(directory, 'policy-audit.json');
  const decisions = audit ? [] : readJson(auditFile, [], { validate: value => Array.isArray(value) && value.length <= 1000 });
  // A role decides on every tool call: decisions gather in memory and reach the file at most once a second, and at once on close.
  const auditWriter = batchedWrite(() => writeJson(auditFile, decisions), { timers });
  const recordDecision = audit || (decision => {
    decisions.push({ ...decision, at: now() });
    if (decisions.length > 1000) decisions.splice(0, decisions.length - 1000);
    auditWriter.change();
  });
  const flush = () => { auditWriter.flush(); usage.flush(); };
  const runtimeApi = {
    credentials, usage, facts: resolver.facts, observeCli: resolver.observeCli, trackCli: resolver.trackCli,
    refreshAvailability: resolver.refresh, resetAvailability: resolver.reset, onAvailabilityChange: resolver.subscribe,
    testConnection: createConnectionTest({ credentials, inspectCli: resolver.checkCli, request, now, availabilityGeneration: resolver.generation,
      sessionModel: (config = {}) => connectionSpec(config.projectId).model,
      onKey: (status, observed) => resolver.observe({ kind: 'key', status, observed }),
      onCredits: (config = {}, observed) => resolver.observe({ kind: 'failure', scope: config.projectId || '', code: 'credits_exhausted', message: CREDITS_LOW, observed, via: 'api' }),
      probeBilling: async (key, config = {}, observed) => {
        const scope = config.projectId || '', spec = connectionSpec(config.projectId);
        const result = await probeBillingIdentity({ key, spec, loadSdk, resolveExecutable, timeoutMs: initializationTimeoutMs });
        // A test with no project open has no project to hold its refusal for: the test's own answer tells it.
        if (result.status === 'mismatch' && scope) resolver.observe({ kind: 'failure', scope, code: 'billing_identity_mismatch', message: result.reason, observed, spec });
        // A test with no project open stands for every project: each checks its billing again on its next new session.
        else if (result.status === 'ok') resolver.observe({ kind: 'identity', scope, observed, tested: true, everywhere: !scope, via: 'api' });
        return result;
      } }),
    connection(id) { return [...sessions].find(session => session.snapshot().runtimeSessionId === id)?.connection() || { kind: 'none', source: null, observedAt: null }; },
    claimApiRetry: () => resolver.claimTrial(),
    // What a new session is billed to ('api': the saved key; 'subscription': Claude Code's own sign-in), the fact that
    // keeps a saved key from being it, and the owner's choice (null: never chosen).
    route: () => ({ billing: resolver.route(), refusal: resolver.keyRefusal(), choice: billing }),
    // A changed choice moves sessions as a saved or cleared key does: nothing is asked. Facts held for the old choice are
    // dropped, and the change is told to whoever watches availability (the router reconciles, idle queries end).
    setBilling(choice) {
      if (choice !== null && !CLAUDE_BILLING.includes(choice)) throw new Error('无效的 Claude 计费方式。');
      if (choice === billing) return;
      billing = choice; resolver.reset();
    },
    // The free check of the saved key (its model list), told to the resolver: a key that is refused or whose account cannot
    // pay moves sessions to the sign-in before one starts on it, and one that answers ends a refusal seen earlier. A check
    // that got no answer changes nothing.
    async checkKey() {
      let key;
      try { key = credentials.read(); } catch { return; }
      if (!key) return;
      const observed = resolver.generation(), result = await listModels(key, { request, timeoutMs: 5000 }).catch(() => null);
      if (result?.credits) resolver.observe({ kind: 'failure', code: 'credits_exhausted', message: CREDITS_LOW, observed, via: 'api' });
      else if (['ok', 'invalid'].includes(result?.status)) resolver.observe({ kind: 'key', status: result.status, observed });
    },
    // The API route in the shape the dispatcher's worker reads (worker.cjs), until R4 moves it onto decide().
    apiState(projectId = '', trial = null, owner = 'gui', card = null) {
      const { path: route, reason, message } = decide(apiFacts(projectId, card), { owner, trial });
      return route === 'api' ? { status: 'ready' } : { status: nameOf(reason), ...(message ? { reason: message } : {}) };
    },
    // The folder's saved conversations, whoever began them: { sessions: [{ id, title, at }], nextCursor }, newest first.
    listHistory: async (spec, options) => spec.kind === 'ssh' ? remoteSessions(spec, launchRemote, options)
      : listSavedSessions(await loadSdk(), spec, options),
    create(spec, emit) {
      // An SSH session runs the server's Claude Code on the server's own sign-in: this computer's key, its refusals and its
      // limits neither steer it nor learn from it, and its conversations are no source of this computer's records.
      const remote = spec.kind === 'ssh';
      const remember = id => {
        if (remote) return;
        rememberClaudeSource(id, spec.owner === 'dispatch' ? 'dispatch' : 'gui', spec.cwd);
        if (spec.owner === 'dispatch' || !id || !spec.cwd || ownerSessions.get(id) === spec.cwd) return;
        ownerSessions.set(id, spec.cwd);
        if (ownerSessions.size > 10000) ownerSessions.delete(ownerSessions.keys().next().value);
        writeJson(ownerFile, [...ownerSessions].map(([id, cwd]) => ({ id, cwd })));
      };
      if (spec.providerSessionId) remember(spec.providerSessionId);
      const owner = {}; let leasedId = null;
      const release = () => {
        if (leasedId && leases.get(leasedId) === owner) leases.delete(leasedId);
        leasedId = null;
      };
      function acquire(id) {
        if (!id || id === leasedId) return;
        if (leases.has(id) && leases.get(id) !== owner) throw new Error('该会话正在其他终端运行。');
        release();
        leases.set(id, owner); leasedId = id;
      }
      const scope = spec.projectId || '', card = spec.terminalId || spec.runtimeSessionId;
      const route = remote
        ? { credentialVersion: () => 0, secretVersion: () => credentialVersion, takesKey: () => false, providerReady: () => true, observe: () => {} }
        : { credentialVersion: () => credentialVersion, secretVersion: () => credentialVersion, takesKey: () => resolver.route() === 'api',
          keyRefusal: () => nameOf(resolver.keyRefusal()?.reason),
          providerReady: () => decide(apiFacts(scope, card, { running: true }), { trial: spec.apiTrial }).path === 'api',
          observe: observation => resolver.observe({ ...observation, scope, card, spec }) };
      const onSecret = listener => { secretListeners.add(listener); return () => secretListeners.delete(listener); };
      const session = createClaudeSession(spec, emit, { loadSdk, resolveExecutable, launchRemote, credentials, usage, now, timers, onCost,
        generation: resolver.generation, initializationTimeoutMs, permissions, translate, onSecret, readAccount, ...route,
        canContinue: () => spec.owner === 'dispatch' || spec.mayContinue?.() !== false,
        onSession: id => { acquire(id); remember(id); onSession?.(spec, id); }, audit: decision => recordDecision({ runId: spec.runId || null, ...decision }) });
      // A billing refusal or a provider limit held for this project closes the session before it asks the SDK anything.
      // The rest (no key, a key a session saw refused, its card's rate limit) is for its own start and first message to find.
      const refuseHeld = async () => {
        await resolver.refresh();
        const held = apiFacts(scope).filter(value => ['billing', 'limit'].includes(value.name));
        const blocked = decide(held, { owner: spec.owner, trial: spec.apiTrial });
        if (blocked.path === 'api') return;
        const failure = Object.assign(new Error(blocked.message || ''), { code: nameOf(blocked.reason), beforeInput: true });
        await session.close(); throw failure;
      };
      let closing, opening = false, opened = false;
      const open = async () => {
        if (closing || opening || opened) throw new Error('会话已停止。');
        acquire(spec.providerSessionId);
        opening = true;
        try {
          if (!remote) await refuseHeld();
          if (closing) throw new Error('会话已停止。');
          const result = await session.start();
          opened = true;
          return result;
        } catch (error) { release(); throw error; }
        finally { opening = false; }
      };
      const runtime = { ...session, start: open, resume: open,
        get parked() { return session.parked; },
        close() {
          return closing ||= (async () => {
            try { await session.close(); } finally { release(); sessions.delete(runtime); flush(); }
          })();
        },
      };
      sessions.add(runtime); return runtime;
    },
    async close() {
      resolver.close(); flush();
      await Promise.allSettled([...sessions].map(session => session.close()));
      flush();
    },
  };
  return runtimeApi;
}
module.exports = { createClaudeRuntime, netRequest, apiEnvironment, listModels };
