// Path routing, JSON bodies and JSON or error responses.
import { ChronoMeshError, PayloadTooLargeError, RateLimitError, ValidationError } from '../core/errors.js';
import { isPlainObject } from '../core/validators.js';

export const BODY_LIMIT_BYTES = 1048576;

// Returns the decoded `:name` params when `segments` matches `pathname` exactly, otherwise null.
function matchSegments(segments, pathname) {
  const parts = pathname.split('/');
  if (parts.length !== segments.length) return null;
  const params = {};
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    const part = parts[i];
    if (!segment.startsWith(':')) {
      if (segment !== part) return null;
      continue;
    }
    if (part === '') return null;
    try {
      params[segment.slice(1)] = decodeURIComponent(part);
    } catch {
      return null;
    }
  }
  return params;
}

export function createRouter() {
  const routes = [];
  return {
    add(method, pattern, handler, meta = {}) {
      routes.push({ method: String(method).toUpperCase(), pattern, segments: pattern.split('/'), handler, meta });
    },
    match(method, pathname) {
      const allow = new Set();
      let found = null;
      for (const route of routes) {
        const params = matchSegments(route.segments, pathname);
        if (params === null) continue;
        allow.add(route.method);
        if (found === null && route.method === method) found = { route, params };
      }
      if (found !== null) {
        const { route, params } = found;
        return { status: 'ok', route: { method: route.method, pattern: route.pattern, handler: route.handler, meta: route.meta }, params };
      }
      if (allow.size === 0) return { status: 'not_found' };
      return { status: 'method_not_allowed', allow: [...allow].sort() };
    },
  };
}

function tooLarge(limit) {
  return new PayloadTooLargeError(`request body exceeds ${limit} bytes`, { details: { limit } });
}

// Reads the whole body. An oversized body is still drained to its end so the client receives the 413 response.
export function readJsonBody(req, { limit = BODY_LIMIT_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    let oversized = Number.isFinite(declared) && declared > limit;
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      if (oversized) return;
      total += chunk.length;
      if (total > limit) {
        oversized = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (oversized) return reject(tooLarge(limit));
      if (total === 0) return resolve({});
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return reject(new ValidationError('request body is not valid JSON', { code: 'INVALID_JSON', details: { field: 'body' } }));
      }
      if (!isPlainObject(body)) {
        return reject(new ValidationError('request body must be a JSON object', { code: 'INVALID_JSON', details: { field: 'body' } }));
      }
      resolve(body);
    });
  });
}

export function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

export function sendError(res, err, headers = {}) {
  if (res.headersSent) {
    res.end();
    return;
  }
  if (!(err instanceof ChronoMeshError)) {
    sendJson(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'internal error', details: null } }, headers);
    return;
  }
  const extra = { ...headers };
  if (err instanceof RateLimitError) {
    const details = err.details ?? {};
    extra['retry-after'] = String(Math.max(1, Math.ceil((details.retryAfterMs ?? 0) / 1000)));
    if (details.limit !== undefined) extra['x-ratelimit-limit'] = String(details.limit);
    extra['x-ratelimit-remaining'] = '0';
  }
  sendJson(res, err.status, { error: { code: err.code, message: err.message, details: err.details } }, extra);
}
