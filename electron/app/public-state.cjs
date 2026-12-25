const { projectSvgForTheme } = require('../project-svg.cjs');
const { adapterOf } = require('../features/cli-adapters/registry.cjs');
const { ownerDecisionsOf } = require('./owner-decisions.cjs');
const { paneWorking, paneWaiting } = require('../features/terminal-events/turn-activity.cjs');

const SVG_THEME_CACHE_LIMIT = 64;
const svgThemeCache = { light: new Map(), dark: new Map() };

function themedProjectImage(image, theme) {
  if (typeof image !== 'string' || !image.startsWith('data:image/svg+xml;')) return image;
  const cache = theme === 'light' ? svgThemeCache.light : svgThemeCache.dark;
  const hit = cache.get(image);
  if (hit !== undefined) {
    cache.delete(image);
    cache.set(image, hit);
    return hit;
  }
  const themed = projectSvgForTheme(image, theme);
  cache.set(image, themed);
  if (cache.size > SVG_THEME_CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return themed;
}

const monotonicNow = () => performance.now();

// Structural equality matching JSON.stringify semantics while keeping immutable string values (such as project images)
// by O(1) reference equality instead of re-serializing megabytes on every flush.
function normalizeJson(value) {
  return value && typeof value === 'object' && typeof value.toJSON === 'function' ? value.toJSON() : value;
}

function sameJson(left, right) {
  if (left === right) return true;
  const a = normalizeJson(left), b = normalizeJson(right);
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return Number.isNaN(a) && Number.isNaN(b);
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameJson(a[i] === undefined ? null : a[i], b[i] === undefined ? null : b[i])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a), bKeys = Object.keys(b);
  let aCount = 0, bCount = 0;
  for (let i = 0; i < aKeys.length; i++) {
    const key = aKeys[i], av = a[key];
    if (av === undefined) continue;
    aCount++;
    if (!Object.hasOwn(b, key) || !sameJson(av, b[key])) return false;
  }
  for (let i = 0; i < bKeys.length; i++) if (b[bKeys[i]] !== undefined) bCount++;
  return aCount === bCount;
}

function snapshotJson(raw) {
  const value = normalizeJson(raw);
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => (item === undefined ? null : snapshotJson(item)));
  const copy = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (item !== undefined) copy[key] = snapshotJson(item);
  }
  return copy;
}

// Coalesces bursty workspace broadcasts into one frame update, skips identical payloads, and runs watcher sync only on project list changes.
function createStateBroadcaster({
  send, publicState, syncWatchers, syncWindows, updateIndicators, checkLeadStates, projectKey,
  report = () => {}, isQuitting = () => false, now = monotonicNow, scheduleDelayMs = 700, coalesceMs = 16,
}) {
  let queued = false, trailingTimer = null, stateTimer = null;
  let lastFlushAt = null, hasSentState = false, lastSentState = null, lastProjectKey;
  function clearTimers() {
    clearTimeout(stateTimer); stateTimer = null;
    clearTimeout(trailingTimer); trailingTimer = null;
  }
  function safe(fn) {
    try { fn(); }
    catch (error) { try { report(error); } catch {} }
  }
  function flush() {
    queued = false;
    clearTimers();
    if (isQuitting()) return;
    if (checkLeadStates) safe(checkLeadStates);
    if (syncWindows) safe(syncWindows);
    if (syncWatchers) safe(() => {
      const rawKey = projectKey ? projectKey() : undefined;
      const nextKey = typeof rawKey === 'string' || rawKey === undefined ? rawKey : JSON.stringify(rawKey);
      if (!projectKey || nextKey !== lastProjectKey) {
        if (syncWatchers() !== false) lastProjectKey = nextKey;
      }
    });
    if (updateIndicators) safe(updateIndicators);
    safe(() => {
      const state = publicState();
      if (hasSentState && sameJson(lastSentState, state)) return;
      if (send('workspace:changed', state) === false) return;
      lastSentState = snapshotJson(state);
      hasSentState = true;
      lastFlushAt = now();
    });
  }
  function broadcast() {
    if (isQuitting()) return;
    clearTimeout(stateTimer); stateTimer = null;
    if (queued || trailingTimer) return;
    const elapsed = lastFlushAt === null ? coalesceMs : now() - lastFlushAt;
    if (coalesceMs > 0 && elapsed >= 0 && elapsed < coalesceMs) {
      trailingTimer = setTimeout(() => { trailingTimer = null; flush(); }, coalesceMs - elapsed);
      trailingTimer.unref?.();
      return;
    }
    queued = true;
    queueMicrotask(() => { if (queued) flush(); });
  }
  function scheduleState() {
    if (isQuitting() || stateTimer || queued || trailingTimer) return;
    stateTimer = setTimeout(() => { stateTimer = null; flush(); }, scheduleDelayMs);
    stateTimer.unref?.();
  }
  function reset() {
    hasSentState = false;
    lastSentState = null;
    lastFlushAt = null;
  }
  function dispose() {
    queued = false;
    clearTimers();
  }
  return { broadcast, scheduleState, flush, reset, dispose };
}

