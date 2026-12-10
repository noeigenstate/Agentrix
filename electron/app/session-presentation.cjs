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

// A mode note waits for the owner's next message while the conversation has none; a change of a conductor's roles always waits for
// it, so a running turn is never stopped for it. `told` keeps the roles' line each conversation was last told (routing teamChange).
function createPendingModeNotes(host) {
  const pending = new Map(), teams = new Map(), told = new Map();
  const sameSession = (s, projectId, key) => !!s?.nativeStructured && s.status !== 'exited' && s.projectId === projectId && conversationKey(s) === key;
  const project = projectId => host.store?.projects?.find(item => item.id === projectId);
  const known = (s, key) => told.get(s.terminalId)?.key === key ? told.get(s.terminalId).team : undefined;
  // The mode a conversation was just told carries its roles as they are now.
  const toldMode = (s, item) => {
    const key = conversationKey(s), change = key && host.routing?.teamChange?.(item, key, null);
    if (change) told.set(s.terminalId, { key, team: change.team }); else told.delete(s.terminalId);
  };
  const sendable = (s, text) => host.adapterOf?.(s.agent)?.notes?.message?.(text)?.send ?? text;
  return {
    defer(s, item) {
      const key = conversationKey(s);
      if (key) { pending.set(s.terminalId, { projectId: item.id, key }); teams.delete(s.terminalId); }
    },
    told: toldMode,
    // The owner changed the roles of a conductor whose mode stayed: the new line rides the next message, unless a mode note waits.
    team(s, item) {
      const key = conversationKey(s);
      if (!key || pending.has(s.terminalId)) return;
      const before = known(s, key), change = host.routing?.teamChange?.(item, key, before);
      if (!change) { told.delete(s.terminalId); teams.delete(s.terminalId); return; }
      if (change.note) { teams.set(s.terminalId, { projectId: item.id, key, team: change.team, text: change.note }); return; }
      teams.delete(s.terminalId);
      if (before === undefined) told.set(s.terminalId, { key, team: change.team });
    },
    forget(terminalId) { pending.delete(terminalId); teams.delete(terminalId); },
    claim(projectId, terminalId) {
      const entry = pending.get(terminalId), team = teams.get(terminalId);
      if (!entry && !team) return null;
      pending.delete(terminalId); teams.delete(terminalId);
      const s = host.sessions.get(terminalId), item = project(projectId);
      if (!item) return null;
      if (entry) {
        if (!sameSession(s, projectId, entry.key) || !host.routing?.modeNote) return null;
        const sendText = sendable(s, host.routing.modeNote(item, entry.key, s.agent, false));
        if (!sendText) return null;
        toldMode(s, item);
        return {
          text: sendText,
          restore() {
            if (!pending.has(terminalId) && sameSession(host.sessions.get(terminalId), projectId, entry.key)) pending.set(terminalId, entry);
          },
        };
      }
      if (!sameSession(s, projectId, team.key)) return null;
      const sendText = sendable(s, team.text);
      if (!sendText) return null;
      const before = told.get(terminalId);
      told.set(terminalId, { key: team.key, team: team.team });
      return {
        text: sendText,
        restore() {
          if (teams.has(terminalId) || !sameSession(host.sessions.get(terminalId), projectId, team.key)) return;
          teams.set(terminalId, team);
          if (before) told.set(terminalId, before); else told.delete(terminalId);
        },
      };
    },
  };
}

// What a routing save changes in the sessions already running. `host` is the app shell (main.cjs), read on every call.
function createSessionPresentation(host) {
  const modes = createPendingModeNotes(host);
  const deliverMode = (s, project, leaving, notify) => {
    if (leaving || hasConversation(host, s)) { modes.forget(s.terminalId); modes.told(s, project); notify(); }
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
      const elsewhere = !!nativeSessions?.reconcileLead && s.cliActive && !!s.agent && !!info?.leadAgent && info.leadAgent !== s.agent;
      const moving = elsewhere && (savedProjectId === project.id || leadMoves.has(project.id) && launched?.configuredLead === s.agent);
      const state = nativeSessions?.switchState?.(s.terminalId) || s.switchState;
      const changing = state?.fromAgent && state.phase !== 'stable' && state.fromAgent !== state.toAgent;
      const retry = savedProjectId === project.id && state?.outcome === 'failed' && state.fromAgent === s.agent
        && state.toAgent === info?.leadAgent;
      if (changing || moving || retry) {
        if (!reconcile.has(project.id)) reconcile.set(project.id, new Set());
        if (moving) reconcile.get(project.id).add(s.terminalId);
      }
      const lead = nativeSessions && owns(s.agent) && routing.leadOptions(project.id, s.agent, { remote: !!remoteSeat });
      if (lead) nativeSessions.applyRouting(s.terminalId, { model: lead.model, effort: lead.effort, fast: lead.fast ?? false }).catch(report);
      if (project.kind === 'ssh') {
        const remote = s.remoteConnection;
        if (remote?.request && !remote.closed) {
          const refresh = { seatsMap: routing.dispatchSeats(project.id) ?? {}, conductor: info?.conductor === true };
          // A guide too large for the channel is left out: the seats still apply, and a role whose card is missing says so.
          let guide = null;
          try { guide = routing.remoteGuide?.(project.id, s.agent) ?? null; } catch (error) { report(error); }
          const update = refreshRemoteRouting(remote, refresh, info, {
            guide,
            bound: () => sessions.get(s.terminalId) === s && s.remoteConnection === remote,
            changed: modeChanged => {
              if (modeChanged && s.cliActive) deliverMode(s, project, false, () => tellRemoteRouting(s, project, true));
              else if (s.cliActive) modes.team(s, project);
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
          } else if (s.cliActive && !moving && !changing) modes.team(s, project);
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
