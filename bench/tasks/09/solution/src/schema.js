// A JSON Schema subset: compile-time checks, $defs/$ref, and complete error collection.

export class SchemaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SchemaError';
  }
}

const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null', 'array', 'object']);
const NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const REF = /^#\/\$defs\/([A-Za-z_][A-Za-z0-9_-]*)$/;
const COUNTS = ['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties'];
const BOUNDS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'];
const PAIRS = [['minLength', 'maxLength'], ['minimum', 'maximum'], ['minItems', 'maxItems'], ['minProperties', 'maxProperties']];
const LISTS = ['allOf', 'anyOf', 'oneOf'];
const KEYWORDS = new Set(['$defs', '$ref', 'type', 'const', 'enum', 'pattern', 'multipleOf', 'uniqueItems', 'items', 'properties',
  'required', 'additionalProperties', 'not', ...COUNTS, ...BOUNDS, ...LISTS]);
const STRING_KEYS = ['minLength', 'maxLength', 'pattern'];
const NUMBER_KEYS = [...BOUNDS, 'multipleOf'];
const ARRAY_KEYS = ['minItems', 'maxItems', 'uniqueItems', 'items'];
const OBJECT_KEYS = ['properties', 'required', 'additionalProperties', 'minProperties', 'maxProperties'];

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value);
const isCount = value => Number.isInteger(value) && value >= 0;

function equal(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => equal(item, b[i]));
  }
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
  }
  return a === b;
}

function fail(where, message) {
  throw new SchemaError(`${where}: ${message}`);
}

function checkType(type, where) {
  const list = Array.isArray(type) ? type : [type];
  if (!list.length || new Set(list).size !== list.length || !list.every(item => TYPES.has(item))) fail(where, 'invalid type');
}

function checkValues(node, where) {
  for (const key of COUNTS) if (key in node && !isCount(node[key])) fail(where, `${key} must be a non-negative integer`);
  for (const key of BOUNDS) if (key in node && !isFiniteNumber(node[key])) fail(where, `${key} must be a finite number`);
  for (const [low, high] of PAIRS) if (low in node && high in node && node[low] > node[high]) fail(where, `${low} is greater than ${high}`);
  if ('multipleOf' in node && !(isFiniteNumber(node.multipleOf) && node.multipleOf > 0)) fail(where, 'multipleOf must be positive');
  if ('uniqueItems' in node && typeof node.uniqueItems !== 'boolean') fail(where, 'uniqueItems must be a boolean');
  if ('enum' in node && !(Array.isArray(node.enum) && node.enum.length)) fail(where, 'enum must be a non-empty array');
  if ('type' in node) checkType(node.type, where);
  if ('pattern' in node) {
    if (typeof node.pattern !== 'string') fail(where, 'pattern must be a string');
    try { new RegExp(node.pattern); } catch { fail(where, `bad pattern ${node.pattern}`); }
  }
  if ('required' in node) {
    const list = node.required;
    if (!Array.isArray(list) || !list.every(item => typeof item === 'string') || new Set(list).size !== list.length) fail(where, 'invalid required');
  }
}

// Checks one schema node and everything below it; defs holds the root's $defs.
function checkNode(node, where, defs, isRoot) {
  if (!isPlainObject(node)) fail(where, 'a schema must be a plain object');
  for (const key of Object.keys(node)) if (!KEYWORDS.has(key)) fail(where, `unknown keyword ${key}`);
  if ('$defs' in node && !isRoot) fail(where, '$defs is only allowed at the root');
  if ('$ref' in node) {
    const match = typeof node.$ref === 'string' && REF.exec(node.$ref);
    if (!match || !Object.hasOwn(defs, match[1])) fail(where, `unresolved $ref ${node.$ref}`);
  }
  checkValues(node, where);
  if ('items' in node) checkNode(node.items, `${where}/items`, defs, false);
  if ('not' in node) checkNode(node.not, `${where}/not`, defs, false);
  if ('additionalProperties' in node && typeof node.additionalProperties !== 'boolean') {
    checkNode(node.additionalProperties, `${where}/additionalProperties`, defs, false);
  }
  if ('properties' in node) {
    if (!isPlainObject(node.properties)) fail(where, 'properties must be an object');
    for (const key of Object.keys(node.properties)) checkNode(node.properties[key], `${where}/properties/${key}`, defs, false);
  }
  for (const key of LISTS) {
    if (!(key in node)) continue;
    if (!Array.isArray(node[key]) || !node[key].length) fail(where, `${key} must be a non-empty array`);
    node[key].forEach((child, i) => checkNode(child, `${where}/${key}/${i}`, defs, false));
  }
}

// Names of $defs a node reaches without stepping into data (through $ref, allOf, anyOf, oneOf and not).
function directRefs(node, out = []) {
  if (typeof node.$ref === 'string') out.push(REF.exec(node.$ref)[1]);
  for (const key of LISTS) for (const child of node[key] || []) directRefs(child, out);
  if (node.not) directRefs(node.not, out);
  return out;
}

function checkRefCycles(defs) {
  const state = new Map();
  const visit = name => {
    if (state.get(name) === 'done') return;
    if (state.get(name) === 'open') fail('#/$defs', `$ref cycle through ${name}`);
    state.set(name, 'open');
    for (const next of directRefs(defs[name])) visit(next);
    state.set(name, 'done');
  };
  Object.keys(defs).forEach(visit);
}

