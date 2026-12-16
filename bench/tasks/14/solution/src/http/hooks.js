import { fail } from '../core/errors.js';
import { isPlainObject } from '../core/validate.js';

const MAX_BYTES = 65536;
const BOM = [0xef, 0xbb, 0xbf];
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const COUNT = /^(0|[1-9]\d*)$/;
const TEXT_FIELDS = new Set(['id', 'endpoint', 'reason']);
const COUNT_FIELDS = new Set(['from', 'until', 'offset', 'limit']);

// Keeps at most one byte past the limit, so the hub still reports TOO_LARGE without buffering a huge body.
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      if (size > MAX_BYTES) return;
      chunks.push(chunk);
      size += chunk.length;
    });
    req.on('end', () => resolve(Buffer.concat(chunks).subarray(0, MAX_BYTES + 1)));
    req.on('error', reject);
  });
}

function readJsonObject(bytes) {
  if (bytes.length > MAX_BYTES) fail('TOO_LARGE');
  if (BOM.every((byte, index) => bytes[index] === byte)) fail('BAD_JSON');
  let value;
  try {
    value = JSON.parse(UTF8.decode(bytes));
  } catch {
    fail('BAD_JSON');
  }
  return isPlainObject(value) ? value : fail('BAD_FILTER');
}

function readQueryValue(name, text) {
  if (TEXT_FIELDS.has(name)) return text;
  if (name === 'quarantined' && (text === 'true' || text === 'false')) return text === 'true';
  if (COUNT_FIELDS.has(name) && COUNT.test(text) && Number.isSafeInteger(Number(text))) return Number(text);
  return fail('BAD_FILTER');
}

export function readDeadFilter(query) {
  const filter = {};
  for (const [name, text] of query) {
    if (Object.hasOwn(filter, name)) fail('BAD_FILTER');
    filter[name] = readQueryValue(name, text);
  }
  return filter;
}

async function replay(hub, req) {
  if (hub.closed) fail('CLOSED');
  return [200, await hub.replay(readJsonObject(await readBody(req)))];
}

// admin: needs the bearer token; query: the only route that takes query fields.
export const ROUTES = new Map([
  ['/events', { method: 'POST', run: async (hub, req) => [202, await hub.accept(await readBody(req), req.headers)] }],
  ['/stats', { method: 'GET', run: async (hub) => [200, await hub.stats()] }],
  ['/admin/dlq', { method: 'GET', admin: true, query: true, run: async (hub, req, query) => [200, await hub.dead(readDeadFilter(query))] }],
  ['/admin/replay', { method: 'POST', admin: true, run: replay }],
  ['/metrics', { method: 'GET', admin: true, run: async (hub) => [200, await hub.metrics()] }],
  ['/admin/audit', { method: 'GET', admin: true, run: async (hub) => [200, await hub.audit()] }],
]);
