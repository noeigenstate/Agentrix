const fs = require('node:fs');

const observedProvider = host => host.claudeSessionId || host.cliProviderId || null;
const providerOf = host => observedProvider(host) || host.claudeResumeId || null;
const terminalDeadline = () => 35000 * Math.max(1, Number(process.env.AGENTRIX_TEST_TIMEOUT_SCALE) || 1);

// The terminal side of a run-mode switch: the local terminals a switch can take over, what each one is doing,
// the terminal a switch to it stages, and retiring or replacing the terminal when the switch ends. `deps` is the app
// shell (main.cjs), read on every call so its late values are current; these functions are among its members and
// reach each other through it too. A closure a call leaves behind (a staged switch's cancel, send and commit) keeps
// the members that call read.
function createSwitchHost(deps) {
  function localSwitchSessions() {
    const { sessions, store, randomUUID } = deps;
    const result = [];
    for (const [id, current] of sessions) {
      const s = current.switchPreviousHost || current, found = store.findTerminal(id), project = found?.project;
      if (!project || project.kind === 'ssh' || !s.cliActive || s.nativeStructured || s.status === 'exited' || !s.agent || s.agentCommand) continue;
      s.nativeRuntimeSessionId ||= randomUUID();
      const providerSessionId = providerOf(s);
      result.push({ identity: s, path: 'terminal', spec: { owner: 'gui', agent: s.agent, kind: project.kind,
        projectId: project.id, terminalId: id, runtimeSessionId: s.nativeRuntimeSessionId, providerSessionId,
        sessionId: s.sessionId, skillSessionId: s.skillSessionId, sessionKey: s.sessionKey, controlCapability: s.controlCapability,
        bootstrapFile: s.bootstrapFile, leadScope: s.leadScope,
        cwd: s.agentCwd || found.record?.restore?.cwd || project.path, env: s.usageEnv, context: s.skillNote || '', model: s.agentSettings?.model,
        hasHistory: s.conversation?.list?.some(entry => ['user', 'assistant'].includes(entry.role)) } });
    }
    return result;
  }
  function observeSwitchTerminal(session, target) {
    const s = session.identity;
    const work = s.completionWork;
    const tasks = new Set([...(work?.tasks?.values() || [])].map(task => task.id));
    for (const id of work?.services || []) tasks.add(id);
    for (const call of s.calls?.calls?.values() || []) if (!call.dispatch && !call.done) tasks.add(call.id);
    // A fresh CLI does not create its transcript until the first prompt. ENOENT here is an empty observation,
    // whereas unreadable history, a resumed thread or a failed reader must still remain unknown.
    const empty = s.agent === 'claude' && s.claudeSessionSource === 'startup' && s.claudeTranscript?.missing === true
      && !s.claudeResumeId && !session.spec?.hasHistory && !s.activityInputAt;
    // A terminal stuck before its first provider session (e.g. a CLI's folder-trust prompt) has no conversation
    // or running turn to lose when routing moves the lead to another CLI.
    const unstartedCrossLead = !!target?.agent && target.agent !== s.agent && !providerOf(s)
      && !session.spec?.hasHistory && !s.activityInputAt && !s.activityConfirmedInputAt && !tasks.size
      && s.cliState?.state !== 'working';
    const cli = s.cliState;
    const idle = unstartedCrossLead || cli?.sessionId === s.sessionId && cli.state === 'idle';
    const state = s.status === 'exited' || !s.cliActive ? 'stopped' : idle ? 'idle' : 'working';
    return { state,
      pending: !unstartedCrossLead && (!!s.needsInput || !!s.nativeInputRequests?.size || s.promptQueue?.list().some(item => item.state === 'queued')),
      draftBlocked: !!s.submissions?.hasText,
      submitted: s.submissions?.sent?.some(text => text && !deps.isLocalAgentCommand?.(s.agent, text)) === true,
      confirmedInputAt: s.activityConfirmedInputAt || 0,
      providerSessionId: providerOf(s),
      background: unstartedCrossLead ? { known: true, count: 0 }
        : !work || work.uncertain || work.reading && !empty ? { known: false, count: null } : { known: true, count: tasks.size } };
  }
  function retainAgentState(target, source) {
    const { sessions, findProject, applyActivity, scheduleState } = deps;
    target.plannerSessionId = source.plannerSessionId || source.sessionId;
    target.switchBootstrapFiles = [...new Set([...(source.switchBootstrapFiles || []), source.bootstrapFile].filter(file => file && file !== target.bootstrapFile))];
    target.leadScope ??= target.nativeSpec?.leadScope ?? source.leadScope;
    if (target.leadScope === (source.leadScope ?? source.nativeSpec?.leadScope)) target.inheritedRoleDelivery = source.roleDeliveryId;
    for (const key of ['sessionKey', 'controlCapability', 'calls', 'completionWork', 'promptQueue', 'lastCompletedAt', 'lastTask', 'lastTaskSummary', 'lastTaskTitle',
      'activityInputAt', 'activityConfirmedInputAt', 'activityPromptAt', 'claudePromptEventId', 'nativeMessages', 'switchState']) {
      if (source[key] !== undefined) target[key] = source[key];
    }
    if (target.agent && source.agent && target.agent !== source.agent) target.calls?.endSession?.();
    if (target.nativeStructured && target.completionWork) target.completionWork.reading = false;
    const refreshCompletion = () => {
      if (sessions.get(target.terminalId) !== target || !target.cliActive) return;
      const snapshot = target.activityRawSnapshot || target.activitySnapshot;
      if (snapshot) applyActivity(findProject(target.terminalId), target, snapshot, { replay: true });
    };
    target.completionWork.changed = refreshCompletion;
    target.promptQueue.changed = expired => {
      if (sessions.get(target.terminalId) !== target) return;
      if (expired?.length) target.activityInputAt = Math.max(target.activityConfirmedInputAt || 0, ...target.promptQueue.items.map(item => item.at));
      scheduleState();
      if (expired?.length || target.activitySnapshot?.state === 'complete') queueMicrotask(refreshCompletion);
    };
  }
  function setHandoffNote(staged, spec) {
    if (!spec.handoffFile || !staged.skillNoteFile) return;
    const file = spec.handoffFile.replace(/\\/g, '/');
    if (staged.skillNote?.includes(file)) return;
    const note = `Before your first reply, read the lead handoff in ${file}.`;
    staged.skillNote = [note, staged.skillNote].filter(Boolean).join('\n\n');
    // The supported shell wrappers read the note file when they launch Claude.
    deps.writeFileAtomic(staged.skillNoteFile, staged.skillNote);
    if (staged.usageEnv) staged.usageEnv.AGENTRIX_READING_NOTE = staged.skillNote;
  }
  function readyForSwitch(staged, spec) {
    return staged.agent === spec.agent && staged.cliState?.sessionId === staged.sessionId && staged.cliState?.state === 'idle' && observedProvider(staged);
  }
  async function waitForTerminal(staged, spec, currentChange, deadline) {
    const { sessions, launchPlans } = deps, id = spec.terminalId;
    while (currentChange() && sessions.get(id) === staged && staged.status !== 'exited') {
      if (staged.switchCliExited) throw new Error('terminal_agent_exited');
      if (staged.error) {
        if (staged.claudeAvailable === false) throw new Error('cli_not_installed');
        throw new Error('terminal_start_failed');
      }
      if (staged.status === 'shell' && staged.ready && !staged.agentStarting && !launchPlans.has(id)) throw new Error('terminal_agent_exited');
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('terminal_ready_timeout');
      const provider = readyForSwitch(staged, spec);
      if (provider) {
        if (spec.providerSessionId && provider !== spec.providerSessionId) throw new Error('terminal_resume_identity_mismatch');
        spec.providerSessionId = provider; return;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
    }
    if (deadline !== Infinity && currentChange() && sessions.get(id) === staged && staged.status === 'exited') throw new Error('terminal_agent_exited');
    throw new Error('session_changed');
  }
  async function prepareSwitchTerminal(spec, _handoff, currentChange, transition = {}) {
    const { sessions, store, nativeSpecs, launchPlans, launchCommand, startTerminal, disposeTerminal, broadcast, retainAgentState } = deps;
    const id = spec.terminalId, old = sessions.get(id);
    if (!old?.nativeStructured || !spec.agent) throw new Error('session_changed');
    const history = spec.providerSessionId ? { id: spec.providerSessionId } : null;
    const plan = { agent: spec.agent, command: launchCommand(spec.agent, history), threadId: spec.providerSessionId, takeover: spec.takeover,
      ...(spec.handoffFile && { handoffFile: spec.handoffFile }) };
    const restore = store.findTerminal(id)?.record?.restore;
    const deadline = transition.crossProvider || old.agent !== spec.agent ? Date.now() + (transition.terminalReadyTimeoutMs ?? terminalDeadline()) : Infinity;
    sessions.delete(id);
    launchPlans.set(id, plan);
    let staged, committed = false;
    const cancel = () => {
      if (committed) return;
      const owned = staged && sessions.get(id) === staged;
      if (owned) disposeTerminal(id, { preserveSwitch: true, discardStaged: true });
      if (launchPlans.get(id) === plan) launchPlans.delete(id);
      const found = store.findTerminal(id);
      if ((owned || !staged && !sessions.has(id)) && found) {
        sessions.set(id, old); nativeSpecs.set(id, old.nativeSpec);
        if (restore && found.record?.restore !== restore && found.record?.restore?.agent !== old.agent) {
          const sourceRestore = { threadId: null, nativeTransport: null, interrupted: false, ...restore };
          // Routing may replace or cancel the pending switch while this terminal warms up.
          delete sourceRestore.pendingLeadSwitch;
          store.setRestore(id, sourceRestore);
        }
        deps.bindDispatchInbox?.(old, found.project);
      }
      broadcast();
    };
    try {
      try { startTerminal(id, true, old, spec); }
      finally { staged = sessions.get(id); }
      if (!staged) throw new Error('terminal_start_failed');
      staged.nativeRuntimeSessionId = spec.runtimeSessionId;
      Object.assign(spec, { sessionId: staged.sessionId, bootstrapFile: staged.bootstrapFile, env: staged.usageEnv || spec.env });
      setHandoffNote(staged, spec);
      await waitForTerminal(staged, spec, currentChange, deadline);
      const ready = () => sessions.get(id) === staged && staged.status !== 'exited' && !staged.error
        && !staged.switchCliExited && readyForSwitch(staged, spec) === spec.providerSessionId;
      return { session: { identity: staged, path: 'terminal', spec }, cancel, ready,
        send: input => sendQuotaInput(staged, input, currentChange),
        commit(options = transition) {
          if (!currentChange() || !ready()) throw new Error('terminal_agent_exited');
          retainAgentState(staged, old);
          if (nativeSpecs.get(id) === old.nativeSpec) nativeSpecs.delete(id);
          delete staged.switchPreviousHost;
          delete staged.switchLaunch;
          store.setRestore(id, { terminal: true, codex: true, agent: spec.agent, threadId: spec.providerSessionId, nativeTransport: null,
            ...(transition.crossProvider && { interrupted: false, cwd: staged.agentCwd || spec.cwd }) });
          if (options.discardBackground) staged.completionWork?.discardBackground?.();
          deps.bindDispatchInbox?.(staged, store.findTerminal(id)?.project);
          committed = true; broadcast();
        } };
    } catch (error) { cancel(); throw error; }
  }
  async function sendQuotaInput(staged, input, currentChange) {
    const { sessions, terminalInput } = deps, id = staged.terminalId, tracker = staged.submissions;
    const ready = () => sessions.get(id) === staged && currentChange() && staged.cliState?.state === 'idle';
    if (!terminalInput || !ready() || !tracker || tracker.hasText || tracker.history || tracker.pasting
      || !input.text || input.text.length > 4000 || /^[!/]/.test(input.text) || /[\x00-\x08\x0b-\x1f\x7f]/.test(input.text)) return { status: 'rejected' };
    // Only the existing Claude quota path can submit an input proved to be unexecuted.
    terminalInput.write(id, `\x1b[200~${input.text}\x1b[201~`);
    await new Promise(resolve => setTimeout(resolve, 400));
    if (!ready() || tracker.history || tracker.text !== input.text) return { status: 'unknown' };
    terminalInput.write(id, '\r');
    return { status: 'delivered' };
  }
  function retireTerminal(session, reason) {
    const { sessions, store, broadcast } = deps;
    const host = sessions.get(session.spec.terminalId);
    if (host !== session.identity) return;
    host.status = 'exited'; host.cliActive = false; host.nativePathReason = reason;
    store.setRestore(session.spec.terminalId, { codex: false }); broadcast();
  }
  function activateNative(spec, _handoff, transition = {}) {
    const { sessions, nativeSpecs, observeSwitchTerminal, disposeTerminal, writeBootstrap, eventServer, controlAddress, nativeEnvironment } = deps;
    const old = sessions.get(spec.terminalId);
    if (transition.newConversation) {
      if (!old?.nativeStructured) throw new Error('session_changed');
      spec.switchHost = old; nativeSpecs.set(spec.terminalId, spec); return;
    }
    if (!old || old.sessionId !== spec.sessionId || !transition.recovering && observeSwitchTerminal({ identity: old }).draftBlocked) throw new Error('session_changed');
    if (spec.bootstrapFile && !fs.existsSync(spec.bootstrapFile)) writeBootstrap({ file: spec.bootstrapFile, eventServer, projectId: spec.terminalId,
      projectPath: deps.findProject?.(spec.terminalId)?.path || spec.cwd, sessionKey: spec.sessionKey, controlAddress, controlCapability: spec.controlCapability,
      leadScope: spec.leadScope, paneOutbox: true, conductor: deps.routing?.seatsInfo(old.projectId)?.conductor === true,
      claudeBackgroundTasks: deps.store?.settings?.claudeBackgroundTasks });
    // The same env as a native session started directly: a planner's with the shims, and the owner's for ! commands.
    if (spec.bootstrapFile && !transition.crossProvider) Object.assign(spec, {
      env: nativeEnvironment(spec.bootstrapFile), shellEnv: nativeEnvironment(spec.bootstrapFile, null, { planner: false }),
    });
    spec.switchHost = old; disposeTerminal(spec.terminalId, { preserveSwitch: true }); nativeSpecs.set(spec.terminalId, spec);
    if (transition.discardBackground) old.completionWork?.discardBackground?.();
  }

  return { localSwitchSessions, observeSwitchTerminal, retainAgentState, prepareSwitchTerminal, retireTerminal, activateNative };
}

module.exports = { createSwitchHost };
