const { createHmac, randomBytes } = require('node:crypto');
const { agentOfModel } = require('../cli-adapters/registry.mjs');
const FOCUS_ENV_KEY = randomBytes(32);

function createCodexServices(host) {
  const { createCodexLocator, scanDrives, fixedDrives, os, path, app, readNativeJson, writeNativeJson,
    CodexAccountUsage, adapterOf, createResetRpc, createProjectAccounts, readClaudeAccountCache, configureAccountKey, env = process.env } = host;
  configureAccountKey?.(app.getPath('userData'));
  // One Codex locator for native mode, the account reads and the settings (codex-runtime/BOUNDARY.md). They
  // all run the file it found in main's environment. When its fast search
  // finds nothing it scans the local drives in the background (never the temporary folder), keeps a hit, or when it
  // found none, the time, for the next start, and tells the settings. An isolated profile (AGENTRIX_DATA_DIR) never
  // scans: its PATH keeps it from this machine's real Codex, and a scan would not.
  const codexHitFile = () => path.join(app.getPath('userData'), 'codex-location.json');
  const codexLocator = createCodexLocator({ scan: env.AGENTRIX_DATA_DIR ? null
    : async walk => scanDrives({ ...walk, drives: await fixedDrives(env), skipPaths: [env.TEMP, env.TMP, os.tmpdir()] }),
    store: { read: () => readNativeJson(codexHitFile(), null), write: value => writeNativeJson(codexHitFile(), value) },
    changed: () => host.agents.changed() });
  const codexExecutable = () => codexLocator.locate().then(found => found.file);
  const codexAccounts = new CodexAccountUsage({ read: options => adapterOf('codex').usage.accountReader({ ...options, resolveExecutable: codexExecutable }),
    resetClient: { rpcFactory: createResetRpc, resolveExecutable: codexExecutable }, resetStorage: {
    read: () => readNativeJson(path.join(app.getPath('userData'), 'codex-reset-attempts.json'), null),
    write: value => writeNativeJson(path.join(app.getPath('userData'), 'codex-reset-attempts.json'), value),
  }, audit: event => {
    const file = path.join(app.getPath('userData'), 'codex-reset-events.json');
    const previous = readNativeJson(file, []);
    writeNativeJson(file, [...(Array.isArray(previous) ? previous : []), event].slice(-500));
  } });
  const canRead = !env.AGENTRIX_DATA_DIR || env.AGENTRIX_TEST_AGENTS === '1';
  const readClaudeUsage = canRead && host.fetch ? options => adapterOf('claude').usage.accountReader({ ...options, fetch: host.fetch }) : null;
  const projectAccounts = withFocusedAccountReaders(createProjectAccounts({
    codex: codexAccounts, readClaude: readClaudeAccountCache, readClaudeUsage, claudeSchedule: host.claudeSchedule,
  }), {
    cwd: () => app.getPath('userData'), seats: projectId => host.routing?.seatsInfo(projectId)?.effective,
    registered: () => [...host.agents.installers.keys()].filter(id => host.agents.installers.get(id).peek()?.installed !== false).map(adapterOf),
    canRead,
  });

  return { codexLocator, codexExecutable, codexAccounts, projectAccounts };
}

async function loadFocusedAccount(cache, { manifest: { id }, usage }, env, cwd, now) {
  const key = usage.quotaHome({}, env), held = cache.get(id);
  if (held && held.key === key && !held.abort.signal.aborted) {
    if (held.pending) return held.pending;
    if (now() < held.nextReadAt) return held.value;
  }
  held?.abort?.abort();
  const entry = { key, value: held?.key === key ? held.value : null, abort: new AbortController() };
  cache.set(id, entry);
  entry.pending = Promise.allSettled([held?.pending]).then(() => entry.abort.signal.aborted ? null
    : usage.accountReader({ env, cwd: cwd(), now, signal: entry.abort.signal })).catch(() => null)
    .then(value => {
      if (entry.abort.signal.aborted) return null;
      entry.nextReadAt = now() + usage.focusedInterval;
      return entry.value = value;
    }).finally(() => { entry.pending = null; });
  return entry.pending;
}

function focusedReadKey(project, options, readers, eligible, cwd) {
  const env = Object.entries(options.env || {}).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b));
  const envDigest = createHmac('sha256', FOCUS_ENV_KEY).update(JSON.stringify(env)).digest('hex');
  const homes = readers.map(({ manifest: { id }, usage }) => [id, usage.quotaHome({}, options.env)]).sort(([a], [b]) => a.localeCompare(b));
  const cli = options.cli && typeof options.cli === 'object'
    ? Object.entries(options.cli).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v?.status ?? null]) : null;
  return JSON.stringify([envDigest, cwd(), project.path ?? null, project.restore?.cwd ?? null, [...eligible].sort(), homes, cli]);
}

