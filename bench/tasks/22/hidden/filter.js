import assert from 'node:assert/strict';
import { play, refusal, refused, service } from './kit.js';
import { createFilter as createModel } from './models/filter.js';

const point = service('filter', 'createFilter');
const FIELDS = { name: 'text', area: 'text', sev: 'number', open: 'flag', tags: 'list' };
const ROWS = [
  { name: 'Lights out', sev: 3, open: true, tags: ['power', 'Hall'] }, { name: 'Cold room', sev: 2.5, open: false, tags: [] },
  { name: '', sev: null, tags: ['heat', ''], area: 'Red' }, {},
];
const fault = (work) => { const { code, at } = refusal(work); return `${code} ${at}`; };

// Lines are made as lists of tokens, then set with more or less space between them.
const WORDS = ['red', 'RED', 'ro', 'a-b', '"room 1"', '"AND"', '""', '"q\\"\\\\"', 'é', '@red', 'x/1', '"yes"', 'limits'];
const NUMBERS = ['1', '2.50', '-0', '007', '3', '-1.0', '0.000001'];
const SIGNS = ['=', '!=', '<', '<=', '>', '>='];
const cased = (r, word) => r.pick([word, word, word.toUpperCase()]);
const listOf = (r, values) => r.times(r.int(1, 3), (nth) => [...(nth ? [','] : []), r.pick(values)]).flat();
function condition(r, names) {
  const [field, values, signs] = r.pick([['name', WORDS, [...SIGNS, '~', '~']], ['area', WORDS, ['=', '~']], ['sev', NUMBERS, SIGNS], ['open', ['yes', 'NO', 'no'], ['=',
    '!=']], ['tags', WORDS, ['=', '!=', '~']]]);
  const shape = r.int(0, 9);
  if (names.length && shape < 2) return [`@${r.pick(names)}`];
  if (shape === 2) return [r.pick(WORDS.filter((word) => word !== '@red'))];
  if (shape === 3) return [field, cased(r, 'is'), r.pick(['empty', 'set'])];
  if (shape === 4) return [field, cased(r, 'in'), '(', ...listOf(r, values), ')'];
  return [field, r.pick(signs), r.pick(values)];
}
function tree(r, names, depth = 3) {
  const shape = depth ? r.int(0, 6) : 9, inner = () => tree(r, names, depth - 1);
  if (shape === 0) return [cased(r, 'not'), ...inner()];
  if (shape === 1) return ['(', ...inner(), ')'];
  if (shape < 4) return [...inner(), ...(r.chance(0.5) ? [cased(r, 'and')] : []), ...inner()];
  return shape < 6 ? [...inner(), cased(r, 'or'), ...inner()] : condition(r, names);
}
function ending(r) {
  const sort = r.some(['name', 'sev', 'open', 'area'], 1, 3).flatMap((field, nth) => [nth ? ',' : cased(r, 'sort'), field, ...r.pick([[], ['ASC'], ['desc']])]);
  return [...(r.chance(0.7) ? sort : []), ...(r.chance(0.5) ? [cased(r, 'limit'), String(r.int(1, 6))] : [])];
}
function spoiled(r, tokens) {
  const at = r.int(0, tokens.length), odd = r.pick(['(', ')', ',', '=', '~', '!', '"', '"a\\b"', 'and', 'or', 'not', 'in', 'is', 'sort', 'limit', 'sev', 'tags', 'zzz',
    '@none', '@', '@Red', '05', 'maybe']);
  return r.pick([tokens.toSpliced(at, 1), tokens.toSpliced(at, 0, odd), tokens.toSpliced(at, 1, odd), tokens.slice(0, at)]);
}
const isSign = (token) => /^[(),=!<>~]/.test(token);
const set = (r, tokens) => tokens.map((token, nth) => {
  const near = nth > 0 && (isSign(token) || isSign(tokens[nth - 1])) && !(token.startsWith('=') && isSign(tokens[nth - 1]));
  return (nth ? r.pick(near ? ['', ' ', '\n'] : [' ', '  ', '\t']) : '') + token;
}).join('') + r.pick(['', '', ' ']);
const line = (r, names = [], broken = 0) => {
  const tokens = [...(r.chance(0.9) ? tree(r, names) : []), ...(r.chance(0.5) ? ending(r) : [])];
  return set(r, r.chance(broken) ? spoiled(r, tokens) : tokens);
};
const maybe = (r, field, values) => (r.chance(0.85) ? { [field]: r.pick(values) } : {});
const row = (r) => ({
  ...maybe(r, 'name', ['Red', 'room 1', 'a-b', 'ROOM 1', 'x/1', '', 'AND', 'é', null]), ...maybe(r, 'area', ['red', 'and red', 'yes', null]), ...maybe(r, 'sev', [0, 1, 2.5, 3, -1, 7, null]),
  ...maybe(r, 'open', [true, false, null]), ...maybe(r, 'tags', [[], ['red'], ['RED', 'room 1'], [''], ['a-b', 'x/1', 'q"\\'], null]),
});
const rows = (r) => r.times(8, () => row(r));
const plainly = (create, calls, note, more) => play(create({ fields: FIELDS }), createModel({ fields: FIELDS }), calls, note, more);

