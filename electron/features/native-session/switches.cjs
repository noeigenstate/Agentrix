const { randomUUID } = require('node:crypto');
const fs = require('node:fs');

const draftBlocked = '输入框里有未发送的文字';
const restoreFailed = '原会话恢复失败，草稿已保留，请重新启动会话。';
const restoringSession = '新运行方式连接失败，正在恢复原会话。';
const idle = { state: 'idle', background: { known: true, count: 0 } };
const ended = new Set(['stopped', 'failed', 'disconnected']);
const changeError = () => new Error('session_changed');
const location = session => ({ agent: session.spec.agent, path: session.path });
const sameLocation = (left, right) => left.agent === right.agent && left.path === right.path;
const sameTarget = (left, right) => sameLocation(left, right) && (left.model ?? null) === (right.model ?? null);
const missingHandoff = () => Object.assign(new Error('无法保存交接文件，已保留原会话。'), { code: 'handoff_file_unavailable', beforeInput: true });
const sourceBusy = () => Object.assign(new Error('switch_source_busy'), { code: 'switch_source_busy' });
function readableHandoff(file) {
  if (typeof file !== 'string' || !file) return false;
  try {
    if (!fs.lstatSync(file).isFile()) return false;
    const fd = fs.openSync(file, 'r');
    try {
      if (!fs.fstatSync(fd).isFile()) return false;
      const sample = Buffer.alloc(1024);
      const size = fs.readSync(fd, sample, 0, sample.length, 0);
      return !!sample.toString('utf8', 0, size).trim();
    }
    finally { fs.closeSync(fd); }
  } catch { return false; }
}
const describeFailure = error => ({
  reason: error?.beforeInput === true ? error.message : '运行方式切换失败，已保留原会话。',
  cause: String(error?.code || error?.message || '').replace(/[\s\0]+/g, ' ').trim().slice(0, 200) || 'unknown',
});

