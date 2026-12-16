import { watchRequest } from './timeout.js';

export function attempt(hub, message, signal, report) {
  const controller = new AbortController();
  return new Promise((resolve) => {
    const finish = watchRequest(hub, message.id, signal, (outcome) => {
      resolve(report(outcome));
      if (!outcome || outcome.reason === 'TIMEOUT') controller.abort(signal?.reason);
    });
    const networkError = () => finish({ reason: 'NETWORK' });
    const { send } = hub;
    try {
      const result = send(message, { signal: controller.signal });
      if (typeof result === 'number') finish({ status: result });
      else Promise.resolve(result).then((status) => finish({ status }), networkError);
    } catch {
      networkError();
    }
  });
}
