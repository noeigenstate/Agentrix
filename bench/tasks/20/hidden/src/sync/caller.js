// Asks the hub and waits out a bad line. The same request text goes out again until an answer comes or the attempts are
// used up; whether a lost request had reached the hub is not known here.
import { isCode } from '../errors.js';
import { decodeAnswer, encode } from './messages.js';

const TRANSIENT = ['LINK_TIMEOUT', 'BUSY'];

export function createCaller({ link, sleep, limits, report = () => {} }) {
  return async function call(message) {
    const text = encode(message);
    for (let attempt = 1; ; attempt++) {
      try {
        return decodeAnswer(await link.send(text));
      } catch (error) {
        if (!isCode(error, ...TRANSIENT) || attempt >= limits.attempts) throw error;
        report('retry', { type: message.type, attempt, reason: error.code });
        await sleep(limits.retryMs * 2 ** (attempt - 1));
      }
    }
  };
}
