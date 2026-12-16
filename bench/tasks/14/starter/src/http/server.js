import http from 'node:http';
import { fail } from '../core/errors.js';
import { ROUTES } from './hooks.js';
import { sendError, sendJson } from './reply.js';

async function handle(hub, req, res) {
  try {
    const route = ROUTES.get(new URL(req.url, 'http://relayhub').pathname);
    if (!route) fail('NOT_FOUND');
    if (req.method !== route.method) fail('METHOD');
    const [status, body] = await route.run(hub, req);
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
