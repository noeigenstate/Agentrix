import { timingSafeEqual } from 'node:crypto';
import { fail } from './errors.js';
import { hasOnlyKeys, isIdentifier, isPlainObject } from './validate.js';
import { readRoutes } from '../routing/match.js';

const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;
const CONFIG_KEYS = new Set(['endpoints', 'routes', 'maxInFlight', 'maxRetries', 'timeoutMs']);
// name: [default, min, max]
const LIMITS = {
  maxInFlight: [4, 1, 16],
  maxRetries: [2, 0, 5],
  timeoutMs: [1000, 1, 60000],
};

function readEndpoints(endpoints) {
  if (!Array.isArray(endpoints) || endpoints.length === 0) fail('CONFIG');
  if (!endpoints.every(isIdentifier) || new Set(endpoints).size !== endpoints.length) fail('CONFIG');
  return [...endpoints];
}

// Only an omitted option takes its default; null, strings and fractions are refused.
function readLimit(value, [fallback, min, max]) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) fail('CONFIG');
  return value;
}

function readFunction(value, fallback) {
  if (value === undefined) return fallback;
  return typeof value === 'function' ? value : fail('CONFIG');
}

export function readOptions(params) {
  const { secret, config, adminToken } = params;
  if (typeof secret !== 'string' || secret === '' || !secret.isWellFormed()) fail('CONFIG');
  if (adminToken !== undefined && !(typeof adminToken === 'string' && TOKEN.test(adminToken))) fail('CONFIG');
  if (!isPlainObject(config) || !hasOnlyKeys(config, CONFIG_KEYS)) fail('CONFIG');
  const endpoints = readEndpoints(config.endpoints);
  const options = {
    secret,
    adminToken,
    endpoints,
    routes: readRoutes(config.routes, endpoints),
    random: readFunction(params.random, Math.random),
    equal: readFunction(params.equal, timingSafeEqual),
    writeBytes: readFunction(params.writeBytes, undefined),
    send: readFunction(params.send, undefined),
  };
  for (const [name, limit] of Object.entries(LIMITS)) options[name] = readLimit(config[name], limit);
  return options;
}
