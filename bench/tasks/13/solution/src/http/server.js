// The /v1 HTTP API over one app.
import http from 'node:http';
import { AuthenticationError, NotFoundError, ValidationError } from '../core/errors.js';
import { authorize } from '../security/rbac.js';
import { TX_KINDS } from '../billing/ledgerService.js';
import { RUN_STATUSES } from '../dag/scheduler.js';
import { BODY_LIMIT_BYTES, createRouter, readJsonBody, sendError, sendJson } from './router.js';
import { createSseHub, parseLastEventId } from './sse.js';

const STREAMED = Symbol('streamed');
const DLQ_STATUSES = ['OPEN', 'REPLAYED'];
const BEARER = /^Bearer +(\S+)$/i;

function queryValue(query, name) {
  const value = query.get(name);
  return value === null ? undefined : value;
}

function queryLimit(query) {
  const raw = query.get('limit');
  if (raw === null) return undefined;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= 1 && value <= 500)) throw new ValidationError('limit must be an integer from 1 to 500', { details: { field: 'limit' } });
  return value;
}

function queryEnum(query, name, allowed) {
  const raw = query.get(name);
  if (raw === null) return null;
  if (!allowed.includes(raw)) throw new ValidationError(`${name} is not valid`, { details: { field: name } });
  return raw;
}

function withoutTenant(body) {
  const { tenantId: _ignored, ...rest } = body;
  return rest;
}

function addAdminRoutes(router, app) {
  router.add('GET', '/v1/health', () => ({ ok: true, lastLsn: app.engine.getLastLsn(), lastEventId: app.events.lastEventId() }), { public: true });
  router.add('POST', '/v1/admin/tenants', ({ body }) => app.ledger.createTenant({
    tenantId: body.tenantId, name: body.name, maxConcurrentLeases: body.maxConcurrentLeases,
  }), { permission: 'tenant:admin', status: 201 });
  router.add('POST', '/v1/admin/tokens', ({ body }) => app.tokens.issue({
    sub: body.sub, tenantId: body.tenantId, role: body.role, ttlSec: body.ttlSec,
  }), { permission: 'tenant:admin', status: 201 });
  router.add('POST', '/v1/admin/compact', () => app.compact(), { permission: 'tenant:admin' });
  router.add('GET', '/v1/admin/verify', () => app.verify(), { permission: 'tenant:admin' });
  router.add('POST', '/v1/tokens/revoke', ({ body, tenantId }) => app.tokens.revoke({ jti: body.jti, tenantId }), { permission: 'token:revoke' });
}

function addBillingRoutes(router, app) {
  router.add('POST', '/v1/billing/topup', ({ body, tenantId }) => app.ledger.topUp({
    tenantId, amountMicros: body.amountMicros, idempotencyKey: body.idempotencyKey, memo: body.memo,
  }), { permission: 'billing:write', status: 201 });
  router.add('GET', '/v1/billing/balance', ({ tenantId }) => app.ledger.getBalance(tenantId), { permission: 'billing:read' });
  router.add('GET', '/v1/billing/ledger', ({ query, tenantId }) => app.ledger.listTransactions({
    tenantId, kind: queryEnum(query, 'kind', TX_KINDS), limit: queryLimit(query), cursor: queryValue(query, 'cursor'),
  }), { permission: 'billing:read' });
  router.add('POST', '/v1/billing/tx/:txId/reverse', ({ body, params, tenantId }) => app.ledger.reverseTx({
    txId: params.txId, tenantId, idempotencyKey: body.idempotencyKey, memo: body.memo,
  }), { permission: 'billing:write', status: 201 });
}

function addRunRoutes(router, app) {
  const { scheduler } = app;
  router.add('POST', '/v1/workflows', ({ body, tenantId }) => scheduler.createWorkflow(tenantId, withoutTenant(body)),
    { permission: 'workflow:write', status: 201 });
  router.add('GET', '/v1/workflows', ({ tenantId }) => ({ items: scheduler.listWorkflows(tenantId) }), { permission: 'workflow:read' });
  router.add('GET', '/v1/workflows/:workflowId', ({ params, tenantId }) => scheduler.getWorkflow(tenantId, params.workflowId),
    { permission: 'workflow:read' });
  router.add('POST', '/v1/runs', ({ body, tenantId }) => scheduler.submitRun({
    tenantId, workflowId: body.workflowId, input: body.input, idempotencyKey: body.idempotencyKey,
  }), { permission: 'run:submit', status: 201, submit: true });
  router.add('GET', '/v1/runs', ({ query, tenantId }) => scheduler.listRuns({
    tenantId, status: queryEnum(query, 'status', RUN_STATUSES), workflowId: queryValue(query, 'workflowId'),
    limit: queryLimit(query), cursor: queryValue(query, 'cursor'),
  }), { permission: 'run:read' });
  router.add('GET', '/v1/runs/:runId', ({ params, tenantId }) => scheduler.getRun(tenantId, params.runId), { permission: 'run:read' });
  router.add('POST', '/v1/runs/:runId/cancel', ({ body, params, tenantId }) => scheduler.cancelRun({
    tenantId, runId: params.runId, reason: body.reason,
  }), { permission: 'run:control' });
  router.add('GET', '/v1/dlq', ({ query, tenantId }) => ({ items: scheduler.listDlq({ tenantId, status: queryEnum(query, 'status', DLQ_STATUSES) }) }),
    { permission: 'dlq:read' });
  router.add('POST', '/v1/dlq/:dlqId/replay', ({ body, params, tenantId }) => scheduler.replayDlq({
    tenantId, dlqId: params.dlqId, extraRetries: body.extraRetries, overrideParams: body.overrideParams,
  }), { permission: 'dlq:replay' });
}