point('[1.4, 9.3, 9.5, 9.6, 9.7] which rows a line finds, with nothing in a field, and which of its conditions hold', ({ create, stories }) => {
  const filter = create({ fields: FIELDS }), find = (text) => filter.run({ text, rows: ROWS }).rows.join('');
  const found = {
    'name != "lights OUT"': '1', 'not name = "lights out"': '123', 'tags != hall': '2', 'tags ~ ""': '02', 'tags = ""': '2',
      'open is empty or sev < 3 and name ~ COLD': '123', 'open in (yes, No)': '01',
    'sev in (2.50, 3.0)': '01', 'heat RE': '2', 'not(power or cold)': '23', 'name >= cold': '01', 'name < "cold room"': '', 'area = @red': '', '""': '012',
      'sev >= -1 open != yes': '1', '': '0123', 'sev is set': '01',
  };
  assert.deepEqual(Object.fromEntries(Object.keys(found).map((text) => [text, find(text)])), found);
  filter.save({ name: 'hot', text: 'tags = heat' });
  assert.deepEqual(filter.explain({ text: 'not name="cold room" (sev > 2 or @hot) tags is empty cold', row: ROWS[1] }), {
    match: false, terms: [['name = "cold room"', true], ['sev > 2', true], ['@hot', false], ['tags is empty', true], ['cold', true]].map(([term, match]) => ({ term, match })),
  });
  assert.deepEqual(filter.explain({ text: '', row: {} }), { match: true, terms: [] });
  const run = (...given) => () => filter.run({ text: '(', rows: given });
  refused('INVALID', run({ size: 1 }), run({}, { sev: NaN }), run({ sev: '3' }), run({ tags: [1] }), run({ open: 'yes' }), () => create({ fields: { in: 'text' } }),
    () => create({ fields: {} }), () => create({ fields: { a: 'date' } }));
  stories((r, note) => plainly(create, r.times(25, () => {
    const text = line(r);
    return r.chance(0.7) ? ['run', { text, rows: rows(r) }] : ['explain', { text, row: row(r) }];
  }), note, { wrecking: true }));
});

point('[1.6, 9.2, 9.4, 9.5, 9.8, 9.9] the first thing wrong from the left is named, with its place', ({ create, stories }) => {
  const filter = create({ fields: FIELDS });
  const wrong = {
    '(sev = 1': 'SYNTAX 8', 'sev = 1)': 'SYNTAX 7', '()': 'SYNTAX 1', 'sev ~': 'TYPE 4', 'sev = "1"': 'TYPE 6', 'sev = 1.': 'TYPE 6', 'open = maybe': 'TYPE 7',
      'open < yes': 'TYPE 5', 'sev in (1, x)': 'TYPE 11',
    'sev in ()': 'SYNTAX 8', 'sev in 1': 'SYNTAX 7', 'sev in (1,)': 'SYNTAX 10', 'size ! 3': 'SYNTAX 5', 'size = !': 'UNKNOWN 0', 'name = and': 'SYNTAX 7',
      'name = "a': 'SYNTAX 7', 'name = "a\\n"': 'SYNTAX 7',
    '"name" = a': 'SYNTAX 7', 'Name = a': 'UNKNOWN 0', 'name is full': 'SYNTAX 8', 'name is ': 'SYNTAX 8', 'a or': 'SYNTAX 4', 'a and or b': 'SYNTAX 6', 'or a': 'SYNTAX 0', NOT: 'SYNTAX 3',
    '@none': 'UNKNOWN 0', '@No': 'SYNTAX 0', 'a @': 'SYNTAX 2', '@none = 1': 'UNKNOWN 0', sort: 'SYNTAX 4', 'sort size': 'UNKNOWN 5', 'sort tags': 'TYPE 5', 'sort sev, name desc, sev': 'SYNTAX 21',
    'sort sev up': 'SYNTAX 9', 'limit 0': 'SYNTAX 6', 'limit 010': 'SYNTAX 6', 'limit 10001': 'SYNTAX 6', 'limit 5 sort sev': 'SYNTAX 8',
      'a sort sev limit 5.0': 'SYNTAX 17', 'sev = 1 size = 2 )': 'UNKNOWN 8',
    'sev = 1 sort by': 'UNKNOWN 13', '(a sort sev)': 'SYNTAX 3', 'name = a = b': 'SYNTAX 9', 'constructor = a': 'UNKNOWN 0', 'sev == 1': 'SYNTAX 5',
  };
  assert.deepEqual(Object.fromEntries(Object.keys(wrong).map((text) => [text, fault(() => filter.check({ text }))])), wrong);
  refused('INVALID', () => filter.check({ text: '('.repeat(2001) }), () => filter.check({ text: null }));
  stories((r, note) => plainly(create, r.times(60, () => ['check', { text: line(r, [], 0.8) }]), note));
});

