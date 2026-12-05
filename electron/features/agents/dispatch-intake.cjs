const { acceptDispatch, dispatchDirectory, dispatchKeyId, roomMessageOf } = require('./dispatch-events.cjs');
const { DispatchInbox } = require('./dispatch-inbox.cjs');
const { ownerDecisionsOf } = require('../../app/owner-decisions.cjs');
const { runLiveness } = require('../team/run-liveness.cjs');
const fs = require('node:fs');
const path = require('node:path');

const DISPATCH_EVENTS = ['dispatch-declared', 'dispatch-notice', 'dispatch-start', 'dispatch-routing', 'dispatch-rate', 'dispatch-steps', 'dispatch-end',
  'dispatch-receipt', 'dispatch-input', 'room-message'];
const ROLE_NOTICE_TIMEOUT = 30000;

function askStep(at, endedAt = null) {
  return { id: `ask:${at}`, at, endedAt, act: 'ask', phase: 'ask', status: endedAt === null ? 'running' : 'done',
    count: 1, area: null, phrase: null, check: null, items: [], said: null, detail: null };
}

// Main's intake for the dispatch-* events a session's event pipe carries, and the Codex account reports dispatched
// workers send. `deps` is the app shell (main.cjs), read on every call so its late values are current; these
// functions are among its members and reach each other through it too.
function createDispatchIntake(deps) {
  // Per local project, the newest account and quota a dispatched Codex worker's own app-server reported, as a limits
  // payload; it outlives the worker. SSH workers' accounts belong to their host's channel. Only this module writes it.
  const dispatchAccounts = new Map();
  const inboxes = new Map();
  const waitSequences = new WeakMap();
  const completionHolds = new WeakMap();
  const openAsks = new WeakMap();
  const lastAskAt = new WeakMap();

  function recordRunSteps(project, call, steps) {
    if (project.kind === 'ssh' || !call?.key || !Array.isArray(steps) || !steps.length) return false;
    const runId = call.key, cwd = call.cwd || project.path;
    const publish = result => {
      if (!result || result.available === false || !Number.isSafeInteger(result.revision)) return;
      deps.send?.('run-steps:changed', { runId, revision: result.revision, current: result.current ?? null });
    };
    // The app shell's memory host writes them on its own thread; the main thread never opens the database for steps.
    try {
      const result = deps.appendRunSteps?.(runId, steps, { project, cwd });
      if (result?.then) void result.then(publish, () => {});
      else publish(result);
    } catch {}
    return true;
  }

  function observeAskStep(project, call, at = (deps.now ?? Date.now)()) {
    if (!call?.dispatch || project.kind === 'ssh') return;
    const waiting = call.awaiting === 'owner' && !call.done, open = openAsks.get(call) || null;
    if (waiting && !open) {
      const startAt = Math.max(at, (lastAskAt.get(call) ?? -1) + 1);
      const step = askStep(startAt, null);
      lastAskAt.set(call, startAt);
      openAsks.set(call, step);
      recordRunSteps(project, call, [step]);
    } else if (!waiting && open) {
      openAsks.delete(call);
      recordRunSteps(project, call, [{ ...open, status: 'done', endedAt: Math.max(at, open.at) }]);
    }
  }

  function observeRoleWait(s, project, call) {
    if (!call || call.roomOwner || !deps.roleWaiting) return;
    const previous = waitSequences.get(call), ownerWait = call.awaiting === 'owner';
    if (ownerWait === (previous?.ownerWait ?? false)) return;
    const ownerWaitSequence = (previous?.ownerWaitSequence ?? 0) + Number(ownerWait);
    const event = { id: call.key, ownerWait, ownerWaitSequence };
    waitSequences.set(call, event);
    void deps.roleWaiting(s, project, event);
  }

  function holdRoleCompletion(s, project, calls) {
    const work = s.completionWork;
    if (!project.completionArmed || !work || calls.openDispatch?.().count !== 1) return;
    let hold = completionHolds.get(work);
    if (!hold) {
      hold = { state: work.state, count: 0 };
      completionHolds.set(work, hold);
      // Fold delivery into the existing pending-input check without adding a worker or an owner prompt.
      work.state = (snapshot, gates) => hold.state.call(work, snapshot, { ...gates, queued: true });
    }
    hold.count++;
    const timer = setTimeout(() => release(), ROLE_NOTICE_TIMEOUT);
    timer.unref?.();
    let released = false;
    function release(replay = true) {
      if (released) return;
      released = true;
      clearTimeout(timer);
      if (--hold.count) return;
      work.state = hold.state;
      completionHolds.delete(work);
      if (replay) deps.replayCompletion?.(project, deps.sessions.get(s.terminalId));
    }
    return release;
  }

  // Main binds this before launch, rebinds it on a terminal restart, and disposes it only when that terminal is removed.
  // A signed wake can also establish it. The periodic sweep does not depend on a surviving helper or wake.
  function bindDispatchInbox(s, project) {
    s = s.switchPreviousHost || s;
    let entry = inboxes.get(s.terminalId);
    if (!entry) {
      entry = { session: s, project, key: s.sessionKey };
      const bootstrap = s.bootstrapFile && (deps.runtimeDir ? path.join(deps.runtimeDir, `${s.terminalId}.json`) : s.bootstrapFile);
      entry.inbox = new DispatchInbox({ directory: project.kind !== 'ssh' && bootstrap ? dispatchDirectory(bootstrap) : null,
        projectId: s.terminalId, sessionKey: s.sessionKey,
        apply: (event, key) => applyDispatchEvent(entry.session, entry.project, { ...event, sessionKey: key }, key),
        refused: value => deps.dispatchRefused?.(value) });
      inboxes.set(s.terminalId, entry);
    } else if (entry.key !== s.sessionKey) {
      entry.delivery?.dispose();
      delete entry.delivery;
      delete entry.deliveryKey;
      entry.key = s.sessionKey; void entry.inbox.rotate(s.sessionKey);
    }
    entry.session = s; entry.project = project;
    const calls = deps.callsOf?.(s, project);
    if (calls) {
      calls.dispatchReplay = () => Promise.all([entry.inbox.sweep(), entry.delivery?.sweep()]);
      calls.dispatchEnded = () => deps.replayCompletion?.(entry.project, deps.sessions.get(s.terminalId));
    }
    return entry.inbox;
  }
  function disposeDispatchInbox(terminalId) {
    const entries = terminalId === undefined ? [...inboxes.values()] : [inboxes.get(terminalId)].filter(Boolean);
    for (const { inbox, delivery } of entries) {
      delivery?.dispose();
      inbox.dispose();
      if (!inbox.directory) continue;
      try {
        const parent = path.dirname(inbox.directory), root = fs.realpathSync(path.dirname(parent));
        const folder = fs.realpathSync(inbox.directory), expected = path.join(root, 'dispatch-outbox', path.basename(inbox.directory));
        if (path.basename(parent) === 'dispatch-outbox' && !path.relative(expected, folder)
          && !fs.lstatSync(parent).isSymbolicLink() && !fs.lstatSync(inbox.directory).isSymbolicLink()) fs.rmSync(folder, { recursive: true, force: true });
      } catch (error) { if (error.code !== 'ENOENT') inbox.refuse(null, 'dispatch.outbox_unreadable'); }
    }
    if (terminalId === undefined) inboxes.clear(); else inboxes.delete(terminalId);
  }

  function bindRoleDelivery(s, project, thread) {
    if (!project || project.kind === 'ssh' || !s.bootstrapFile || !thread) return;
    let entry = inboxes.get(s.terminalId);
    if (entry?.delivery && entry.thread === thread && entry.deliverySession === s.sessionKey) return;
    bindDispatchInbox(s, project);
    entry = inboxes.get(s.terminalId);
    const channel = deps.bindRoleConversation?.(s.bootstrapFile, s.agent, thread, s.inheritedRoleDelivery);
    if (!channel) return;
    delete s.inheritedRoleDelivery;
    s.roleDeliveryId = channel.id;
    entry.delivery?.dispose();
    entry.thread = thread;
    entry.deliverySession = s.sessionKey;
    entry.deliveryKey = dispatchKeyId(channel.key);
    entry.delivery = new DispatchInbox({ directory: path.join(channel.root, 'events'), projectId: s.terminalId,
      sessionKey: channel.key, recover: true,
      received: id => deps.hasRoleNotice?.(s.terminalId, { id, kind: 'finished' }),
      apply: (event, key) => applyDispatchEvent(entry.session, entry.project, { ...event, sessionKey: key }, key),
      refused: value => deps.dispatchRefused?.(value) });
    void entry.delivery.sweep();
  }

  // True when the event is a dispatch event, which ends its handling, whether or not the gate accepted it.
  function acceptDispatchEvent(s, project, event, acknowledge) {
    if (event.type !== 'dispatch-account' && !DISPATCH_EVENTS.includes(event.type)) return false;
    if (event.version === 1) {
      const standard = bindDispatchInbox(s, project), entry = inboxes.get(s.terminalId);
      const inbox = entry.deliveryKey === event.keyId ? entry.delivery : standard;
      void inbox.accept(event, acknowledge).then(result => {
        if (result.accepted) return inbox.sweep(event.id);
      }).catch(() => inbox.refuse(event, 'dispatch.outbox_unreadable'));
    } else applyDispatchEvent(s, project, event);
    return true;
  }
  function applyDispatchEvent(s, project, event, admissionKey) {
    const { callsOf, send, broadcast, rememberClaudeSource } = deps;
    if (event.type === 'room-message') {
      if (!admissionKey || event.projectId !== s.terminalId) return false;
      const message = roomMessageOf(event);
      return message ? deps.roomHost?.message(project, s, message) ?? false : false;
    }
    if (event.type === 'dispatch-account') {
      // An account report changes nothing the window state shows; the pane is told to read usage again. Only a call the
      // session knows can report.
      const accepted = acceptDispatch(s, event, callsOf(s, project), payload => observeDispatchAccount(project, payload), admissionKey);
      if (accepted) {
        send('agents:usage-changed', { projectId: project.id });
      }
      return accepted;
    }
    if (event.type === 'dispatch-steps') {
      if (project.kind === 'ssh') return false;
      return acceptDispatch(s, event, callsOf(s, project), (steps, call) => recordRunSteps(project, call, steps), admissionKey);
    }
    const calls = callsOf(s, project);
    const call = calls?.byId(`dispatch:${event.id}`);
    const ownerRun = call?.roomOwner ?? (['dispatch-declared', 'dispatch-start', 'dispatch-end'].includes(event.type)
      && deps.roomHost?.isOwnerRun(event.id, s));
    const ending = event.type === 'dispatch-end', notifyLead = ending && (!ownerRun || event.needsDecision || event.filesChangedCount > 0);
    const switchState = notifyLead && deps.nativeSessions?.switchState?.(s.terminalId);
    const nativeDelivery = s.nativeStructured || switchState?.fromAgent && switchState.phase !== 'stable';
    const canHold = nativeDelivery ? deps.roleEnded : deps.holdTerminalRoleCompletion;
    const release = notifyLead && canHold && call && !call.done && !call.reviewed ? holdRoleCompletion(s, project, calls) : undefined;
    const accepted = acceptDispatch(s, { ...event, roomOwner: ownerRun === true }, calls, undefined, admissionKey);
    if (!accepted) release?.(false);
    if (accepted) {
      if (event.type === 'dispatch-start' && project.kind !== 'ssh') {
        deps.memorySeat?.observeRoleLaunch?.(event.agent, event.requestedModel ?? event.declared?.model ?? event.model, event.unconfirmed !== true);
      }
      if (event.type === 'dispatch-start' || ending) deps.refreshMemberPresence?.();
      if (event.type === 'dispatch-start' && event.unconfirmed !== true) {
        if (event.agent === 'claude') rememberClaudeSource(event.sessionId, 'dispatch');
        try { deps.store?.queueRolePermissionsNotice?.(s.terminalId); } catch (error) { deps.report(error); }
      }
      if (notifyLead) {
        if (release && !nativeDelivery) deps.holdTerminalRoleCompletion(s, project, event.id, release);
        deps.roleEnded?.(s, project, event, nativeDelivery ? release : undefined);
      }
      if (!ownerRun && event.type === 'dispatch-start' || notifyLead) {
        void deps.pollTerminalRoles?.(s, project);
      }
      if (['dispatch-declared', 'dispatch-start', 'dispatch-end'].includes(event.type)) {
        const updated = calls.byId(`dispatch:${event.id}`);
        if (!ending) observeRoleWait(s, project, updated);
        observeAskStep(project, updated, ending ? (event.endedAt || (deps.now ?? Date.now)()) : (deps.now ?? Date.now)());
        if (ending && event.mentionsOwner === true) {
          ownerDecisionsOf(deps.sessions)?.observe(project, s.terminalId, {
            key: `role:handback:${event.id}`, at: event.endedAt || Date.now(), excerpt: event.ownerMentionExcerpt ?? '',
            speaker: { kind: 'agent', role: 'role', seatId: updated?.seat ?? null, seatName: updated?.seatName ?? null,
              agent: updated?.sourceAgent ?? null, model: updated?.model ?? null, runId: event.id },
          });
        }
        void deps.roomHost?.observe(project, s, updated, event)?.catch(deps.report);
      }
      broadcast();
    }
    return accepted;
  }
  function observeDispatchAccount(project, payload) {
    if (project.kind === 'ssh' || payload.observedAtMs < (dispatchAccounts.get(project.id)?.observedAtMs ?? -Infinity)) return false;
    dispatchAccounts.set(project.id, payload); return true;
  }
  // A planner in a terminal has no Codex session, so a dispatched worker's report is the pane's Codex reading — but only
  // where the project has none of its own: no running Codex session, and no account the project's read named, unless the
  // report names that same account. Another account's report never displaces the project's. Old reports read as stale.
  function dispatchReading(projectId, account, staleAfterMs) {
    const { liveHost } = deps;
    const payload = dispatchAccounts.get(projectId), named = account?.connection?.scopeId;
    if (!payload || liveHost(projectId, 'codex') || named && payload.accountScopeId !== named) return null;
    if (payload.state !== 'ready' || Date.now() - payload.observedAtMs <= staleAfterMs) return payload;
    return Object.defineProperty({ ...payload, state: 'stale' }, 'accountConnection', { value: payload.accountConnection });
  }
  function clearDispatchAccount(projectId) { dispatchAccounts.delete(projectId); }

  // The called models belong to the terminal session, so workers dispatched from a plain shell, or before the agent
  // restarts, stay visible; the agent's usage meter shares them while it runs.
  function callsOf(s, project) {
    if (s.switchPreviousHost) return callsOf(s.switchPreviousHost, project);
    const { AgentCalls, sessions, scheduleState, send, os, claudeConfigDir, sameDirectory, fs: files = fs } = deps;
    const id = s.terminalId;
    const calls = s.calls || AgentCalls.forTerminal(sessions, id, () => {
      const current = () => sessions.get(id);
      return new AgentCalls({ terminalId: id, changed: () => scheduleState(), finished: s.recordRun, local: project.kind !== 'ssh', facts: deps.runFacts,
        readDispatchReceipt: (call, alive) => deps.readRoleReceipt?.(call.cwd, call.key, alive === false ? current()?.bootstrapFile : undefined),
        awaitingChanged: call => {
          const session = current(), active = session?.switchPreviousHost || session;
          if (!active) return;
          observeRoleWait(active, project, call);
          observeAskStep(project, call);
          void deps.roomHost?.observe(project, active, call, { readReceipt: () => deps.readRoleReceipt?.(call.cwd, call.key) })?.catch(deps.report);
        },
        roles: () => (current()?.remoteConnection || current()?.terminal)?.appliedRouting?.roles ?? deps.routing?.sessionRoles?.(project.id) ?? null,
        dispatchAlive: async call => {
          if (project.kind === 'ssh') return null;
          const location = await deps.loadTeamLocator().locateTeam(project.path, { details: true });
          if (location?.status === 'outside_git') return AgentCalls.alive(call.helperPid);
          if (!/^[a-f\d-]{36}$/i.test(call.key)) return null;
          return runLiveness(location?.team?.board, call.key, { files, isAlive: AgentCalls.alive,
            validate: entry => typeof entry.cwd === 'string' && path.resolve(entry.cwd) === path.resolve(call.cwd) });
        },
        dispatchLost: async event => {
          const call = calls.byId(`dispatch:${event.id}`);
          let receipt;
          try { receipt = await deps.readRoleReceipt?.(call.cwd, event.id); } catch { /* The signed outbox already had a chance to replay. */ }
          if (calls.byId(`dispatch:${event.id}`) !== call || call?.done) return false;
          const end = receipt?.ended;
          if (end?.agent) {
            const { reason, exitCode, stoppedBy, detail } = end;
            event = { ...event, reason, exitCode, stoppedBy, detail, endedAt: receipt.endedAt ?? end.at };
          }
          else {
            const stored = await deps.readLeadHandback?.(current(), project, event.id);
            if (stored?.state === 'ended') event = { ...event, reason: stored.reason, exitCode: stored.exitCode,
              detail: stored.detail, stoppedBy: stored.stoppedBy, endedAt: Date.parse(stored.endedAt) };
          }
          const session = current(), active = session?.switchPreviousHost || session;
          if (!active || active.calls !== calls) return calls.dispatch(event);
          return applyDispatchEvent(active, project, { ...event, projectId: active.terminalId, sessionKey: active.sessionKey }, active.sessionKey);
        },
        codexHome: () => current()?.codexHome || current()?.usageEnv?.CODEX_HOME || path.join(os.homedir(), '.codex'),
        claudeHome: () => current()?.usageEnv?.CLAUDE_CONFIG_DIR || claudeConfigDir(),
        feedChanged: event => { if (current()?.calls === calls) send('terminal:subagent-feed', { terminalId: id, ...event }); } });
    });
    if (s.nativeStructured && calls.setFolder === AgentCalls.prototype.setFolder) {
      const setFolder = calls.setFolder.bind(calls);
      // Keep this guard when the native tracker returns to a terminal host, including trackers retained from an earlier terminal.
      calls.setFolder = folder => { if (!sameDirectory(folder, calls.folder)) setFolder(folder); };
    }
    return s.calls = calls;
  }
  // An owner intervention's target, from the call the terminal's own tracker holds: never from the renderer. The planner
  // binding is the terminal session together with its CLI conversation, so a replaced conversation is never written to.
  function resolveIntervention(terminalId, callId) {
    const { sessions, store } = deps;
    const session = sessions.get(terminalId), s = session?.switchPreviousHost || session;
    const project = store.findTerminal(terminalId)?.project, call = s?.calls?.byId(callId);
    if (!s?.sessionId || !project || !call) return null;
    return { terminalId, callId, parentSessionId: `${s.plannerSessionId || s.sessionId}:${s.claudeSessionId || s.rootThreadId || s.reportedThreadId || ''}`,
      confirmed: !call.unconfirmed, done: !!call.done, title: call.title, route: call.dispatch ? 'dispatch' : 'parent', projectPath: project.path,
      ...(call.dispatch ? { local: project.kind !== 'ssh', runId: callId.slice('dispatch:'.length), cwd: call.cwd } : {}) };
  }
  function dispatchedOnly(s) {
    const calls = s?.calls?.snapshot(null) || [];
    return calls.length ? { provider: null, context: null, round: null, total: null, limits: [], calls } : null;
  }

  function waitStuckRole(projectId, id) {
    if (typeof projectId !== 'string' || typeof id !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) {
      throw new Error('无效的角色运行。');
    }
    for (const [terminalId, session] of deps.sessions) {
      if (deps.store.findTerminal(terminalId)?.project.id !== projectId) continue;
      const calls = (session.switchPreviousHost || session).calls;
      if (calls?.waitStuckRole(id)) return;
    }
    throw new Error('这次运行已变化，请重新打开。');
  }

  function settleRoleDelivery(terminalId, id) { return inboxes.get(terminalId)?.delivery?.sweep(id); }
  return { acceptDispatchEvent, dispatchReading, clearDispatchAccount, bindDispatchInbox, bindRoleDelivery, disposeDispatchInbox, settleRoleDelivery,
    callsOf, dispatchedOnly, resolveIntervention, waitStuckRole };

}

function reportDispatchRefusal({ code, id }, logger = console) {
  logger.warn('Dispatch event refused:', code, id || '');
}

module.exports = { createDispatchIntake, reportDispatchRefusal };
