const { projectSvgInk } = require('../project-svg.cjs');
const { adapterOf } = require('../features/cli-adapters/registry.cjs');
const { ownerDecisionsOf } = require('./owner-decisions.cjs');
const { paneWorking, paneWaiting } = require('../features/terminal-events/turn-activity.cjs');
const { positionPanes } = require('../shared/positions.mjs');
const { createManagerWork } = require('./manager-work.cjs');

const SVG_CACHE_LIMIT = 64;
const svgCache = new Map();

function themedProjectImage(image) {
  if (typeof image !== 'string' || !image.startsWith('data:image/svg+xml;')) return image;
  const hit = svgCache.get(image);
  if (hit !== undefined) {
    if (svgCache.size >= SVG_CACHE_LIMIT) {
      svgCache.delete(image);
      svgCache.set(image, hit);
    }
    return hit;
  }
  const normalized = projectSvgInk(image);
  svgCache.set(image, normalized);
  if (svgCache.size > SVG_CACHE_LIMIT) svgCache.delete(svgCache.keys().next().value);
  return normalized;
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

function diffObject(prev, next, skipKey = null) {
  const a = normalizeJson(prev), b = normalizeJson(next);
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) return null;
  const nextSnap = {}, fields = {}, removedFields = [];
  let changed = false, hasFields = false;
  for (const key of Object.keys(b)) {
    if (key === skipKey) continue;
    const bv = b[key];
    if (bv === undefined) continue;
    if (Object.hasOwn(a, key) && a[key] !== undefined && sameJson(a[key], bv)) {
      nextSnap[key] = a[key];
    } else {
      const snap = snapshotJson(bv);
      nextSnap[key] = fields[key] = snap;
      changed = hasFields = true;
    }
  }
  for (const key of Object.keys(a)) {
    if (key === skipKey || a[key] === undefined) continue;
    if (!Object.hasOwn(b, key) || b[key] === undefined) {
      removedFields.push(key);
      changed = true;
    }
  }
  return {
    changed, nextSnap,
    fields: hasFields ? fields : undefined,
    removedFields: removedFields.length ? removedFields : undefined,
  };
}

function indexById(list) {
  if (!Array.isArray(list)) return null;
  const map = new Map();
  for (let i = 0; i < list.length; i++) {
    const item = normalizeJson(list[i]);
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string' || !item.id || map.has(item.id)) return null;
    map.set(item.id, item);
  }
  return map;
}

function diffListById(prevList, nextList, diffItem) {
  const prevMap = indexById(prevList), nextMap = indexById(nextList);
  if (!prevMap || !nextMap) return null;
  const nextSnap = [], patchItems = {}, order = [];
  let orderChanged = prevList.length !== nextList.length, itemsChanged = false, i = 0;
  for (const [id, item] of nextMap) {
    order.push(id);
    if (!orderChanged && prevList[i]?.id !== id) orderChanged = true;
    i++;
    const prior = prevMap.get(id);
    const diff = prior ? diffItem(prior, item) : null;
    if (!diff) {
      const snap = snapshotJson(item);
      nextSnap.push(snap);
      patchItems[id] = snap;
      itemsChanged = true;
    } else if (diff.changed) {
      nextSnap.push(diff.nextSnap);
      patchItems[id] = diff.patch;
      itemsChanged = true;
    } else {
      nextSnap.push(prior);
    }
  }
  return {
    changed: orderChanged || itemsChanged,
    order: orderChanged ? order : undefined,
    items: itemsChanged ? patchItems : undefined,
    nextSnap,
  };
}

function diffTerminal(prev, next) {
  const diff = diffObject(prev, next);
  if (!diff) return null;
  if (!diff.changed) return { changed: false, nextSnap: prev };
  return {
    changed: true, nextSnap: diff.nextSnap,
    patch: { __terminalPatch: 1, ...(diff.fields && { fields: diff.fields }), ...(diff.removedFields && { removedFields: diff.removedFields }) },
  };
}