async function withinDeadline(run, timeoutMs, code, signal) {
  signal?.throwIfAborted();
  let timer;
  const abort = Promise.withResolvers(), onAbort = () => abort.reject(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    timer = setTimeout(() => abort.reject(Object.assign(new Error(code), { code })), timeoutMs);
    return await Promise.race([abort.promise, Promise.resolve().then(() => {
      signal?.throwIfAborted();
      return run();
    })]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// The source remains bound until the prepared destination commits.
function createSwitches({
  list, choose, observe, prepare, publish, prepareHandoff, prepareFallbackHandoff, checkTarget, retire = async () => {},
  savePendingLeadSwitch = () => {},
  retryMs = 1000, maxRetries = 4, handoffTimeoutMs = 15000, prepareHandoffTimeoutMs = 175000,
}) {
  const entries = new Map();
  let changeId = 0, closed = false;
  function clearTimers(entry) {
    clearTimeout(entry.retry); clearTimeout(entry.handoffTimer);
    entry.retry = entry.handoffTimer = null;
  }
  function abort(entry) {
    clearTimers(entry);
    entry.attempt.abort(changeError());
  }
  function remove(entry) {
    if (entries.get(entry.session.spec.terminalId) === entry) entries.delete(entry.session.spec.terminalId);
    entry.cancelled = true; abort(entry);
  }
  function update(entry, patch) {
    if (entry.cancelled) return;
    const { phase, fromAgent } = entry.state;
    entry.state = { ...entry.state, ...patch };
    if (fromAgent && phase !== 'stable' && entry.state.phase === 'stable') savePendingLeadSwitch(entry.session.spec.terminalId, null);
    return publish(entry.session, structuredClone(entry.state));
  }
  function fail(entry, error) {
    entry.failed = entry.state.changeId;
    const failure = describeFailure(error);
    if (!entry.state.fromAgent && error?.beforeInput === true) delete failure.cause;
    return update(entry, { phase: 'stable', requestId: null, ...failure, outcome: 'failed' });
  }
  async function handoffExpired(entry, version) {
    entry.handoffTimer = null;
    if (closed || entry.cancelled || entry.state.changeId !== version || entry.handoff?.changeId === version) return;
    if (entry.recovery && entry.recoveryDraft) {
      entry.handoff = { changeId: version, draft: entry.recoveryDraft };
      kick(entry);
      return;
    }
    entry.failed = version;
    const recovering = !!entry.recovery;
    if (recovering) { await retire(entry.session, restoreFailed); entry.recovery = null; }
    const reason = recovering ? restoreFailed : '未能接收输入草稿，已保留原输入界面，请重试切换。';
    if (entry.state.changeId === version) update(entry, {
      phase: 'stable', requestId: null, reason, outcome: recovering ? 'stopped' : 'failed',
      ...(entry.state.fromAgent && { cause: 'draft_handoff_timeout' }),
    });
  }
  function kick(entry) {
    if (closed || entry.cancelled) return;
    if (entry.task) { entry.again = true; return; }
    const version = entry.state.changeId;
    entry.task = Promise.resolve().then(() => advance(entry)).catch(error => {
      if (entry.state.changeId === version) return fail(entry, error);
    }).finally(() => {
      entry.task = null;
      if (entry.reconcileAfterCommit) {
        const retry = entry.reconcileAfterCommit;
        entry.reconcileAfterCommit = null;
        reconcile(retry);
      }
      if (entry.again) { entry.again = false; kick(entry); }
    });
  }
  function activityOf(entry) { return entry.recovery ? idle : observe(entry.session, entry.target); }
  function refreshIdentity(entry, activity) {
    const { spec } = entry.session;
    if (!activity.providerSessionId || spec.providerSessionId === activity.providerSessionId) return;
    spec.providerSessionId = activity.providerSessionId;
    if (entry.state.previousSession) update(entry, { previousSession: { agent: spec.agent, providerSessionId: spec.providerSessionId } });
  }
  function canSwitch(activity, entry) {
    return !activity.draftBlocked && !activity.pending && (activity.state === 'idle' || entry.leaveHandoff && !ended.has(activity.state));
  }
  const needsBackgroundChoice = (entry, background) => entry.choice !== 'now' && (!background?.known || background.count > 0);
  async function projectHandoff(entry, session, target, currentChange) {
    const { fallbackHandoff, noteWait, leaveHandoff } = entry;
    update(entry, { phase: 'handing-off', requestId: null, reason: null });
    const handoffLife = new AbortController();
    const signal = AbortSignal.any([entry.attempt.signal, handoffLife.signal]);
    const skip = entry.skipNote = new AbortController();
    const options = { signal, current: () => currentChange() && !signal.aborted, skipNote: skip.signal,
      noteRequested: () => {
        if (currentChange()) update(entry, { requestId: randomUUID() });
      },
      incompleteReason: fallbackHandoff };
    let result, problem;
    try {
      const run = () => noteWait ? noteWait({ allowPartial: leaveHandoff, ...options })
        : (fallbackHandoff ? prepareFallbackHandoff : prepareHandoff)?.(session, target, options);
      result = await withinDeadline(run, prepareHandoffTimeoutMs, 'project_handoff_timeout', signal);
    } catch (error) {
      handoffLife.abort();
      problem = error;
    }
    if (!currentChange()) return;
    if (result?.collect) {
      entry.noteWait = result.collect;
      entry.again = true;
      return;
    }
    entry.noteWait = null;
    if (!readableHandoff(result?.handoffFile)) {
      if (fallbackHandoff || !prepareFallbackHandoff) throw missingHandoff();
      entry.fallbackHandoff = problem?.code === 'project_handoff_timeout' ? 'handoff preparation timed out' : 'handoff preparation did not produce a readable file';
      entry.again = true;
      return;
    }
    entry.projectHandoff = fallbackHandoff ? { ...result, handoffIncomplete: true } : result;
    if (entry.projectHandoff.handoffIncomplete) update(entry, { handoffIncomplete: true, requestId: null });
    entry.again = true;
  }
  function awaitDraft(entry, background) {
    const { changeId: version, phase } = entry.state;
    if (phase !== 'preparing') update(entry, { phase: 'preparing', background, requestId: null, reason: entry.recovery ? restoringSession : null });
    if (entry.handoffTimer) return;
    entry.handoffTimer = setTimeout(() => {
      void handoffExpired(entry, version).catch(error => { if (entry.state.changeId === version) fail(entry, error); });
    }, handoffTimeoutMs);
    entry.handoffTimer.unref?.();
  }
  async function advance(entry) {
    const { state, session, target } = entry, signal = entry.attempt.signal;
    const currentChange = () => !closed && !entry.cancelled && !signal.aborted;
    const activity = activityOf(entry);
    refreshIdentity(entry, activity);
    if (ended.has(activity.state)) {
      if (state.fromAgent && !entry.recovery) { fail(entry, new Error('switch_source_ended')); return; }
      update(entry, { phase: 'stable', requestId: null }); remove(entry); return;
    }
    if (entry.unavailable && session.record) {
      if (activity.state !== 'idle') {
        update(entry, { phase: 'waiting-turn', requestId: null, reason: 'API 路径已不可用，本轮结束后停止会话。' }); return;
      }
      const result = await retire(session, entry.unavailable); clearTimers(entry);
      update(entry, { phase: 'stable', requestId: null, reason: result?.reason || 'API 路径已不可用，会话已停止。', outcome: 'stopped' }); remove(entry); return;
    }
    if (sameLocation(location(session), target) || entry.failed === state.changeId) return;
    const seen = activity.background;
    const background = seen?.known === true && Number.isSafeInteger(seen.count) && seen.count >= 0
      ? { known: true, count: seen.count } : { known: false, count: null };
    if (!canSwitch(activity, entry)) {
      clearTimeout(entry.handoffTimer); entry.handoffTimer = null;
      const phase = state.phase === 'handing-off' ? 'handing-off' : 'waiting-turn';
      const requestId = phase === 'handing-off' || entry.choice === 'wait' ? state.requestId : null;
      update(entry, { phase, background, requestId, reason: activity.draftBlocked ? draftBlocked : null }); return;
    }
    if (needsBackgroundChoice(entry, background)) {
      if (entry.choice === 'wait') update(entry, { phase: 'waiting-background', background, requestId: state.requestId || randomUUID() });
      else if (state.phase !== 'awaiting-choice') update(entry, { phase: 'awaiting-choice', background, requestId: randomUUID(), reason: null });
      else if (state.background.known !== background.known || state.background.count !== background.count) update(entry, { background });
      return;
    }
    const crossProvider = session.spec.agent !== target.agent;
    if (crossProvider && !entry.recovery && !entry.checkedTarget) {
      await checkTarget?.(session, target, signal);
      if (!currentChange()) return;
      entry.checkedTarget = true;
      entry.again = true;
      return;
    }
    if (crossProvider && !entry.recovery && !entry.projectHandoff) {
      await projectHandoff(entry, session, target, currentChange); return;
    }
    if (entry.handoff?.changeId !== state.changeId) { awaitDraft(entry, background); return; }
    clearTimeout(entry.handoffTimer); entry.handoffTimer = null;
    if (state.phase !== 'preparing') update(entry, { phase: 'preparing', background, requestId: null, reason: entry.recovery ? restoringSession : null });
    await switchSession(entry, session, target, currentChange, { discardBackground: entry.choice === 'now' && !entry.recovery,
      recovering: !!entry.recovery, crossProvider, signal, ...entry.projectHandoff });
  }
  async function switchSession(entry, source, target, currentChange, transition) {
    let prepared;
    try {
      const validate = () => {
        if (!currentChange()) throw changeError();
        const latest = activityOf(entry);
        if (!canSwitch(latest, entry) || transition.crossProvider && !entry.recovery && needsBackgroundChoice(entry, latest.background)) throw sourceBusy();
        refreshIdentity(entry, latest);
      };
      let publishHandoff;
      transition.beforeCommit = async () => {
        validate();
        try { publishHandoff = await transition.refresh?.(currentChange); }
        catch { throw missingHandoff(); }
      };
      transition.beginCommit = () => {
        validate();
        if (publishHandoff) {
          let written;
          try { written = publishHandoff(true); }
          catch { throw missingHandoff(); }
          if (!written) throw sourceBusy();
        }
        if (transition.crossProvider && !entry.recovery && !readableHandoff(transition.handoffFile)) throw missingHandoff();
        entry.committing = true;
      };
      prepared = await prepare(source, entry.legacy ? target.path : target, entry.handoff, currentChange, entry.recovery, transition);
      // Queued IPC answers can offer a newer draft before commit.
      await new Promise(resolve => setImmediate(resolve));
      validate();
      entry.inputStarted = false; entry.pendingFailure = false; entry.pendingSession = prepared.session;
      update(entry, { phase: 'switching' });
      const result = await prepared.commit();
      entry.session = prepared.session;
      entry.pendingSession = null;
      const recovered = !!entry.recovery;
      entry.previous = recovered || entry.inputStarted ? null : { ...source, draft: transition.crossProvider ? entry.handoff?.draft : null };
      if (entry.previous && transition.crossProvider && target.path === 'terminal') entry.terminalInputAt = observe(entry.session, target).confirmedInputAt || 0;
      entry.recovery = null; entry.recoveryDraft = null;
      let reason = recovered ? '新运行方式连接失败，已恢复原会话。' : result?.reason || null;
      try { publishHandoff?.(); }
      catch {
        reason ||= '交接文件中的角色状态未能更新。';
        update(entry, { handoffIncomplete: true });
      }
      await update(entry, { current: target.path, phase: 'stable', reason, requestId: null, outcome: recovered ? 'restored' : 'switched' });
      if (entry.pendingFailure && !entry.inputStarted) { entry.pendingFailure = false; recover(entry); }
    } catch (error) {
      if (prepared) await Promise.resolve().then(() => prepared.cancel()).catch(() => {});
      entry.pendingSession = null;
      if (!currentChange()) return;
      if (error.code === 'switch_source_busy') entry.again = true;
      else if (entry.recovery) await retryRecovery(entry, error);
      else await fail(entry, error);
    } finally {
      entry.committing = false;
    }
  }
  async function retryRecovery(entry, error) {
    entry.retries++;
    if (entry.retries >= maxRetries) {
      await retire(entry.session, restoreFailed);
      entry.failed = entry.state.changeId; entry.recovery = null;
      update(entry, { ...describeFailure(error), phase: 'stable', requestId: null, reason: restoreFailed, outcome: 'stopped' }); return;
    }
    update(entry, { phase: 'rolling-back', requestId: null, reason: '正在重试恢复原会话，草稿已保留。' });
    clearTimeout(entry.retry);
    entry.retry = setTimeout(() => { entry.retry = null; kick(entry); }, retryMs * 2 ** (entry.retries - 1));
    entry.retry.unref?.();
  }
  function recover(entry) {
    entry.rejectedTarget = entry.target;
    entry.recovery = entry.previous; entry.previous = null;
    const source = entry.recovery.spec, failed = entry.session.spec;
    const crossed = source.agent !== failed.agent;
    entry.recoveryDraft = crossed ? entry.handoff?.draft || entry.recovery.draft : null;
    entry.choice = 'now'; entry.handoff = null; entry.projectHandoff = null; entry.retries = 0;
    entry.attempt.abort(changeError()); entry.attempt = new AbortController();
    entry.target = { ...location(entry.recovery), model: entry.recovery.spec.model };
    update(entry, { changeId: ++changeId, target: entry.target.path, phase: 'preparing', requestId: null,
      reason: restoringSession, handoffIncomplete: undefined, cause: undefined, outcome: undefined,
      fromAgent: crossed ? source.agent : undefined, toAgent: crossed ? failed.agent : undefined, toModel: crossed ? failed.model ?? null : undefined,
      previousSession: crossed ? { agent: source.agent, providerSessionId: source.providerSessionId ?? null } : undefined });
    kick(entry);
  }
  function confirmTerminalInput(entry) {
    if (!entry.previous || entry.session.path !== 'terminal' || entry.previous.spec.agent === entry.session.spec.agent) return;
    if (observe(entry.session, entry.target).confirmedInputAt > entry.terminalInputAt) {
      entry.inputStarted = true; entry.previous = null;
    }
  }
  function decisionFor(session) {
    const chosen = choose(session), value = typeof chosen === 'string' ? { path: chosen } : chosen;
    const target = { agent: value?.agent || session.spec.agent, path: value?.path || session.path, ...(value?.model !== undefined && { model: value.model }) };
    return { target, legacy: !value?.agent, unavailable: value?.path ? null : value?.reason || null,
      legacyStable: !value?.agent && value?.path === session.path };
  }
  function startChange(entry, session, { target, legacy, unavailable }) {
    const supersededNote = entry.state?.phase === 'handing-off' && entry.session.identity === session.identity && observe(session, target).state !== 'idle';
    clearTimers(entry);
    entry.attempt?.abort(changeError());
    Object.assign(entry, { session, target, legacy, unavailable, choice: null, handoff: null, projectHandoff: null, noteWait: null, leaveHandoff: false,
      fallbackHandoff: supersededNote && prepareFallbackHandoff ? 'the routing changed while the previous lead was writing its note' : null,
      checkedTarget: false, attempt: new AbortController() });
    const crossProvider = session.spec.agent !== target.agent;
    const staying = sameLocation(location(session), target) && (!unavailable || !session.record);
    const patch = { changeId: ++changeId, current: session.path, target: target.path,
      phase: staying ? 'stable' : 'waiting-turn',
      background: { known: false, count: null }, requestId: null, reason: unavailable,
      ...(crossProvider && { fromAgent: session.spec.agent, toAgent: target.agent, toModel: target.model ?? null,
        previousSession: { agent: session.spec.agent, providerSessionId: session.spec.providerSessionId ?? null } }) };
    if (crossProvider || entry.state?.fromAgent) {
      savePendingLeadSwitch(session.spec.terminalId, crossProvider ? { fromAgent: session.spec.agent, toAgent: target.agent } : null);
    }
    if (entry.state) { entry.state = {}; update(entry, patch); }
    else entry.state = patch;
    if (!staying) kick(entry);
  }
  function reconcile(retryFailed = false) {
    if (closed) return;
    const live = new Set();
    for (const session of list()) {
      if (session.spec.owner === 'dispatch' || session.spec.kind === 'ssh' || !session.spec.agent) continue;
      const id = session.spec.terminalId; live.add(id);
      let entry = entries.get(id);
      if (entry?.committing || entry?.pendingSession?.identity === session.identity) { entry.reconcileAfterCommit = retryFailed || (() => false); continue; }
      if (entry && entry.session.identity !== session.identity && !entry.task) { remove(entry); entry = null; }
      const decision = decisionFor(session), { target, unavailable } = decision;
      const retry = typeof retryFailed === 'function' ? retryFailed(session, target) : retryFailed;
      if (entry?.recovery) {
        if (!sameTarget(entry.rejectedTarget, target) || retry) entry.reconcileAfterCommit = retryFailed || (() => false);
        continue;
      }
      if (entry?.state.outcome === 'restored' && !retry && sameTarget(target, entry.rejectedTarget)) continue;
      if (entry) {
        const failed = entry.failed === entry.state.changeId;
        const atTarget = entry.state.phase === 'stable' && sameLocation(location(session), target) && sameLocation(entry.target, target);
        if (entry.unavailable === unavailable && (atTarget || sameTarget(entry.target, target) && !(retry && failed))) {
          if (!entry.task) entry.session = session;
          if (entry.state.phase !== 'stable') kick(entry);
          continue;
        }
      } else {
        if (sameLocation(location(session), target) && !unavailable && !decision.legacyStable) continue;
        entry = {}; entries.set(id, entry);
      }
      startChange(entry, session, decision);
    }
    for (const [id, entry] of entries) if (!live.has(id) && !entry.task) {
      update(entry, { phase: 'stable', requestId: null }); remove(entry);
    }
  }
  return {
    reconcile,
    observe(id) {
      const entry = entries.get(id);
      if (entry && entry.state.phase === 'stable') confirmTerminalInput(entry);
      if (entry && entry.state.phase !== 'stable' && !entry.retry) kick(entry);
    },
    state: id => entries.get(id)?.state || null,
    retained: id => {
      const entry = entries.get(id);
      return !!entry && (entry.failed === entry.state.changeId || entry.state.outcome === 'restored') && entry.state.phase === 'stable' && entry.state.current === 'api';
    },
    handoff: id => entries.get(id)?.handoff || null,
    recovering: id => !!entries.get(id)?.recovery,
    waiting: () => [...entries.values()].filter(entry => entry.state.phase !== 'stable').length,
    // An owner choice, an unfinished turn or a scheduled retry does not count as an active operation.
    async settled() {
      for (let tasks; (tasks = [...entries.values()].map(entry => entry.task).filter(Boolean)).length;) await Promise.allSettled(tasks);
    },
    input(id, runtimeSessionId, terminalKey = false) {
      const entry = entries.get(id);
      if (!entry) return;
      const bound = [entry.session, entry.pendingSession].find(session => session?.spec.runtimeSessionId === runtimeSessionId);
      if (!bound || terminalKey && entry.state.fromAgent && bound.path === 'terminal' && !observe(bound, entry.target).submitted) return;
      entry.inputStarted = true; entry.previous = null;
    },
    failed(id, runtimeSessionId) {
      const entry = entries.get(id);
      if (entry && entry.session.spec.runtimeSessionId === runtimeSessionId) confirmTerminalInput(entry);
      if (!entry || entry.inputStarted || entry.recovery) return false;
      if (entry.pendingSession?.spec.runtimeSessionId === runtimeSessionId) { entry.pendingFailure = true; return true; }
      if (entry.session.spec.runtimeSessionId !== runtimeSessionId || !entry.previous) return false;
      recover(entry); return true;
    },
    answer(id, runtimeSessionId, answer) {
      const entry = entries.get(id);
      if (!entry || entry.session.spec.runtimeSessionId !== runtimeSessionId && !(entry.session.path === 'terminal' && runtimeSessionId === id)) return { accepted: false };
      if (answer.switch) {
        const value = answer.switch;
        if (!entry.state.requestId || value.changeId !== entry.state.changeId || value.requestId !== entry.state.requestId) return { accepted: false };
        if (entry.state.phase === 'handing-off') {
          if (value.action !== 'now') return { accepted: false };
          entry.leaveHandoff = true;
          entry.skipNote?.abort();
          update(entry, { requestId: null });
          kick(entry); return { accepted: true };
        }
        if (!['awaiting-choice', 'waiting-background'].includes(entry.state.phase)) return { accepted: false };
        entry.choice = value.action;
        const waiting = value.action === 'wait';
        const phase = waiting ? 'waiting-background' : entry.state.fromAgent ? 'awaiting-choice' : 'preparing';
        update(entry, { requestId: waiting ? entry.state.requestId : null, phase });
        kick(entry); return { accepted: true };
      }
      const value = answer.handoff;
      if (!value || value.changeId !== entry.state.changeId || entry.state.phase !== 'preparing'
        || entry.handoff && value.draft.version < entry.handoff.draft.version) return { accepted: false };
      if (entry.handoff?.draft.version === value.draft.version) return { changeId: value.changeId, version: value.draft.version,
        accepted: JSON.stringify(entry.handoff.draft) === JSON.stringify(value.draft) };
      if (entry.handoff) Object.assign(entry.handoff, structuredClone(value));
      else entry.handoff = structuredClone(value);
      kick(entry);
      return { changeId: value.changeId, version: value.draft.version, accepted: true };
    },
    forget(id) { const entry = entries.get(id); if (entry) { update(entry, { phase: 'stable', requestId: null }); remove(entry); } },
    async close() {
      closed = true;
      for (const entry of entries.values()) abort(entry);
      await Promise.allSettled([...entries.values()].map(entry => entry.task)); entries.clear();
    },
  };
}
module.exports = { createSwitches, withinDeadline };
