const { randomUUID } = require('node:crypto');
const { ciWatchEndText } = require('../agents/lead-runs.cjs');

const MAX_WATCHES_PER_TERMINAL = 3;
const DEFAULT_TIMEOUT_SECONDS = 1800;
const MAX_TIMEOUT_SECONDS = 7200;
const NO_RUNS_TIMEOUT_MS = 120_000;
const MAX_CONSECUTIVE_ERRORS = 3;
const FAST_POLL_MS = 15_000;
const MEDIUM_POLL_MS = 30_000;
const SLOW_POLL_MS = 60_000;
const FAST_WINDOW_MS = 2 * 60_000;
const MEDIUM_WINDOW_MS = 10 * 60_000;
const FULL_SHA = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i;
const END_TURN_ADVICE = 'End your turn now; Agentrix will notify you once when CI finishes.';
const HINTS = {
  gh_unavailable: 'Install the GitHub CLI (gh) and sign in with gh auth login, then call watch_ci again.',
  github_ci_unavailable: 'Check gh auth status and that this repository is hosted on GitHub, then call watch_ci again.',
};
const unavailable = reason => ({ available: false, reason, ...(HINTS[reason] && { hint: HINTS[reason] }) });

function pollInterval(elapsedMs) {
  if (elapsedMs < FAST_WINDOW_MS) return FAST_POLL_MS;
  if (elapsedMs < MEDIUM_WINDOW_MS) return MEDIUM_POLL_MS;
  return SLOW_POLL_MS;
}

function clampTimeout(seconds) {
  if (seconds === undefined) return DEFAULT_TIMEOUT_SECONDS;
  if (!Number.isFinite(seconds) || seconds < 1) return DEFAULT_TIMEOUT_SECONDS;
  return Math.min(MAX_TIMEOUT_SECONDS, Math.trunc(seconds));
}

function clampLimit(limit) {
  return Number.isSafeInteger(limit) ? Math.min(30, Math.max(1, limit)) : 10;
}

function summaryFields(result) {
  return {
    total: result?.total ?? 0,
    running: result?.running ?? 0,
    passed: result?.passed ?? 0,
    failed: result?.failed ?? 0,
    skipped: result?.skipped ?? 0,
    runs: Array.isArray(result?.runs) ? result.runs : [],
  };
}

// A busy project record still carries what GitHub reported; only a failed GitHub read is an error.
const observed = response => !!response && (response.available !== false || Number.isSafeInteger(response.total));
const cwdKey = value => value.replace(/\\/g, '/').replace(/\/+$/, '') || '/';

function watchReply(entry, alreadyWatching) {
  return {
    available: true,
    watchId: entry.watchId,
    commit: entry.commit,
    state: 'watching',
    alreadyFinished: false,
    alreadyWatching,
    timeoutSeconds: entry.timeoutSeconds,
    ...summaryFields(entry.lastResult),
    advice: END_TURN_ADVICE,
  };
}

function supersededReply(commit, initial) {
  return {
    available: true,
    commit,
    state: 'superseded',
    alreadyFinished: true,
    ...(initial.head ? { head: initial.head } : {}),
  };
}

