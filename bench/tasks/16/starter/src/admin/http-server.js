import http from 'node:http';
import { ErrorCode, RaftKVError } from '../errors.js';
import { parseAddr } from './http-client.js';

const HTTP_STATUS = {
  INVALID_ARGUMENT: 400,
  NOT_FOUND: 404,
  IO_ERROR: 500,
  NOT_IMPLEMENTED: 501,
  TIMEOUT: 504
};
const CONFLICT_CODES = new Set([
  ErrorCode.NOT_LEADER, ErrorCode.WRONG_GROUP, ErrorCode.STALE_EPOCH, ErrorCode.SHARD_MIGRATING,
  ErrorCode.TXN_ABORTED, ErrorCode.TXN_LOCKED, ErrorCode.CONFIG_CHANGE_IN_PROGRESS,
  ErrorCode.LEARNER_NOT_CAUGHT_UP, ErrorCode.ALREADY_EXISTS
]);

function invalid(message) {
  return new RaftKVError(ErrorCode.INVALID_ARGUMENT, message);
}

export function toWireError(error) {
  if (error instanceof RaftKVError && Object.hasOwn(ErrorCode, error.code)) {
    const meta = error.meta && typeof error.meta === 'object' ? error.meta : {};
    return { code: error.code, message: String(error.message), meta };
  }
  return { code: ErrorCode.IO_ERROR, message: String(error?.message ?? 'Internal error'), meta: {} };
}

function statusFor(code) {
  return CONFLICT_CODES.has(code) ? 409 : HTTP_STATUS[code] ?? 500;
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw invalid('Request body is not valid JSON');
  }
}

function objectBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('Request body must be a JSON object');
  return body;
}

function optionalInt(value, name, min) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < min) throw invalid(`Invalid ${name}`);
  return value;
}

function queryInt(params, name) {
  const text = params.get(name);
  if (text === null) return undefined;
  if (!/^\d+$/.test(text)) throw invalid(`Invalid ${name}`);
  return optionalInt(Number(text), name, 1);
}

function queryBool(params, name, fallback) {
  const text = params.get(name);
  if (text === null) return fallback;
  if (text !== 'true' && text !== 'false') throw invalid(`Invalid ${name}`);
  return text === 'true';
}

function decodeKey(segment) {
  let key;
  try {
    key = decodeURIComponent(segment);
  } catch {
    throw invalid('Invalid key encoding');
  }
  if (!key) throw invalid('Key must be a non-empty string');
  return key;
}

function writeIdentity(body) {
  if ((body.clientId === undefined) !== (body.seqNo === undefined)) throw invalid('clientId and seqNo must be given together');
  if (body.clientId === undefined) return {};
  if (typeof body.clientId !== 'string' || !body.clientId) throw invalid('Invalid clientId');
  return { clientId: body.clientId, seqNo: optionalInt(body.seqNo, 'seqNo', 1) };
}

function withEpoch(request, epoch) {
  return epoch === undefined ? request : { ...request, epoch };
}

export class AdminHttpServer {
  #server;
  #txnCount = 0;
  #txnPrefix;
  #routes;

  constructor({ host, httpAddr }) {
    this.host = host;
    this.httpAddr = httpAddr;
    this.#txnPrefix = `${host.nodeId}-${Date.now().toString(36)}`;
    this.#server = http.createServer((req, res) => this.#handle(req, res));
    this.#routes = this.#buildRoutes();
  }

