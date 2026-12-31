const { isDeepStrictEqual } = require('node:util');
const { positionOf } = require('../shared/positions.mjs');

const conversationKey = s => s.skillSessionId || s.nativeSpec?.skillSessionId || s.sessionId;
const isResearcher = (project, terminalId) => positionOf(project, terminalId) === 'researcher';
// The settings as they hold for a pane: the Researcher has a seat and a team of its own.
const seatsFor = (routing, project, terminalId) => isResearcher(project, terminalId) ? routing.seatsInfo(project.id, terminalId) : routing.seatsInfo(project.id);
const leadSeat = (routing, project, terminalId, agent, remote) =>
  routing.leadOptions(project.id, agent, { remote, ...(isResearcher(project, terminalId) && { position: 'researcher' }) });
const changingLead = state => state?.fromAgent && state.phase !== 'stable' && state.fromAgent !== state.toAgent;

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

// Only the request to change mode may wait. Build the note from the saved team and the
// conversation's target settings when the router hands the owner input to the provider.
function createPendingModeNotes(host) {
  const pending = new Map();
  return {
    defer(s) { pending.set(s.terminalId, conversationKey(s)); },
    forget(terminalId) { pending.delete(terminalId); },
    claim(projectId, terminalId) {
      const s = host.sessions.get(terminalId), input = s?.routingInput;
      if (!input || s.projectId !== projectId || !s.nativeStructured || s.status === 'exited') return null;
      if (changingLead(host.nativeSessions?.switchState?.(terminalId) || s.switchState)) return null;
      const project = host.store.projects.find(item => item.id === projectId);
      const key = conversationKey(s), history = s.routingHistory;
      if (!project || !key || !history || s.routingMode?.applying || !host.routing?.noticeState) return null;
      const spec = input.spec, { routing } = host;
      try {
        const saved = seatsFor(routing, project, terminalId);
        // A remote mode switch still belongs to the server until it acknowledges the change.
        const applied = project.kind === 'ssh' && s.remoteConnection?.appliedRouting;
        const info = applied && applied.conductor !== saved?.conductor ? applied : saved;
        if (!info) return null;
        const state = routing.noticeState(projectId, spec, info);
        const deferred = pending.get(terminalId) === key;
        const { expected, confirmed } = history;
        let previous = expected;
        let mode = deferred && expected === history.last || expected && expected.conductor !== state.conductor;
        if (!mode && expected !== confirmed) {
          // Any intermediate note may become the last one consumed if later notes are refused.
          if (isDeepStrictEqual(expected, state)) return null;
          mode = state.conductor && history.mayKnow(prior => prior?.conductor === false);
          if (state.team && history.mayKnow(prior => !prior?.team || !isDeepStrictEqual(prior.settings, state.settings))) previous = undefined;
        }
        const text = mode ? routing.modeNote(project, key, s.agent, false, spec, info)
          : routing.teamChange(project, key, previous, spec, info, state)?.note;
        if (!text) return null;
        const send = host.adapterOf?.(s.agent)?.notes?.message?.(text)?.send ?? text;
        if (!send) return null;
        input.state = state;
        if (deferred) input.delivered = () => { if (pending.get(terminalId) === key) pending.delete(terminalId); };
        return { text: send, restore() {
          if (deferred && history.last === state && !pending.has(terminalId) && host.sessions.get(terminalId) === s) pending.set(terminalId, key);
        } };
      } catch (error) { host.report(error); return null; }
    },
  };
}

