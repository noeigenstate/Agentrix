const connecting = new WeakMap();

// Keep only the latest save for a connecting host. Its readiness never holds the save receipt. `guide` is the team's guide
// as it is now: the server keeps it for the cards of roles added or redefined since the session opened.
function refreshRemoteRouting(remote, lead, routing, { bound, changed, failed, guide = null, t = text => text }) {
  if (remote.closed || remote.exited) return null;
  // Connected writes stay ordered. Only the newest save can send a request or publish its receipt.
  const pending = { attempt: remote.routingPending?.attempt, cancel };
  remote.routingPending?.cancel();
  remote.routingPending = pending;
  let timer, failures = 0;
  const exit = remote.onExit?.(cancel);
  const active = () => !remote.closed && !remote.exited && bound();
  const current = () => remote.routingPending === pending;
  function cancel() {
    clearTimeout(timer);
    exit?.dispose();
    if (current()) delete remote.routingPending;
  }
  const applied = () => {
    if (!current()) return;
    cancel();
    if (!active()) return;
    const previous = remote.appliedRouting?.conductor;
    remote.appliedRouting = { effective: routing?.effective ?? {}, roles: routing?.roles ?? [],
      ...(typeof lead.conductor === 'boolean' && { conductor: lead.conductor }) };
    // A local notification error must not retry a write the server already acknowledged.
    try { changed(typeof previous === 'boolean' && previous !== lead.conductor); }
    catch (error) { if (active()) failed(error); }
  };
  const update = async () => {
    if (!current()) return;
    if (!active()) return cancel();
    try {
      await remote.request('claude-lead', { claudeLead: lead, ...(guide && { guide }) }, { timeout: 15000, onLateSuccess: applied });
    } catch {
      if (!active() || !current()) return cancel();
      // The worker acknowledges a complete replacement. Until it does, neither the saved nor the old seats are safe to admit.
      timer = setTimeout(enqueue, Math.min(500 * 2 ** failures, 30000));
      timer.unref?.();
      if (++failures === 2) failed(new Error(t('团队设置已保存在本机，暂时无法确认服务器是否已应用，正在重试。')));
      return;
    }
    applied();
  };
  const enqueue = () => {
    pending.attempt = (pending.attempt || Promise.resolve()).catch(() => {}).then(update);
    return pending.attempt;
  };
  if (remote.connected) {
    connecting.delete(remote);
    return enqueue();
  }
  if (!connecting.has(remote)) {
    const flush = action => {
      const queued = connecting.get(remote);
      connecting.delete(remote);
      return queued?.[action]();
    };
    void remote.ready.then(() => flush('update'), () => flush('failed'));
  }
  connecting.set(remote, { update: enqueue, failed: () => { cancel(); if (bound()) failed(); } });
  return null;
}

module.exports = { refreshRemoteRouting };
