import { fail } from '../core/errors.js';
import { isIdentifier, isPlainObject } from '../core/validate.js';

function readRule(rule, endpoints) {
  if (!isPlainObject(rule)) fail('CONFIG');
  if (rule.type !== '*' && !isIdentifier(rule.type)) fail('CONFIG');
  if (!endpoints.includes(rule.to)) fail('CONFIG');
  return { type: rule.type, to: rule.to };
}

export function readRoutes(routes, endpoints) {
  if (!Array.isArray(routes) || routes.length === 0) fail('CONFIG');
  return routes.map((rule) => readRule(rule, endpoints));
}

export function matches(rule, event) {
  return rule.type === '*' || rule.type === event.type;
}