function createRemoteRefresh(host, deliverMode) {
  const waiting = new WeakMap();
  return function refreshRemote(s, project, info, reconnected, lead, applied) {
    const { sessions, routing, report, refreshRemoteRouting, tellRemoteRouting, send, t } = host;
    const remote = s.remoteConnection;
    if (!remote?.request || remote.closed) return;
    const bound = () => sessions.get(s.terminalId) === s && s.remoteConnection === remote;
    const refresh = { seatsMap: routing.dispatchSeats(project.id) ?? {}, conductor: info?.conductor === true };
    const write = () => {
      // A guide too large for the channel is left out: the seats still apply, and a role whose card is missing says so.
      let guide = null;
      try { guide = routing.remoteGuide?.(project.id, s.agent, s.nativeSpec) ?? null; } catch (error) { report(error); }
      // A save while the channel opens can change the guide alone, even with the same seats and mode.
      if (reconnected && remote.appliedRouting?.conductor === refresh.conductor && remote.openedGuideKey === guide?.key
        && JSON.stringify(remote.openedSeats) === JSON.stringify(refresh.seatsMap)) return;
      const leaving = () => changingLead(host.nativeSessions?.switchState?.(s.terminalId) || s.switchState);
      return refreshRemoteRouting(remote, refresh, info, {
        guide, bound,
        changed: modeChanged => {
          if (modeChanged && s.cliActive) deliverMode(s, leaving(), () => tellRemoteRouting(s, project, true, refresh.conductor));
          send('routing:changed');
        },
        // A retrying save says so in its own words; a host that never connected has only the plain failure.
        failed: error => report(error || new Error(t('远程请求失败。'))), t,
      });
    };
    // Render and compare the guide only once the runtime knows its model. A newer save replaces a waiting write.
    const previous = waiting.get(remote), spec = s.nativeSpec;
    if (!previous && (!lead || runsSeat(spec, lead))) return write();
    const next = (applied || previous).then(() => {
      if (waiting.get(remote) !== next) return;
      waiting.delete(remote);
      if (bound()) return write();
    });
    waiting.set(remote, next);
    return next;
  };
}

const runsSeat = (spec, seat) => seat.model === spec?.model && seat.effort === spec?.effort && (seat.fast ?? false) === (spec?.fast ?? false)
  && (seat.ultracode ?? false) === (spec?.ultracode ?? false);

// A change of the lead nobody saved (a newer default in its CLI's list, a CLI installed or gone) waits here while its pane is at work: applied
// at once, it would stop the running reply. Per pane: the change as it stood, and whether it moves the lead to another CLI.
function createHeldLeads(host) {
  const held = new Map();
  const atWork = id => host.nativeSessions?.atWork?.(id) === true;
  // The lead's own choice in the settings, and what it comes to: a save that leaves both as they are says nothing of this change.
  function choiceOf(info, seat) {
    const { model, effort, fast, ultracode } = (info?.config ?? info?.template)?.roles?.[info.lead] ?? {};
    return JSON.stringify([info?.leadAgent, seat, { model, effort, fast, ultracode }]);
  }
  return {
    moves: id => held.get(id)?.moving === true,
    waits(id, { info, seat, moving, wanted, saved, starting }) {
      const choice = choiceOf(info, seat);
      const waits = wanted && !starting && (!saved || held.get(id)?.choice === choice) && atWork(id);
      if (waits) held.set(id, { choice, moving }); else held.delete(id);
      return waits;
    },
    rested: () => [...held.keys()].filter(id => !atWork(id)),
    forget: id => held.delete(id),
  };
}

