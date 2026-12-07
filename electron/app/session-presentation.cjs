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
      // Routing sets a lead's model only in conductor mode and only when the orchestrator seat is that CLI's model;
      // otherwise the seat lookup falls back to the CLI's own default.
      const owns = agent => info?.conductor === true && info.leadAgent === agent;
      const launched = routing.sessionSnapshot?.(project.id, s.skillSessionId || s.nativeSpec?.sessionId || s.sessionId);
      const moving = !!nativeSessions?.reconcileLead && project.kind !== 'ssh' && leadMoves.has(project.id) && s.cliActive && !s.agentCommand
        && info?.conductor === true && s.agent && info.leadAgent !== s.agent && launched?.configuredLead === s.agent;
      const state = nativeSessions?.switchState?.(s.terminalId) || s.switchState;
      const changing = state?.fromAgent && state.phase !== 'stable' && state.fromAgent !== state.toAgent;
      const retry = savedProjectId === project.id && state?.outcome === 'failed' && state.fromAgent === s.agent
        && info?.conductor === true && state.toAgent === info.leadAgent;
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
          if (updateBootstrapMode(s.bootstrapFile, info?.conductor) && s.cliActive && !(info?.conductor && (moving || changing))) tellMode(s, project);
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
