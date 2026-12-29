const { randomUUID } = require('node:crypto');
const fs = require('node:fs');

const draftBlocked = '输入框里有未发送的文字';
const restoreFailed = '原会话恢复失败，草稿已保留，请重新启动会话。';
const restoringSession = '新运行方式连接失败，正在恢复原会话。';
const idle = { state: 'idle', background: { known: true, count: 0 } };
const ended = new Set(['stopped', 'failed', 'disconnected']);
const targetExit = new Set(['switch_target_exited', 'process_exited', 'disconnected']);
const targetTimeout = new Set(['switch_target_timeout', 'native_ready_timeout', 'sdk_initialization_timeout', 'rpc_timeout', 'timeout']);
const stopRetry = error => error?.uncertain || error?.confirmed || error?.code === 'native_ready_timeout' && error.uncertain !== false
  || error?.code === 'ssh_auth_cancelled' || ['auth', 'unsupported'].includes(error?.category);
const changeError = () => new Error('session_changed');
const location = session => ({ agent: session.spec.agent, path: session.path });
const sameLocation = (left, right) => left.agent === right.agent && left.path === right.path;
const sameTarget = (left, right) => sameLocation(left, right) && (left.model ?? null) === (right.model ?? null)
  && (left.effort ?? null) === (right.effort ?? null) && (left.fast ?? false) === (right.fast ?? false) && left.team === right.team;
