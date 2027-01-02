// The hub over HTTP: POST /sync for notebooks, GET for people. One process, one hub; requests are handled one by one.
import http from 'node:http';
import { TidewellError } from '../errors.js';
import { sheetText } from '../report/day-sheet.js';

const STATUS = { NOT_FOUND: 404, INVALID: 400, TOO_LARGE: 413 };
// Far above any limit of the hub, which answers what is merely too large by itself.
const MAX_BODY = 4 * 1024 * 1024;

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new TidewellError('TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const json = value => ({ type: 'application/json; charset=utf-8', body: `${JSON.stringify(value)}\n` });
const text = body => ({ type: 'text/plain; charset=utf-8', body });

async function route(hub, request) {
  const url = new URL(request.url, 'http://hub');
  if (request.method === 'POST' && url.pathname === '/sync') {
    return { type: 'application/json; charset=utf-8', body: hub.handle(await readBody(request)) };
  }
  if (request.method === 'GET') {
    if (url.pathname === '/status') return json(hub.status());
    if (url.pathname === '/readings') return json(hub.readings({ withdrawn: url.searchParams.has('withdrawn') }));
    const sheet = /^\/sheets\/(W-\d{2})\/(\d{4}-\d{2}-\d{2})$/.exec(url.pathname);
    if (sheet) return text(sheetText(sheet[1], sheet[2], hub.sheet(sheet[1], sheet[2])));
  }
  throw new TidewellError('NOT_FOUND', `no ${request.method} ${url.pathname}`);
}

// Starts listening and resolves to { port, close }.
export function serveHub(hub, { port = 0, host = '127.0.0.1' } = {}) {
  const server = http.createServer(async (request, response) => {
    let status = 200, answer;
    try { answer = await route(hub, request); } catch (error) {
      status = STATUS[error.code] ?? 500;
      answer = json({ code: error.code ?? 'ERROR', message: error.message });
    }
    response.writeHead(status, { 'content-type': answer.type, 'content-length': Buffer.byteLength(answer.body) });
    response.end(answer.body);
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => resolve({
      port: server.address().port,
      close: () => new Promise(done => { server.close(done); server.closeAllConnections?.(); }),
    }));
  });
}