// What a routing save changes in the sessions already running. `host` is the app shell (main.cjs), read on every call.
function createSessionPresentation(host) {
  const modes = createPendingModeNotes(host), heldLeads = createHeldLeads(host);
  const deliverMode = (s, leaving, notify) => {
    if (leaving || !s.resumeWhenConductor && !hasConversation(host, s)) {
      modes.defer(s);
      if (leaving) notify();
      return;
    }
    modes.forget(s.terminalId);
    notify();
  };
  const refreshRemote = createRemoteRefresh(host, deliverMode);

  // A saved preference belongs to that conversation until the owner makes another selection while it is stopped.
  function updateStoppedPreferences(projectId) {
    const { store, routing, sessions, adapterOf } = host;
    const project = store.projects.find(item => item.id === projectId);
    if (!project || !store.setRestore || !store.findTerminal) return;
    for (const { id } of [project, ...(project.terminals ?? [])]) {
      const s = sessions.get(id);
      if (s && s.status !== 'exited') continue;
      const agent = seatsFor(routing, project, id)?.leadAgent;
      if (!agent || !adapterOf?.(agent)?.nativePolicy?.rememberModelOptions) continue;
      const seat = leadSeat(routing, project, id, agent, project.kind === 'ssh');
      if (!seat) continue;
      const saved = store.findTerminal(id)?.record?.restore;
      if (saved?.agent !== agent || !saved.threadId || !saved.nativeModelOptions) continue;
      const { model, effort } = seat;
      if (saved.nativeModelOptions.model !== model || saved.nativeModelOptions.effort !== effort) store.setRestore(id, { nativeModelOptions: { model, effort } });
    }
  }

  function syncBootstrapSidecars(s, project, info, lead, seatsByProject, moving, changing) {
    const { routing, report, updateDispatchSeats, updateBootstrapMode, tellMode, adapterOf, updateBootstrapLead } = host;
    try {
      let seats = seatsByProject.get(project.id);
      if (seats === undefined) {
        seats = routing.dispatchSeats(project.id) ?? {};
        seatsByProject.set(project.id, seats);
      }
      updateDispatchSeats(s.bootstrapFile, seats);
      if (updateBootstrapMode(s.bootstrapFile, info?.conductor) && s.cliActive) {
        const leaving = !!(moving || changing);
        deliverMode(s, leaving, () => tellMode(s, project, leaving));
      }
    } catch (error) { report(error); }
    if (lead && adapterOf(s.agent)?.nativePolicy?.bootstrapLead) {
      try { updateBootstrapLead(s.bootstrapFile, lead); } catch (error) { report(error); }
    }
  }

  // A routing save reaches every running native lead: its model, its mode and the seats its role tools read. savedProjectId is null where
  // nobody saved (RoutingStore.publish). `reconnected` and `rested` name the one pane to look at: its channel is back, or its work has ended.
  function refreshRoutingNotes(leadMoves = new Set(), savedProjectId, reconnected, rested) {
    const { sessions, store, nativeSessions, routing, report, adapterOf } = host;
    const remoteWrites = [], reconcile = new Map(), seatsByProject = new Map(), infoByProject = new Map();
    if (savedProjectId && !reconnected) updateStoppedPreferences(savedProjectId);
    const panes = new Map(sessions), only = reconnected ?? rested, starting = new Set();
    const checkRouting = id => refreshRoutingNotes(undefined, savedProjectId === null ? null : undefined, id);
    for (const spec of nativeSessions?.pendingStarts?.() ?? []) {
      starting.add(spec.terminalId);
      if (!panes.get(spec.terminalId)?.nativeStructured || panes.get(spec.terminalId).status === 'exited') {
        panes.set(spec.terminalId, { ...spec, nativeSpec: spec, nativeStructured: true, cliActive: true });
      }
    }
    const projectsById = panes.size > 1 ? new Map(store.projects.map(project => [project.id, project])) : null;
    for (const s of panes.values()) {
      if (!s.nativeStructured || only && s.terminalId !== only) continue;
      const saved = savedProjectId === s.projectId || leadMoves.has(s.projectId);
      const state = nativeSessions?.switchState?.(s.terminalId) || s.switchState;
      const changing = changingLead(state);
      // A save of one project says nothing new to the leads of the others; every other publication is told to all.
      if (savedProjectId && !reconnected && !saved && !changing) continue;
      const refresh = saved ? () => refreshRoutingNotes(leadMoves, savedProjectId, s.terminalId) : null;
      const reconnecting = nativeSessions?.deferReconnectRouting?.(s.terminalId, refresh, checkRouting);
      if (reconnecting ? !saved : s.status === 'exited') continue;
      const project = projectsById ? projectsById.get(s.projectId) : store.projects.find(item => item.id === s.projectId);
      if (!project) continue;
      const remoteSeat = project.kind === 'ssh' && adapterOf(s.agent)?.nativePolicy?.rememberModelOptions;
      const infoKey = isResearcher(project, s.terminalId) ? s.terminalId : project.id;
      let info = infoByProject.get(infoKey);
      if (info === undefined) {
        info = seatsFor(routing, project, s.terminalId);
        infoByProject.set(infoKey, info);
      }
      // The orchestrator seat is the lead's CLI and model in either mode: nothing else can change them (a /model in the
      // conversation is refused), so a seat that did not reach the running lead would leave the settings and the session apart.
      // A lead on the seat's CLI takes its model; one on another CLI moves there, below.
      const owns = agent => info?.leadAgent === agent;
      const launched = routing.sessionSnapshot?.(project.id, s.skillSessionId || s.nativeSpec?.sessionId || s.sessionId);
      // It moves when the seat changed to another CLI under it, or when the owner saves this project's routing while it runs on
      // another CLI than the seat's. A pane merely restored on its own CLI stays there until then: nothing moves at startup.
      const elsewhere = !!nativeSessions?.reconcileLead && (s.cliActive || reconnecting) && !!s.agent && !!info?.leadAgent && info.leadAgent !== s.agent;
      const moves = elsewhere && (savedProjectId === project.id || heldLeads.moves(s.terminalId) || leadMoves.has(project.id) && launched?.configuredLead === s.agent);
      const selected = nativeSessions && owns(s.agent) && leadSeat(routing, project, s.terminalId, s.agent, !!remoteSeat);
      const launch = s.nativeSpec?.launchModelOptions;
      const historical = launch && selected && !nativeSessions.routingPending?.(s.terminalId) && launch.model === selected.model && launch.effort === selected.effort
        && (s.nativeSpec.fast ?? false) === (selected.fast ?? false) && (!state || state.phase === 'stable' && state.outcome !== 'failed');
      const waits = heldLeads.waits(s.terminalId, { info, seat: selected || null, moving: moves, saved: savedProjectId !== null, starting: starting.has(s.terminalId),
        wanted: moves || selected && !historical && !runsSeat(s.nativeSpec, selected) });
      const moving = moves && !waits;
      const retry = savedProjectId === project.id && state?.outcome === 'failed' && state.fromAgent === s.agent
        && state.toAgent === info?.leadAgent;
      if (changing || moving || retry) {
        if (!reconcile.has(project.id)) reconcile.set(project.id, new Set());
        if (moving) reconcile.get(project.id).add(s.terminalId);
      }
      const lead = !historical && !waits && selected;
      const applied = lead && nativeSessions.applyRouting(s.terminalId, { model: lead.model, effort: lead.effort, fast: lead.fast ?? false,
        ...(adapterOf(s.agent)?.manifest?.models.ultracodeLead && { ultracode: lead.ultracode === true }) }).catch(report);
      if (reconnecting) continue;
      if (project.kind === 'ssh') {
        const update = refreshRemote(s, project, info, reconnected, lead, applied);
        if (update) remoteWrites.push(update);
        continue;
      }
      if (s.bootstrapFile) syncBootstrapSidecars(s, project, info, lead, seatsByProject, moving, changing);
    }
    for (const [projectId, terminals] of reconcile) nativeSessions?.reconcileLead?.(projectId, terminals).catch(report);
    return remoteWrites.length ? Promise.allSettled(remoteWrites) : null;
  }

  // Called with every state main tells: a lead whose work has ended takes the change that waited for it.
  function applyHeldLeads() {
    for (const id of heldLeads.rested()) {
      refreshRoutingNotes(undefined, null, undefined, id);
      // A pane that ended meanwhile takes nothing: its next start opens with the seat as it is then.
      heldLeads.forget(id);
    }
  }

  return { refreshRoutingNotes, applyHeldLeads, claimModeNote: modes.claim, forgetModeNote: modes.forget };
}

module.exports = { createSessionPresentation };
