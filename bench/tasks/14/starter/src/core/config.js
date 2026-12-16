import { fail } from './errors.js';
import { isIdentifier, isPlainObject } from './validate.js';
import { readRoutes } from '../routing/match.js';

const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;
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

function readLimit(value, [fallback, min, max]) {
  const number = Math.trunc(Number(value)) || fallback;
  return Math.min(max, Math.max(min, number));
}

export function readOptions({ secret, config, adminToken }) {
  if (typeof secret !== 'string' || secret === '') fail('CONFIG');
  if (adminToken !== undefined && !(typeof adminToken === 'string' && TOKEN.test(adminToken))) fail('CONFIG');
  if (!isPlainObject(config)) fail('CONFIG');
  const endpoints = readEndpoints(config.endpoints);
  const options = { secret, adminToken, endpoints, routes: readRoutes(config.routes, endpoints) };
  for (const [name, limit] of Object.entries(LIMITS)) options[name] = readLimit(config[name], limit);
  return options;
}
