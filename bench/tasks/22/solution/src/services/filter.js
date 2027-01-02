// The board's search line: reads it, prints it back in one form, and runs it over rows.
import { BoardError } from '../errors.js';
import { flag, id, invalid, list, nullOr, object, oneOf, optional, record, take, text } from '../input.js';
import { sortBy } from '../sort.js';

const KEYWORDS = new Set(['and', 'or', 'not', 'in', 'is', 'sort', 'limit']);
const OPS = { text: ['=', '!=', '~', '<', '<=', '>', '>='], number: ['=', '!=', '<', '<=', '>', '>='], flag: ['=', '!='], list: ['=', '!=', '~'] };
const COMPARE = {
  '=': (a, b) => a === b, '~': (a, b) => a.includes(b), '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b,
};
const number = (value) => (Number.isFinite(value) ? value : invalid('expected a number'));
const READERS = { text: text(0, 2000), number, flag, list: list(text(0, 200), 0, 50) };
const query = text(0, 2000), unique = (one) => one;

const fail = (code, at, message = code) => { throw new BoardError(code, message, { at }); };
const fold = (value) => (typeof value === 'string' ? value.toLowerCase() : value);

// One token from `at` on, as { kind, text, at, end }. Wrong quoting and a lonely ! are `wrong`, which fits nowhere.
function tokenAt(source, from) {
  const at = from + source.slice(from).match(/^[ \t\r\n]*/)[0].length, rest = source.slice(at);
  const made = (kind, raw, value = raw) => ({ kind, text: value, at, end: at + raw.length });
  if (rest === '') return made('end', '');
  if (rest[0] === '"') {
    const quoted = rest.match(/^"((?:[^"\\]|\\["\\])*)"/);
    return quoted ? made('quoted', quoted[0], quoted[1].replace(/\\(.)/g, '$1')) : made('wrong', rest);
  }
  const mark = rest.match(/^(?:!=|<=|>=|[=<>~(),])/);
  if (mark) return made(mark[0], mark[0]);
  const word = rest.match(/^[^ \t\r\n(),=!<>~"]+/);
  if (!word) return made('wrong', rest);
  const lower = word[0].toLowerCase();
  return KEYWORDS.has(lower) ? made(lower, word[0]) : made('word', word[0]);
}

const isOp = ({ kind }) => OPS.text.includes(kind);
const quote = (value) => (/^[A-Za-z0-9._:/-]+$/.test(value) && !KEYWORDS.has(value.toLowerCase()) ? value : `"${value.replace(/["\\]/g, '\\$&')}"`);

// `inside` is the kind of the surrounding node; only a looser one needs parentheses.
function print(node, inside = 'or') {
  const show = (value) => (typeof value === 'boolean' ? (value ? 'yes' : 'no') : typeof value === 'number' ? String(value) : quote(value));
  switch (node.kind) {
    case 'or': case 'and': {
      const line = node.items.map((item) => print(item, node.kind)).join(` ${node.kind} `);
      return inside === 'not' || (inside === 'and' && node.kind === 'or') ? `(${line})` : line;
    }
    case 'not': return `not ${print(node.item, 'not')}`;
    case 'saved': return `@${node.name}`;
    case 'bare': return quote(node.value);
    case 'is': return `${node.field} is ${node.empty ? 'empty' : 'set'}`;
    case 'in': return `${node.field} in (${node.values.map(show).join(', ')})`;
    default: return `${node.field} ${node.op} ${show(node.value)}`;
  }
}

// Reads a line; with `isWhole` false only conditions are allowed. `refer(name, at)` is asked about every @name.
function parse(source, fields, refer, isWhole = true) {
  let token = tokenAt(source, 0);
  const used = new Set();

  function next() {
    const taken = token;
    token = tokenAt(source, taken.end);
    return taken;
  }
  const expect = (kind) => (token.kind === kind ? next() : fail('SYNTAX', token.at, `expected ${kind}`));
  const startsItem = () => ['word', 'quoted', 'not', '('].includes(token.kind);

  function fieldOf(word) {
    if (!Object.hasOwn(fields, word.text)) fail('UNKNOWN', word.at, `no field ${word.text}`);
    used.add(word.text);
    return word.text;
  }

  function value(type) {
    if (token.kind !== 'word' && token.kind !== 'quoted') fail('SYNTAX', token.at, 'expected a value');
    const { kind, text: raw, at } = token;
    let read = raw;
    if (type === 'number') read = kind === 'word' && /^-?\d{1,9}(\.\d{1,6})?$/.test(raw) ? Number(raw) + 0 : fail('TYPE', at, 'expected a number');
    if (type === 'flag') read = kind === 'word' && /^(yes|no)$/i.test(raw) ? raw.toLowerCase() === 'yes' : fail('TYPE', at, 'expected yes or no');
    next();
    return read;
  }

  function comparison(word) {
    const field = fieldOf(word), type = fields[field];
    if (token.kind === 'is') {
      next();
      const state = token.kind === 'word' ? token.text.toLowerCase() : '';
      if (state !== 'empty' && state !== 'set') fail('SYNTAX', token.at, 'expected empty or set');
      next();
      return { kind: 'is', field, empty: state === 'empty' };
    }
    if (token.kind === 'in') {
      next();
      expect('(');
      const values = [value(type)];
      while (token.kind === ',') {
        next();
        values.push(value(type));
      }
      expect(')');
      return { kind: 'in', field, values };
    }
    if (!OPS[type].includes(token.kind)) fail('TYPE', token.at, `${type} has no ${token.kind}`);
    const op = next().kind;
    return { kind: 'compare', field, op, value: value(type) };
  }

  function item() {
    if (token.kind === 'not') {
      next();
      return { kind: 'not', item: item() };
    }
    if (token.kind === '(') {
      next();
      const inner = either();
      expect(')');
      return inner;
    }
    if (!startsItem()) fail('SYNTAX', token.at, 'expected a condition');
    const word = next();
    if (word.kind === 'quoted') return { kind: 'bare', value: word.text };
    if (isOp(token) || token.kind === 'in' || token.kind === 'is') return comparison(word);
    if (word.text.startsWith('@')) {
      const name = word.text.slice(1);
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) fail('SYNTAX', word.at, 'not a name');
      refer(name, word.at);
      return { kind: 'saved', name };
    }
    return { kind: 'bare', value: word.text };
  }

  const joined = (kind, items) => (items.length === 1 ? items[0] : { kind, items: items.flatMap((one) => (one.kind === kind ? one.items : [one])) });

  function every() {
    const items = [item()];
    while (token.kind === 'and' || startsItem()) {
      if (token.kind === 'and') next();
      items.push(item());
    }
    return joined('and', items);
  }

  function either() {
    const items = [every()];
    while (token.kind === 'or') {
      next();
      items.push(every());
    }
    return joined('or', items);
  }

  function sortKeys() {
    const keys = [];
    do {
      next();
      if (token.kind !== 'word') fail('SYNTAX', token.at, 'expected a field');
      const word = next(), field = fieldOf(word);
      if (fields[field] === 'list') fail('TYPE', word.at, 'a list has no order');
      if (keys.some((key) => key.field === field)) fail('SYNTAX', word.at, 'the same field twice');
      const isOrder = token.kind === 'word' && /^(asc|desc)$/i.test(token.text);
      keys.push({ field, down: isOrder && next().text.toLowerCase() === 'desc' });
    } while (token.kind === ',');
    return keys;
  }

  const where = ['sort', 'limit', 'end'].includes(token.kind) ? null : either();
  if (!isWhole && (where === null || token.kind !== 'end')) fail('SYNTAX', token.at, 'conditions only');
  const sort = token.kind === 'sort' ? sortKeys() : [];
  let limit = null;
  if (token.kind === 'limit') {
    next();
    if (token.kind !== 'word' || !/^[1-9]\d{0,4}$/.test(token.text) || Number(token.text) > 10_000) fail('SYNTAX', token.at, 'expected 1 to 10000');
    limit = Number(next().text);
  }
  if (token.kind !== 'end') fail('SYNTAX', token.at, 'expected the end');
  return { where, sort, limit, used };
}

function printAll({ where, sort, limit }) {
  const keys = sort.map(({ field, down }) => (down ? `${field} desc` : field)).join(', ');
  return [where && print(where), keys && `sort ${keys}`, limit && `limit ${limit}`].filter(Boolean).join(' ');
}

const termsOf = (node) => (node.items ? node.items.flatMap(termsOf) : node.kind === 'not' ? termsOf(node.item) : [node]);

export function createFilter(options) {
  const { fields } = take(options, { fields: record(oneOf('text', 'number', 'flag', 'list'), 1, 30) });
  const names = Object.keys(fields), saved = new Map();
  if (names.some((name) => KEYWORDS.has(name))) invalid('a keyword is no field name');
  const row = object(Object.fromEntries(names.map((name) => [name, optional(nullOr(READERS[fields[name]]), null)])));
  const rowList = list(row, 0, 5000);

  const isEmpty = (value) => value === null || value.length === 0;
  const usesOf = (name) => termsOf(saved.get(name)).filter((term) => term.kind === 'saved').map((term) => term.name);
  const reaches = (from, name) => from === name || (saved.has(from) && usesOf(from).some((one) => reaches(one, name)));

  const read = (source) => parse(source, fields, (name, at) => saved.has(name) || fail('UNKNOWN', at, `no saved filter ${name}`));

  function holds(field, op, value, wanted) {
    if (isEmpty(value)) return false;
    if (op === '!=') return !holds(field, '=', value, wanted);
    return [value].flat().some((one) => COMPARE[op](fold(one), fold(wanted)));
  }

  function matches(node, one) {
    switch (node.kind) {
      case 'and': return node.items.every((item) => matches(item, one));
      case 'or': return node.items.some((item) => matches(item, one));
      case 'not': return !matches(node.item, one);
      case 'saved': return matches(saved.get(node.name), one);
      case 'bare': return names.some((name) => ['text', 'list'].includes(fields[name]) && holds(name, '~', one[name], node.value));
      case 'is': return isEmpty(one[node.field]) === node.empty;
      case 'in': return node.values.some((value) => holds(node.field, '=', one[node.field], value));
      default: return holds(node.field, node.op, one[node.field], node.value);
    }
  }

  // Rows without a value come last, whichever way the field is sorted.
  function order(sort) {
    return (a, b) => {
      for (const { field, down } of sort) {
        const [left, right] = [a.one[field], b.one[field]], gone = Number(isEmpty(left)) - Number(isEmpty(right));
        if (gone !== 0) return gone;
        if (isEmpty(left) || fold(left) === fold(right)) continue;
        return (fold(left) < fold(right)) === down ? 1 : -1;
      }
      return 0;
    };
  }

  return {
    check(input) {
      const parsed = read(take(input, { text: query }).text);
      return { text: printAll(parsed), fields: sortBy(parsed.used, unique), limit: parsed.limit };
    },

    run(input) {
      const { text: source, rows } = take(input, { text: query, rows: rowList }), { where, sort, limit } = read(source);
      const found = rows.map((one, index) => ({ one, index })).filter(({ one }) => where === null || matches(where, one));
      return { total: found.length, rows: found.sort(order(sort)).slice(0, limit ?? found.length).map(({ index }) => index) };
    },

    explain(input) {
      const { text: source, row: one } = take(input, { text: query, row }), { where } = read(source);
      const terms = where === null ? [] : termsOf(where);
      return { match: where === null || matches(where, one), terms: terms.map((term) => ({ term: print(term), match: matches(term, one) })) };
    },

    save(input) {
      const { name, text: source } = take(input, { name: id, text: query });
      const { where } = parse(source, fields, (other, at) => {
        if (other !== name && !saved.has(other)) fail('UNKNOWN', at, `no saved filter ${other}`);
        if (reaches(other, name)) fail('LOOP', at, 'the filter would use itself');
      }, false);
      saved.set(name, where);
      return { text: print(where) };
    },

    forget(input) {
      const { name } = take(input, { name: id });
      if (!saved.has(name)) throw new BoardError('NOT_FOUND');
      const users = sortBy([...saved.keys()].filter((one) => usesOf(one).includes(name)), unique);
      if (users.length > 0) throw new BoardError('STATE', 'still used', { users });
      saved.delete(name);
      return {};
    },

    saved(input) {
      take(input);
      return sortBy(saved, ([name]) => name).map(([name, where]) => ({ name, text: print(where) }));
    },
  };
}
