const { remoteGuide } = require('../features/routing/store.cjs');
const { conversationBatchDelay } = require('../conversation-timing.cjs');
const { annotateConversationEntry } = require('../features/agents/owner-mention.mjs');

function createSessionPresentation(host) {
  function prepareReading(id, restore, filename) {
    const { findProject, adapterOf, sessions, readingHistory, store } = host;
    const project = findProject(id);
    const transcript = adapterOf(restore?.agent)?.transcript, session = sessions.get(id);
    if (project.kind === 'ssh' || !transcript || !/^[\w-]{1,100}$/.test(restore?.threadId || '')) return Promise.resolve();
    return readingHistory.bind(id, { agent: restore.agent, threadId: restore.threadId,
      cwd: session?.agentCwd || restore.cwd || store.findTerminal(id)?.record.restore?.cwd || project.path,
      home: transcript.terminalHome?.(session) ?? transcript.home(), filename });
  }
  // A step that starts or ends changes the card's one-line status.
  function publishAction(s) {
    const { sessions, scheduleState } = host;
    if (sessions.get(s.terminalId) !== s) return;
    scheduleState();
  }
  // The conversation for the reading view reaches the window in small batches.
  function publishConversation(s, change) {
    const { sessions, readingHistory, send, setTimeout = globalThis.setTimeout, clearTimeout = globalThis.clearTimeout } = host;
    if (sessions.get(s.terminalId) !== s || s.conversation.loading) return;
    (s.conversationChanges ||= []).push(change);
    const delay = conversationBatchDelay(s.conversationChanges);
    if (s.conversationTimer && s.conversationDelay === delay) return;
    clearTimeout(s.conversationTimer); s.conversationDelay = delay;
    s.conversationTimer = setTimeout(() => {
      const changes = s.conversationChanges; s.conversationChanges = []; s.conversationTimer = null; s.conversationDelay = null;
      if (sessions.get(s.terminalId) !== s || s.conversation.loading) return;
      // An answer streamed word by word puts the same entry many times in one batch: only its latest version goes.
      const latest = new Map();
      for (const item of changes) if (item.entry) latest.set(item.entry.id, item.entry);
      const scope = { id: s.terminalId, sessionId: s.sessionId, historyKey: readingHistory.summary(s.terminalId)?.key };
      const sender = entry => annotateConversationEntry(host.roleNoticeSender?.(s.claudeSessionId, entry) ?? entry);
      send('terminal:conversation', latest.size > 40 || changes.some(item => item.reset)
        ? { ...scope, list: s.conversation.snapshot().map(sender) } : { ...scope, changes: [...latest.values()].map(sender) });
    }, delay);
  }
  // How often an agent's records are read when nothing told of a write: often while it works, so the reading view keeps
  // up with it (and over SSH, where no write is told), seldom while an idle local file already has an OS watcher.
  const readEvery = s => s.codexActivity === 'working' || s.completionWork?.reading ? 250
    : !s.approvalRemote && s.claudeTranscript?.filename ? 10000 : 1000;
  // A skill step names the skill; what the skill is for comes from its SKILL.md, a moment later.
  function describeActions(s, cwd, actions) {
    const { findProject, skillDescription } = host;
    for (const action of actions || []) {
      if (action.kind !== 'skill') continue;
      if (findProject(s.terminalId).kind === 'ssh') continue;
      skillDescription(action.target, cwd, action.skillFile).then(description => { if (description) { action.description = description; s.actions.update(action); } }).catch(() => {});
    }
  }
  function startSkillSession(project, s, sequence, started = true) {
    const { routing, randomUUID, path, startupNote, READING_NOTE, handoffFile, writeFileAtomic, report } = host;
    routing.endSession(project.id, s.skillSessionId);
    s.skillSessionId = randomUUID();
    const remote = project.kind === 'ssh';
    const launch = routing.launch(project, remote, s.skillSessionId, { agent: s.agent, started });
    s.memorySeat = launch.conductor ? launch.roles?.find(role => role.kind === 'lead')?.id : null;
    if (remote) {
      const note = startupNote(READING_NOTE, '{AGENTRIX_HANDOFF}', path.posix.join(project.path, 'skills'), launch, '{AGENTRIX_DISPATCH}');
      void s.terminal.request('launch-note', { sequence, note, guide: remoteGuide(launch.guide) }).catch(report);
    } else {
      const takingOver = s.switchPreviousHost && s.switchLaunch;
      const note = startupNote(READING_NOTE, takingOver?.handoffFile || handoffFile(s.terminalId), path.join(project.path, 'skills'), launch, null, takingOver?.takeover);
      writeFileAtomic(s.skillNoteFile, note);
      s.skillNote = note;
    }
  }

  function endSkillSession(s) {
    const { routing } = host;
    routing.endSession(s.projectId, s.skillSessionId);
    s.skillSessionId = null;
  }

  function queueRoutingNote(session, project, target, switching) {
    const { routing, nativeSessions } = host;
    const change = routing.routingChange(project.id, session.skillSessionId || session.sessionId, session.toldSeats, session.agent, switching);
    if (!change) return;
    session.toldSeats = change.table;
    // The next prompt can arrive after a login check or a newer routing save has stopped the move.
    session.routingNote = () => {
      const state = nativeSessions?.switchState?.(session.terminalId);
      const pending = state?.phase !== 'stable' && state?.fromAgent === session.agent && state?.toAgent === target;
      return pending ? change.note : change.staying ?? change.note;
    };
  }

  // Wrappers reread idle shells' notes. Running agents keep the note actually delivered at their launch.
  function refreshRoutingNotes(leadMoves = new Set(), savedProjectId) {
    const { sessions, store, nativeSessions, routing, report, refreshRemoteRouting, tellRemoteRouting, send, t,
        updateDispatchSeats, updateBootstrapMode, tellMode, adapterOf, updateBootstrapLead, startupNote, READING_NOTE, handoffFile, path, writeFileAtomic } = host;
    const remoteWrites = [], reconcile = new Map();
    for (const current of sessions.values()) {
      const s = current.switchPreviousHost || current;
      if (s.status === 'exited') continue;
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
      const lead = s.nativeStructured && nativeSessions && owns(s.agent) && routing.leadOptions(project.id, s.agent, { remote: !!remoteSeat });
      const terminalLead = remote => owns('claude') ? routing.terminalLead(project.id, { remote }) : null;
      // A running terminal conductor reads its seats once; a change rides its next prompt, as a mode switch does.
      if (!s.nativeStructured && s.agent === 'claude' && s.cliActive && project.kind !== 'ssh') {
        queueRoutingNote(s, project, info?.leadAgent, !!(moving || changing));
      }
      if (lead) nativeSessions.applyRouting(s.terminalId, { model: lead.model, effort: lead.effort, fast: lead.fast ?? false }).catch(report);
      if (project.kind === 'ssh') {
        const remote = s.remoteConnection || s.terminal;
        if (remote?.request && !remote.closed) {
          const lead = s.nativeStructured ? null : terminalLead(true);
          const refresh = { ...(lead ?? { seatsMap: routing.dispatchSeats(project.id) ?? {} }), conductor: info?.conductor === true };
          const update = refreshRemoteRouting(remote, refresh, info, {
            bound: () => sessions.get(s.terminalId) === s && (s.remoteConnection || s.terminal) === remote,
            changed: modeChanged => { tellRemoteRouting(s, project, remote, modeChanged); send('routing:changed'); },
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
        if (s.skillNoteFile || lead && adapterOf(s.agent)?.terminal?.hookSession) {
          try { updateBootstrapLead(s.bootstrapFile, s.nativeStructured ? lead : terminalLead(false)); } catch (error) { report(error); }
        }
      }
      if (!s.skillNoteFile || s.cliActive) continue;
      const note = startupNote(READING_NOTE, handoffFile(s.terminalId), path.join(project.path, 'skills'),
        routing.launch(project, false, s.sessionId, { agent: 'claude' }));
      if (note !== s.skillNote) {
        writeFileAtomic(s.skillNoteFile, note);
        s.skillNote = note;
      }
    }
    for (const [projectId, terminals] of reconcile) nativeSessions?.reconcileLead?.(projectId, terminals).catch(report);
    return remoteWrites.length ? Promise.allSettled(remoteWrites) : null;
  }

  return { prepareReading, publishAction, publishConversation, readEvery, describeActions, startSkillSession, endSkillSession, refreshRoutingNotes };
}

module.exports = { createSessionPresentation };
