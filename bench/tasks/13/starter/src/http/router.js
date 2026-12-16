// Path routing, JSON bodies and JSON or error responses. Draft: nothing works yet.

export const BODY_LIMIT_BYTES = 1048576;

export function createRouter() {
  throw new Error('not implemented');
}

export function readJsonBody(req, { limit = BODY_LIMIT_BYTES } = {}) {
  throw new Error('not implemented');
}

export function sendJson(res, status, body, headers = {}) {
  throw new Error('not implemented');
}

export function sendError(res, err, headers = {}) {
  throw new Error('not implemented');
}
