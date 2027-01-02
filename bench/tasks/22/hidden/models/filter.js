import { compare, guarded, refuse, sorted } from './shared.js';

const KEYWORDS = ['and', 'or', 'not', 'in', 'is', 'sort', 'limit'];
const SIGNS = { text: ['=', '!=', '~', '<', '<=', '>', '>='], number: ['=', '!=', '<', '<=', '>', '>='], flag: ['=', '!='], list: ['=', '!=', '~'] };
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

// Tokens { kind, text, at }: sign, quoted, keyword, word; bad is one nothing can go on with; end stands at the length.
function tokensOf(line) {
  const found = [];
  let at = 0;
  const grab = (pattern) => line.slice(at).match(pattern)?.[0];
  while (at < line.length) {
    const space = grab(/^[ \t\n\r]+/), quoted = grab(/^"(?:[^"\\]|\\["\\])*"/), sign = grab(/^(?:!=|<=|>=|[(),=~<>])/), word = grab(/^[^ \t\n\r(),=!<>~"]+/);
    if (quoted) found.push({ kind: 'quoted', text: quoted.slice(1, -1).replace(/\\(.)/g, '$1'), at });
    else if (sign) found.push({ kind: 'sign', text: sign, at });
    else if (word && KEYWORDS.includes(word.toLowerCase())) found.push({ kind: 'keyword', text: word.toLowerCase(), at });
    else if (word) found.push({ kind: 'word', text: word, at });
    else if (!space) return [...found, { kind: 'bad', text: '', at }];
    at += (space ?? quoted ?? sign ?? word).length;
  }
  return [...found, { kind: 'end', text: '', at: line.length }];
}

const written = (text) => (/^[A-Za-z0-9._:/-]+$/.test(text) && !KEYWORDS.includes(text.toLowerCase()) ? text : `"${text.replace(/["\\]/g, '\\$&')}"`);
const shown = (type, value) => (type === 'flag' ? (value ? 'yes' : 'no') : type === 'number' ? String(value) : written(value));

export function createFilter({ fields }) {
  const s = { saved: new Map() };
  const stop = (code, { at }) => refuse(code, { at });

  function parse(line, saving = null) {
    const tokens = tokensOf(line);
    const next = () => tokens[0], take = () => tokens.shift(), is = (kind, ...texts) => next().kind === kind && texts.includes(next().text);
    const need = (kind, text) => (is(kind, text) ? take() : stop('SYNTAX', next()));

    function value(type) {
      const token = next();
      if (!['word', 'quoted'].includes(token.kind)) stop('SYNTAX', token);
      const plain = token.kind === 'word' ? token.text : '';
      if (type === 'number' && !/^-?\d{1,9}(\.\d{1,6})?$/.test(plain)) stop('TYPE', token);
      if (type === 'flag' && !/^(yes|no)$/i.test(plain)) stop('TYPE', token);
      take();
      return type === 'number' ? Number(plain) + 0 : type === 'flag' ? plain.toLowerCase() === 'yes' : token.text;
    }
    function condition(token) {
      const field = token.text, type = Object.hasOwn(fields, field) ? fields[field] : stop('UNKNOWN', token), sign = take();
      if (sign.text === 'is') {
        if (next().kind !== 'word' || !/^(empty|set)$/i.test(next().text)) stop('SYNTAX', next());
        return { op: 'is', field, type, values: [], sign: take().text.toLowerCase() };
      }
      if (sign.text === 'in') {
        need('sign', '(');
        const values = [value(type)];
        while (is('sign', ',')) {
          take();
          values.push(value(type));
        }
        need('sign', ')');
        return { op: 'in', field, type, sign: '=', values };
      }
      if (!SIGNS[type].includes(sign.text)) stop('TYPE', sign);
      return { op: 'test', field, type, sign: sign.text, values: [value(type)] };
    }
    function reference({ text, at }) {
      const name = text.slice(1);
      if (!ID.test(name)) stop('SYNTAX', { at });
      const leads = (from) => from === saving || (s.saved.has(from) && leaves(parse(s.saved.get(from)).tree).some((leaf) => leaf.op === 'ref' && leads(leaf.name)));
      if (saving !== null && leads(name)) stop('LOOP', { at });
      return s.saved.has(name) ? { op: 'ref', name } : stop('UNKNOWN', { at });
    }
    function smallest() {
      if (is('keyword', 'not')) {
        take();
        return { op: 'not', parts: [smallest()] };
      }
      if (is('sign', '(')) {
        take();
        const inner = either();
        need('sign', ')');
        return inner;
      }
      if (!['word', 'quoted'].includes(next().kind)) stop('SYNTAX', next());
      const token = take(), compared = is('keyword', 'in', 'is') || is('sign', ...SIGNS.text);
      if (token.kind === 'word' && compared) return condition(token);
      if (token.kind === 'word' && token.text.startsWith('@')) return reference(token);
      return { op: 'word', values: [token.text] };
    }
    const chain = (op, one, goesOn) => () => {
      const parts = [one()];
      while (goesOn()) {
        if (is('keyword', op)) take();
        parts.push(one());
      }
      return parts.length === 1 ? parts[0] : { op, parts: parts.flatMap((part) => (part.op === op ? part.parts : [part])) };
    };
    const starting = () => ['word', 'quoted'].includes(next().kind) || is('sign', '(') || is('keyword', 'not');
    const both = chain('and', smallest, () => is('keyword', 'and') || starting()), either = chain('or', both, () => is('keyword', 'or'));

    function order() {
      const token = next(), used = (one) => one.field === token.text;
      if (token.kind !== 'word') stop('SYNTAX', token);
      if (!Object.hasOwn(fields, token.text)) stop('UNKNOWN', token);
      if (fields[token.text] === 'list') stop('TYPE', token);
      if (sort.some(used)) stop('SYNTAX', token);
      take();
      const way = next().kind === 'word' && /^(asc|desc)$/i.test(next().text) ? take().text.toLowerCase() : 'asc';
      sort.push({ field: token.text, way });
    }
    const sort = [], tree = is('end', '') || is('keyword', 'sort', 'limit') ? null : either();
    let limit = null;
    if (saving !== null && (tree === null || next().kind !== 'end')) stop('SYNTAX', next());
    if (is('keyword', 'sort')) {
      do {
        take();
        order();
      } while (is('sign', ','));
    }
    if (is('keyword', 'limit')) {
      take();
      if (next().kind !== 'word' || !/^[1-9]\d{0,4}$/.test(next().text) || Number(next().text) > 10_000) stop('SYNTAX', next());
      limit = Number(take().text);
    }
    if (next().kind !== 'end') stop('SYNTAX', next());
    return { tree, sort, limit };
  }

  const leaves = (node) => (node === null ? [] : node.parts ? node.parts.flatMap(leaves) : [node]);
  function write(node) {
    const { op, parts, field, type, sign, values = [] } = node, inner = (part, ...wrapped) => (wrapped.includes(part.op) ? `(${write(part)})` : write(part));
    if (op === 'or') return parts.map(write).join(' or ');
    if (op === 'and') return parts.map((part) => inner(part, 'or')).join(' and ');
    if (op === 'not') return `not ${inner(parts[0], 'or', 'and')}`;
    if (op === 'ref') return `@${node.name}`;
    if (op === 'word') return written(values[0]);
    if (op === 'is') return `${field} is ${sign}`;
    const list = values.map((one) => shown(type, one)).join(', ');
    return op === 'in' ? `${field} in (${list})` : `${field} ${sign} ${list}`;
  }
  const normal = ({ tree, sort, limit }) => [
    tree && write(tree), sort.length && `sort ${sort.map(({ field, way }) => (way === 'desc' ? `${field} desc` : field)).join(', ')}`, limit && `limit ${limit}`,
  ].filter(Boolean).join(' ');

  const isEmpty = (own) => own === undefined || own === null || own === '' || (Array.isArray(own) && own.length === 0);
  const low = (one) => (typeof one === 'string' ? one.toLowerCase() : one);
  function holds(own, sign, value) {
    if (isEmpty(own)) return false;
    if (sign === '!=') return !holds(own, '=', value);
    if (Array.isArray(own)) return own.some((item) => (item === '' ? value === '' : holds(item, sign, value)));
    const a = low(own), b = low(value), order = compare(a, b);
    return { '=': a === b, '~': sign === '~' && a.includes(b), '<': order < 0, '<=': order <= 0, '>': order > 0, '>=': order >= 0 }[sign];
  }
  function match(node, row) {
    const { op, parts, field, sign, values } = node;
    if (op === 'or') return parts.some((part) => match(part, row));
    if (op === 'and') return parts.every((part) => match(part, row));
    if (op === 'not') return !match(parts[0], row);
    if (op === 'ref') return match(parse(s.saved.get(node.name)).tree, row);
    if (op === 'word') return Object.keys(fields).some((name) => ['text', 'list'].includes(fields[name]) && holds(row[name], '~', values[0]));
    if (op === 'is') return isEmpty(row[field]) === (sign === 'empty');
    return values.some((one) => holds(row[field], sign, one));
  }
  const ranks = (row, sort) => (a, b) => {
    for (const { field, way } of sort) {
      const [one, other] = [row(a)[field], row(b)[field]], gone = Number(isEmpty(one)) - Number(isEmpty(other));
      const order = gone || (isEmpty(one) ? 0 : compare(low(one), low(other)) * (way === 'desc' ? -1 : 1));
      if (order) return order;
    }
    return a - b;
  };

  return guarded(s, {
    check({ text }) {
      const line = parse(text), used = [...leaves(line.tree), ...line.sort].map(({ field }) => field).filter((field) => field !== undefined);
      return { text: normal(line), fields: [...new Set(used)].sort(), limit: line.limit };
    },
    run({ text, rows }) {
      const { tree, sort, limit } = parse(text), found = rows.map((_, index) => index).filter((index) => tree === null || match(tree, rows[index]));
      return { total: found.length, rows: found.sort(ranks((index) => rows[index], sort)).slice(0, limit ?? Infinity) };
    },
    explain({ text, row }) {
      const { tree } = parse(text);
      return { match: tree === null || match(tree, row), terms: leaves(tree).map((leaf) => ({ term: write(leaf), match: match(leaf, row) })) };
    },
    save({ name, text }) {
      const clean = normal(parse(text, name));
      s.saved.set(name, clean);
      return { text: clean };
    },
    forget({ name }) {
      if (!s.saved.has(name)) refuse('NOT_FOUND');
      const users = [...s.saved].filter(([, text]) => leaves(parse(text).tree).some((leaf) => leaf.op === 'ref' && leaf.name === name)).map(([one]) => one).sort();
      if (users.length) refuse('STATE', { users });
      s.saved.delete(name);
      return {};
    },
    saved: () => sorted([...s.saved].map(([name, text]) => ({ name, text })), ({ name }) => name),
  });
}