function createCiWatch({ syncCi, wakeLead, report = () => {}, now = Date.now,
  setTimeout: setTimer = globalThis.setTimeout, clearTimeout: clearTimer = globalThis.clearTimeout }) {
  const watches = new Map();
  // Watches still waiting for their first CI read: closing their pane or project meanwhile marks them cancelled.
  const starting = new Set();
  let disposed = false;

  const clearEntry = entry => {
    entry.active = false;
    if (entry.timer !== null) { clearTimer(entry.timer); entry.timer = null; }
    if (watches.get(entry.key) === entry) watches.delete(entry.key);
  };

  const cancelCwd = (terminalId, cwd, keepCommit) => {
    const target = cwdKey(cwd);
    for (const entry of [...watches.values()]) {
      if (!entry.active || entry.terminalId !== terminalId || entry.commit === keepCommit) continue;
      if (cwdKey(entry.cwd) !== target) continue;
      clearEntry(entry);
    }
  };

  const terminalCount = terminalId => {
    let count = 0;
    for (const entry of watches.values()) if (entry.terminalId === terminalId && entry.active) count++;
    return count;
  };

  const list = terminalId => [...watches.values()]
    .filter(entry => entry.active && (terminalId === undefined || entry.terminalId === terminalId))
    .map(entry => ({
      watchId: entry.watchId,
      terminalId: entry.terminalId,
      projectId: entry.project?.id ?? null,
      commit: entry.commit,
      state: 'watching',
      startedAt: entry.startedAt,
      timeoutSeconds: entry.timeoutSeconds,
      ...summaryFields(entry.lastResult),
    }));

  function finish(entry, state, reason) {
    if (!entry.active || entry.settled) return;
    entry.settled = true;
    clearEntry(entry);
    const result = {
      watchId: entry.watchId,
      terminalId: entry.terminalId,
      projectId: entry.project?.id ?? null,
      commit: entry.commit,
      state,
      elapsedSeconds: Math.max(0, Math.round((now() - entry.startedAt) / 1000)),
      ...summaryFields(entry.lastResult),
      ...(reason ? { reason } : {}),
    };
    const notice = { key: 'ci:' + entry.watchId, text: ciWatchEndText(result) };
    try { void Promise.resolve(wakeLead?.(entry.terminalId, entry.project, notice)).catch(report); }
    catch (error) { report(error); }
  }

  function scheduleNext(entry) {
    if (!entry.active || entry.inFlight || disposed) return;
    const current = now(), remaining = entry.deadlineAt - current;
    if (remaining <= 0) { finish(entry, 'timeout'); return; }
    let delay = Math.min(pollInterval(Math.max(0, current - entry.startedAt)), remaining);
    if (!entry.seenRuns) {
      const noRunsLeft = entry.startedAt + NO_RUNS_TIMEOUT_MS - current;
      // Only a successful poll can confirm there are no runs. A failed read keeps normal backoff.
      if (noRunsLeft > 0) delay = Math.min(delay, noRunsLeft);
    }
    entry.timer = setTimer(() => { entry.timer = null; void tick(entry); }, Math.max(1, delay));
    entry.timer?.unref?.();
  }

  async function tick(entry) {
    if (!entry.active || entry.inFlight || disposed) return;
    entry.inFlight = true;
    let response, failedError;
    try { response = await syncCi({ project: entry.project, cwd: entry.cwd, sha: entry.commit, limit: entry.limit, details: true }); }
    catch (error) { failedError = error; }
    entry.inFlight = false;
    if (!entry.active || disposed) return;
    if (!failedError && response?.superseded === true) { clearEntry(entry); return; }
    if (failedError || !observed(response)) {
      entry.consecutiveErrors++;
      const reason = response?.reason || failedError?.message || 'github_ci_unavailable';
      if (entry.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) { finish(entry, 'error', reason); return; }
      if (now() >= entry.deadlineAt) { finish(entry, 'timeout'); return; }
      scheduleNext(entry);
      return;
    }
    entry.consecutiveErrors = 0;
    entry.lastResult = response;
    if ((response.total ?? 0) > 0) entry.seenRuns = true;
    if ((response.total ?? 0) > 0 && (response.running ?? 0) === 0) { finish(entry, 'completed'); return; }
    if (!entry.seenRuns && now() - entry.startedAt >= NO_RUNS_TIMEOUT_MS) { finish(entry, 'no_runs_found'); return; }
    if (now() >= entry.deadlineAt) { finish(entry, 'timeout'); return; }
    scheduleNext(entry);
  }

  async function watch({ project, terminalId, cwd, commitSha, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS, limit = 10 }) {
    if (disposed) return { available: false, reason: 'ci_watch_disposed' };
    if (!terminalId || !cwd) return { available: false, reason: 'invalid_ci_watch_request' };
    const normalized = typeof commitSha === 'string' && FULL_SHA.test(commitSha) ? commitSha.toLowerCase() : null;
    if (normalized) {
      const existing = watches.get(`${terminalId}:${normalized}`);
      if (existing?.active) return watchReply(existing, true);
    }
    const cappedLimit = clampLimit(limit), cappedTimeout = clampTimeout(timeoutSeconds);
    const start = { terminalId, projectId: project?.id, cancelled: false };
    let initial;
    starting.add(start);
    try { initial = await syncCi({ project, cwd, sha: normalized ?? commitSha, limit: cappedLimit, details: true }); }
    catch { return unavailable('github_ci_unavailable'); }
    finally { starting.delete(start); }
    if (disposed) return { available: false, reason: 'ci_watch_disposed' };
    if (start.cancelled) return { available: false, reason: 'ci_watch_cancelled' };
    if (!observed(initial) && initial?.superseded !== true) {
      return unavailable(initial?.reason || 'github_ci_unavailable');
    }
    const commit = (initial.commit || normalized || commitSha || '').toLowerCase();
    if (!commit) return { available: false, reason: 'commit_unavailable' };
    const key = `${terminalId}:${commit}`;
    const existing = watches.get(key);
    if (initial.superseded === true) {
      if (existing?.active) clearEntry(existing);
      return supersededReply(commit, initial);
    }
    if (existing?.active) {
      existing.lastResult = initial;
      return watchReply(existing, true);
    }
    if ((initial.total ?? 0) > 0 && (initial.running ?? 0) === 0) {
      return {
        available: true,
        commit,
        state: 'completed',
        alreadyFinished: true,
        checksAdded: initial.checksAdded ?? 0,
        ...summaryFields(initial),
      };
    }
    // Starting a watch for a new commit in the same pane and repo replaces older commits there.
    cancelCwd(terminalId, cwd, commit);
    if (terminalCount(terminalId) >= MAX_WATCHES_PER_TERMINAL) {
      return { available: false, reason: 'ci_watch_limit_reached', limit: MAX_WATCHES_PER_TERMINAL, active: list(terminalId) };
    }
    const startedAt = now();
    const entry = {
      watchId: randomUUID(), key, project, terminalId, cwd, commit, limit: cappedLimit,
      timeoutSeconds: cappedTimeout, startedAt, deadlineAt: startedAt + cappedTimeout * 1000,
      seenRuns: (initial.total ?? 0) > 0, consecutiveErrors: 0, lastResult: initial,
      active: true, settled: false, inFlight: false, timer: null,
    };
    watches.set(key, entry);
    scheduleNext(entry);
    return watchReply(entry, false);
  }

  function cancel({ terminalId, watchId, commitSha } = {}) {
    const prefix = typeof commitSha === 'string' && commitSha.trim() ? commitSha.trim().toLowerCase() : null;
    const removed = [];
    for (const entry of [...watches.values()]) {
      if (!entry.active) continue;
      if (terminalId !== undefined && entry.terminalId !== terminalId) continue;
      if (watchId && entry.watchId !== watchId) continue;
      if (!watchId && prefix && entry.commit !== prefix && !entry.commit.startsWith(prefix)) continue;
      clearEntry(entry);
      removed.push({ watchId: entry.watchId, commit: entry.commit });
    }
    return { available: true, cancelled: removed, count: removed.length };
  }

  function cancelTerminal(terminalId) {
    for (const start of starting) if (start.terminalId === terminalId) start.cancelled = true;
    return cancel({ terminalId }).count;
  }

  function cancelProject(projectId) {
    for (const start of starting) if (start.projectId === projectId) start.cancelled = true;
    let count = 0;
    for (const entry of [...watches.values()]) {
      if (!entry.active || entry.project?.id !== projectId) continue;
      clearEntry(entry);
      count++;
    }
    return count;
  }

  function dispose() {
    disposed = true;
    for (const entry of [...watches.values()]) clearEntry(entry);
  }

  return { watch, cancel, cancelTerminal, cancelProject, list, dispose };
}

module.exports = { createCiWatch };
