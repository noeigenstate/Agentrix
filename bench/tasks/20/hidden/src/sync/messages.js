// Requests and answers are single JSON texts. An answer is { ok: true, ... } or { ok: false, code, message }.
import { TidewellError } from '../errors.js';

export const encode = message => JSON.stringify(message);

export function decodeRequest(text) {
  let message = null;
  try { message = JSON.parse(text); } catch { /* reported below */ }
  if (message === null || typeof message !== 'object' || typeof message.type !== 'string') {
    throw new TidewellError('BAD_REQUEST', 'the request is not a JSON object with a type');
  }
  return message;
}

// The content of an answer; a refusal comes back as the error it names.
export function decodeAnswer(text) {
  let answer = null;
  try { answer = JSON.parse(text); } catch { /* reported below */ }
  if (answer?.ok === true) return answer;
  if (answer?.ok === false && typeof answer.code === 'string') throw new TidewellError(answer.code, answer.message);
  // A hotel's login page, a proxy's error: whatever this is, the hub did not say it.
  throw new TidewellError('LINK_TIMEOUT', 'the answer did not come from the hub');
}

export const answerOf = result => encode({ ok: true, ...result });
export const refusalOf = error => encode({ ok: false, code: error.code, message: error.message });
