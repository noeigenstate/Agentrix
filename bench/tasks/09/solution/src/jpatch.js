// JSON Pointer (RFC 6901) and immutable JSON Patch (RFC 6902).

export class JsonPatchError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JsonPatchError';
  }
}

const INDEX = /^(?:0|[1-9]\d*)$/;
const OPS = new Set(['add', 'remove', 'replace', 'move', 'copy', 'test']);
const has = (obj, key) => Object.hasOwn(obj, key);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJson);
  if (isPlainObject(value)) return Object.keys(value).every(key => isJson(value[key]));
  return false;
}

function requireJson(value, what) {
  if (!isJson(value)) throw new JsonPatchError(`${what} is not a JSON value`);
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = clone(value[key]);
    return out;
  }
  return Object.is(value, -0) ? 0 : value;
}

function equal(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => equal(item, b[i]));
  }
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => has(b, key) && equal(a[key], b[key]));
  }
  return a === b;
}

export function parsePointer(pointer) {
  if (typeof pointer !== 'string') throw new TypeError('pointer must be a string');
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) throw new JsonPatchError(`pointer must start with "/": ${pointer}`);
  return pointer.slice(1).split('/').map(token => {
    if (/~(?![01])/.test(token)) throw new JsonPatchError(`invalid "~" escape in ${pointer}`);
    return token.replace(/~1/g, '/').replace(/~0/g, '~');
  });
}

export function formatPointer(tokens) {
  if (!Array.isArray(tokens) || tokens.some(token => typeof token !== 'string')) throw new TypeError('tokens must be an array of strings');
  return tokens.map(token => '/' + token.replace(/~/g, '~0').replace(/\//g, '~1')).join('');
}

function checkToken(token) {
  if (token === '__proto__') throw new JsonPatchError('"__proto__" is not allowed in a pointer');
}

// Index of an existing array element, or an own key of an object; throws when the step cannot be taken.
function step(container, token, pointer) {
  checkToken(token);
  if (Array.isArray(container)) {
    if (!INDEX.test(token) || Number(token) >= container.length) throw new JsonPatchError(`no element ${token} at ${pointer}`);
    return Number(token);
  }
  if (container === null || typeof container !== 'object') throw new JsonPatchError(`cannot step into a primitive at ${pointer}`);
  if (!has(container, token)) throw new JsonPatchError(`no member ${token} at ${pointer}`);
  return token;
}

function locate(doc, tokens, pointer) {
  let node = doc;
  for (const token of tokens) node = node[step(node, token, pointer)];
  return node;
}

export function getPointer(doc, pointer) {
  return clone(locate(doc, parsePointer(pointer), pointer));
}

function parseOpPointer(value, field) {
  if (typeof value !== 'string') throw new JsonPatchError(`${field} must be a string`);
  const tokens = parsePointer(value);
  tokens.forEach(checkToken);
  return tokens;
}

function parent(doc, tokens, pointer) {
  const container = locate(doc, tokens.slice(0, -1), pointer);
  if (container === null || typeof container !== 'object') throw new JsonPatchError(`parent of ${pointer} is not a container`);
  return { container, last: tokens[tokens.length - 1] };
}

function addAt(doc, tokens, value, pointer) {
  if (!tokens.length) return value;
  const { container, last } = parent(doc, tokens, pointer);
  if (Array.isArray(container)) {
    if (last === '-') container.push(value);
    else if (INDEX.test(last) && Number(last) <= container.length) container.splice(Number(last), 0, value);
    else throw new JsonPatchError(`cannot add at ${pointer}`);
  } else {
    container[last] = value;
  }
  return doc;
}

function removeAt(doc, tokens, pointer) {
  if (!tokens.length) throw new JsonPatchError('cannot remove the root');
  const { container, last } = parent(doc, tokens, pointer);
  const key = step(container, last, pointer);
  const value = container[key];
  if (Array.isArray(container)) container.splice(key, 1);
  else delete container[key];
  return value;
}

function requireValue(op) {
  if (!has(op, 'value')) throw new JsonPatchError(`"${op.op}" needs a value`);
  requireJson(op.value, 'value');
  return clone(op.value);
}

function applyOne(doc, op) {
  if (!isPlainObject(op) || !OPS.has(op.op)) throw new JsonPatchError('each operation needs a valid "op"');
  const tokens = parseOpPointer(op.path, 'path');
  switch (op.op) {
    case 'add': return addAt(doc, tokens, requireValue(op), op.path);
    case 'remove': removeAt(doc, tokens, op.path); return doc;
    case 'replace': {
      const value = requireValue(op);
      if (!tokens.length) return value;
      const { container, last } = parent(doc, tokens, op.path);
      container[step(container, last, op.path)] = value;
      return doc;
    }
    case 'move': {
      const from = parseOpPointer(op.from, 'from');
      if (from.length < tokens.length && from.every((token, i) => token === tokens[i])) throw new JsonPatchError('cannot move into itself');
      if (op.from === op.path) { locate(doc, from, op.from); return doc; }
      return addAt(doc, tokens, removeAt(doc, from, op.from), op.path);
    }
    case 'copy': return addAt(doc, tokens, clone(locate(doc, parseOpPointer(op.from, 'from'), op.from)), op.path);
    default: {
      const value = requireValue(op);
      if (!equal(locate(doc, tokens, op.path), value)) throw new JsonPatchError(`test failed at ${op.path}`);
      return doc;
    }
  }
}

export function applyJsonPatch(doc, ops) {
  if (!Array.isArray(ops)) throw new TypeError('ops must be an array');
  requireJson(doc, 'doc');
  let result = clone(doc);
  for (const op of ops) result = applyOne(result, op);
  return result;
}

function diff(tokens, a, b, out) {
  if (equal(a, b)) return;
  const path = formatPointer(tokens);
  if (Array.isArray(a) && Array.isArray(b)) {
    const shared = Math.min(a.length, b.length);
    for (let i = 0; i < shared; i += 1) diff([...tokens, String(i)], a[i], b[i], out);
    for (let i = shared; i < b.length; i += 1) out.push({ op: 'add', path: `${path}/-`, value: clone(b[i]) });
    for (let i = a.length - 1; i >= shared; i -= 1) out.push({ op: 'remove', path: `${path}/${i}` });
  } else if (isPlainObject(a) && isPlainObject(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const key of keys) {
      const child = formatPointer([...tokens, key]);
      if (!has(b, key)) out.push({ op: 'remove', path: child });
      else if (!has(a, key)) out.push({ op: 'add', path: child, value: clone(b[key]) });
      else diff([...tokens, key], a[key], b[key], out);
    }
  } else {
    out.push({ op: 'replace', path, value: clone(b) });
  }
}

export function createJsonPatch(source, target) {
  requireJson(source, 'source');
  requireJson(target, 'target');
  const out = [];
  diff([], source, target, out);
  return out;
}
