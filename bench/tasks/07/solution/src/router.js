// An HTTP path router with parameters, wildcards, constraints, ranked matches and reverse URLs.

export class RouterError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RouterError';
  }
}

const STANDARD_METHODS = ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT'];
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Rank of a segment kind at one position: lower wins.
const RANK = { static: 0, param: 2, wildcard: 4 };

function define(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function checkMethod(method, { allowAny }) {
  if (typeof method !== 'string') throw new TypeError('method must be a string');
  const upper = method.toUpperCase();
  if (STANDARD_METHODS.includes(upper) || (allowAny && upper === '*')) return upper;
  throw new RouterError(`unsupported method ${method}`);
}

function decode(text) {
  try { return decodeURIComponent(text); } catch { throw new RouterError(`invalid percent-encoding in ${JSON.stringify(text)}`); }
}

function parseSegment(text, index, count, names) {
  const kind = text.startsWith(':') ? 'param' : text.startsWith('*') ? 'wildcard' : 'static';
  if (kind === 'static') {
    if (text.includes(':') || text.includes('*')) throw new RouterError(`invalid segment ${JSON.stringify(text)}`);
    return { kind, text };
  }
  const name = text.slice(1);
  if (!PARAM_NAME.test(name)) throw new RouterError(`invalid parameter name ${JSON.stringify(text)}`);
  if (kind === 'wildcard' && index !== count - 1) throw new RouterError('a wildcard must be the last segment');
  if (names.has(name)) throw new RouterError(`duplicate parameter ${name}`);
  names.add(name);
  return { kind, name };
}

function parsePattern(pattern) {
  if (typeof pattern !== 'string') throw new TypeError('pattern must be a string');
  if (!pattern.startsWith('/') || /[?#]/.test(pattern) || pattern.includes('//') || (pattern !== '/' && pattern.endsWith('/'))) {
    throw new RouterError(`invalid pattern ${JSON.stringify(pattern)}`);
  }
  const parts = pattern === '/' ? [] : pattern.slice(1).split('/'), names = new Set();
  return parts.map((part, index) => parseSegment(part, index, parts.length, names));
}

function checkConstraints(segments, constraints) {
  if (constraints === undefined) return;
  if (constraints === null || typeof constraints !== 'object') throw new RouterError('constraints must be an object');
  for (const [name, regex] of Object.entries(constraints)) {
    const segment = segments.find(item => item.kind !== 'static' && item.name === name);
    if (!segment) throw new RouterError(`constraint for undeclared parameter ${name}`);
    if (!(regex instanceof RegExp) || /[gy]/.test(regex.flags)) throw new RouterError(`constraint ${name} must be a RegExp without g or y`);
    segment.regex = regex;
  }
}

function segmentKey(segment, caseSensitive) {
  if (segment.kind === 'static') return `s:${caseSensitive ? segment.text : segment.text.toLowerCase()}`;
  return `${segment.kind}:${segment.regex ? `/${segment.regex.source}/${segment.regex.flags}` : ''}`;
}

const rank = segment => RANK[segment.kind] - (segment.regex ? 1 : 0);

function compareRoutes(a, b) {
  for (let index = 0; index < Math.min(a.segments.length, b.segments.length); index += 1) {
    const diff = rank(a.segments[index]) - rank(b.segments[index]);
    if (diff) return diff;
  }
  return a.order - b.order;
}

function parseQuery(text) {
  const query = {};
  for (const item of text.split('&')) {
    if (!item) continue;
    const equals = item.indexOf('=');
    const [rawKey, rawValue] = equals < 0 ? [item, ''] : [item.slice(0, equals), item.slice(equals + 1)];
    const key = decode(rawKey.replace(/\+/g, ' ')), value = decode(rawValue.replace(/\+/g, ' '));
    if (!Object.hasOwn(query, key)) define(query, key, value);
    else query[key] = [].concat(query[key], value);
  }
  return query;
}

function splitUrl(url, trailingSlash) {
  if (typeof url !== 'string') throw new TypeError('url must be a string');
  if (!url.startsWith('/')) throw new RouterError('url must start with /');
  const withoutHash = url.split('#')[0];
  const mark = withoutHash.indexOf('?');
  let path = mark < 0 ? withoutHash : withoutHash.slice(0, mark);
  const search = mark < 0 ? '' : withoutHash.slice(mark + 1);
  if (path.includes('//')) return null;
  if (trailingSlash === 'ignore' && path !== '/' && path.endsWith('/')) path = path.slice(0, -1);
  const segments = path === '/' ? [] : path.slice(1).split('/').map(decode);
  return { segments, search };
}

function matchSegments(route, segments, caseSensitive) {
  const params = {};
  const same = (a, b) => (caseSensitive ? a === b : a.toLowerCase() === b.toLowerCase());
  for (let index = 0; index < route.segments.length; index += 1) {
    const segment = route.segments[index];
    if (segment.kind === 'wildcard') {
      const rest = segments.slice(index);
      if (!rest.length || rest.includes('')) return null;
      if (segment.regex && !segment.regex.test(rest.join('/'))) return null;
      define(params, segment.name, rest.join('/'));
      return params;
    }
    const value = segments[index];
    if (value === undefined || value === '') return null;
    if (segment.kind === 'static' ? !same(segment.text, value) : segment.regex && !segment.regex.test(value)) return null;
    if (segment.kind === 'param') define(params, segment.name, value);
  }
  return segments.length === route.segments.length ? params : null;
}

function encodeParam(segment, params) {
  const value = Object.hasOwn(params, segment.name) ? params[segment.name] : undefined;
  const ok = (typeof value === 'string' && value !== '') || (typeof value === 'number' && Number.isFinite(value));
  if (!ok) throw new RouterError(`parameter ${segment.name} is missing or empty`);
  const text = String(value);
  if (segment.regex && !segment.regex.test(text)) throw new RouterError(`parameter ${segment.name} breaks its constraint`);
  if (segment.kind === 'param') return encodeURIComponent(text);
  const parts = text.split('/');
  if (parts.includes('')) throw new RouterError(`wildcard ${segment.name} has an empty segment`);
  return parts.map(encodeURIComponent).join('/');
}

function encodeQuery(query) {
  const pairs = [];
  for (const [key, value] of Object.entries(query)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== null && item !== undefined) pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(item))}`);
    }
  }
  return pairs.length ? `?${pairs.join('&')}` : '';
}

export function createRouter({ caseSensitive = false, trailingSlash = 'ignore' } = {}) {
  if (typeof caseSensitive !== 'boolean') throw new RangeError('caseSensitive must be a boolean');
  if (trailingSlash !== 'ignore' && trailingSlash !== 'strict') throw new RangeError("trailingSlash must be 'ignore' or 'strict'");
  const routes = [], named = new Map();

  function find(method, url) {
    const parts = splitUrl(url, trailingSlash);
    if (!parts) return null;
    const hits = routes.flatMap(route => {
      if (method !== null && route.method !== method && route.method !== '*') return [];
      const params = matchSegments(route, parts.segments, caseSensitive);
      return params ? [{ route, params }] : [];
    });
    return { hits, search: parts.search };
  }

  return {
    add(method, pattern, handler, { name, constraints } = {}) {
      const upper = checkMethod(method, { allowAny: true });
      const segments = parsePattern(pattern);
      checkConstraints(segments, constraints);
      if (name !== undefined && (typeof name !== 'string' || name === '' || named.has(name))) throw new RouterError(`invalid or duplicate name ${name}`);
      const key = segments.map(segment => segmentKey(segment, caseSensitive)).join('/');
      if (routes.some(route => route.method === upper && route.key === key)) throw new RouterError(`route conflicts with an earlier one: ${pattern}`);
      const route = { method: upper, pattern, handler, name: name ?? null, segments, key, order: routes.length };
      routes.push(route);
      if (name !== undefined) named.set(name, route);
    },

    match(method, url) {
      const upper = checkMethod(method, { allowAny: false });
      const found = find(upper, url);
      if (!found) return null;
      const query = parseQuery(found.search);
      const exact = found.hits.filter(hit => hit.route.method === upper);
      const pool = exact.length ? exact : found.hits;
      if (!pool.length) return null;
      const { route, params } = pool.sort((a, b) => compareRoutes(a.route, b.route))[0];
      return { handler: route.handler, name: route.name, params, query, pattern: route.pattern };
    },

    allowedMethods(url) {
      const found = find(null, url);
      if (!found) return [];
      if (found.hits.some(hit => hit.route.method === '*')) return [...STANDARD_METHODS];
      return [...new Set(found.hits.map(hit => hit.route.method))].sort();
    },

    buildUrl(name, params = {}, query = {}) {
      const route = typeof name === 'string' ? named.get(name) : undefined;
      if (!route) throw new RouterError(`unknown route name ${name}`);
      const path = route.segments.map(segment => (segment.kind === 'static' ? segment.text : encodeParam(segment, params)));
      return `/${path.join('/')}${encodeQuery(query)}`;
    },
  };
}
