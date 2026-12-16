import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { fail } from '../core/errors.js';
import { ROUTES } from './hooks.js';
import { sendError, sendJson } from './reply.js';

// rawHeaders keeps repeated Authorization headers that req.headers would collapse into one.
function isAdmin(hub, req) {
  const token = hub.options.adminToken;
  const values = [];
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    if (req.rawHeaders[index].toLowerCase() === 'authorization') values.push(req.rawHeaders[index + 1]);
  }
  if (typeof token !== 'string' || values.length !== 1) return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(values[0]);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function handle(hub, req, res) {
  try {
    const mark = req.url.indexOf('?');
    const pathname = mark === -1 ? req.url : req.url.slice(0, mark);
    const search = mark === -1 ? '' : req.url.slice(mark + 1);
    const route = ROUTES.get(pathname);
    if (!route) fail('NOT_FOUND');
    if (route.admin && !isAdmin(hub, req)) fail('AUTH');
    if (req.method !== route.method) fail('METHOD');
    if (!route.query && search !== '') fail('BAD_FILTER');
    const [status, body] = await route.run(hub, req, new URLSearchParams(search));
    sendJson(res, status, body);
  } catch (error) {
    sendError(res, error);
  }
}

export function createServer(hub) {
  return http.createServer((req, res) => {
    handle(hub, req, res);
  });
}
