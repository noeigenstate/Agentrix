import { RelayError } from '../core/errors.js';

const STATUS = {
  BAD_JSON: 400,
  BAD_INPUT: 400,
  BAD_FILTER: 400,
  AUTH: 401,
  NOT_FOUND: 404,
  NOT_DEAD: 404,
  METHOD: 405,
  REPLAY: 409,
  DUPLICATE: 409,
  QUARANTINED: 409,
  TOO_LARGE: 413,
  NO_ROUTE: 422,
  STORAGE: 500,
  CLOSED: 503,
};

export function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

// Only the code leaves the server: messages and unexpected errors would leak internals.
export function sendError(res, error) {
  const code = error instanceof RelayError && Object.hasOwn(STATUS, error.code) ? error.code : 'STORAGE';
  sendJson(res, STATUS[code], { error: code });
}
