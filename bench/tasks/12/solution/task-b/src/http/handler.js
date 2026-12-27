// Layer 3 — the HTTP interface, over the service of layer 2.
// Contract: docs/interfaces.md, "3. HTTP 接口".
import { NotFoundError, ValidationError } from '../errors.js';

const JSON_TYPE = 'application/json; charset=utf-8';

function send(res, status, body, headers = {}) {
  if (body === undefined) {
    res.writeHead(status, headers);
    res.end();
    return;
  }
  res.writeHead(status, { 'content-type': JSON_TYPE, ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new ValidationError('invalid JSON body'); }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('invalid JSON body');
  return body;
}

const pick = (url, names) => Object.fromEntries(names.map(name => [name, url.searchParams.get(name)]).filter(([, value]) => value));

function routes(service) {
  return [
    [/^\/entries$/, {
      GET: async ({ url }) => [200, await service.listEntries(pick(url, ['project', 'from', 'to']))],
      POST: async ({ req }) => [201, await service.logTime(await readJson(req))],
    }],
    [/^\/entries\/([^/]+)$/, {
      DELETE: async ({ match }) => {
        await service.deleteEntry(Number(match[1]));
        return [204];
      },
    }],
    [/^\/summary$/, { GET: async ({ url }) => [200, await service.summary(pick(url, ['from', 'to']))] }],
  ];
}

function failure(error) {
  if (error instanceof ValidationError) return [400, { error: error.message }];
  if (error instanceof NotFoundError) return [404, { error: error.message }];
  return [500, { error: 'internal error' }];
}

export function createHandler(service) {
  const table = routes(service);
  return async (req, res) => {
    // A path starting with // must stay a path; resolved against a base it would be read as a host.
    const url = new URL(req.url.startsWith('/') ? `http://localhost${req.url}` : req.url, 'http://localhost');
    const found = table.find(([pattern]) => pattern.test(url.pathname));
    if (!found) return send(res, 404, { error: 'not found' });
    const [pattern, methods] = found;
    if (!Object.hasOwn(methods, req.method)) {
      return send(res, 405, { error: 'method not allowed' }, { allow: Object.keys(methods).join(', ') });
    }
    try {
      const [status, body] = await methods[req.method]({ req, url, match: pattern.exec(url.pathname) });
      send(res, status, body);
    } catch (error) {
      send(res, ...failure(error));
    }
  };
}