// The visible usage pane supplies the refresh signal. Share one recent reading per provider and CLI home across panes.
function withFocusedAccountReaders(base, { cwd, seats = () => null, now = Date.now, registered, canRead = true }) {
  const focusedReaders = () => registered().filter(({ usage }) => usage?.focusedLimits);
  const cache = new Map();
  let focus;

  function eligibleAgents(project) {
    const saved = [project, ...(project.terminals ?? [])].flatMap(({ restore }) => restore?.threadId ? [restore.agent] : []);
    const selected = Object.values(seats(project.id) ?? {}).map(({ model }) => agentOfModel(model));
    return new Set([...(project.quotaAgents ?? []), ...saved, ...selected]);
  }

  return {
    ...base,
    eligible: (project, agent) => eligibleAgents(project).has(agent),
    snapshot(id) {
      const original = base.snapshot(id);
      return focus?.id === id && focus.accounts ? { ...original, ...focus.accounts } : original;
    },
    focusedLimits(id) {
      if (focus?.id !== id || !focus?.accounts) return {};
      return Object.fromEntries(focusedReaders().flatMap(({ manifest: { id: agent }, usage }) => {
        const account = focus.accounts[agent];
        return account ? [[agent, usage.focusedLimits(account)]] : [];
      }));
    },
    close(id) {
      const closing = base.close(id);
      if (id && focus?.id !== id) return closing;
      focus = null;
      const pending = [...cache.values()].flatMap(entry => {
        if (!entry.pending) return [];
        entry.abort.abort();
        return [entry.pending];
      });
      if (!id) cache.clear();
      return Promise.allSettled([closing, ...pending]);
    },
    async read(project, options) {
      const env = options.env;
      if (!canRead || !project || project.kind === 'ssh' || (env.AGENTRIX_DATA_DIR && env.AGENTRIX_TEST_AGENTS !== '1')) return base.read(project, options);
      const eligible = eligibleAgents(project);
      const readers = focusedReaders().filter(({ manifest }) => eligible.has(manifest.id));
      const readKey = focusedReadKey(project, options, readers, eligible, cwd);
      if (focus?.id === project.id && focus.pending && focus.readKey === readKey) {
        if (typeof options.onCached === 'function') focus.onCached.add(options.onCached);
        return focus.pending;
      }
      if (focus?.id !== project.id) focus = { id: project.id };
      const current = focus, revision = current.revision = (current.revision ?? 0) + 1;
      current.readKey = readKey;
      const onCached = current.onCached = new Set(typeof options.onCached === 'function' ? [options.onCached] : []);
      const notifyCached = () => { for (const fn of [...onCached]) fn(); };
      current.accounts = Object.fromEntries(readers.flatMap(({ manifest: { id }, usage }) => {
        const held = cache.get(id);
        return held?.value && held.key === usage.quotaHome({}, env) ? [[id, held.value]] : [];
      }));
      const reading = readers.map(adapter => loadFocusedAccount(cache, adapter, env, cwd, now).then(value => {
        if (focus !== current || current.revision !== revision) return;
        const id = adapter.manifest.id;
        if (value) current.accounts[id] = value;
        else delete current.accounts[id];
        notifyCached();
      }));
      const pending = current.pending = Promise.all([base.read(project, { ...options, onCached: notifyCached }), Promise.allSettled(reading)])
        .then(([original]) => focus !== current || current.revision !== revision || !original ? original : { ...original, ...current.accounts })
        .finally(() => { if (current.pending === pending) { current.pending = null; current.readKey = null; } });
      return pending;
    },
  };
}

function createClaudeAccountService(host) {
  const { ClaudeAccountUsage, adapterOf, electronNet } = host;
  return new ClaudeAccountUsage({ schedule: host.claudeSchedule, read: options => adapterOf('claude').usage.accountReader({ ...options,
    fetch: (url, options) => electronNet.fetch(url, options),
  }) });
}

