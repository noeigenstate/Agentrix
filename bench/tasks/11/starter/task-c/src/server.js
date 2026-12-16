import http from 'node:http';
import { NotFoundError, ValidationError } from './errors.js';

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new ValidationError('请求体不是合法的 JSON');
  }
}

export function createServer(service) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const { pathname } = url;

      if (req.method === 'GET' && pathname === '/api/tickets') {
        const status = url.searchParams.get('status') ?? undefined;
        const priority = url.searchParams.get('priority') ?? undefined;
        return sendJson(res, 200, await service.listTickets({ status, priority }));
      }

      if (req.method === 'POST' && pathname === '/api/tickets') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, await service.createTicket(body));
      }

      const detailMatch = pathname.match(/^\/api\/tickets\/(\d+)$/);
      if (detailMatch && req.method === 'GET') {
        return sendJson(res, 200, await service.getTicket(Number(detailMatch[1])));
      }
      if (detailMatch && req.method === 'DELETE') {
        return sendJson(res, 200, await service.deleteTicket(Number(detailMatch[1])));
      }

      const statusMatch = pathname.match(/^\/api\/tickets\/(\d+)\/status$/);
      if (req.method === 'PATCH' && statusMatch) {
        const body = await readJsonBody(req);
        const updated = await service.updateTicketStatus(Number(statusMatch[1]), body.status);
        return sendJson(res, 200, updated);
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (err instanceof ValidationError || err instanceof NotFoundError) {
        return sendJson(res, err.statusCode, { error: err.message });
      }
      return sendJson(res, 500, { error: 'Internal server error' });
    }
  });
}
