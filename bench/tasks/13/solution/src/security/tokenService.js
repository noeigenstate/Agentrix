import { createHmac, timingSafeEqual } from 'node:crypto';
import { systemClock } from '../core/clock.js';
import { AuthenticationError, ConflictError, NotFoundError, ValidationError } from '../core/errors.js';
import { formatSeqId, isPlainObject, validateIntInRange, validateNonEmptyString, validateTenantId } from '../core/validators.js';
import { appendEvent } from '../events/eventBus.js';
import { ROLES } from './rbac.js';

function invalid(field) {
  throw new ValidationError(`Invalid ${field}`, { details: { field } });
}

function malformed() {
  throw new AuthenticationError('Malformed token', { code: 'TOKEN_MALFORMED' });
}

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function decode(segment) {
  let value;
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(segment, 'base64url'));
    value = JSON.parse(json);
  } catch {
    malformed();
  }
  if (!isPlainObject(value)) malformed();
  return value;
}

function digest(secret, input) {
  return createHmac('sha256', secret).update(input).digest();
}

function issueRecord(draft, { sub, tenantId, role, kid, ttlSec }, ctx) {
  if (role !== 'sysadmin' && !Object.hasOwn(draft.tenants, tenantId)) throw new NotFoundError('Tenant not found');
  const jti = formatSeqId('tok', ++draft.counters.tok);
  const iat = Math.floor(ctx.at / 1000);
  const exp = iat + ttlSec;
  draft.tokens[jti] = { jti, sub, tenantId, role, kid, iat, exp, revokedAt: null };
  appendEvent(draft, ctx, { tenantId, type: 'token.issued', data: { jti, sub, role, exp } });
  return { jti, iat, exp };
}

function revokeRecord(draft, { jti, tenantId }, ctx) {
  const record = Object.hasOwn(draft.tokens, jti) && draft.tokens[jti];
  if (!record || (tenantId !== null && record.tenantId !== tenantId)) throw new NotFoundError('Token not found');
  if (record.revokedAt !== null) throw new ConflictError('Token already revoked', { code: 'TOKEN_ALREADY_REVOKED' });
  record.revokedAt = ctx.at;
  appendEvent(draft, ctx, { tenantId: record.tenantId, type: 'token.revoked', data: { jti } });
  return { jti, revokedAt: ctx.at };
}

export function createTokenService({ engine, keys, activeKid, clock = systemClock }) {
  if (!isPlainObject(keys)) invalid('keys');
  const secrets = new Map();
  for (const [kid, secret] of Object.entries(keys)) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(kid) || typeof secret !== 'string' || secret.length < 16) invalid('keys');
    secrets.set(kid, Buffer.from(secret, 'utf8'));
  }
  if (!secrets.size) invalid('keys');
  if (!secrets.has(activeKid)) invalid('activeKid');
  engine.register('token.issue', issueRecord);
  engine.register('token.revoke', revokeRecord);

  function sign(payload, { kid = activeKid } = {}) {
    if (!secrets.has(kid)) invalid('kid');
    const input = `${encode({ alg: 'HS256', typ: 'CMT', kid })}.${encode(payload)}`;
    return `${input}.${digest(secrets.get(kid), input).toString('base64url')}`;
  }

  function verify(token) {
    if (typeof token !== 'string') malformed();
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) malformed();
    const [header, payload, signature] = parts;
    const { alg, typ, kid } = decode(header);
    if (alg !== 'HS256' || typ !== 'CMT' || typeof kid !== 'string') malformed();
    if (!secrets.has(kid)) throw new AuthenticationError('Unknown signing key', { code: 'TOKEN_UNKNOWN_KEY' });
    const bytes = Buffer.from(signature, 'base64url');
    if (bytes.length !== 32 || !timingSafeEqual(bytes, digest(secrets.get(kid), `${header}.${payload}`))) {
      throw new AuthenticationError('Invalid token signature', { code: 'TOKEN_INVALID_SIGNATURE' });
    }
    const { sub, tid, role, jti, iat, exp } = decode(payload);
    if (![sub, tid, jti].every(v => typeof v === 'string' && v.length > 0) ||
        !ROLES.includes(role) || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) malformed();
    if (Math.floor(clock.now() / 1000) >= exp) throw new AuthenticationError('Token expired', { code: 'TOKEN_EXPIRED' });
    if (engine.read(({ tokens }) => Object.hasOwn(tokens, jti) && tokens[jti].revokedAt !== null)) {
      throw new AuthenticationError('Token revoked', { code: 'TOKEN_REVOKED' });
    }
    return { sub, tenantId: tid, role, jti, iat, exp, kid };
  }

  return {
    sign,
    async issue({ sub, tenantId, role, ttlSec = 3600 }) {
      if (!ROLES.includes(role)) invalid('role');
      sub = validateNonEmptyString(sub, 'sub', 64);
      if (role === 'sysadmin') {
        if (typeof tenantId !== 'string' || tenantId.trim() !== '*') invalid('tenantId');
        tenantId = '*';
      } else {
        tenantId = validateTenantId(tenantId);
      }
      validateIntInRange(ttlSec, 'ttlSec', 1, 31536000);
      // Persist the historical key ID so replay never needs the old signing secret.
      const { value } = await engine.commit('token.issue', { sub, tenantId, role, ttlSec, kid: activeKid });
      const { jti, iat, exp } = value;
      const token = sign({ sub, tid: tenantId, role, jti, iat, exp });
      return { token, jti, kid: activeKid, sub, tenantId, role, iat, exp };
    },
    verify,
    async revoke({ jti, tenantId = null }) {
      if (typeof jti !== 'string') invalid('jti');
      if (tenantId !== null && tenantId !== '*') tenantId = validateTenantId(tenantId);
      return (await engine.commit('token.revoke', { jti: jti.trim(), tenantId })).value;
    },
    get(jti) {
      if (typeof jti !== 'string') invalid('jti');
      jti = jti.trim();
      return engine.read(({ tokens }) => Object.hasOwn(tokens, jti) ? structuredClone(tokens[jti]) : null);
    },
  };
}