  listen() {
    const { host, port } = parseAddr(this.httpAddr);
    return new Promise((resolve, reject) => {
      const onError = (error) => reject(new RaftKVError(ErrorCode.IO_ERROR, error.message));
      this.#server.once('error', onError);
      this.#server.listen(port, host, () => {
        this.#server.off('error', onError);
        resolve(`${host}:${this.#server.address().port}`);
      });
    });
  }

  close() {
    if (!this.#server.listening) return Promise.resolve();
    return new Promise((resolve) => {
      this.#server.close(() => resolve());
      this.#server.closeAllConnections?.();
    });
  }

  async #handle(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const body = await readJson(req);
      sendJson(res, 200, await this.#dispatch(req.method, url, body));
    } catch (error) {
      const wire = toWireError(error);
      sendJson(res, statusFor(wire.code), { error: wire });
    }
  }

  #dispatch(method, url, body) {
    const parts = url.pathname.split('/');
    if (parts.length === 3 && parts[1] === 'kv') return this.#kv(method, decodeKey(parts[2]), url.searchParams, body);
    const route = this.#routes.get(`${method} ${url.pathname}`);
    if (!route) throw new RaftKVError(ErrorCode.NOT_FOUND, `No route for ${method} ${url.pathname}`);
    return route(body, url.searchParams);
  }

  async #kv(method, key, params, body) {
    const host = this.host;
    if (method === 'GET') {
      const epoch = queryInt(params, 'epoch');
      const request = withEpoch({ type: 'GET', key, linearizable: queryBool(params, 'linearizable', true) }, epoch);
      const shard = host.router.route(key, withEpoch({}, epoch));
      return { value: await host.handleKv(shard.groupId, request) };
    }
    if (method !== 'PUT' && method !== 'DELETE') throw new RaftKVError(ErrorCode.NOT_FOUND, `No route for ${method} /kv`);
    const data = objectBody(body);
    if (method === 'PUT' && typeof data.value !== 'string') throw invalid('value must be a string');
    const epoch = optionalInt(data.epoch, 'epoch', 1);
    const base = method === 'PUT' ? { type: 'PUT', key, value: data.value } : { type: 'DEL', key };
    const shard = host.router.route(key, withEpoch({}, epoch));
    return { result: await host.handleKv(shard.groupId, withEpoch({ ...base, ...writeIdentity(data) }, epoch)) };
  }

  #txn(body) {
    const { ops, txnId, ts } = objectBody(body);
    if (!Array.isArray(ops) || ops.length === 0) throw invalid('ops must be a non-empty array');
    if (txnId !== undefined && (typeof txnId !== 'string' || !txnId)) throw invalid('Invalid txnId');
    const checkedTs = optionalInt(ts, 'ts', 1);
    this.#txnCount += 1;
    const options = { txnId: txnId ?? `${this.#txnPrefix}-${this.#txnCount}`, attempt: 0 };
    if (checkedTs !== undefined) options.ts = checkedTs;
    return this.host.coordinator.run(ops, options);
  }

  #buildRoutes() {
    const host = this.host;
    const member = (body) => ({ groupId: body.groupId, nodeId: body.nodeId });
    return new Map([
      ['GET /health', () => ({ ok: true, nodeId: host.nodeId })],
      ['GET /admin/status', (_body, params) => host.status(params.get('group') ?? undefined)],
      ['POST /txn', (body) => this.#txn(body)],
      ['POST /admin/split', async (body) => {
        const { shardId, splitKey, targetGroupId, targetPeers } = objectBody(body);
        return { shardMap: await host.splitter.splitShard({ shardId, splitKey, targetGroupId, targetPeers }) };
      }],
      ['POST /admin/add-node', (body) => {
        const { tcpAddr, httpAddr, asLearner } = objectBody(body);
        return host.membership.addNode({ ...member(body), addr: tcpAddr, httpAddr, asLearner: asLearner === true });
      }],
      ['POST /admin/promote-learner', (body) => host.membership.promoteLearner(member(objectBody(body)))],
      ['POST /admin/remove-node', (body) => host.membership.removeNode(member(objectBody(body)))],
      ['POST /admin/transfer-leader', (body) => {
        const { groupId, targetNodeId } = objectBody(body);
        return host.transferLeadership({ groupId, targetNodeId });
      }]
    ]);
  }
}
