import { armTimeout, followSignal } from './timeout.js';

// Runs one send and hands every outcome to report; resolves with the first report's result.
export function attempt(send, message, { clock, timeoutMs, signal }, report) {
  const controller = new AbortController();
  followSignal(signal, controller);
  return new Promise((resolve, reject) => {
    const finish = (outcome) => report(outcome).then(resolve, reject);
    armTimeout(clock, timeoutMs, () => finish({ reason: 'TIMEOUT' }));
    let result;
    try {
      result = Promise.resolve(send(message, { signal: controller.signal }));
    } catch {
      finish({ reason: 'NETWORK' });
      return;
    }
    result.then((status) => finish({ status }), () => finish({ reason: 'NETWORK' }));
  });
}