// A slash command the CLI recorded is shown as the command line it ran, never as the record's tags.
const typedInput = (s, text) => adapterOf(s.agent)?.transcript?.commandLine?.(text) || text;

// A role or record call keeps the short arguments its step names (agent-actions.cjs roleCall), so the working line can say it.
function briefAction(action) {
  return action ? { kind: action.kind, tool: action.tool, target: action.target, detail: action.detail, done: action.done, failed: action.failed, phrase: action.phrase, object: action.object,
    ...(action.role ? { role: action.role } : {}) } : null;
}

function terminalUsage(s, dispatchedOnly) {
  return s?.nativeStructured && s.nativeUsage?.snapshot(s.calls?.snapshot()) || dispatchedOnly(s);
}

// The saved list includes stopped panes and the primary pane even when it is hidden.
const projectTerminalIds = project => [project.id, ...(project.terminals || []).map(item => item.id)];
// A pane's saved record: the project's own for its first pane (as electron/state.cjs findTerminal).
const recordOf = (project, id) => id === project.id ? project : project.terminals?.find(item => item.id === id);

// What a project's panes add up to: work first, then a finished round, which a pane never used, interrupted or failed does not hide.
function projectActivity(panes, now) {
  const has = state => panes.some(s => s.codexActivity === state);
  if (panes.some(s => s.completionWork?.reading || paneWorking(s, s.calls?.openDispatch?.(), now))) return 'working';
  if (has('complete') && !panes.some(paneWaiting)) return 'complete';
  return has('interrupted') ? 'interrupted' : 'unknown';
}

