export function armTimeout(clock, ms, onTimeout) {
  return clock.setTimeout(onTimeout, ms);
}

export function followSignal(signal, controller) {
  signal?.addEventListener('abort', () => controller.abort(signal.reason));
}