function addLeaseRoutes(router, app) {
  const { leases } = app;
  const work = { permission: 'lease:work' };
  router.add('POST', '/v1/leases/claim', async ({ body, tenantId }) => (
    await leases.claim({ tenantId, workerId: body.workerId, leaseTtlMs: body.leaseTtlMs })) ?? { lease: null, task: null }, work);
  router.add('POST', '/v1/leases/:leaseId/heartbeat', ({ body, params, tenantId }) => leases.heartbeat({
    tenantId, leaseId: params.leaseId, workerId: body.workerId, epoch: body.epoch,
  }), work);
  router.add('POST', '/v1/leases/:leaseId/complete', ({ body, params, tenantId }) => leases.complete({
    tenantId, leaseId: params.leaseId, workerId: body.workerId, epoch: body.epoch, output: body.output,
  }), work);
  router.add('POST', '/v1/leases/:leaseId/fail', ({ body, params, tenantId }) => leases.fail({
    tenantId, leaseId: params.leaseId, workerId: body.workerId, epoch: body.epoch, error: body.error,
  }), work);
}

function addStreamRoute(router, hub) {
  router.add('GET', '/v1/events/stream', ({ req, res, query, tenantId, rateHeaders }) => {
    const lastEventId = parseLastEventId(req.headers['last-event-id'], query.get('lastEventId'));
    hub.open(res, { tenantId, runId: query.get('runId'), lastEventId, headers: rateHeaders });
    return STREAMED;
  }, { permission: 'events:read' });
}

function authenticate(app, req) {
  const header = req.headers.authorization;
  if (header === undefined) throw new AuthenticationError('missing authorization header');
  const match = BEARER.exec(header);
  if (!match) throw new AuthenticationError('authorization header must be Bearer <token>', { code: 'TOKEN_MALFORMED' });
  return app.authenticate(match[1]);
}

// Steps 3-5 of the request pipeline: authentication, authorization and the rate limits. Returns the effective tenant.
function admit(app, req, route, query, rateHeaders) {
  const principal = authenticate(app, req);
  const explicit = query.get('tenantId');
  const tenantId = authorize(principal, route.meta.permission, explicit === null ? {} : { tenantId: explicit });
  const api = app.limiter.consume(principal.tenantId, 'api');
  rateHeaders['x-ratelimit-limit'] = String(api.limit);
  rateHeaders['x-ratelimit-remaining'] = String(api.remaining);
  if (route.meta.submit) app.limiter.consume(principal.tenantId, 'submit');
  return tenantId;
}

export function createHttpServer(app, { bodyLimitBytes = BODY_LIMIT_BYTES, sseHeartbeatMs = 15000 } = {}) {
  const hub = createSseHub({ eventBus: app.events, timers: app.timers, heartbeatMs: sseHeartbeatMs });
  const router = createRouter();
  addAdminRoutes(router, app);
  addBillingRoutes(router, app);
  addRunRoutes(router, app);
  addLeaseRoutes(router, app);
  addStreamRoute(router, hub);

  async function handle(req, res) {
    const rateHeaders = {};
    try {
      // A path starting with // must stay a path; resolved against a base it would be read as a host.
      const url = new URL(req.url.startsWith('/') ? `http://localhost${req.url}` : req.url, 'http://localhost');
      const matched = router.match(req.method, url.pathname);
      if (matched.status === 'not_found') throw new NotFoundError(`no route for ${url.pathname}`, { code: 'ROUTE_NOT_FOUND' });
      if (matched.status === 'method_not_allowed') {
        const { allow } = matched;
        sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: `${req.method} is not allowed`, details: { allow } } },
          { allow: allow.join(', ') });
        return;
      }
      const { route, params } = matched;
      const query = url.searchParams;
      const tenantId = route.meta.public ? null : admit(app, req, route, query, rateHeaders);
      const body = req.method === 'POST' ? await readJsonBody(req, { limit: bodyLimitBytes }) : null;
      const result = await route.handler({ req, res, params, query, body, tenantId, rateHeaders });
      if (result !== STREAMED) sendJson(res, route.meta.status ?? 200, result, rateHeaders);
    } catch (err) {
      sendError(res, err, rateHeaders);
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res);
  });

  function listen(port = 0, host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
      const onError = err => reject(err);
      server.once('error', onError);
      server.listen(port, host, () => {
        server.off('error', onError);
        const actual = server.address().port;
        resolve({ port: actual, url: `http://${host}:${actual}` });
      });
    });
  }

  function close() {
    hub.close();
    return new Promise(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  return { server, listen, close };
}