function createPublicState(host) {
  function findProject(id) {
    if (typeof id !== 'string') throw new Error('无效的项目。');
    const project = host.store.findTerminal(id)?.project;
    if (!project) throw new Error('项目不存在。');
    return project;
  }
  // The folder a terminal's conversations belong to: where its restored session ran, else its project's folder.
  function folderOf(id) { return host.store.findTerminal(id)?.record.restore?.cwd || findProject(id).path; }
  function publicState() {
    const { store, app, process = globalThis.process, Date = globalThis.Date, windowZoom, macTitlebar,
      getBranch, t, sessions, localShell, startupErrors, dispatchedOnly } = host;
    const decisions = ownerDecisionsOf(sessions);
    return {
      projects: store.projects.map(p => {
        const opened = terminalIds(p);
        const extras = p.terminals?.length ? new Map(p.terminals.map(item => [item.id, item])) : null;
        const terminals = shownTerminalIds(p).map(id => {
          const s = sessions.get(id);
          const extra = id === p.id ? null : extras?.get(id);
          const record = id === p.id ? p : extra;
          return { id, title: t('终端 {n}', { n: opened.indexOf(id) + 1 }),
          shell: s?.shellKind || (p.kind === 'ssh' ? 'bash' : localShell().kind), sessionId: s?.nativeStructured ? null : s?.sessionId || null,
          status: s?.status || 'stopped', cliActive: s?.cliActive || false, agent: s?.cliActive ? s.agent || 'codex' : null,
            ...(extra?.ownerShell === true ? { ownerShell: true } : {}),
            // Its restore keeps a conversation: a start continues that one even where another split runs the same CLI.
            savedConversation: Boolean(record?.restore?.threadId),
            agentStarting: !!s?.agentStarting && !s.cliActive && s.status !== 'exited' && !s.error,
            nativeMode: s?.nativeMode || null, nativeRuntimeSessionId: s?.nativeRuntimeSessionId || null, nativePathReason: s?.nativePathReason || null, switchState: s?.switchState || null,
            // The model, effort and fast mode its records show, above the reading view's message box.
            agentSettings: s?.cliActive ? s.agentSettings || null : null,
            // The service its model is reached through, the context it fills and the tokens it took, for the activity pane.
            agentUsage: terminalUsage(s, dispatchedOnly),
            codexActivity: s?.completionWork?.reading ? 'working' : s?.codexActivity || 'unknown',
            needsInput: s?.needsInput?.message || null, awaitingDecision: decisions?.get(id) ?? null, shellReady: !!s?.ready && !s?.inputDirty, codexAvailable: s?.codexAvailable ?? null,
            mainTurn: s?.cliActive ? s.completionWork?.mainTurn(s.activitySnapshot) || null : null,
            lastCompletedAt: s?.lastCompletedAt || null, error: s?.error || (s?.nativeStructured ? null : startupErrors.get(id) || null),
            // The step a working agent is on, for the card's one-line status; the full list is sent separately.
            action: s?.cliActive && s.codexActivity === 'working' ? briefAction(s.actions.current()) : null,
            // What the round was asked to do, in a few words, for the activity overview.
            task: s?.cliActive ? s.promptQueue.task?.summary || s.lastTaskSummary || s.lastTask || '' : '',
            taskTitle: s?.cliActive ? typedInput(s, s.promptQueue.task?.title || s.lastTaskTitle || '') : '',
            // The prompts sent and not finished yet: the ones being worked on, then the ones waiting.
            prompts: s?.cliActive && (!s.promptQueue.items || s.promptQueue.items.length > 0)
              ? s.promptQueue.list().map(item => ({ ...item, text: typedInput(s, item.text) })) : [] };
        });
        const first = terminals[0];
        const activeCodex = terminals.filter(item => item.cliActive);
        const activity = projectActivity(activeCodex.map(item => sessions.get(item.id)), Date.now());
        const status = activeCodex.length ? 'codex' : terminals.some(item => item.status === 'shell') ? 'shell' : terminals.some(item => item.status === 'starting') ? 'starting' : first.status;
        return {
          id: p.id, name: p.name, path: p.path, unread: p.unread, lastCompletedAt: p.lastCompletedAt,
          awaitingDecision: decisions?.forProject(terminals.map(item => item.id)) ?? null,
          kind: p.kind || 'local', ssh: p.ssh || null,
          ...(p.image ? { image: themedProjectImage(p.image, store.settings.theme) } : {}),
          ...(p.imageMode ? { imageMode: p.imageMode } : {}),
          branch: getBranch(p.id) || '',
          terminals, sessionId: first.sessionId, status,
          cliActive: activeCodex.length > 0, codexActivity: activity, agent: activeCodex[0]?.agent || null,
          shellReady: first.shellReady, codexAvailable: first.codexAvailable,
          error: terminals.find(item => item.error)?.error || null,
          action: terminals.find(item => item.action)?.action || null,
        };
      }),
      settings: store.settings,
      uiZoom: windowZoom?.percent ?? 100,
      warning: store.warnings?.map(message => t(message)).join(' ') || null,
      platform: process.platform,
      nativeTitlebar: macTitlebar?.attached === true,
      // macOS and Linux: the shell new local terminals use and whether zsh is installed, for Settings.
      localShell: ['darwin', 'linux'].includes(process.platform) ? (({ kind, zsh }) => ({ kind, zsh }))(localShell()) : null,
      // In full screen the title bar slides away and returns when the pointer touches the top edge. The
      // desktop checks drive the title bar in full screen, so isolated test profiles keep it unless asked.
      autoHideTitlebar: !process.env.AGENTRIX_DATA_DIR || process.env.AGENTRIX_TEST_TITLEBAR === '1',
      version: app.getVersion(),
      // The usage guide opens on first use and after each update. Isolated test profiles skip it unless asked.
      guide: store.settings.guideVersion !== app.getVersion() && (!process.env.AGENTRIX_DATA_DIR || process.env.AGENTRIX_TEST_GUIDE === '1'),
    };
  }

  function terminalIds(project) {
    const ids = projectTerminalIds(project);
    return !host.sessions.has(project.id) && project.primaryTerminalClosed === true && ids.length > 1 ? ids.slice(1) : ids;
  }

  // The order a project's terminals are shown in, as they were dragged; titles keep the numbers they were opened with.
  function shownTerminalIds(project) {
    const ids = terminalIds(project), order = project.terminalOrder;
    if (!order?.length || ids.length <= 1) return ids;
    const at = id => { const index = order.indexOf(id); return index < 0 ? Infinity : index; };
    return [...ids].sort((a, b) => at(a) - at(b) || ids.indexOf(a) - ids.indexOf(b));
  }
  function reorderTerminals(projectId, ids) {
    const project = findProject(projectId), current = terminalIds(project);
    if (!Array.isArray(ids) || ids.length !== current.length || new Set(ids).size !== ids.length || ids.some(id => !current.includes(id))) throw new Error('终端已变化，请重新拖动。');
    host.store.setTerminalOrder(project.id, ids);
  }

  function disposeProjectTerminals(project) {
    const { restorePlans, disposeTerminal, startupErrors } = host;
    for (const id of projectTerminalIds(project)) { restorePlans.delete(id); disposeTerminal(id); startupErrors.delete(id); }
  }

  return { findProject, folderOf, publicState, terminalIds, shownTerminalIds, reorderTerminals, disposeProjectTerminals };
}

module.exports = { briefAction, createPublicState, createStateBroadcaster, projectTerminalIds, terminalUsage, themedProjectImage };