const destination = (source, target) => ({ fromAgent: source.agent, toAgent: target.agent, toModel: target.model ?? null,
  toEffort: target.effort ?? null, toFast: target.fast ?? false });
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
  list, choose, observe, prepare, publish, shows = () => null, prepareHandoff, reserveLeadHandoff, checkTarget, retire = async () => {},
  savePendingLeadSwitch = () => {}, stopSource, restoreSource, disconnectSource,
  retryMs = 1000, maxRetries = 4, handoffTimeoutMs = 15000, prepareHandoffTimeoutMs = 2000, checkTargetTimeoutMs = 15000,
}) {
  const entries = new Map(), cleaning = new Set(), pendingCleanups = new Map();
  let changeId = 0, closed = false;
  function trackCleanup(id, promise) {
    if (!promise) return;
    const prior = pendingCleanups.get(id);
    const tracked = (prior ? Promise.allSettled([prior, promise]) : Promise.resolve(promise)).finally(() => {
      if (pendingCleanups.get(id) === tracked) pendingCleanups.delete(id);
    });
    pendingCleanups.set(id, tracked);
    return tracked;
  }
  function clearTimers(entry) {
    clearTimeout(entry.retry); clearTimeout(entry.handoffTimer);
    entry.retry = entry.handoffTimer = null;
  }
  function abort(entry) {
    clearTimers(entry);
    try { entry.attempt?.abort(changeError()); }
    finally { dropWarm(entry); }
  }
  // A move to another CLI goes on while its new lead is known to be gone already, or a save made during its commit is still to be looked at.
  const isMoving = entry => !!entry.state.fromAgent && !entry.routing && !entry.cancelled
    && (entry.state.phase !== 'stable' || entry.committing && entry.pendingFailure || !!entry.task && !!entry.reconcileAfterCommit);
  function endMove(entry) {
    if (!entry.over || !closed && isMoving(entry)) return;
    entry.over.resolve();
    entry.over = null;
  }
  function remove(entry) {
    if (entries.get(entry.session.spec.terminalId) === entry) entries.delete(entry.session.spec.terminalId);
    entry.cancelled = true;
    endMove(entry);
    abort(entry);
  }
  function update(entry, patch) {
    if (entry.cancelled) return;
    const { phase, fromAgent, background } = entry.state;
    if (background && patch.background?.known === background.known && patch.background.count === background.count) patch = { ...patch, background };
    if (Object.entries(patch).every(([key, value]) => entry.state[key] === value)) return;
    entry.state = { ...entry.state, ...patch, revision: (entry.state.revision ?? 0) + 1 };
    let saveError;
    if (fromAgent && fromAgent !== entry.state.toAgent && phase !== 'stable' && entry.state.phase === 'stable') {
      try { savePendingLeadSwitch(entry.session.spec.terminalId, null); }
      catch (error) { saveError = error; }
    }
    const published = publish(entry.session, structuredClone(entry.state));
    endMove(entry);
    if (saveError) {
      published?.catch?.(() => {});
      throw saveError;
    }
    return published;
  }
  function fail(entry, error) {
    if (closed || entry.cancelled) return;
    entry.failed = entry.state.changeId;
    clearTimers(entry);
    dropWarm(entry);
    // The source keeps the draft just as a committed target does, until it accepts an owner input.
    if (entry.handoff && entry.session.record) {
      entry.session.record.handoff = entry.handoff;
      entry.handoff = null;
    }
    const failure = describeFailure(error);
    if (!entry.state.fromAgent && error?.beforeInput === true) delete failure.cause;
    const retry = entry.state.fromAgent && !entry.routing && failure.cause !== 'switch_source_ended';
    const result = { phase: 'stable', requestId: retry ? randomUUID() : null, ...failure, outcome: 'failed' };
    // A stop without a confirmed turn end closed the source. Keep input gated until its replacement owns the pane.
    const { record } = entry.session;
    const retired = record?.retiring && !record.stopError;
    // A model save can replace the rollback. Only the last attempt may report the loss of the source.
    if (entry.rollback || entry.routing && retired) {
      const stopped = entry.rollback ?? result;
      entry.rollback = null;
      disconnectSource(entry.session, error, restoreFailed);
      return update(entry, { ...stopped, outcome: 'stopped', reason: restoreFailed, requestId: null });
    }
    if (retry && retired) {
      entry.rollback = result;
      update(entry, { phase: 'rolling-back', requestId: null, reason: restoringSession });
      kick(entry);
      return;
    }
    return update(entry, result);
  }
  async function handoffExpired(entry, version) {
    if (closed || entry.cancelled || entry.state.phase === 'stable' || entry.state.changeId !== version || entry.handoff?.changeId === version) return;
    if (entry.recovery && entry.recoveryDraft) {
      entry.handoff = { changeId: version, draft: entry.recoveryDraft };
      kick(entry);
      return;
    }
    if (!entry.recovery) return fail(entry, Object.assign(new Error('未能接收输入草稿，已保留原输入界面，请重试切换。'),
      { code: 'draft_handoff_timeout', beforeInput: true }));
    entry.failed = version;
    await retire(entry.session, restoreFailed, entry.recovery);
    entry.recovery = null;
    if (entry.state.changeId === version) update(entry, {
      phase: 'stable', requestId: null, reason: restoreFailed, outcome: 'stopped',
      ...(entry.state.fromAgent && { cause: 'draft_handoff_timeout' }),
    });
  }
  function expireDraft(entry, version) {
    void handoffExpired(entry, version).catch(error => { if (entry.state.changeId === version) fail(entry, error); });
  }
  function kick(entry) {
    if (closed || entry.cancelled || entry.routing) return;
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
      endMove(entry);
      if (entry.again) { entry.again = false; kick(entry); }
    });
  }
  function activityOf(entry) {
    if (entry.recovery) return idle;
    const activity = observe(entry.session, entry.target);
    // The router owns interruption and retirement. No old queue or background event can reopen its input gate.
    return entry.stopping ? { ...idle, providerSessionId: activity.providerSessionId } : activity;
  }
  function refreshIdentity(entry, activity) {
    const { spec } = entry.session;
    if (!activity.providerSessionId || spec.providerSessionId === activity.providerSessionId) return;
    spec.providerSessionId = activity.providerSessionId;
    if (entry.state.previousSession) update(entry, { previousSession: { agent: spec.agent, providerSessionId: spec.providerSessionId } });
  }
  const canSwitch = activity => activity.state === 'idle' && !activity.draftBlocked && !activity.pending;
  const needsBackgroundChoice = (entry, background) => entry.choice !== 'now' && (!background?.known || background.count > 0);

  function dropWarm(entry) {
    const warm = entry.warm;
    if (!warm) return;
    entry.warm = null;
    warm.abort.abort(changeError());
    const retired = Promise.resolve(warm.task).then(() => warm.prepared?.cancel()).catch(() => {}).finally(() => {
      try { warm.reservation?.discard?.(); } catch {}
    });
    const cleanup = Promise.all([entry.cleanup, retired]).finally(() => {
      if (entry.cleanup === cleanup) entry.cleanup = null;
      cleaning.delete(cleanup);
    });
    entry.cleanup = cleanup;
    cleaning.add(cleanup);
  }

  function startWarmup(entry) {
    const { session, target } = entry;
    const warm = entry.warm = { abort: new AbortController(), reservation: reserveLeadHandoff?.(session.spec.terminalId) };
    const { signal } = warm.abort;
    const current = () => !closed && !entry.cancelled && entry.warm === warm && !signal.aborted;
    // Each fresh conversation has its own runtime and handoff file. Reap superseded starts in parallel.
    warm.task = Promise.resolve().then(async () => {
      await entry.stopping;
      await withinDeadline(() => checkTarget?.(session, target, signal), checkTargetTimeoutMs, 'switch_target_timeout', signal);
      if (!current()) return;
      warm.checked = true;
      kick(entry);
      warm.prepared = await prepare(session, target, null, current, null, {
        signal, crossProvider: true, handoffFile: warm.reservation?.file, onStageLost: () => { if (current() && !entry.committing) kick(entry); },
      });
    }).catch(error => { if (current()) return rewarm(entry, error); }).finally(() => {
      warm.task = null;
      if (current()) kick(entry);
    });
  }

  function rewarm(entry, error) {
    const code = error?.code || error?.message;
    const exited = targetExit.has(code);
    if (stopRetry(error) || !exited && !targetTimeout.has(code)) return fail(entry, error);
    if (entry.warmRestarts++) return fail(entry, exited ? new Error('switch_target_exited') : error);
    dropWarm(entry);
    entry.projectHandoff = null;
    waitForSource(entry, { requestId: null, reason: null });
    startWarmup(entry);
  }

  function waitForSource(entry, patch) {
    if (entry.state.phase === 'preparing' || entry.state.phase === 'switching') {
      clearTimeout(entry.handoffTimer); entry.handoffTimer = null;
      entry.handoff = null;
      patch = { ...patch, changeId: ++changeId };
    }
    update(entry, { phase: 'waiting-turn', ...patch });
  }

  async function readProjectHandoff(entry, current) {
    const { session, target, attempt, warm } = entry;
    const valid = () => current() && entry.warm === warm && entry.failed !== entry.state.changeId;
    let result;
    try {
      result = await withinDeadline(() => prepareHandoff?.(session, target, { current: valid, handoffFile: warm.reservation?.file }),
        prepareHandoffTimeoutMs, 'project_handoff_timeout', attempt.signal);
    } catch { if (valid()) throw missingHandoff(); }
    if (!valid()) return;
    if (!result) throw missingHandoff();
    entry.projectHandoff = result;
    entry.again = true;
  }
  function awaitDraft(entry, background) {
    const { changeId: version, phase } = entry.state;
    if (phase !== 'preparing') update(entry, { phase: 'preparing', background, requestId: null, reason: entry.recovery ? restoringSession : null });
    if (entry.handoffTimer) return;
    entry.handoffTimer = setTimeout(() => {
      entry.handoffTimer = null;
      expireDraft(entry, version);
    }, handoffTimeoutMs);
    entry.handoffTimer.unref?.();
  }
  async function advance(entry) {
    const { state, session, target } = entry, signal = entry.attempt.signal;
    const currentChange = () => !closed && !entry.cancelled && !signal.aborted;
    if (entry.cleanup && !entry.warm) {
      await entry.cleanup;
      if (!currentChange()) return;
    }
    if (entry.rollback) {
      const failure = entry.rollback;
      const resumed = await restoreSource(session, signal);
      if (!currentChange()) return;
      entry.rollback = null;
      entry.session = resumed;
      return update(entry, failure);
    }
    const activity = activityOf(entry);
    refreshIdentity(entry, activity);
    if (ended.has(activity.state)) {
      if (state.fromAgent && !entry.recovery) { fail(entry, new Error('switch_source_ended')); return; }
      try { update(entry, { phase: 'stable', requestId: null }); } finally { remove(entry); } return;
    }
    if (entry.unavailable && session.record) {
      if (activity.state !== 'idle') {
        update(entry, { phase: 'waiting-turn', requestId: null, reason: 'API 路径已不可用，本轮结束后停止会话。' }); return;
      }
      const result = await retire(session, entry.unavailable); clearTimers(entry);
      try { update(entry, { phase: 'stable', requestId: null, reason: result?.reason || 'API 路径已不可用，会话已停止。', outcome: 'stopped' }); } finally { remove(entry); } return;
    }
    if (sameLocation(location(session), target) || entry.failed === state.changeId) return;
    const seen = activity.background;
    const background = seen?.known === true && Number.isSafeInteger(seen.count) && seen.count >= 0
      ? { known: true, count: seen.count } : { known: false, count: null };
    const crossProvider = session.spec.agent !== target.agent;
    const forward = crossProvider && !entry.recovery;
    if (forward && entry.warm?.prepared?.ready?.() === false) { rewarm(entry, entry.warm.prepared.failure()); return; }
    if (!canSwitch(activity)) {
      waitForSource(entry, { background, requestId: entry.choice === 'wait' ? state.requestId : null,
        reason: activity.draftBlocked ? draftBlocked : null });
      return;
    }
    if (needsBackgroundChoice(entry, background)) {
      if (entry.choice === 'wait') waitForSource(entry, { phase: 'waiting-background', background, requestId: state.requestId || randomUUID() });
      else if (state.phase !== 'awaiting-choice') waitForSource(entry, { phase: 'awaiting-choice', background, requestId: randomUUID(), reason: null });
      else if (state.background.known !== background.known || state.background.count !== background.count) update(entry, { background });
      return;
    }
    if (forward) {
      if (!entry.warm?.checked) return;
      if (!entry.projectHandoff || entry.projectHandoff.isCurrent?.() === false) { await readProjectHandoff(entry, currentChange); return; }
      if (!entry.warm?.prepared) return;
    }
    if (entry.handoff?.changeId !== state.changeId) { awaitDraft(entry, background); return; }
    clearTimeout(entry.handoffTimer); entry.handoffTimer = null;
    if (state.phase !== 'preparing') update(entry, { phase: 'preparing', background, requestId: null, reason: entry.recovery ? restoringSession : null });
    await switchSession(entry, session, target, currentChange, { discardBackground: entry.choice === 'now' && !entry.recovery,
      recovering: !!entry.recovery, crossProvider, signal, ...entry.projectHandoff });
  }
  async function switchSession(entry, source, target, currentChange, transition) {
    const warm = entry.warm;
    let prepared = warm?.prepared;
    try {
      const validate = () => {
        if (!currentChange()) throw changeError();
        const latest = activityOf(entry);
        refreshIdentity(entry, latest);
        if (!canSwitch(latest) || transition.crossProvider && !entry.recovery && needsBackgroundChoice(entry, latest.background)
          || entry.projectHandoff?.isCurrent?.() === false) throw sourceBusy();
      };
      transition.beforeCommit = () => {
        validate();
        if (!warm) return;
        try { if (entry.projectHandoff.write?.() === false) throw sourceBusy(); }
        catch (error) { throw error.code === 'switch_source_busy' ? error : missingHandoff(); }
        if (!readableHandoff(transition.handoffFile)) throw missingHandoff();
        transition.roomRunIds = entry.projectHandoff.roomRunIds;
      };
      transition.beginCommit = () => {
        validate();
        entry.committing = true;
      };
      if (!prepared) {
        prepared = await prepare(source, entry.legacy ? target.path : target, entry.handoff, currentChange, entry.recovery, transition);
        // Queued IPC answers can offer a newer draft before a same-provider commit.
        await new Promise(resolve => setImmediate(resolve));
      }
      validate();
      entry.inputStarted = false; entry.pendingFailure = false; entry.pendingSession = prepared.session;
      update(entry, { phase: 'switching' });
      const result = await prepared.commit(entry.handoff, transition);
      if (warm) {
        entry.projectHandoff.mergeRoleEnds?.();
        warm.reservation?.keep?.();
      }
      entry.warm = null;
      entry.projectHandoff = null;
      entry.session = prepared.session;
      entry.pendingSession = null;
      const recovered = !!entry.recovery;
      if (warm && entry.state.previousSession?.providerSessionId) {
        entry.history = { changeId: entry.state.changeId, spec: source.spec, exit: result?.retirement };
      }
      entry.previous = recovered || entry.inputStarted ? null : { ...source, retirement: result?.retirement,
        draft: transition.crossProvider ? entry.handoff?.draft : null };
      // The committed record owns the handoff until the first accepted owner input.
      entry.handoff = null; entry.recovery = null; entry.recoveryDraft = null;
      const reason = recovered ? '新运行方式连接失败，已恢复原会话。' : result?.reason || null;
      await update(entry, { current: target.path, phase: 'stable', reason, requestId: null, outcome: recovered ? 'restored' : 'switched' });
      if (result?.retirement) noteRetirement(entry, result.retirement);
      if (entry.pendingFailure && !entry.inputStarted) { entry.pendingFailure = false; recover(entry); }
    } catch (error) {
      if (!warm && prepared) await Promise.resolve().then(() => prepared.cancel()).catch(() => {});
      entry.pendingSession = null;
      if (!currentChange()) return;
      if (warm && prepared?.ready?.() === false && !entry.committing) rewarm(entry, prepared.failure());
      else if (error.code === 'switch_source_busy') {
        waitForSource(entry, { requestId: null });
        entry.again = true;
      } else if (entry.recovery) await retryRecovery(entry, error);
      else await fail(entry, error);
    } finally {
      entry.committing = false;
      endMove(entry);
    }
  }
  async function retryRecovery(entry, error) {
    entry.retries++;
    if (stopRetry(error) || entry.retries >= maxRetries) {
      await retire(entry.session, restoreFailed, entry.recovery);
      entry.again = false;
      entry.failed = entry.state.changeId; entry.recovery = null;
      update(entry, { ...describeFailure(error), phase: 'stable', requestId: null, reason: restoreFailed, outcome: 'stopped' }); return;
    }
    update(entry, { phase: 'rolling-back', requestId: null, reason: '正在重试恢复原会话，草稿已保留。' });
    clearTimeout(entry.retry);
    entry.retry = setTimeout(() => { entry.retry = null; kick(entry); }, retryMs * 2 ** (entry.retries - 1));
    entry.retry.unref?.();
  }
  function noteRetirement(entry, retirement) {
    const { changeId } = entry.state;
    const task = retirement.then(reason => {
      if (reason && !closed && !entry.cancelled && entry.state.changeId === changeId) update(entry, { reason });
    }).finally(() => cleaning.delete(task));
    cleaning.add(task);
  }
  function recover(entry) {
    // A second switch may already have a fresh target. It cannot resume the previous conversation.
    abort(entry);
    entry.rejectedTarget = entry.target;
    entry.recovery = entry.previous; entry.previous = null;
    const source = entry.recovery.spec, failed = entry.session.spec;
    const crossed = source.agent !== failed.agent;
    entry.recoveryDraft = crossed ? entry.handoff?.draft || entry.recovery.draft : null;
    entry.choice = 'now'; entry.handoff = null; entry.projectHandoff = null; entry.history = null; entry.retries = 0;
    entry.attempt = new AbortController();
    entry.target = { ...location(entry.recovery), model: entry.recovery.spec.model };
    entry.shown = shows(source);
    update(entry, { changeId: ++changeId, target: entry.target.path, phase: 'preparing', requestId: null,
      reason: restoringSession, cause: undefined, outcome: undefined,
      // Nothing is promised of the way back.
      ...(crossed && { ...destination(source, failed), toPermissions: null }),
      previousSession: crossed ? { agent: source.agent, providerSessionId: source.providerSessionId ?? null } : undefined });
    kick(entry);
  }
  function decisionFor(session) {
    const chosen = choose(session), value = typeof chosen === 'string' ? { path: chosen } : chosen;
    // An SSH session runs on the server's sign-in: it moves only to another CLI, never to another path of its own.
    if (session.spec.kind === 'ssh' && (value?.agent ?? session.spec.agent) === session.spec.agent) {
      return { target: location(session), legacy: false, unavailable: null, legacyStable: false };
    }
    const target = { ...value, agent: value?.agent || session.spec.agent, path: value?.path || session.path };
    return { target, legacy: !value?.agent, unavailable: value?.path ? null : value?.reason || null,
      legacyStable: !value?.agent && value?.path === session.path };
  }
  function startChange(entry, session, { target, legacy, unavailable }) {
    if (entry.attempt) abort(entry);
    if (entry.handoff && session.record) session.record.handoff = entry.handoff;
    Object.assign(entry, { session, target, legacy, unavailable, choice: null, handoff: null, projectHandoff: null, stopping: null,
      history: null, rollback: null, warmRestarts: 0, attempt: new AbortController() });
    const crossProvider = session.spec.agent !== target.agent;
    entry.shown = crossProvider ? shows({ ...session.spec, agent: target.agent }) : null;
    const staying = sameLocation(location(session), target) && (!unavailable || !session.record);
    const patch = { changeId: ++changeId, current: session.path, target: target.path,
      phase: staying ? 'stable' : 'waiting-turn',
      background: { known: false, count: null }, requestId: null, reason: unavailable,
      ...(crossProvider && { ...destination(session.spec, target), toPermissions: entry.shown?.permissions ?? null,
        previousSession: { agent: session.spec.agent, providerSessionId: session.spec.providerSessionId ?? null } }) };
    if (crossProvider || entry.state?.fromAgent) {
      savePendingLeadSwitch(session.spec.terminalId, crossProvider ? { fromAgent: session.spec.agent, toAgent: target.agent } : null);
    }
    if (entry.state || crossProvider) { entry.state = {}; update(entry, patch); }
    else entry.state = patch;
    if (crossProvider) {
      entry.stopping = stopSource?.(session.record);
      startWarmup(entry);
    }
    if (!staying) kick(entry);
  }
  function reconcile(retryFailed = false) {
    if (closed) return;
    const live = new Set();
    for (const session of list()) {
      if (session.spec.owner === 'dispatch' || !session.spec.agent) continue;
      const id = session.spec.terminalId; live.add(id);
      let entry = entries.get(id);
      if (entry?.committing || entry?.pendingSession?.identity === session.identity) { entry.reconcileAfterCommit = retryFailed || (() => false); continue; }
      if (entry && entry.session.identity !== session.identity && !entry.task) { remove(entry); entry = null; }
      const decision = decisionFor(session), { target, unavailable } = decision;
      const retry = typeof retryFailed === 'function' ? retryFailed(session, target) : retryFailed;
      if (entry?.routing) {
        if (sameLocation(location(session), target) && !unavailable) continue;
        remove(entry);
        entry = null;
      }
      if (entry?.recovery) {
        if (!sameTarget(entry.rejectedTarget, target) || retry) entry.reconcileAfterCommit = retryFailed || (() => false);
        continue;
      }
      if (entry?.state.outcome === 'restored' && !retry && sameTarget(target, entry.rejectedTarget)) continue;
      if (entry) {
        const failed = entry.failed === entry.state.changeId;
        const atTarget = entry.state.phase === 'stable' && sameLocation(location(session), target) && sameLocation(entry.target, target);
        if (entry.unavailable === unavailable && (atTarget || sameTarget(entry.target, target) && !(retry && failed))) {
          if (!entry.task && !entry.warm) entry.session = session;
          if (entry.state.phase !== 'stable') kick(entry);
          continue;
        }
      } else {
        if (sameLocation(location(session), target) && !unavailable && !decision.legacyStable) continue;
        entry = {}; entries.set(id, entry);
      }
      startChange(entry, session, decision);
    }
    for (const [id, entry] of entries) if (!live.has(id) && !entry.committing) {
      try { update(entry, { phase: 'stable', requestId: null }); } finally { remove(entry); }
    }
  }
  function retry(entry) {
    const { state, session } = entry;
    if (!state.fromAgent || state.phase !== 'stable' || state.outcome !== 'failed') return false;
    const current = list().find(candidate => candidate.identity === session.identity && candidate.spec.terminalId === session.spec.terminalId
      && candidate.spec.skillSessionId === session.spec.skillSessionId && candidate.spec.runtimeSessionId === session.spec.runtimeSessionId);
    if (!current) return false;
    const decision = decisionFor(current);
    if (!sameTarget(decision.target, entry.target)) return false;
    startChange(entry, current, decision);
    return true;
  }
  return {
    reconcile,
    // In-place changes have no draft exchange. They still share the pane's sequence, cancellation and input gate.
    async route(session, options, apply) {
      const { terminalId: id } = session.spec, prior = entries.get(id);
      if (prior) {
        if (prior.handoff) session.record.handoff = prior.handoff;
        try { if (prior.state.fromAgent && prior.state.fromAgent !== prior.state.toAgent) savePendingLeadSwitch(id, null); }
        finally { remove(prior); }
      }
      const target = { ...location(session), ...options };
      const entry = { session, target, routing: true, state: {}, attempt: new AbortController() };
      entries.set(id, entry);
      update(entry, { changeId: ++changeId, current: session.path, target: session.path, phase: 'switching',
        ...destination(session.spec, target), background: idle.background, requestId: null, reason: null });
      const { signal } = entry.attempt;
      const task = (async () => {
        try {
          const result = await apply(signal);
          if (signal.aborted) return null;
          if (result.session) entry.session = result.session;
          await update(entry, { phase: 'stable', outcome: 'switched' });
          return result.value;
        } catch (error) {
          if (signal.aborted) return null;
          await fail(entry, error);
          throw error;
        }
      })();
      entry.task = task;
      cleaning.add(task);
      try { return await task; } finally { entry.task = null; cleaning.delete(task); }
    },
    observe(id) {
      const entry = entries.get(id);
      if (entry && entry.state.phase !== 'stable' && !entry.retry) kick(entry);
    },
    state: id => entries.get(id)?.state || null,
    // The in-place change on its way to this pane: settles with it. null when there is none, and for a move to another CLI.
    inPlace(id) {
      const entry = entries.get(id);
      return entry?.routing && entry.state.phase !== 'stable' ? entry.task ?? Promise.resolve() : null;
    },
    // A move to another CLI: settles once it is over, whichever conversation stands then. null when there is none.
    moving(id) {
      const entry = entries.get(id);
      return entry && isMoving(entry) ? (entry.over ||= Promise.withResolvers()).promise : null;
    },
    // The account, billing and permissions of the CLI this pane moves to, as they were when the owner's switch began.
    shown: id => entries.get(id)?.shown ?? null,
    rebindFailure(previous, session) {
      const entry = entries.get(session.spec.terminalId);
      if (entry?.session.record !== previous || entry.state.outcome !== 'failed') return false;
      entry.session = session;
      return true;
    },
    // The source of a failed lead move opens again, now that the process it could not stop has gone. The failure and its retry stay.
    async restore(id) {
      const entry = entries.get(id);
      if (!entry?.state.fromAgent || entry.routing || entry.state.phase !== 'stable' || entry.state.outcome !== 'failed') return false;
      const { phase, requestId, reason, cause, outcome } = entry.state;
      entry.rollback = { phase, requestId, reason, cause, outcome };
      update(entry, { phase: 'rolling-back', requestId: null, reason: restoringSession });
      kick(entry);
      while (entry.task) await entry.task;
      return true;
    },
    previousHistory(id, version) {
      const entry = entries.get(id);
      return entry?.history?.changeId === version && entry.state.phase === 'stable' && entry.state.outcome === 'switched' ? entry.history : null;
    },
    handoff: id => entries.get(id)?.handoff || null,
    recovering: id => !!entries.get(id)?.recovery,
    awaitingLeadInput(id, runtimeSessionId) {
      const entry = entries.get(id);
      return !!entry?.state.fromAgent && !entry.routing && entry.state.outcome === 'switched' && !entry.inputStarted && entry.session.spec.runtimeSessionId === runtimeSessionId;
    },
    waiting: () => [...entries.values()].filter(entry => entry.state.phase !== 'stable').length,
    // An owner choice, an unfinished turn or a scheduled retry does not count as an active operation.
    async settled() {
      for (let tasks; (tasks = [...cleaning, ...pendingCleanups.values(), ...[...entries.values()].flatMap(entry => [entry.task, entry.warm?.task])].filter(Boolean)).length;) {
        await Promise.allSettled(tasks);
      }
    },
    input(id, runtimeSessionId) {
      const entry = entries.get(id);
      if (!entry) return;
      const bound = [entry.session, entry.pendingSession].find(session => session?.spec.runtimeSessionId === runtimeSessionId);
      if (!bound) return;
      entry.inputStarted = true; entry.previous = null;
    },
    failed(id, runtimeSessionId) {
      const entry = entries.get(id);
      if (!entry || entry.inputStarted || entry.recovery) return false;
      if (entry.pendingSession?.spec.runtimeSessionId === runtimeSessionId) { entry.pendingFailure = true; return true; }
      if (entry.session.spec.runtimeSessionId !== runtimeSessionId || !entry.previous) return false;
      recover(entry); return true;
    },
    answer(id, runtimeSessionId, answer) {
      const entry = entries.get(id);
      if (!entry || entry.session.spec.runtimeSessionId !== runtimeSessionId) return { accepted: false };
      if (answer.switch) {
        const value = answer.switch;
        if (!entry.state.requestId || value.changeId !== entry.state.changeId || value.requestId !== entry.state.requestId) return { accepted: false };
        if (value.action === 'retry') return { accepted: retry(entry) };
        if (!['awaiting-choice', 'waiting-background'].includes(entry.state.phase)) return { accepted: false };
        entry.choice = value.action;
        const waiting = value.action === 'wait';
        const phase = waiting ? 'waiting-background' : entry.state.fromAgent ? 'awaiting-choice' : 'preparing';
        update(entry, { requestId: waiting ? entry.state.requestId : null, phase });
        kick(entry); return { accepted: true };
      }
      const value = answer.handoff, { changeId, phase } = entry.state;
      if (!value || value.changeId !== changeId) return { accepted: false };
      const previous = entry.handoff?.draft, { version } = value.draft;
      if (phase !== 'preparing' && (phase !== 'switching' || !previous)) return { accepted: false };
      if (phase === 'preparing' && previous?.version === version) {
        return { changeId, version, accepted: JSON.stringify(previous) === JSON.stringify(value.draft) };
      }
      if (previous && version <= previous.version) return { accepted: false };
      // The commit already holds this handoff by reference. Only the first copy needs to start it.
      if (previous) entry.handoff.draft = structuredClone(value.draft);
      else { entry.handoff = structuredClone(value); kick(entry); }
      return { changeId, version, accepted: true };
    },
    forget(id) {
      const entry = entries.get(id);
      if (!entry) return pendingCleanups.get(id);
      let done;
      try { update(entry, { phase: 'stable', requestId: null }); }
      finally {
        remove(entry);
        // Wait for cancellation to start the close and report any stop error. Pane removal also waits for the exit.
        done = trackCleanup(id, entry.session.record?.resuming ? Promise.allSettled([entry.cleanup, entry.task]) : entry.cleanup);
      }
      return done;
    },
    async close() {
      closed = true;
      for (const entry of entries.values()) { endMove(entry); abort(entry); }
      await Promise.allSettled([...cleaning, ...pendingCleanups.values(), ...[...entries.values()].map(entry => entry.task)]);
      entries.clear(); pendingCleanups.clear();
    },
  };
}
module.exports = { createSwitches, withinDeadline };
