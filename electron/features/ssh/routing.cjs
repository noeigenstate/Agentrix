const connecting = new WeakMap();
// Ceilings of earlier (512 KiB guide, 8 KiB seats, 2 MiB frame) and current (4 MiB, 15 KiB, 5.5 MiB) remote-worker.py.
const LEGACY_GUIDE_BYTES = 512 * 1024, LEGACY_SEAT_BYTES = 8192, LEGACY_MESSAGE_BYTES = 2 * 1024 * 1024;
const CURRENT_GUIDE_BYTES = 4 * 1024 * 1024, CURRENT_SEAT_BYTES = 15 * 1024, CURRENT_MESSAGE_BYTES = 5632 * 1024;
const CURRENT_SIZE_ERROR = /too large|size limit/i;

function sizeRefusalKind(remote, error, lead, guide, payload) {
  const message = String(error?.message || error || '');
  if (CURRENT_SIZE_ERROR.test(message)) return 'current';
  if (message === '远程请求过大。') {
    const frame = Buffer.byteLength(JSON.stringify({ channel: remote.channel ?? 1, ...payload, op: 'claude-lead', id: remote.nextId ?? 1 })) + 1;
    return frame > LEGACY_MESSAGE_BYTES && frame <= CURRENT_MESSAGE_BYTES ? 'legacy' : 'current';
  }
  if (message !== 'Could not update routing seats.') return null;
  const guideBytes = guide?.text ? Buffer.byteLength(guide.text) : 0;
  const rawSeats = lead?.seatsMap ? Buffer.byteLength(JSON.stringify(lead.seatsMap)) : 0;
  const wrappedSeats = lead?.seatsMap ? Buffer.byteLength(JSON.stringify({ format: 'agentrix.seat-map', version: 1, seats: lead.seatsMap })) : 0;
  if (guideBytes > CURRENT_GUIDE_BYTES || wrappedSeats > CURRENT_SEAT_BYTES) return 'current';
  return guideBytes > LEGACY_GUIDE_BYTES || rawSeats > LEGACY_SEAT_BYTES ? 'legacy' : null;
}

// Keep only the latest save for a connecting host. Its readiness never holds the save receipt. `guide` is the team's guide
// as it is now: the server keeps it for the cards of roles added or redefined since the session opened.
function refreshRemoteRouting(remote, lead, routing, { bound, changed, failed, guide = null, t = text => text }) {
  if (remote.closed || remote.exited) return null;
  // Connected writes stay ordered. Only the newest save can send a request or publish its receipt.
  let timer, failures = 0, superseded = false;
  const pending = { attempt: remote.routingPending?.attempt, cancel: () => { superseded = true; cancel(); } };
  remote.routingPending?.cancel();
  remote.routingPending = pending;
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
    const payload = { claudeLead: lead, ...(guide && { guide }) };
    try {
      await remote.request('claude-lead', payload, { timeout: 15000, onLateSuccess: applied });
    } catch (error) {
      if (superseded) return;
      const refusal = sizeRefusalKind(remote, error, lead, guide, payload);
      if (refusal) {
        cancel();
        if (bound()) failed(refusal === 'legacy'
          ? new Error(t('团队设置已保存在本机，但服务器上的 SSH 辅助程序版本较旧，无法接收这么大的团队配置。重新连接 SSH（或关闭该主机的全部终端后重新打开）即可自动更新服务器辅助程序并生效。'))
          : error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (!current() || !active()) return cancel();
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