const pointer = tokens => tokens.map(token => '/' + String(token).replace(/~/g, '~0').replace(/\//g, '~1')).join('');

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (isPlainObject(value)) return 'object';
  if (isFiniteNumber(value)) return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value === 'string' || typeof value === 'boolean' ? typeof value : 'other';
}

const matchesType = (kind, type) => kind === type || (type === 'number' && kind === 'integer');

class Validator {
  constructor(defs) {
    this.defs = defs;
  }

  run(node, data, tokens, errors) {
    const kind = typeOf(data);
    const report = (keyword, message, at = tokens) => errors.push({ path: pointer(at), keyword, message });
    let typeOk = true;
    if ('type' in node) {
      const types = Array.isArray(node.type) ? node.type : [node.type];
      typeOk = types.some(type => matchesType(kind, type));
      if (!typeOk) report('type', `must be ${types.join(' or ')}`);
    }
    if ('const' in node && !equal(data, node.const)) report('const', 'must equal the constant');
    if ('enum' in node && !node.enum.some(item => equal(data, item))) report('enum', 'must be one of the allowed values');
    if (typeOk) {
      if (kind === 'string') this.string(node, data, report);
      if (kind === 'number' || kind === 'integer') this.number(node, data, report);
      if (kind === 'array') this.array(node, data, tokens, errors, report);
      if (kind === 'object') this.object(node, data, tokens, errors, report);
    }
    this.combine(node, data, tokens, errors, report);
  }

  passes(node, data) {
    const errors = [];
    this.run(node, data, [], errors);
    return errors.length === 0;
  }

  string(node, data, report) {
    if ('minLength' in node && data.length < node.minLength) report('minLength', `must have at least ${node.minLength} characters`);
    if ('maxLength' in node && data.length > node.maxLength) report('maxLength', `must have at most ${node.maxLength} characters`);
    if ('pattern' in node && !new RegExp(node.pattern).test(data)) report('pattern', `must match ${node.pattern}`);
  }

  number(node, data, report) {
    if ('minimum' in node && data < node.minimum) report('minimum', `must be >= ${node.minimum}`);
    if ('maximum' in node && data > node.maximum) report('maximum', `must be <= ${node.maximum}`);
    if ('exclusiveMinimum' in node && data <= node.exclusiveMinimum) report('exclusiveMinimum', `must be > ${node.exclusiveMinimum}`);
    if ('exclusiveMaximum' in node && data >= node.exclusiveMaximum) report('exclusiveMaximum', `must be < ${node.exclusiveMaximum}`);
    if ('multipleOf' in node) {
      const ratio = data / node.multipleOf;
      if (Math.abs(ratio - Math.round(ratio)) > 1e-9) report('multipleOf', `must be a multiple of ${node.multipleOf}`);
    }
  }

  array(node, data, tokens, errors, report) {
    if ('minItems' in node && data.length < node.minItems) report('minItems', `must have at least ${node.minItems} items`);
    if ('maxItems' in node && data.length > node.maxItems) report('maxItems', `must have at most ${node.maxItems} items`);
    if (node.uniqueItems && data.some((item, i) => data.slice(0, i).some(other => equal(item, other)))) report('uniqueItems', 'items must be unique');
    if ('items' in node) data.forEach((item, i) => this.run(node.items, item, [...tokens, i], errors));
  }

  object(node, data, tokens, errors, report) {
    const keys = Object.keys(data).sort();
    const props = node.properties || {};
    if ('minProperties' in node && keys.length < node.minProperties) report('minProperties', `must have at least ${node.minProperties} properties`);
    if ('maxProperties' in node && keys.length > node.maxProperties) report('maxProperties', `must have at most ${node.maxProperties} properties`);
    for (const key of [...(node.required || [])].sort()) if (!Object.hasOwn(data, key)) report('required', `missing property ${key}`);
    for (const key of keys) {
      if (Object.hasOwn(props, key)) this.run(props[key], data[key], [...tokens, key], errors);
      else if (node.additionalProperties === false) report('additionalProperties', `unexpected property ${key}`);
      else if (isPlainObject(node.additionalProperties)) this.run(node.additionalProperties, data[key], [...tokens, key], errors);
    }
  }

  combine(node, data, tokens, errors, report) {
    if ('$ref' in node) this.run(this.defs[REF.exec(node.$ref)[1]], data, tokens, errors);
    if ('allOf' in node) for (const branch of node.allOf) this.run(branch, data, tokens, errors);
    if ('anyOf' in node && !node.anyOf.some(branch => this.passes(branch, data))) report('anyOf', 'must match at least one schema');
    if ('oneOf' in node && node.oneOf.filter(branch => this.passes(branch, data)).length !== 1) report('oneOf', 'must match exactly one schema');
    if ('not' in node && this.passes(node.not, data)) report('not', 'must not match the schema');
  }
}

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function compileSchema(schema) {
  if (!isPlainObject(schema)) throw new TypeError('schema must be a plain object');
  const defs = schema.$defs ?? {};
  if ('$defs' in schema && !isPlainObject(defs)) fail('#', '$defs must be an object');
  for (const name of Object.keys(defs)) if (!NAME.test(name)) fail('#/$defs', `invalid name ${name}`);
  checkNode(schema, '#', defs, true);
  for (const name of Object.keys(defs)) checkNode(defs[name], `#/$defs/${name}`, defs, false);
  checkRefCycles(defs);
  const validator = new Validator(defs);
  return {
    validate(data) {
      const errors = [];
      validator.run(schema, data, [], errors);
      errors.sort((a, b) => compareText(a.path, b.path) || compareText(a.keyword, b.keyword));
      return { valid: errors.length === 0, errors };
    },
  };
}

export function validate(schema, data) {
  return compileSchema(schema).validate(data);
}
