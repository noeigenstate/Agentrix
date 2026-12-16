// Reservations outlive the requests: detach cancellation as soon as an outcome wins.
export function watchRequest(hub, id, signal, report) {
  const { clock, options: { timeoutMs } } = hub;
  let finished = false;
  const cancel = () => finish(null);
  hub.active.set(id, cancel);
  signal?.addEventListener('abort', cancel, { once: true });
  const timeoutAt = clock.now() + timeoutMs;
  const timer = clock.setTimeout(() => finish({ reason: 'TIMEOUT' }), timeoutMs);

  function finish(outcome) {
    if (finished) return;
    finished = true;
    const now = clock.now();
    clock.clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    hub.active.set(id, null);

    // A result can arrive before a timer callback at the same clock tick.
    if (hub.stopAt <= timeoutAt && now >= hub.stopAt) report(null);
    else if (now >= timeoutAt) report({ reason: 'TIMEOUT' });
    else report(outcome);
  }
  return finish;
}