function createCliChecks(host) {
  // The CLI the native path runs, from the locator. `mode`: 'locate' only stats what it chose; 'refresh' (start-up, the
  // connection test, an install) reads the stored Windows PATH and searches again; 'focus' does that at most once a
  // minute. The agents' state is told again whenever what it says of Claude Code changed.
  async function inspectClaude(mode) {
    const { claudeLocator, claudeState, inspectClaudeExecutable, agents } = host;
    const seen = () => { const found = claudeLocator.peek(); return found && JSON.stringify(claudeState(found)); };
    const before = seen();
    try { return await inspectClaudeExecutable({ locator: claudeLocator, fresh: mode !== 'locate', throttled: mode === 'focus' }); }
    finally { if (seen() !== before) agents.changed(); }
  }
  // Codex is searched again like Claude Code ('refresh' or 'focus'; 'scan', after the user installed, also scans the
  // drives at once when nothing is found), and the agents' state told when what it says changed.
  async function checkCodex(mode) {
    const { codexLocator, codexState, agents } = host;
    const seen = () => { const found = codexLocator.peek(); return found && JSON.stringify(codexState(found)); };
    const before = seen();
    try { return await codexLocator.refresh(undefined, { throttled: mode === 'focus', scan: mode === 'scan' }); }
    finally { if (seen() !== before) agents.changed(); }
  }
  // The runtime numbers each CLI check: a stale one comes back as the newer result and changes nothing.
  function checkClaude(mode = 'locate') {
    const check = inspectClaude(mode);
    return host.claudeRuntime?.trackCli?.(check) ?? check;
  }

  let manualPending, manualCheckedAt = -Infinity;
  async function checkManualInstalls(mode) {
    const { agents, adapters, process = globalThis.process } = host;
    if (process.env.AGENTRIX_DATA_DIR && process.env.AGENTRIX_TEST_AGENTS !== '1') return;
    if (manualPending) return manualPending;
    if (mode === 'focus' && Date.now() - manualCheckedAt < 60000) return;
    const manual = adapters().filter(({ manifest }) => manifest.install.commands);
    if (!manual.length) return;
    manualCheckedAt = Date.now();
    const snapshot = () => JSON.stringify(manual.map(({ manifest: { id } }) => agents.installers.get(id).peek()));
    const before = snapshot();
    manualPending = Promise.allSettled(manual.map(({ manifest: { id } }) =>
      Promise.resolve().then(() => agents.installers.get(id).refresh(process.env)))).then(() => {
      if (snapshot() !== before) agents.changed();
    }).finally(() => { manualPending = null; });
    return manualPending;
  }

  return { inspectClaude, checkClaude, checkCodex, checkManualInstalls };
}

function createModelProbes(host) {
  const { app, path, fs, seatModelRuntimes, agents, adapters } = host;
  const probeDirectory = path.join(app.getPath('userData'), 'model-probe');
  fs.mkdirSync(probeDirectory, { recursive: true });
  // Whether a live session answered. One that tells its provider's rows as they came gives them in `rows`, for the catalog to merge;
  // the catalog hears any other's while they are read. Only a session that still runs the installed program is asked.
  const liveModels = async family => {
    const runtimes = seatModelRuntimes[family] ?? new Set();
    for (const runtime of runtimes) {
      const current = () => runtime.runsInstalled?.() !== false;
      if (!current()) continue;
      try {
        const rows = runtime.reportedModels ? await runtime.reportedModels() : (await runtime.models(), null);
        // An update may have come while it answered.
        if (!current()) continue;
        if (!rows) return { rows };
        if (rows.length && runtimes.has(runtime)) return { rows };
      } catch { /* A closing runtime is not a catalog source. */ }
    }
    return null;
  };
  // `started` is told as a read starts the CLI itself, which no session answered.
  return Object.fromEntries(adapters().map(({ manifest: { id, install }, modelProbe }) => [id, async ({ started } = {}) => {
    const installed = () => agents.getState()[id]?.installed === true;
    if (!modelProbe || install.commands && !installed()) return null;
    const start = () => { started?.(); return modelProbe(host, probeDirectory, installed); };
    const live = await liveModels(id);
    if (live) return live.rows;
    const gate = seatModelRuntimes[id]?.probeGate;
    if (!gate) return start();
    const slot = gate.enter({ agent: id, cwd: probeDirectory, env: (host.process ?? process).env });
    try {
      if (slot.wait) {
        await slot.wait;
        // A pane may now be able to answer, without another process or a new probe deadline.
        const answered = gate.closed ? { rows: null } : await liveModels(id);
        if (answered) return answered.rows;
      }
      return gate.closed ? null : await start();
    } finally { slot.release(); }
  }]));
}

module.exports = { createCodexServices, createClaudeAccountService, createCliChecks, createModelProbes, withFocusedAccountReaders };
