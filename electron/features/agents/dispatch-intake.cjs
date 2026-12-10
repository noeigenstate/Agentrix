const { acceptDispatch, dispatchDirectory, dispatchKeyId, roomMessageOf } = require('./dispatch-events.cjs');
const { DispatchInbox } = require('./dispatch-inbox.cjs');
const { ownerDecisionsOf } = require('../../app/owner-decisions.cjs');
const { runLiveness } = require('../team/run-liveness.cjs');
const fs = require('node:fs');
const path = require('node:path');

const DISPATCH_EVENTS = ['dispatch-declared', 'dispatch-notice', 'dispatch-start', 'dispatch-routing', 'dispatch-rate', 'dispatch-steps', 'dispatch-end',
  'dispatch-receipt', 'dispatch-input', 'room-message'];
const ROLE_NOTICE_TIMEOUT = 30000;
// What a run's end says when its SSH channel went away: the words the server's helper records for the same end (integration/dispatch.cjs onHangup).
const CONNECTION_GONE = 'SSH 连接已断开，角色已在远端结束。';

// Main's intake for the dispatch-* events a session's event pipe carries, and the Codex account reports dispatched
// workers send. `deps` is the app shell (main.cjs), read on every call so its late values are current; these
// functions are among its members and reach each other through it too.
function createDispatchIntake(deps) {
  // Per local project, the newest account and quota a dispatched Codex worker's own app-server reported, as a limits
  // payload; it outlives the worker. SSH workers' accounts belong to their host's channel. Only this module writes it.
  const dispatchAccounts = new Map();
  const inboxes = new Map();
  const completionHolds = new WeakMap();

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
    // Main names the new session's id on the record right after this (terminal-events/shell-events.cjs).
    if (s.nativeStructured && heldEnds.has(s.terminalId)) queueMicrotask(() => tellHeldEnds(s));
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
    // A run the lead passed through answers the owner: the lead is told of its end only when it leaves a decision, changed files
    // out of scope or did not finish cleanly. One the owner started also tells the lead of the files it changed.
    // Over SSH the lead's record of it stays on the server: the run's signed declaration says it instead.
    const passThrough = event.type === 'dispatch-end' && !ownerRun
      && (project.kind === 'ssh' ? call?.toOwner === true : deps.roomHost?.isPassThrough?.(event.id, s) === true);
    const ending = event.type === 'dispatch-end', notifyLead = ending && (passThrough
      ? event.needsDecision === true || event.reason !== 'exit' || event.outOfScopeCount > 0
      : !ownerRun || event.needsDecision || event.filesChangedCount > 0);
    const release = notifyLead && deps.roleEnded && call && !call.done && !call.reviewed ? holdRoleCompletion(s, project, calls) : undefined;
    const accepted = acceptDispatch(s, { ...event, roomOwner: ownerRun === true }, calls, undefined, admissionKey);
    if (!accepted) release?.(false);
    if (accepted) {
      if (event.type === 'dispatch-declared') followChannel(s, project, calls, event.id);
      if (event.type === 'dispatch-start' && project.kind !== 'ssh') {
        deps.memberAvailability?.observeRoleLaunch(event.agent, event.requestedModel ?? event.declared?.model ?? event.model, event.unconfirmed !== true);
      }
      if (event.type === 'dispatch-start' || ending) deps.refreshMemberPresence?.();
      if (event.type === 'dispatch-start' && event.unconfirmed !== true) {
        if (event.agent === 'claude') rememberClaudeSource(event.sessionId, 'dispatch');
        try { deps.store?.queueRolePermissionsNotice?.(s.terminalId); } catch (error) { deps.report(error); }
      }
      if (notifyLead) deps.roleEnded?.(s, project, event, release);
      if (['dispatch-declared', 'dispatch-start', 'dispatch-end'].includes(event.type)) {
        const updated = calls.byId(`dispatch:${event.id}`);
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
  // An SSH pane's roles run over the pane's channel, and the server's worker ends them with it. When that channel goes away, each
  // run it carried that has not ended is ended as a local run whose helper died is (AgentCalls readModels), through the same
  // path, so the pane shows it ended and the lead is told. A lead whose pane is restarting or reconnecting is told once its
  // session is back (bindDispatchInbox); the run is recorded ended at once.
  const carried = new WeakMap(), heldEnds = new Map();
  function followChannel(s, project, calls, key) {
    const channel = s.remoteConnection, terminalId = s.terminalId;
    if (project.kind !== 'ssh' || !channel?.onExit) return;
    let runs = carried.get(channel);
    if (!runs) {
      carried.set(channel, runs = new Set());
      channel.onExit(() => { for (const run of runs) void endCarried(terminalId, project, calls, run).catch(deps.report); });
    }
    runs.add(key);
    if (channel.exited) void endCarried(terminalId, project, calls, key).catch(deps.report);
  }
  async function endCarried(terminalId, project, calls, key) {
    const call = calls.byId(`dispatch:${key}`);
    if (!call || call.done || call.reviewed) return;
    const event = { type: 'dispatch-end', id: key, reason: 'killed', stoppedBy: 'connection', detail: CONNECTION_GONE, exitCode: null,
      model: call.model, effort: call.effort, fast: call.fast, endedAt: Date.now(), outputTokens: null, activeMs: null };
    const lead = deps.sessions.get(terminalId);
    if (lead?.nativeStructured && lead.status !== 'exited' && callsOf(lead, project) === calls && calls.dispatchLost) return void await calls.dispatchLost(event);
    calls.dispatch(event);
    heldEnds.set(terminalId, [...heldEnds.get(terminalId) ?? [], { project, event, call, tell: !call.roomOwner }]);
  }
  function tellHeldEnds(s) {
    if (deps.sessions.get(s.terminalId) !== s || !s.nativeRuntimeSessionId || !heldEnds.has(s.terminalId)) return;
    const held = heldEnds.get(s.terminalId);
    heldEnds.delete(s.terminalId);
    for (const { project, event, call, tell } of held) {
      if (tell) deps.roleEnded?.(s, project, event);
      // The room's line for the run is drawn ended as well: it is the session's room that shows it.
      void deps.roomHost?.observe(project, s, call, event)?.catch(deps.report);
    }
  }
  function observeDispatchAccount(project, payload) {
    if (project.kind === 'ssh' || payload.observedAtMs < (dispatchAccounts.get(project.id)?.observedAtMs ?? -Infinity)) return false;
    dispatchAccounts.set(project.id, payload); return true;
  }
  // A dispatched worker's report is the pane's Codex reading — but only where the project has none of its own: no running Codex session, and no account the project's read named, unless the
  // report names that same account. Another account's report never displaces the project's. Old reports read as stale.
  function dispatchReading(projectId, account, staleAfterMs) {
    const { liveHost } = deps;
    const payload = dispatchAccounts.get(projectId), named = account?.connection?.scopeId;
    if (!payload || liveHost(projectId, 'codex') || named && payload.accountScopeId !== named) return null;
    if (payload.state !== 'ready' || Date.now() - payload.observedAtMs <= staleAfterMs) return payload;
    return Object.defineProperty({ ...payload, state: 'stale' }, 'accountConnection', { value: payload.accountConnection });
  }
  function clearDispatchAccount(projectId) { dispatchAccounts.delete(projectId); }

  // The called models belong to the pane, so workers dispatched before the lead restarts stay visible; the lead's usage
  // shares them while it runs.
  function callsOf(s, project) {
    const { AgentCalls, sessions, scheduleState, send, os, claudeConfigDir, sameDirectory, fs: files = fs } = deps;
    const id = s.terminalId;
    const calls = s.calls || AgentCalls.forTerminal(sessions, id, () => {
      const current = () => sessions.get(id);
      return new AgentCalls({ terminalId: id, changed: () => scheduleState(), finished: s.recordRun, local: project.kind !== 'ssh', facts: deps.runFacts,
        readDispatchReceipt: (call, alive) => deps.readRoleReceipt?.(call.cwd, call.key, alive === false ? current()?.bootstrapFile : undefined),
        roles: () => current()?.remoteConnection?.appliedRouting?.roles ?? deps.routing?.sessionRoles?.(project.id) ?? null,
        conductor: () => (current()?.remoteConnection?.appliedRouting?.conductor ?? deps.routing?.seatsInfo?.(project.id)?.conductor) === true,
        dispatchAlive: async call => {
          if (project.kind === 'ssh') return null;
          const location = await deps.loadTeamLocator().locateTeam(project.path, { details: true });
          if (location?.status === 'outside_git') return AgentCalls.alive(call.helperPid);
          if (!/^[a-f\d-]{36}$/i.test(call.key)) return null;
          return runLiveness(location?.team?.board, call.key, { files, isAlive: AgentCalls.alive,
            validate: entry => typeof entry.cwd === 'string' && path.resolve(entry.cwd) === path.resolve(call.cwd) });
        },
        // Over SSH the server reads the helper and its receipt; the pane's own check brings its end.
        remoteDispatch: project.kind === 'ssh' ? call => {
          const remote = current()?.remoteConnection;
          if (!remote || remote.closed || !/^[a-f\d-]{36}$/i.test(call.key) || typeof call.cwd !== 'string') return null;
          return remote.request('dispatch-run', { runId: call.key, cwd: call.cwd }, { timeout: 10000 });
        } : null,
        dispatchLost: async event => {
          const call = calls.byId(`dispatch:${event.id}`);
          let receipt;
          try { if (project.kind !== 'ssh') receipt = await deps.readRoleReceipt?.(call.cwd, event.id); } catch { /* The signed outbox already had a chance to replay. */ }
          if (calls.byId(`dispatch:${event.id}`) !== call || call?.done) return false;
          const end = receipt?.ended;
          if (end?.agent) {
            const { reason, exitCode, stoppedBy, detail } = end;
            event = { ...event, reason, exitCode, stoppedBy, detail, endedAt: receipt.endedAt ?? end.at };
          }
          else if (event.stoppedBy !== 'connection') {
            const stored = await deps.readLeadHandback?.(current(), project, event.id);
            if (stored?.state === 'ended') event = { ...event, reason: stored.reason, exitCode: stored.exitCode,
              detail: stored.detail, stoppedBy: stored.stoppedBy, endedAt: Date.parse(stored.endedAt) };
          }
          const active = current();
          if (!active || active.calls !== calls) return calls.dispatch(event);
          return applyDispatchEvent(active, project, { ...event, projectId: active.terminalId, sessionKey: active.sessionKey }, active.sessionKey);
        },
        codexHome: () => current()?.codexHome || current()?.usageEnv?.CODEX_HOME || path.join(os.homedir(), '.codex'),
        claudeHome: () => current()?.usageEnv?.CLAUDE_CONFIG_DIR || claudeConfigDir(),
        feedChanged: event => { if (current()?.calls === calls) send('terminal:subagent-feed', { terminalId: id, ...event }); } });
    });
    if (s.nativeStructured && calls.setFolder === AgentCalls.prototype.setFolder) {
      const setFolder = calls.setFolder.bind(calls);
      // A native lead reports its folder on every turn; the same folder must not reset the tracker.
      calls.setFolder = folder => { if (!sameDirectory(folder, calls.folder)) setFolder(folder); };
    }
    return s.calls = calls;
  }
  // An owner intervention's target, from the call the terminal's own tracker holds: never from the renderer. The planner
  // binding is the terminal session together with its CLI conversation, so a replaced conversation is never written to.
  function resolveIntervention(terminalId, callId) {
    const { sessions, store } = deps;
    const s = sessions.get(terminalId);
    const project = store.findTerminal(terminalId)?.project, call = s?.calls?.byId(callId);
    if (!s?.sessionId || !project || !call) return null;
    return { terminalId, callId, parentSessionId: `${s.plannerSessionId || s.sessionId}:${s.claudeSessionId || s.rootThreadId || s.reportedThreadId || ''}`,
      confirmed: !call.unconfirmed, done: !!call.done, title: call.title, route: call.dispatch ? 'dispatch' : 'parent', projectPath: project.path,
      ...(call.dispatch ? { local: project.kind !== 'ssh', runId: callId.slice('dispatch:'.length), cwd: call.cwd, agent: call.sourceAgent } : {}) };
  }
  // The owner's stop, intervention, launch, writer check and receipt read for a role of an SSH project, over the pane's own channel.
  function stopRemoteRun(target) {
    const remote = deps.sessions.get(target.terminalId)?.remoteConnection;
    if (!remote || remote.closed) return Promise.resolve({ status: 'rejected', reason: 'connection_closed' });
    return remote.request('dispatch-stop', { runId: target.runId, cwd: target.cwd }, { timeout: 16000 });
  }
  function interveneRemoteRun(target, control) {
    const remote = deps.sessions.get(target.terminalId)?.remoteConnection;
    if (!remote || remote.closed) return Promise.resolve({ status: 'unknown' });
    if (!control?.room?.ownerMessageId) return Promise.resolve({ status: 'rejected', reason: 'invalid_message_id' });
    const payload = {
      runId: target.runId, cwd: target.cwd, controlId: control.id, text: control.text,
      messageId: control.room.ownerMessageId,
    };
    return remote.request('dispatch-intervene', payload, { timeout: 16000 });
  }
  function launchRemoteRun(terminalId, payload) {
    const remote = deps.sessions.get(terminalId)?.remoteConnection;
    if (!remote || remote.closed || !remote.connected) return Promise.resolve({ status: 'offline', reason: 'ssh' });
    return remote.request('dispatch-launch', payload, { timeout: 75000, timeoutMessage: '启动远程角色超时，请重试。' });
  }
  function readRemoteWriters(terminalId, cwd) {
    const remote = deps.sessions.get(terminalId)?.remoteConnection;
    if (!remote || remote.closed || !remote.connected) return Promise.resolve({ uncertain: true });
    const targetCwd = typeof cwd === 'string' && cwd.startsWith('/') ? cwd : remote.info?.cwd || remote.info?.root;
    if (!targetCwd) return Promise.resolve({ uncertain: true });
    return remote.request('dispatch-writers', { cwd: targetCwd }, { timeout: 10000 }).catch(() => ({ uncertain: true }));
  }
  async function readRemoteReceipt(terminalId, cwd, runId) {
    const remote = deps.sessions.get(terminalId)?.remoteConnection;
    if (!remote || remote.closed || !/^[a-f\d-]{36}$/i.test(runId) || typeof cwd !== 'string') return null;
    const result = await remote.request('dispatch-run', { runId, cwd }, { timeout: 10000 }).catch(() => null);
    const receipt = result?.receipt;
    if (!receipt || typeof receipt !== 'object') return null;
    const session = typeof receipt.startedSession === 'string' && receipt.startedSession && receipt.startedSession.length <= 160
      ? receipt.startedSession : receipt.started?.session;
    return session && !receipt.started ? { ...receipt, started: { session } } : receipt;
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
      const calls = session.calls;
      if (calls?.waitStuckRole(id)) return;
    }
    throw new Error('这次运行已变化，请重新打开。');
  }

  function settleRoleDelivery(terminalId, id) { return inboxes.get(terminalId)?.delivery?.sweep(id); }
  return { acceptDispatchEvent, dispatchReading, clearDispatchAccount, bindDispatchInbox, bindRoleDelivery, disposeDispatchInbox, settleRoleDelivery,
    callsOf, dispatchedOnly, resolveIntervention, stopRemoteRun, interveneRemoteRun, launchRemoteRun, readRemoteWriters, readRemoteReceipt, waitStuckRole };

}

function reportDispatchRefusal({ code, id }, logger = console) {
  logger.warn('Dispatch event refused:', code, id || '');
}

module.exports = { createDispatchIntake, reportDispatchRefusal };