function diffProject(prev, next) {
  const obj = diffObject(prev, next, 'terminals');
  if (!obj) return null;
  const termDiff = diffListById(prev.terminals, next.terminals, diffTerminal);
  if (!termDiff) {
    if (sameJson(prev.terminals, next.terminals)) {
      obj.nextSnap.terminals = prev.terminals;
    } else {
      const snap = snapshotJson(next.terminals);
      obj.nextSnap.terminals = snap;
      obj.fields = { ...(obj.fields || {}), terminals: snap };
      obj.changed = true;
    }
    if (!obj.changed) return { changed: false, nextSnap: prev };
    return {
      changed: true, nextSnap: obj.nextSnap,
      patch: { __projectPatch: 1, ...(obj.fields && { fields: obj.fields }), ...(obj.removedFields && { removedFields: obj.removedFields }) },
    };
  }
  obj.nextSnap.terminals = termDiff.nextSnap;
  if (!obj.changed && !termDiff.changed) return { changed: false, nextSnap: prev };
  return {
    changed: true, nextSnap: obj.nextSnap,
    patch: {
      __projectPatch: 1,
      ...(obj.fields && { fields: obj.fields }),
      ...(obj.removedFields && { removedFields: obj.removedFields }),
      ...(termDiff.order && { terminalsOrder: termDiff.order }),
      ...(termDiff.items && { terminals: termDiff.items }),
    },
  };
}

function diffWorkspace(prev, next, base, seq) {
  const obj = diffObject(prev, next, 'projects');
  const projDiff = obj ? diffListById(prev.projects, next.projects, diffProject) : null;
  if (!obj || !projDiff) {
    if (sameJson(prev, next)) return { changed: false };
    return { changed: true, full: true, nextState: snapshotJson(next) };
  }
  obj.nextSnap.projects = projDiff.nextSnap;
  if (!obj.changed && !projDiff.changed) return { changed: false };
  return {
    changed: true, full: false, nextState: obj.nextSnap,
    patch: {
      __workspacePatch: 1, base, seq,
      ...(obj.fields && { fields: obj.fields }),
      ...(obj.removedFields && { removedFields: obj.removedFields }),
      ...(projDiff.order && { order: projDiff.order }),
      ...(projDiff.items && { projects: projDiff.items }),
    },
  };
}

function sendWorkspaceState(send, delta, state, prev, nextSeq) {
  if (!delta) {
    if (prev.hasSent && sameJson(prev.state, state)) return null;
    if (send('workspace:changed', state) === false) return null;
    return { state: snapshotJson(state), seq: prev.seq };
  }
  if (!prev.hasSent) {
    if (send('workspace:changed', state, nextSeq) === false) return null;
    return { state: snapshotJson(state), seq: nextSeq };
  }
  const diff = diffWorkspace(prev.state, state, prev.seq, nextSeq);
  if (!diff.changed) return null;
  if (send('workspace:changed', diff.full ? state : diff.patch, nextSeq) === false) return null;
  return { state: diff.nextState, seq: nextSeq };
}

