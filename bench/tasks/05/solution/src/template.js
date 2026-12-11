// A small text template: {{ path | filter }} escaped for HTML, {{{ path }}} raw.

export class TemplateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TemplateError';
  }
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const PATH = /^[\w$]+(?:\.[\w$]+)*$/;
const FILTERS = { upper: text => text.toUpperCase(), lower: text => text.toLowerCase(), trim: text => text.trim() };

const escapeHtml = text => text.replace(/[&<>"']/g, char => ESCAPES[char]);

function lookup(data, path) {
  let value = data;
  for (const key of path.split('.')) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

function toText(value) {
  if (value === undefined || value === null) return '';
  return Array.isArray(value) ? value.map(toText).join(', ') : String(value);
}

function applyFilter(text, filter) {
  const colon = filter.indexOf(':');
  const name = (colon === -1 ? filter : filter.slice(0, colon)).trim();
  if (name === 'default' && colon !== -1) return text === '' ? filter.slice(colon + 1).trim() : text;
  if (colon === -1 && Object.hasOwn(FILTERS, name)) return FILTERS[name](text);
  throw new TemplateError(`Unknown filter: ${filter.trim()}`);
}

function evaluate(source, data, raw) {
  const [path, ...filters] = source.split('|').map(part => part.trim());
  if (!PATH.test(path)) throw new TemplateError(`Invalid path: ${source.trim()}`);
  const text = filters.reduce(applyFilter, toText(lookup(data, path)));
  return raw ? text : escapeHtml(text);
}

export function render(template, data = {}) {
  if (typeof template !== 'string') throw new TypeError('Template must be a string');
  let output = '', index = 0;
  while (index < template.length) {
    if (template.startsWith('\\{{', index)) { output += '{{'; index += 3; continue; }
    if (!template.startsWith('{{', index)) { output += template[index]; index += 1; continue; }
    const raw = template.startsWith('{{{', index);
    const close = raw ? '}}}' : '}}';
    const start = index + close.length;
    const end = template.indexOf(close, start);
    if (end === -1) throw new TemplateError('Unclosed tag');
    output += evaluate(template.slice(start, end), data, raw);
    index = end + close.length;
  }
  return output;
}
