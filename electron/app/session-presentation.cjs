// What a routing save changes in the sessions already running. `host` is the app shell (main.cjs), read on every call.
function createSessionPresentation(host) {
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
            changed: modeChanged => { tellRemoteRouting(s, project, modeChanged); send('routing:changed'); },
            failed: () => report(new Error(t('远程请求失败。'))),
          });
          if (update) remoteWrites.push(update);
        }
        continue;
      }
      if (s.bootstrapFile) {
        try {
          updateDispatchSeats(s.bootstrapFile, routing.dispatchSeats(project.id) ?? {});
          if (updateBootstrapMode(s.bootstrapFile, info?.conductor) && s.cliActive) tellMode(s, project, !!(moving || changing));
        } catch (error) { report(error); }
        if (lead && adapterOf(s.agent)?.nativePolicy?.bootstrapLead) {
          try { updateBootstrapLead(s.bootstrapFile, lead); } catch (error) { report(error); }
        }
      }
    }
    for (const [projectId, terminals] of reconcile) nativeSessions?.reconcileLead?.(projectId, terminals).catch(report);
    return remoteWrites.length ? Promise.allSettled(remoteWrites) : null;
  }

  return { refreshRoutingNotes };
}

module.exports = { createSessionPresentation };
