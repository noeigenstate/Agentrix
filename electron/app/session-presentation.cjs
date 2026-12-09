const conversationKey = s => s.skillSessionId || s.nativeSpec?.skillSessionId || s.sessionId;

function snapshotHasConversation(snapshot) {
  if (!snapshot) return null;
  if (snapshot.hasEarlier || ['running', 'waiting'].includes(snapshot.state)) return true;
  return Array.isArray(snapshot.events) && snapshot.events.some(event =>
    event.type === 'turn.started'
    || event.type === 'turn.completed'
    || event.type === 'context.compacted'
    || event.type === 'item.dropped'
    || event.type === 'item.upsert' && event.payload?.content?.unsent !== true
    || event.type === 'input.receipt' && ['queued', 'delivered', 'consumed', 'unknown'].includes(event.payload?.status));
}

function hasConversation(host, s) {
  const readSnapshot = host.nativeSessions?.snapshot;
  if (typeof readSnapshot !== 'function') return true;
  let snapshot = null;
  try { snapshot = readSnapshot(s.terminalId); } catch { return true; }
  if (snapshotHasConversation(snapshot) !== false) return true;
  // Local Claude Code resumes lazily without replaying history into the router stream, and leaves spec.providerSessionId
  // null for fresh and /new conversations (unlike Codex and Antigravity, which define newConversationIdentity).
  const policy = host.adapterOf?.(s.agent)?.nativePolicy;
  return !policy?.newConversationIdentity && !!s.nativeSpec?.providerSessionId;
}

function createPendingModeNotes(host) {
  const pending = new Map();
  const sameSession = (s, projectId, key) => !!s?.nativeStructured && s.status !== 'exited' && s.projectId === projectId && conversationKey(s) === key;
  return {
    defer(s, project) {
      const key = conversationKey(s);
      if (key) pending.set(s.terminalId, { projectId: project.id, key });
    },
    forget(terminalId) { pending.delete(terminalId); },
    claim(projectId, terminalId) {
      const entry = pending.get(terminalId);
      if (!entry) return null;
      pending.delete(terminalId);
      const s = host.sessions.get(terminalId);
      if (!sameSession(s, projectId, entry.key)) return null;
      const project = host.store?.projects?.find(item => item.id === projectId);
      if (!project || !host.routing?.modeNote) return null;
      const text = host.routing.modeNote(project, entry.key, s.agent, false);
      const sendText = host.adapterOf?.(s.agent)?.notes?.message?.(text)?.send ?? text;
      if (!sendText) return null;
      return {
        text: sendText,
        restore() {
          if (!pending.has(terminalId) && sameSession(host.sessions.get(terminalId), projectId, entry.key)) pending.set(terminalId, entry);
        },
      };
    },
  };
}

// What a routing save changes in the sessions already running. `host` is the app shell (main.cjs), read on every call.
function createSessionPresentation(host) {
  const modes = createPendingModeNotes(host);
  const deliverMode = (s, project, leaving, notify) => {
    if (leaving || hasConversation(host, s)) { modes.forget(s.terminalId); notify(); }
    else modes.defer(s, project);
  };

  // A routing save reaches every running native lead: its model, its mode and the seats its role tools read.
  function refreshRoutingNotes(leadMoves = new Set(), savedProjectId) {
    const { sessions, store, nativeSessions, routing, report, refreshRemoteRouting, tellRemoteRouting, send, t,
      updateDispatchSeats, updateBootstrapMode, tellMode, adapterOf, updateBootstrapLead } = host;
    const remoteWrites = [], reconcile = new Map();
    for (const s of sessions.values()) {
      if (s.status === 'exited' || !s.nativeStructured) continue;
      const project = store.projects.find(project => project.id === s.projectId);
      if (!project) continue;
      const remoteSeat = project.kind === 'ssh' && adapterOf(s.agent)?.nativePolicy?.rememberModelOptions;
      const info = routing.seatsInfo(project.id);
      // The orchestrator seat is the lead's CLI and model in either mode: nothing else can change them (a /model in the
      // conversation is refused), so a seat that did not reach the running lead would leave the settings and the session apart.
      // A lead on the seat's CLI takes its model; one on another CLI moves there, below.
      const owns = agent => info?.leadAgent === agent;
      const launched = routing.sessionSnapshot?.(project.id, s.skillSessionId || s.nativeSpec?.sessionId || s.sessionId);
      // It moves when the seat changed to another CLI under it, or when the owner saves this project's routing while it runs on
      // another CLI than the seat's. A pane merely restored on its own CLI stays there until then: nothing moves at startup.
      const elsewhere = !!nativeSessions?.reconcileLead && project.kind !== 'ssh' && s.cliActive && !!s.agent && !!info?.leadAgent && info.leadAgent !== s.agent;
      const moving = elsewhere && (savedProjectId === project.id || leadMoves.has(project.id) && launched?.configuredLead === s.agent);
      const state = nativeSessions?.switchState?.(s.terminalId) || s.switchState;
      const changing = state?.fromAgent && state.phase !== 'stable' && state.fromAgent !== state.toAgent;
      const retry = savedProjectId === project.id && state?.outcome === 'failed' && state.fromAgent === s.agent
        && state.toAgent === info?.leadAgent;
      if (project.kind !== 'ssh' && (changing || moving || retry)) {
        if (!reconcile.has(project.id)) reconcile.set(project.id, new Set());
        if (moving) reconcile.get(project.id).add(s.terminalId);
      }
      const lead = nativeSessions && owns(s.agent) && routing.leadOptions(project.id, s.agent, { remote: !!remoteSeat });
      if (lead) nativeSessions.applyRouting(s.terminalId, { model: lead.model, effort: lead.effort, fast: lead.fast ?? false }).catch(report);
      if (project.kind === 'ssh') {
        const remote = s.remoteConnection;
        if (remote?.request && !remote.closed) {
          const refresh = { seatsMap: routing.dispatchSeats(project.id) ?? {}, conductor: info?.conductor === true };
          const update = refreshRemoteRouting(remote, refresh, info, {
            bound: () => sessions.get(s.terminalId) === s && s.remoteConnection === remote,
            changed: modeChanged => {
              if (modeChanged && s.cliActive) deliverMode(s, project, false, () => tellRemoteRouting(s, project, true));
              send('routing:changed');
            },
            failed: () => report(new Error(t('远程请求失败。'))),
          });
          if (update) remoteWrites.push(update);
        }
        continue;
      }
      if (s.bootstrapFile) {
        try {
          updateDispatchSeats(s.bootstrapFile, routing.dispatchSeats(project.id) ?? {});
          if (updateBootstrapMode(s.bootstrapFile, info?.conductor) && s.cliActive) {
            const leaving = !!(moving || changing);
            deliverMode(s, project, leaving, () => tellMode(s, project, leaving));
          }
        } catch (error) { report(error); }
        if (lead && adapterOf(s.agent)?.nativePolicy?.bootstrapLead) {
          try { updateBootstrapLead(s.bootstrapFile, lead); } catch (error) { report(error); }
        }
      }
    }
    for (const [projectId, terminals] of reconcile) nativeSessions?.reconcileLead?.(projectId, terminals).catch(report);
    return remoteWrites.length ? Promise.allSettled(remoteWrites) : null;
  }

  return { refreshRoutingNotes, claimModeNote: modes.claim, forgetModeNote: modes.forget };
}

module.exports = { createSessionPresentation };
