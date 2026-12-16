import { fail } from '../core/errors.js';
import { hasOnlyKeys, isIdentifier, isPlainObject } from '../core/validate.js';

const RULE_KEYS = new Set(['type', 'to', 'when', 'map']);
const EXISTS_KEYS = new Set(['path', 'op']);
const EQ_KEYS = new Set(['path', 'op', 'value']);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);
const STEP = /^(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[(0|[1-9][0-9]{0,4})\]|\[(\*)\])/;
const MAX_STEPS = 16;
const MAX_INDEX = 65535;

function isName(value) {
  return typeof value === 'string' && NAME.test(value) && !FORBIDDEN.has(value);
}

// Compiles "$", ".name", "[index]" and "[*]" into steps; anything else, including blanks, is CONFIG.
function readPath(path) {
  if (typeof path !== 'string' || !path.startsWith('$')) fail('CONFIG');
  const steps = [];
  for (let rest = path.slice(1); rest !== ''; ) {
    const step = STEP.exec(rest);
    if (!step || steps.length === MAX_STEPS) fail('CONFIG');
    const [text, name, index, star] = step;
    if (name !== undefined && FORBIDDEN.has(name)) fail('CONFIG');
    if (index !== undefined && Number(index) > MAX_INDEX) fail('CONFIG');
    steps.push(star ? { star: true } : name !== undefined ? { name } : { index: Number(index) });
    rest = rest.slice(text.length);
  }
  return steps;
}

function isConditionValue(value) {
  return value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value);
}

function readWhen(when) {
  if (!isPlainObject(when)) fail('CONFIG');
  if (when.op === 'exists' && hasOnlyKeys(when, EXISTS_KEYS)) return { op: 'exists', steps: readPath(when.path) };
  if (when.op !== 'eq' || !hasOnlyKeys(when, EQ_KEYS) || !Object.hasOwn(when, 'value')) fail('CONFIG');
  if (!isConditionValue(when.value)) fail('CONFIG');
  return { op: 'eq', steps: readPath(when.path), value: when.value };
}

function readMap(map) {
  if (!isPlainObject(map)) fail('CONFIG');
  const fields = Object.entries(map);
  if (fields.length === 0 || !fields.every(([name]) => isName(name))) fail('CONFIG');
  return fields.map(([name, path]) => {
    const steps = readPath(path);
    return { name, steps, many: steps.some((step) => step.star) };
  });
}

function readRule(rule, endpoints) {
  if (!isPlainObject(rule) || !hasOnlyKeys(rule, RULE_KEYS)) fail('CONFIG');
  if (rule.type !== '*' && !isIdentifier(rule.type)) fail('CONFIG');
  if (!isIdentifier(rule.to) || !endpoints.includes(rule.to)) fail('CONFIG');
  return {
    type: rule.type,
    to: rule.to,
    when: Object.hasOwn(rule, 'when') ? readWhen(rule.when) : null,
    map: Object.hasOwn(rule, 'map') ? readMap(rule.map) : null,
  };
}

// Checks the whole table when the hub opens, including rules no event may ever hit.
export function readRoutes(routes, endpoints) {
  if (!Array.isArray(routes) || routes.length === 0) fail('CONFIG');
  return routes.map((rule) => readRule(rule, endpoints));
}

function stepInto(value, step) {
  if (step.name !== undefined) {
    return isPlainObject(value) && Object.hasOwn(value, step.name) ? [value[step.name]] : [];
  }
  if (!Array.isArray(value)) return [];
  if (step.star) return value;
  return step.index < value.length ? [value[step.index]] : [];
}

// Returns every value the path reaches, in traversal order; missing or mistyped branches are skipped.
export function select(payload, steps) {
  return steps.reduce((values, step) => values.flatMap((value) => stepInto(value, step)), [payload]);
}

export function matches(rule, event) {
  if (rule.type !== '*' && rule.type !== event.type) return false;
  if (rule.when === null) return true;
  const values = select(event.payload, rule.when.steps);
  return rule.when.op === 'exists' ? values.length > 0 : values.some((value) => value === rule.when.value);
}