// Coalesces bursty workspace broadcasts into one frame update, skips identical payloads, and runs watcher sync only on project list changes.
function createStateBroadcaster({
  send, publicState, syncWatchers, syncWindows, updateIndicators, checkLeadStates, projectKey,
  report = () => {}, isQuitting = () => false, now = monotonicNow, scheduleDelayMs = 700, coalesceMs = 16, delta = false,
}) {
  let queued = false, trailingTimer = null, stateTimer = null;
  let lastFlushAt = null, lastProjectKey, seq = 0;
  const sent = { hasSent: false, state: null, seq: null };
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
      const next = sendWorkspaceState(send, delta, publicState(), sent, seq + 1);
      if (!next) return;
      if (delta) seq = next.seq;
      sent.state = next.state;
      sent.seq = next.seq;
      sent.hasSent = true;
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
  function reset() { sent.hasSent = false; sent.state = null; sent.seq = null; lastFlushAt = null; }
  function dispose() { queued = false; clearTimers(); sent.state = null; }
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
    const { store, app, process = globalThis.process, Date = globalThis.Date, windowZoom,
      getBranch, t, sessions, localShell, startupErrors, dispatchedOnly } = host;
    const decisions = ownerDecisionsOf(sessions);
    return {
      projects: store.projects.map(p => {
        const opened = terminalIds(p);
        const openedIndex = opened.length > 1 ? new Map(opened.map((tid, idx) => [tid, idx + 1])) : null;
        const extras = p.terminals?.length ? new Map(p.terminals.map(item => [item.id, item])) : null;
        const terminals = shownTerminalIds(p).map(id => {
          const s = sessions.get(id);
          const extra = id === p.id ? null : extras?.get(id);
          const record = id === p.id ? p : extra, leadMovesTo = host.nativeSessions?.leadMovesTo?.(id);
          // A local split that is no longer the owner's own (its project's last pane) is the conversation once its shell has ended.
          const ended = s?.status === 'exited' && extra && !extra.ownerShell && p.kind !== 'ssh';
          return { id, title: t('终端 {n}', { n: openedIndex ? openedIndex.get(id) ?? 0 : (opened[0] === id ? 1 : 0) }),
          shell: s?.shellKind || (p.kind === 'ssh' ? 'bash' : localShell().kind), sessionId: s?.nativeStructured || ended ? null : s?.sessionId || null,
          status: s?.status || 'stopped', cliActive: s?.cliActive || false, agent: s?.cliActive ? s.agent || 'codex' : null,
            ...(extra?.ownerShell === true ? { ownerShell: true } : {}),
            // Its restore keeps a conversation: a start continues that one even where another split runs the same CLI.
            savedConversation: Boolean(record?.restore?.threadId),
            agentStarting: !!s?.agentStarting && !s.cliActive && s.status !== 'exited' && !s.error,
            nativeMode: s?.nativeMode || null, nativeRuntimeSessionId: s?.nativeRuntimeSessionId || null, nativePathReason: s?.nativePathReason || null, switchState: s?.switchState || null,
            waitingFor: host.nativeSessions?.waitingFor?.(id) ?? null,
            // The lead its opening conversation is about to move to, until that move has begun (switchState) or none will.
            ...(leadMovesTo && { leadMovesTo }),
            // The model, effort and fast mode its records show, above the reading view's message box.
            agentSettings: s?.cliActive ? s.agentSettings || null : null,
            // The service its model is reached through, the context it fills and the tokens it took, for the activity pane.
            agentUsage: terminalUsage(s, dispatchedOnly),
            codexActivity: s?.completionWork?.reading ? 'working' : s?.codexActivity || 'unknown',
            // An open question or permission request of its conversation holds the round until the owner answers; its words are in the conversation.
            needsInput: s?.needsInput?.message || (s?.cliActive && s.nativeState === 'waiting' ? '' : null), awaitingDecision: decisions?.get(id) ?? null, shellReady: !!s?.ready && !s?.inputDirty, codexAvailable: s?.codexAvailable ?? null,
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
          ...(p.image ? { image: themedProjectImage(p.image) } : {}),
          ...(p.imageMode ? { imageMode: p.imageMode } : {}),
          ...(positionPanes(p) && { positions: p.positions }),
          // The Engineering Manager's tasks and the member runs started for each; null with one lead.
          work: host.managerWork?.of(p) ?? null,
          // Its conversations that wait for the owner since the app closed; null where none does.
          heldWork: host.carryOn?.heldWork(p.id) ?? null,
          branch: getBranch(p.id) || '',
          terminals, sessionId: first.sessionId, status,
          cliActive: activeCodex.length > 0, codexActivity: activity, agent: activeCodex[0]?.agent || null,
          shellReady: first.shellReady, codexAvailable: first.codexAvailable,
          error: terminals.find(item => item.error)?.error || null,
          action: terminals.find(item => item.action)?.action || null,
        };
      }),
      // What waits for the owner's answer in all projects, the newest first.
      ownerQuestions: decisions?.questions.of(store.projects) ?? [],
      settings: store.settings,
      // Why starts wait or the system is slow; null while there is room.
      systemLoad: host.processBudget?.load() ?? null,
      uiZoom: windowZoom?.percent ?? 100,
      warning: store.warnings?.map(message => t(message)).join(' ') || null,
      platform: process.platform,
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

module.exports = { briefAction, createManagerWork, createPublicState, createStateBroadcaster, projectTerminalIds, terminalUsage, themedProjectImage };
