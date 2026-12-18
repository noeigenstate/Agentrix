// The native side of a lead's new conversation (/new, or a lead switch inside one CLI): the old session's state the new
// one keeps. `deps` is the app shell (main.cjs), read on every call so its late values are current.
function createSwitchHost(deps) {
  function retainAgentState(target, source) {
    const { sessions, findProject, applyActivity, scheduleState } = deps;
    target.plannerSessionId = source.plannerSessionId || source.sessionId;
    target.switchBootstrapFiles = [...new Set([...(source.switchBootstrapFiles || []), source.bootstrapFile].filter(file => file && file !== target.bootstrapFile))];
    target.leadScope ??= target.nativeSpec?.leadScope ?? source.leadScope;
    if (target.leadScope === (source.leadScope ?? source.nativeSpec?.leadScope)) target.inheritedRoleDelivery = source.roleDeliveryId;
    for (const key of ['sessionKey', 'controlCapability', 'calls', 'completionWork', 'promptQueue', 'lastCompletedAt', 'lastTask', 'lastTaskSummary', 'lastTaskTitle',
      'switchState']) {
      if (source[key] !== undefined) target[key] = source[key];
    }
    if (target.agent && source.agent && target.agent !== source.agent) target.calls?.endSession?.();
    // Only native input receipts belong to the retiring runtime. Role delivery and risk checks keep their own holds.
    const work = target.completionWork;
    work.reading = false;
    for (const key of work.notifications || []) if (typeof key === 'string' && key.startsWith('native-input:')) work.notifications.delete(key);
    const refreshCompletion = () => {
      if (sessions.get(target.terminalId) !== target || !target.cliActive) return;
      const snapshot = target.activityRawSnapshot || target.activitySnapshot;
      if (snapshot) applyActivity(findProject(target.terminalId), target, snapshot, { replay: true });
    };
    work.changed = refreshCompletion;
    target.promptQueue.changed = expired => {
      if (sessions.get(target.terminalId) !== target) return;
      if (expired?.length) target.activityInputAt = Math.max(target.activityConfirmedInputAt || 0, ...target.promptQueue.items.map(item => item.at));
      scheduleState();
      if (expired?.length || ['complete', 'interrupted'].includes(target.activitySnapshot?.state)) queueMicrotask(refreshCompletion);
    };
    if (target.promptQueue.items?.length) target.promptQueue.reset();
  }
  function activateNative(spec) {
    const old = deps.sessions.get(spec.terminalId);
    if (!old?.nativeStructured) throw new Error('session_changed');
    spec.switchHost = old; deps.nativeSpecs.set(spec.terminalId, spec);
  }

  return { retainAgentState, activateNative };
}

module.exports = { createSwitchHost };