point('[1.3, 9.4, 9.9, 9.10] saved lines are used by name, follow their changes, and never lead back to themselves', ({ create, stories }) => {
  const filter = create({ fields: FIELDS }), save = (name, text) => filter.save({ name, text }).text, find = (text) => filter.run({ text, rows: ROWS }).rows.join('');
  save('a', 'sev > 2');
  assert.equal(save('z', '@a OR(area=red)'), '@a or area = red');
  save('b', 'open = yes @z');
  assert.deepEqual([find('@z open is set'), find('not @z'), find('@b')], ['01', '3', '0']);
  save('a', 'sev > 2.9');
  assert.deepEqual([find('@z open is set'), filter.check({ text: '@z sev = 1 sort name' }).fields], ['0', ['name', 'sev']]);
  const bad = [['a', 'x @b'], ['c', 'sev = 1 and @c'], ['a', '@none @b'], ['c', 'sev = 1 sort sev'], ['c', '  '], ['c', 'sort zzz'], ['c', 'a limit 5'], ['a', '@b = 1'], ['c', '(@a']];
  assert.deepEqual(bad.map(([name, text]) => fault(() => save(name, text))), ['LOOP 2', 'LOOP 12', 'UNKNOWN 0', 'SYNTAX 8', 'SYNTAX 2', 'SYNTAX 0', 'SYNTAX 2', 'UNKNOWN 0', 'SYNTAX 3']);
  save('c', '@a');
  const busy = refusal(() => filter.forget({ name: 'a' }));
  assert.deepEqual([busy.code, busy.users], ['STATE', ['c', 'z']]);
  refused('NOT_FOUND', () => filter.forget({ name: 'none' }));
  filter.forget({ name: 'b' });
  assert.deepEqual(filter.saved(), [{ name: 'a', text: 'sev > 2.9' }, { name: 'c', text: '@a' }, { name: 'z', text: '@a or area = red' }]);
  assert.equal(save('a', 'not (area is set)'), 'not area is set');
  assert.equal(find('@c'), '013');
  const names = ['s1', 's2', 's3'];
  stories((r, note) => plainly(create, r.times(40, () => {
    const name = r.pick(names), body = set(r, tree(r, names, 2));
    return r.pick([['save', { name, text: body }], ['save', { name, text: body }], ['run', { text: line(r, names), rows: rows(r) }], ['forget', { name }], ['saved', {}],
      ['check', { text: line(r, names) }]]);
  }), note));
});

point('[9.1, 9.8, 9.11] one way to write a line, and the order of its rows', ({ create, stories }) => {
  const filter = create({ fields: FIELDS }), tidy = (text) => filter.check({ text }).text;
  const clean = {
    '((sev=007 OR sev=-0.0) (name~"x"))LIMIT 5': '(sev = 7 or sev = 0) and name ~ x limit 5', 'NOT (not (open=YES))': 'not not open = yes',
      '(a or (b or c)) or (d (e and f))': 'a or b or c or d and e and f',
    'not ("a b")': 'not "a b"', 'name in ("AND","Ann",é, "q\\"\\\\")': 'name in ("AND", Ann, "é", "q\\"\\\\")', 'a*b "x/y:z.1_-"': '"a*b" and x/y:z.1_-',
      'name = @ann': 'name = "@ann"', 'sev != -0.50': 'sev != -0.5',
    ' \n': '', 'not(a b)or c': 'not (a and b) or c', 'sort name DESC , sev asc LIMIT 10000': 'sort name desc, sev limit 10000',
      'sev = 999999999.999999 "yes"': 'sev = 999999999.999999 and yes', '(a) sort open': 'a sort open',
  };
  assert.deepEqual(Object.fromEntries(Object.keys(clean).map((text) => [text, tidy(text)])), clean);
  assert.deepEqual(filter.check({ text: 'tags = a sev = 1 b or sev = 2 sort open, name limit 3' }).fields, ['name', 'open', 'sev', 'tags']);
  assert.equal(filter.check({ text: 'LIMIT 3' }).limit, 3);
  const list = [['b', 1], ['B', true], ['', 1], ['a', false], [null, 2], ['B', false]].map(([name, more]) => ({ name, ...(typeof more === 'number' ? { sev: more } : { open: more }) }));
  const order = (text) => { const { total, rows: found } = filter.run({ text, rows: list }); return `${total}: ${found.join('')}`; };
  assert.deepEqual(['sort name', 'sort name desc', 'sort name desc, sev desc, open', 'sort open desc, name limit 3', 'name is set sort sev, name limit 2'].map(order),
    ['6: 301524', '6: 015324', '6: 051342', '6: 135', '4: 03']);
  stories((r, note) => plainly(create, r.times(40, () => (r.chance(0.6) ? ['check', { text: line(r) }] : ['run', { text: set(r, ending(r)), rows: rows(r) }])), note));
});
