import test from 'node:test';
import assert from 'node:assert/strict';
import { ExprError, compile, evaluate, extractVars, evaluateSheet } from '../src/expr.js';
import { CronError, parseCron, matchesCron, nextRuns, prevRuns, betweenRuns } from '../src/cron.js';
import { IniError, parseIni, parseDocument, stringifyIni } from '../src/ini.js';
import { PatchError, diffLines, createPatch, parsePatch, applyPatch, reversePatch } from '../src/diff.js';
import { RouterError, createRouter } from '../src/router.js';

const lines = (...rows) => rows.join('\n');
const iso = dates => dates.map(date => date.toISOString());
const at = text => new Date(text);
const throwsAll = (cases, run, type) => {
  for (const item of cases) assert.throws(() => run(item), type, JSON.stringify(item));
};

// Expressions
test('expr: syntax errors are ExprError, wrong argument types are TypeError', () => {
  throwsAll(['', '   ', '.5', '5.', '1e5', '0x10', '(1 + 2', '1 +', '1 2', 'a = 1', 'a & b', 'foo(1)', 'abs(1, 2)',
    'clamp(1, 2)', 'min()', 'max()', ')'], source => evaluate(source, { a: 1, b: 2 }), ExprError);
  throwsAll(['foo(1)', 'abs()', 'floor(1, 2)', '2 +* 3'], source => compile(source), ExprError);
  throwsAll([42, null, undefined, {}], source => evaluate(source), TypeError);
  assert.throws(() => compile(5), TypeError);
  assert.throws(() => extractVars(null), TypeError);
  assert.throws(() => evaluate('1', null), TypeError);
  assert.throws(() => evaluate('1', 5), TypeError);
  assert.equal(evaluate('1', undefined), 1);
  assert.equal(evaluate('True + 1', { True: 1 }), 2);
  assert.equal(evaluate('  0  '), 0);
  let error;
  try { evaluate('('); } catch (caught) { error = caught; }
  assert.ok(error instanceof Error && error instanceof ExprError);
  assert.equal(error.name, 'ExprError');
});

test('expr: precedence and associativity', () => {
  const cases = [['-2 ** 2', -4], ['(-2) ** 2', 4], ['2 ** -1', 0.5], ['2 ** 3 ** 2', 512], ['--3', 3], ['- -3', 3],
    ['!!false', false], ['!true == false', true], ['2 + 3 * 4', 14], ['10 - 4 - 3', 3], ['2 * 3 % 4', 2], ['-7 % 3', -1],
    ['20 / 2 / 5', 2], ['1 + 2 < 4 == true', true], ['true || false && false', true], ['(true || false) && false', false],
    ['true ? 1 : false ? 2 : 3', 1], ['false ? 1 : false ? 2 : 3', 3], ['false ? 1 : true ? 2 : 3', 2],
    ['1 == true', false], ['1 != true', true], ['true == true', true], ['3 >= 3 == 2 < 1', false], ['-2 ** 2 + 5', 1]];
  for (const [source, expected] of cases) assert.equal(evaluate(source), expected, source);
});

test('expr: strict types, short-circuiting and -0', () => {
  assert.equal(evaluate('false && (1 / 0 == 0)'), false);
  assert.equal(evaluate('true || missing'), true);
  assert.equal(evaluate('true ? 1 : missing'), 1);
  assert.equal(evaluate('false ? missing : 2'), 2);
  assert.equal(evaluate('false && 1'), false);
  throwsAll(['true + 1', '1 && true', 'true && 1', '1 ? 2 : 3', '1 < 2 < 3', '1 / 0', '1 % 0', '(-2) ** 0.5', '10 ** 400',
    '!1', '-true', '+false', 'true < 1', 'false || 0'], source => evaluate(source), ExprError);
  assert.ok(Object.is(evaluate('-0'), 0));
  assert.ok(Object.is(evaluate('0 * -1'), 0));
  assert.ok(Object.is(evaluate('x', { x: -0 }), 0));
});

test('expr: built-in functions', () => {
  const cases = [['abs(-3)', 3], ['floor(-2.5)', -3], ['ceil(2.1)', 3], ['min(4, 2, 8)', 2], ['max(1, max(2, 9), 3)', 9],
    ['min(7)', 7], ['clamp(15, 0, 10)', 10], ['clamp(-1, 0, 10)', 0], ['clamp(abs(-5), min(1, 2), 4)', 4], ['abs (-1)', 1],
    ['max(1, 2) ** 2', 4], ['-abs(2)', -2]];
  for (const [source, expected] of cases) assert.equal(evaluate(source), expected, source);
  assert.ok(Object.is(evaluate('ceil(-0.5)'), 0));
  assert.equal(evaluate('abs + 1', { abs: 2 }), 3);
  throwsAll(['clamp(5, 10, 2)', 'abs(true)', 'max(1, false)', 'floor(1 < 2)'], source => evaluate(source), ExprError);
});

test('expr: variables come only from own properties; extractVars is static, unique and sorted', () => {
  throwsAll([{}, { x: NaN }, { x: Infinity }, { x: '1' }, { x: null }, { x: undefined }, Object.create({ x: 1 })],
    vars => evaluate('x', vars), ExprError);
  throwsAll(['toString', 'constructor', '__proto__', 'hasOwnProperty'], source => evaluate(source, {}), ExprError);
  assert.equal(evaluate('flag ? n : 0', { flag: true, n: 4 }), 4);
  assert.deepEqual(extractVars('b + a * (flag ? c : a) + max(d, 1)'), ['a', 'b', 'c', 'd', 'flag']);
  assert.deepEqual(extractVars('false && hidden || abs(y) > 0'), ['hidden', 'y']);
  assert.deepEqual(extractVars('a + B + _x'), ['B', '_x', 'a']);
  assert.deepEqual(extractVars('1 + 2'), []);
  const first = extractVars('q + p');
  first.push('z');
  assert.deepEqual(extractVars('q + p'), ['p', 'q']);
});

test('expr: compile checks syntax at once and can be reused', () => {
  throwsAll(['1 +', 'a b', 'foo(1)', 'min()'], source => compile(source), ExprError);
  const compiled = compile('x * y + 1');
  assert.equal(compiled.evaluate({ x: 2, y: 3 }), 7);
  assert.equal(compiled.evaluate({ x: -1, y: 4 }), -3);
  assert.throws(() => compiled.evaluate(), ExprError);
  assert.throws(() => compiled.evaluate(null), TypeError);
  const names = compiled.vars();
  assert.deepEqual(names, ['x', 'y']);
  names.push('z');
  assert.deepEqual(compiled.vars(), ['x', 'y']);
  assert.notEqual(compiled.vars(), compiled.vars());
  assert.equal(compile('true').evaluate(), true);
});

test('expr: evaluateSheet orders by dependencies and rejects cycles', () => {
  assert.deepEqual(evaluateSheet({ d: 'c + 1', c: 'b * 2', b: 'a + 1', a: '1' }), { a: 1, b: 2, c: 4, d: 5 });
  const cells = { top: 'left + right', left: 'base * 2', right: 'base + 3', base: 'seed', ok: 'top > 10' };
  const base = { seed: 5, extra: 1 };
  const cellsCopy = structuredClone(cells), baseCopy = structuredClone(base);
  assert.deepEqual(evaluateSheet(cells, base), { top: 18, left: 10, right: 8, base: 5, ok: true });
  assert.deepEqual(cells, cellsCopy);
  assert.deepEqual(base, baseCopy);
  assert.deepEqual(evaluateSheet({ x: '10', y: 'x + 1' }, { x: 1 }), { x: 10, y: 11 });
  throwsAll([[{ a: 'a + 1' }, { a: 1 }], [{ a: 'b', b: 'c', c: 'a' }, {}], [{ a: 'false && b', b: 'a ? 1 : 0' }, {}],
    [{ a: 'missing' }, {}], [{ true: '1' }, {}], [{ '1a': '1' }, {}], [{ a: 5 }, {}], [{ a: '1 +' }, {}]],
  ([sheet, vars]) => evaluateSheet(sheet, vars), ExprError);
  throwsAll([null, [], 'a', 3], sheet => evaluateSheet(sheet), TypeError);
});

// Cron
test('cron: aliases, names, leading zeros and day-of-week normalisation', () => {
  const aliases = [[' @YEARLY ', '0 0 1 1 *'], ['@Annually', '0 0 1 1 *'], ['@monthly', '0 0 1 * *'], ['@Weekly', '0 0 * * 0'],
    ['@DAILY', '0 0 * * *'], ['@midnight', '0 0 * * *'], ['@hourly', '0 * * * *']];
  for (const [alias, fields] of aliases) assert.deepEqual(parseCron(alias), parseCron(fields), alias);
  const named = parseCron('0 0 * jan,Mar-may sun,FRI');
  assert.deepEqual(named.month, [1, 3, 4, 5]);
  assert.deepEqual(named.dayOfWeek, [0, 5]);
  const zeros = parseCron(' 05  007 01 1 * ');
  assert.deepEqual([zeros.minute, zeros.hour, zeros.dayOfMonth], [[5], [7], [1]]);
  const dow = text => parseCron(`0 0 * * ${text}`).dayOfWeek;
  assert.deepEqual(dow('7'), [0]);
  assert.deepEqual(dow('5-7'), [0, 5, 6]);
  assert.deepEqual(dow('*/2'), [0, 2, 4, 6]);
  assert.deepEqual(dow('*/3'), [0, 3, 6]);
  assert.deepEqual(dow('0,7'), [0]);
  assert.deepEqual(dow('MON-FRI/2'), [1, 3, 5]);
  assert.deepEqual(parseCron('*/15 0-4/2 15,1 */6 *'), { minute: [0, 15, 30, 45], hour: [0, 2, 4], dayOfMonth: [1, 15],
    month: [1, 7], dayOfWeek: [0, 1, 2, 3, 4, 5, 6], domRestricted: true, dowRestricted: false });
});

test('cron: invalid input', () => {
  throwsAll(['* * * *', '* * * * * *', '', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * 32 * *', '* * * 13 *', '* * * * 8',
    '*/0 * * * *', '5/2 * * * *', '5-1 * * * *', '* * * * FRI-MON', '* * * * FRI-SUN', '* * * DEC-FEB *', '1,,2 * * * *',
    '1, * * * *', '+5 * * * *', '-5 * * * *', '* * * * JAN', 'JAN * * * *', '@reboot', '@', '1-2-3 * * * *', '*/x * * * *'],
  text => parseCron(text), CronError);
  const every = '* * * * *', date = at('2024-01-01T00:00:00Z');
  assert.throws(() => parseCron(5), TypeError);
  assert.throws(() => matchesCron(5, date), TypeError);
  assert.throws(() => matchesCron({}, date), TypeError);
  assert.throws(() => nextRuns(null, date), TypeError);
  assert.throws(() => matchesCron(every, at('nope')), TypeError);
  assert.throws(() => matchesCron(every, '2024-01-01T00:00:00Z'), TypeError);
  assert.throws(() => nextRuns(every, 123), TypeError);
  assert.throws(() => betweenRuns(every, date, null), TypeError);
  throwsAll([-1, 1.5, '2', NaN], count => nextRuns(every, date, count), RangeError);
  assert.throws(() => prevRuns(every, date, -1), RangeError);
  throwsAll([-1, 2.5, '3'], limit => betweenRuns(every, date, date, { limit }), RangeError);
});

test('cron: Vixie day rules and restricted flags', () => {
  assert.equal(parseCron('* * */1 * *').domRestricted, true);
  assert.equal(parseCron('* * 1-31 * *').domRestricted, true);
  assert.equal(parseCron('* * * * 0-7').dowRestricted, true);
  assert.deepEqual([parseCron('* * * * *').domRestricted, parseCron('* * * * *').dowRestricted], [false, false]);
  const either = '0 0 15 * 1';
  assert.equal(matchesCron(either, at('2024-05-15T00:00:00Z')), true);
  assert.equal(matchesCron(either, at('2024-05-13T00:00:00Z')), true);
  assert.equal(matchesCron(either, at('2024-05-14T00:00:00Z')), false);
  assert.equal(matchesCron('0 0 15 * *', at('2024-05-13T00:00:00Z')), false);
  assert.equal(matchesCron('0 0 * * 1', at('2024-05-15T00:00:00Z')), false);
  assert.equal(matchesCron('0 0 * * 1', at('2024-05-13T00:00:00Z')), true);
  assert.equal(matchesCron('0 0 1-31 * 1', at('2024-05-14T00:00:00Z')), true);
  assert.equal(matchesCron('0 0 1-31 1 1', at('2024-05-14T00:00:00Z')), false);
  assert.equal(matchesCron('30 9 * * *', at('2024-05-06T09:30:59.999Z')), true);
  assert.equal(matchesCron(parseCron('30 9 * * MON'), at('2024-05-06T09:30:00Z')), true);
});

test('cron: nextRuns starts after fromDate and crosses months and years', () => {
  const every = '* * * * *';
  assert.deepEqual(iso(nextRuns(every, at('2024-01-01T12:00:00.000Z'))), ['2024-01-01T12:01:00.000Z']);
  assert.deepEqual(iso(nextRuns(every, at('2024-01-01T12:00:30.500Z'))), ['2024-01-01T12:01:00.000Z']);
  assert.deepEqual(iso(nextRuns('0 0 1 * *', at('2024-01-31T10:00:00Z'), 3)),
    ['2024-02-01T00:00:00.000Z', '2024-03-01T00:00:00.000Z', '2024-04-01T00:00:00.000Z']);
  assert.deepEqual(iso(nextRuns('0 12 31 * *', at('2024-04-01T00:00:00Z'), 2)), ['2024-05-31T12:00:00.000Z', '2024-07-31T12:00:00.000Z']);
  assert.deepEqual(iso(nextRuns('59 23 31 12 *', at('2024-12-31T23:59:00Z'))), ['2025-12-31T23:59:00.000Z']);
  assert.deepEqual(iso(nextRuns('0 0 * * *', at('2024-12-31T23:59:59.999Z'))), ['2025-01-01T00:00:00.000Z']);
  assert.deepEqual(nextRuns(every, at('2024-01-01T00:00:00Z'), 0), []);
  assert.throws(() => nextRuns('bad', at('2024-01-01T00:00:00Z'), 0), CronError);
  assert.throws(() => nextRuns(every, new Date(NaN), 0), TypeError);
});

test('cron: prevRuns goes strictly back, newest first', () => {
  const every = '* * * * *';
  assert.deepEqual(iso(prevRuns(every, at('2024-01-01T12:00:30Z'))), ['2024-01-01T12:00:00.000Z']);
  assert.deepEqual(iso(prevRuns(every, at('2024-01-01T12:00:00Z'))), ['2024-01-01T11:59:00.000Z']);
  assert.deepEqual(iso(prevRuns(every, at('2024-01-01T12:00:00.001Z'), 3)),
    ['2024-01-01T12:00:00.000Z', '2024-01-01T11:59:00.000Z', '2024-01-01T11:58:00.000Z']);
  assert.deepEqual(iso(prevRuns('0 0 1 * *', at('2024-03-01T00:00:00Z'), 2)), ['2024-02-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z']);
  assert.deepEqual(iso(prevRuns('30 6 * * *', at('2024-01-01T06:00:00Z'), 2)), ['2023-12-31T06:30:00.000Z', '2023-12-30T06:30:00.000Z']);
  assert.deepEqual(iso(prevRuns('0 0 29 2 *', at('2024-03-01T00:00:00Z'))), ['2024-02-29T00:00:00.000Z']);
  assert.deepEqual(prevRuns(every, at('2024-01-01T00:00:00Z'), 0), []);
});

test('cron: leap days and expressions that never run', () => {
  const leap = '0 0 29 2 *';
  assert.deepEqual(iso(nextRuns(leap, at('2024-02-29T00:00:00Z'), 2)), ['2028-02-29T00:00:00.000Z', '2032-02-29T00:00:00.000Z']);
  assert.deepEqual(iso(nextRuns(leap, at('2096-03-01T00:00:00Z'))), ['2104-02-29T00:00:00.000Z']);
  assert.deepEqual(iso(prevRuns(leap, at('2104-02-28T00:00:00Z'))), ['2096-02-29T00:00:00.000Z']);
  for (const never of ['0 0 31 2 *', '0 0 30 2 *', '0 0 31 4 *']) {
    assert.throws(() => nextRuns(never, at('2024-01-01T00:00:00Z')), CronError, never);
    assert.throws(() => prevRuns(never, at('2024-01-01T00:00:00Z')), CronError, never);
  }
});

test('cron: betweenRuns is inclusive and stops at the limit', () => {
  const quarter = '*/15 * * * *';
  assert.deepEqual(iso(betweenRuns(quarter, at('2024-01-01T10:00:00Z'), at('2024-01-01T11:00:00Z'))),
    ['2024-01-01T10:00:00.000Z', '2024-01-01T10:15:00.000Z', '2024-01-01T10:30:00.000Z', '2024-01-01T10:45:00.000Z', '2024-01-01T11:00:00.000Z']);
  assert.deepEqual(iso(betweenRuns(quarter, at('2024-01-01T10:00:00.001Z'), at('2024-01-01T10:59:59.999Z'))),
    ['2024-01-01T10:15:00.000Z', '2024-01-01T10:30:00.000Z', '2024-01-01T10:45:00.000Z']);
  assert.deepEqual(iso(betweenRuns(quarter, at('2024-01-01T10:30:00Z'), at('2024-01-01T10:30:00Z'))), ['2024-01-01T10:30:00.000Z']);
  assert.deepEqual(iso(betweenRuns('* * * * *', at('2024-01-01T00:00:00Z'), at('2024-12-31T00:00:00Z'), { limit: 3 })),
    ['2024-01-01T00:00:00.000Z', '2024-01-01T00:01:00.000Z', '2024-01-01T00:02:00.000Z']);
  assert.equal(betweenRuns('* * * * *', at('2024-01-01T00:00:00Z'), at('2024-01-03T00:00:00Z')).length, 1000);
  assert.deepEqual(betweenRuns('* * * * *', at('2024-01-01T00:00:00Z'), at('2024-01-02T00:00:00Z'), { limit: 0 }), []);
  assert.throws(() => betweenRuns(quarter, at('2024-01-02T00:00:00Z'), at('2024-01-01T00:00:00Z')), RangeError);
  assert.deepEqual(betweenRuns('0 0 31 2 *', at('2024-01-01T00:00:00Z'), at('2030-01-01T00:00:00Z')), []);
  assert.deepEqual(iso(betweenRuns(parseCron('0 12 * * MON'), at('2024-05-01T00:00:00Z'), at('2024-05-20T00:00:00Z'))),
    ['2024-05-06T12:00:00.000Z', '2024-05-13T12:00:00.000Z']);
});

// INI
test('ini: quoted values, escapes and inline comments, with \\n or \\r\\n', () => {
  const rows = ['dq = "a\\\\b \\"q\\" \\n\\r\\t end"', 'sp = "  padded  "', "sq = 'raw \\n # not a comment'", "sq2 = 'x' ; note",
    'dq2 = "y" # note', 'dq3 = "z"#tight', 'url = http://a#frag', 'semi = a;b', 'empty = # note', 'empty2 =   ; note',
    'bare = v # note', 'tabbed = v\t# note', 'inner =   a b  c   ', 'tight=v', 'eq = a=b', '  indented = yes', 'quoted = "a # b"'];
  const expected = { dq: 'a\\b "q" \n\r\t end', sp: '  padded  ', sq: 'raw \\n # not a comment', sq2: 'x', dq2: 'y', dq3: 'z',
    url: 'http://a#frag', semi: 'a;b', empty: '', empty2: '', bare: 'v', tabbed: 'v', inner: 'a b  c', tight: 'v', eq: 'a=b',
    indented: 'yes', quoted: 'a # b' };
  assert.deepEqual(parseIni(rows.join('\n')), { globals: expected, sections: {} });
  assert.deepEqual(parseIni(rows.join('\r\n') + '\r\n'), { globals: expected, sections: {} });
});

test('ini: syntax errors, duplicates and wrong argument types', () => {
  throwsAll(['[s', '[]', '[a b]', '[s] x', 'bad key = 1', 'k/1 = 1', 'novalue', '= v', 'k = "abc', "k = 'abc", 'k = "a\\qb"',
    'k = "a" b', "k = 'a' b", lines('[s]', '[s]'), lines('k = 1', 'k = 2'), lines('[s]', 'a = 1', 'a = 2')],
  text => parseIni(text), IniError);
  assert.throws(() => parseDocument('[s'), IniError);
  assert.throws(() => parseIni(5), TypeError);
  assert.throws(() => parseDocument(null), TypeError);
  throwsAll([null, 'x', { globals: {} }, { globals: [], sections: {} }, { globals: {}, sections: { s: 1 } }, { globals: {}, sections: null }],
    obj => stringifyIni(obj), TypeError);
  assert.throws(() => stringifyIni({ globals: { a: 1 }, sections: {} }), IniError);
  assert.throws(() => stringifyIni({ globals: { 'bad key': 'v' }, sections: {} }), IniError);
  assert.throws(() => stringifyIni({ globals: {}, sections: { 'bad name': {} } }), IniError);
  let error;
  try { parseIni('[s'); } catch (caught) { error = caught; }
  assert.equal(error.name, 'IniError');
});

test('ini: getTyped', () => {
  const doc = parseDocument(lines('b1 = TRUE', 'b2 = yes', 'b3 = On', 'b4 = 1', 'b5 = false', 'b6 = NO', 'b7 = off', 'b8 = 0',
    'b9 = "  Yes  "', 'bad = maybe', 'n1 = 42', 'n2 = -3.5', 'n3 = +7', 'n4 = .5', 'n5 = -0', 'n6 = "  12 "', 'x1 = NaN',
    'x2 = Infinity', 'x3 = 0x10', 'x4 = 1e5', 'x5 =', 'x6 = 5.', 'l1 =', 'l2 = a, b ,c', 'l3 = "   "', 'l4 = a,,b', 'l5 = a,b,'));
  const booleans = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8', 'b9'].map(key => doc.getTyped(null, key, 'boolean'));
  assert.deepEqual(booleans, [true, true, true, true, false, false, false, false, true]);
  assert.deepEqual(['n1', 'n2', 'n3', 'n4', 'n6'].map(key => doc.getTyped(null, key, 'number')), [42, -3.5, 7, 0.5, 12]);
  assert.ok(Object.is(doc.getTyped(null, 'n5', 'number'), 0));
  throwsAll(['x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'bad'], key => doc.getTyped(null, key, 'number'), IniError);
  throwsAll(['bad', 'n1', 'x5'], key => doc.getTyped(null, key, 'boolean'), IniError);
  assert.deepEqual(doc.getTyped(null, 'l1', 'list'), []);
  assert.deepEqual(doc.getTyped(null, 'l2', 'list'), ['a', 'b', 'c']);
  assert.deepEqual(doc.getTyped(null, 'l3', 'list'), []);
  throwsAll(['l4', 'l5'], key => doc.getTyped(null, key, 'list'), IniError);
  assert.equal(doc.getTyped(null, 'b9', 'string'), '  Yes  ');
  assert.equal(doc.getTyped(null, 'missing', 'number'), undefined);
  assert.equal(doc.getTyped('nosection', 'b1', 'boolean'), undefined);
  assert.throws(() => doc.getTyped(null, 'missing', 'int'), IniError);
  assert.throws(() => doc.getTyped(null, 'n1', 'Number'), IniError);
});

test('ini: set edits in place, inserts new keys and sections, and quotes when needed', () => {
  const doc = parseDocument(lines('# app config', 'name = demo ; the name', '', '[server]', 'host = localhost   # where',
    '  port = 80', '', '[empty]', ''));
  doc.set('server', 'port', 8080);
  doc.set('server', 'host', 'example.com');
  doc.set('server', 'debug', true);
  doc.set('empty', 'k', 'v');
  doc.set(null, 'name', 'x');
  doc.set(null, 'version', '1.0');
  const values = { color: '#fff', pad: ' x ', multi: 'a\nb', hash: 'a # b', blank: '', plain: 'a#b', q: '"hi"', tab: 'a\tb' };
  for (const [key, value] of Object.entries(values)) doc.set('new', key, value);
  assert.equal(doc.stringify(), lines('# app config', 'name = x ; the name', 'version = 1.0', '', '[server]',
    'host = example.com # where', '  port = 8080', 'debug = true', '', '[empty]', 'k = v', '', '[new]', 'color = "#fff"',
    'pad = " x "', 'multi = "a\\nb"', 'hash = "a # b"', 'blank = ""', 'plain = a#b', 'q = "\\"hi\\""', 'tab = "a\\tb"', ''));
  for (const [key, value] of Object.entries(values)) assert.equal(doc.get('new', key), value, key);
  assert.deepEqual(parseIni(doc.stringify()).sections.new, values);
  throwsAll([null, NaN, Infinity, {}, undefined], value => doc.set('server', 'x', value), TypeError);
  throwsAll([['bad name', 'k'], ['server', 'bad key'], ['server', '']], ([section, key]) => doc.set(section, key, 'v'), IniError);
  const trailing = parseDocument('[a]\nx = 1\n\n\n');
  trailing.set('b', 'y', '2');
  assert.equal(trailing.stringify(), '[a]\nx = 1\n\n[b]\ny = 2\n');
  const empty = parseDocument('');
  empty.set('s', 'k', 'v');
  assert.equal(empty.stringify(), '[s]\nk = v\n');
  const globalOnly = parseDocument('');
  globalOnly.set(null, 'k', 'v');
  assert.equal(globalOnly.stringify(), 'k = v\n');
  const commented = parseDocument('# top\n[s]\n');
  commented.set(null, 'k', 'v');
  assert.equal(commented.stringify(), 'k = v\n# top\n[s]\n');
});

test('ini: delete and deleteSection', () => {
  const doc = parseDocument(lines('top = 1', '[a]', '# about x', 'x = 1 # inline', 'y = 2', '', '# about b', '[b]', 'z = 3', '[c]', 'w = 4'));
  assert.equal(doc.delete('a', 'x'), true);
  assert.equal(doc.delete('a', 'x'), false);
  assert.equal(doc.delete('a', 'nope'), false);
  assert.equal(doc.delete('zzz', 'x'), false);
  assert.equal(doc.stringify(), lines('top = 1', '[a]', '# about x', 'y = 2', '', '# about b', '[b]', 'z = 3', '[c]', 'w = 4', ''));
  assert.equal(doc.delete(null, 'top'), true);
  assert.equal(doc.delete('b', 'z'), true);
  assert.deepEqual(doc.keys('b'), []);
  assert.deepEqual(doc.toObject().sections.b, {});
  assert.equal(doc.deleteSection('a'), true);
  assert.equal(doc.deleteSection('a'), false);
  assert.equal(doc.stringify(), lines('[b]', '[c]', 'w = 4', ''));
  assert.deepEqual(doc.sections(), ['b', 'c']);
  assert.equal(doc.deleteSection('c'), true);
  assert.equal(doc.stringify(), '[b]\n');
  assert.throws(() => doc.deleteSection(null), IniError);
  assert.throws(() => doc.deleteSection('bad name'), IniError);
  assert.throws(() => doc.delete('bad name', 'x'), IniError);
  assert.throws(() => doc.delete(null, 'a b'), IniError);
});

test('ini: globals and sections stay apart, order is kept and toObject returns a copy', () => {
  const text = lines('name = g', 'constructor = c', '[name]', 'name = s', 'toString = t', '[S]', '[s]', 'k = 1', '[empty]', '');
  const expected = { globals: { name: 'g', constructor: 'c' },
    sections: { name: { name: 's', toString: 't' }, S: {}, s: { k: '1' }, empty: {} } };
  const parsed = parseIni(text);
  assert.deepEqual(parsed, expected);
  assert.equal(Object.getPrototypeOf(parsed.globals), Object.prototype);
  const doc = parseDocument(text);
  assert.equal(doc.get(null, 'name'), 'g');
  assert.equal(doc.get('name', 'name'), 's');
  assert.equal(doc.get('name', 'missing'), undefined);
  assert.deepEqual([doc.has(null, 'k'), doc.has('s', 'k'), doc.has('S', 'k'), doc.has('nope', 'k')], [false, true, false, false]);
  assert.deepEqual(doc.sections(), ['name', 'S', 's', 'empty']);
  assert.deepEqual(doc.keys(null), ['name', 'constructor']);
  assert.deepEqual(doc.keys('name'), ['name', 'toString']);
  assert.deepEqual(doc.keys('missing'), []);
  const copy = doc.toObject();
  copy.globals.name = 'changed';
  copy.sections.s.k = 'changed';
  copy.sections.added = {};
  assert.equal(doc.get(null, 'name'), 'g');
  assert.deepEqual(doc.toObject(), expected);
});

test('ini: stringifyIni round-trips awkward values and ends with one newline', () => {
  const obj = {
    globals: { color: '#fff', spaced: '  both  ', quote: 'say "hi"', lead: '"q', single: "'s", back: 'C:\\dir\\file',
      nl: 'line1\nline2', tab: 'a\tb', cr: 'a\rb', empty: '', semi: ';x', hashmid: 'a #b', plain: 'a#b', semimid: 'x ; y' },
    sections: { 'srv.main': { port: '80' }, empty_one: {}, 'with-dash': { k: 'v' } },
  };
  const text = stringifyIni(obj);
  assert.deepEqual(parseIni(text), obj);
  assert.ok(text.endsWith('\n') && !text.endsWith('\n\n') && !text.includes('\r'));
  assert.equal(stringifyIni({ globals: {}, sections: {} }), '');
  assert.equal(stringifyIni({ globals: {}, sections: { a: { x: '1' }, b: {} } }), '[a]\nx = 1\n\n[b]\n');
  assert.equal(stringifyIni({ globals: { g: 'v w', e: '' }, sections: { a: {} } }), 'g = v w\ne = ""\n\n[a]\n');
});

// Diff and patches
function lcsLength(a, b) {
  const table = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) table[i][j] = a[i - 1] === b[j - 1] ? table[i - 1][j - 1] + 1 : Math.max(table[i - 1][j], table[i][j - 1]);
  }
  return table[a.length][b.length];
}

const textLines = text => (text === '' ? [] : (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n'));

function assertDeletesFirst(types, label) {
  for (let index = 1; index < types.length; index += 1) {
    assert.ok(!(types[index - 1] === 'insert' && types[index] === 'delete'), `${label}: an insert comes before a delete`);
  }
}

function assertMinimalScript(oldText, newText) {
  const script = diffLines(oldText, newText), a = textLines(oldText), b = textLines(newText);
  const label = JSON.stringify([oldText, newText]);
  assert.deepEqual(script.filter(op => op.type !== 'insert').map(op => op.line), a, label);
  assert.deepEqual(script.filter(op => op.type !== 'delete').map(op => op.line), b, label);
  assert.equal(script.filter(op => op.type !== 'equal').length, a.length + b.length - 2 * lcsLength(a, b), label);
  assertDeletesFirst(script.map(op => op.type), label);
}

function assertRoundTrip(oldText, newText, context) {
  const label = JSON.stringify([oldText, newText, context]);
  const patch = createPatch(oldText, newText, { context });
  assert.equal(applyPatch(oldText, patch), newText, label);
  const reversed = reversePatch(patch);
  assert.equal(applyPatch(newText, reversed), oldText, label);
  for (const hunk of parsePatch(reversed).hunks) assertDeletesFirst(hunk.lines.map(line => line.type), label);
}

// Lines `line 1`..`line N` ending in a newline; `change` replaces a numbered line with other text, or drops it when null.
const numbered = (count, change = {}) => Array.from({ length: count }, (_, index) => index + 1)
  .map(number => (Object.hasOwn(change, number) ? change[number] : `line ${number}`))
  .filter(line => line !== null).join('\n') + '\n';

test('diff: diffLines is minimal and puts deletions first', () => {
  assert.deepEqual(diffLines('', ''), []);
  assert.deepEqual(diffLines('a\nb\n', 'a\nb'), [{ type: 'equal', line: 'a' }, { type: 'equal', line: 'b' }]);
  assert.deepEqual(diffLines('a\nb\n', ''), [{ type: 'delete', line: 'a' }, { type: 'delete', line: 'b' }]);
  assert.deepEqual(diffLines('', 'x\ny'), [{ type: 'insert', line: 'x' }, { type: 'insert', line: 'y' }]);
  assert.deepEqual(diffLines('a\nb\nc\nd\ne\n', 'a\nc\nd\nX\ne\nf\n'), [{ type: 'equal', line: 'a' }, { type: 'delete', line: 'b' },
    { type: 'equal', line: 'c' }, { type: 'equal', line: 'd' }, { type: 'insert', line: 'X' }, { type: 'equal', line: 'e' },
    { type: 'insert', line: 'f' }]);
  assert.deepEqual(diffLines('a\nb\nc', 'x\ny\nc'), [{ type: 'delete', line: 'a' }, { type: 'delete', line: 'b' },
    { type: 'insert', line: 'x' }, { type: 'insert', line: 'y' }, { type: 'equal', line: 'c' }]);
  for (const [oldText, newText] of [['a\nb\nc\na\nb\nb\na', 'c\nb\na\nb\na\nc'], ['x\ny\nx\ny', 'y\nx\ny\nx'], ['a\nb', 'b\na'],
    ['p\nq\nr\ns\nt\n', 'q\nP\ns\nr\nt\nu\n'], ['1\n2\n3\n4\n5\n6', '6\n5\n4\n3\n2\n1']]) assertMinimalScript(oldText, newText);
});

test('diff: createPatch context, merging and empty files', () => {
  const oldText = numbered(20), newText = numbered(20, { 5: 'L5', 12: 'L12' });
  assert.equal(createPatch(oldText, newText, { context: 0 }),
    '--- a\n+++ b\n@@ -5,1 +5,1 @@\n-line 5\n+L5\n@@ -12,1 +12,1 @@\n-line 12\n+L12\n');
  assert.equal(createPatch(oldText, newText, { context: 1 }),
    '--- a\n+++ b\n@@ -4,3 +4,3 @@\n line 4\n-line 5\n+L5\n line 6\n@@ -11,3 +11,3 @@\n line 11\n-line 12\n+L12\n line 13\n');
  const headers = context => createPatch(oldText, newText, { context }).split('\n').filter(row => row.startsWith('@@'));
  assert.deepEqual(headers(2), ['@@ -3,5 +3,5 @@', '@@ -10,5 +10,5 @@']);
  assert.deepEqual(headers(3), ['@@ -2,14 +2,14 @@']);
  assert.equal(createPatch(oldText, oldText), '');
  assert.equal(createPatch('', 'x\n'), '--- a\n+++ b\n@@ -0,0 +1,1 @@\n+x\n');
  assert.equal(createPatch('x\n', ''), '--- a\n+++ b\n@@ -1,1 +0,0 @@\n-x\n');
  assert.equal(createPatch('a\nb\n', 'a\nX\nb\n', { context: 0 }), '--- a\n+++ b\n@@ -1,0 +2,1 @@\n+X\n');
  assert.equal(createPatch('a\nX\nb\n', 'a\nb\n', { context: 0 }), '--- a\n+++ b\n@@ -2,1 +1,0 @@\n-X\n');
  assert.ok(createPatch('a\n', 'b\n', { oldName: 'old.txt', newName: 'new.txt' }).startsWith('--- old.txt\n+++ new.txt\n@@ '));
  throwsAll([-1, 1.5, '3', NaN, null], context => createPatch('a\n', 'b\n', { context }), RangeError);
});

test('diff: missing final newlines are marked, parsed and applied exactly', () => {
  const marker = '\\ No newline at end of file';
  const cases = [
    ['a\nb', 'a\nb\n', lines('@@ -1,2 +1,2 @@', ' a', '-b', marker, '+b')],
    ['a\nb\n', 'a\nb', lines('@@ -1,2 +1,2 @@', ' a', '-b', '+b', marker)],
    ['a\nb', 'a\nc', lines('@@ -1,2 +1,2 @@', ' a', '-b', marker, '+c', marker)],
    ['a\nb\nc', 'x\nb\nc', lines('@@ -1,3 +1,3 @@', '-a', '+x', ' b', ' c', marker)],
    ['a', 'a\nb', lines('@@ -1,1 +1,2 @@', '-a', marker, '+a', '+b', marker)],
  ];
  for (const [oldText, newText, body] of cases) {
    const patch = createPatch(oldText, newText);
    assert.equal(patch, `--- a\n+++ b\n${body}\n`, JSON.stringify([oldText, newText]));
    assert.equal(applyPatch(oldText, patch), newText);
  }
  const parsed = parsePatch(createPatch('a\nb', 'a\nc'));
  assert.deepEqual(parsed.hunks[0].lines, [{ type: 'equal', line: 'a', noNewline: false },
    { type: 'delete', line: 'b', noNewline: true }, { type: 'insert', line: 'c', noNewline: true }]);
});

test('diff: parsePatch accepts short headers and rejects malformed patches', () => {
  assert.deepEqual(parsePatch('--- x\n+++ y\n@@ -3 +3,2 @@\n c\n+d\n'), { oldName: 'x', newName: 'y', hunks: [{ oldStart: 3, oldCount: 1,
    newStart: 3, newCount: 2, lines: [{ type: 'equal', line: 'c', noNewline: false }, { type: 'insert', line: 'd', noNewline: false }] }] });
  assert.equal(parsePatch('--- a\n+++ b\n@@ -1,2 +1 @@\n a\n-b').hunks[0].newCount, 1);
  assert.deepEqual(parsePatch(''), { oldName: '', newName: '', hunks: [] });
  const marker = '\\ No newline at end of file';
  throwsAll(['garbage', '--- a\n', '--- a\n+++ b\n', '+++ b\n--- a\n@@ -1 +1 @@\n a\n', '--- a\n+++ b\n@@ -1,1 +1,1\n a\n',
    '--- a\n+++ b\n@@ -1,1 +1,1 @@ func\n a\n', '--- a\n+++ b\n@@ -x +1 @@\n a\n', '--- a\n+++ b\n@@ -1,1 +1,1 @@\n*a\n',
    '--- a\n+++ b\n@@ -1,2 +1,2 @@\n a\n\n b\n', '--- a\n+++ b\n@@ -1,2 +1,2 @@\n a\n', '--- a\n+++ b\n@@ -1,1 +1,2 @@\n a\n',
    `--- a\n+++ b\n@@ -1,1 +1,1 @@\n${marker}\n a\n`, `--- a\n+++ b\n@@ -1,1 +1,1 @@\n a\n${marker}\n${marker}\n`,
    '--- a\n+++ b\n@@ -1,1 +1,1 @@\n a\ntrailing\n'], text => parsePatch(text), PatchError);
  assert.throws(() => parsePatch(5), TypeError);
  let error;
  try { parsePatch('garbage'); } catch (caught) { error = caught; }
  assert.equal(error.name, 'PatchError');
});

test('diff: applyPatch with several hunks checks every line strictly', () => {
  const oldText = numbered(30);
  const newText = numbered(30, { 3: null, 10: 'line 10\nnew A\nnew B', 20: 'changed 20', 28: null, 30: 'line 30\nline 31' });
  const patch = createPatch(oldText, newText, { context: 2 });
  assert.ok(parsePatch(patch).hunks.length >= 3);
  assert.equal(applyPatch(oldText, patch), newText);
  assert.equal(applyPatch('anything\nat all', ''), 'anything\nat all');
  assert.throws(() => applyPatch(oldText.replace('line 2\n', 'line two\n'), patch), PatchError);
  assert.throws(() => applyPatch('a\n', '--- a\n+++ b\n@@ -5,1 +5,1 @@\n-x\n+y\n'), PatchError);
  assert.throws(() => applyPatch('a\nb\nc\n', '--- a\n+++ b\n@@ -1,2 +1,2 @@\n a\n-b\n+B\n@@ -2,1 +2,1 @@\n-b\n+C\n'), PatchError);
  assert.throws(() => applyPatch('a\nb\nc\n', '--- a\n+++ b\n@@ -3,1 +3,1 @@\n-c\n+C\n@@ -1,1 +1,1 @@\n-a\n+A\n'), PatchError);
  assert.throws(() => applyPatch('a\nb\n', createPatch('a\nb', 'a\nc')), PatchError);
  assert.throws(() => applyPatch('a\nb', createPatch('a\nb\n', 'a\nc\n')), PatchError);
  const bare = 'a\nb\nc\nd\ne\nf\ng\nh';
  assert.equal(applyPatch(bare, createPatch(bare, bare.replace('a', 'A'), { context: 1 })), 'A\nb\nc\nd\ne\nf\ng\nh');
  assert.equal(applyPatch('a\nb', createPatch('a\nb', 'a\n', { context: 0 })), 'a\n');
  assert.throws(() => applyPatch(5, ''), TypeError);
});

test('diff: reversePatch undoes a patch in both directions', () => {
  const pairs = [[numbered(30), numbered(30, { 3: null, 10: 'line 10\nnew A', 20: 'changed', 29: null })], ['', 'a\nb\n'], ['a\nb\n', ''],
    ['x\ny', 'x\nz'], ['a\nb', 'a\nb\n'], ['one\ntwo\nthree\n', 'zero\none\nthree\nfour'], ['a\nb\nc\nd', 'd\nc\nb\na']];
  for (const [oldText, newText] of pairs) for (const context of [0, 1, 3]) assertRoundTrip(oldText, newText, context);
  assert.equal(reversePatch(''), '');
  assert.equal(reversePatch('--- a\n+++ b\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n'), '--- b\n+++ a\n@@ -1,2 +1,2 @@\n a\n-c\n+b\n');
  assert.equal(reversePatch('--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y\n'), '--- b\n+++ a\n@@ -1,1 +1,1 @@\n-y\n+x\n');
  assert.equal(reversePatch(createPatch('a\nb', 'a\nc')), `--- b\n+++ a\n@@ -1,2 +1,2 @@\n a\n-c\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n`);
  const reversed = parsePatch(reversePatch(createPatch('', 'x\n', { oldName: 'left', newName: 'right' })));
  assert.deepEqual([reversed.oldName, reversed.newName, reversed.hunks[0].oldStart, reversed.hunks[0].newStart], ['right', 'left', 1, 0]);
});

test('diff: blank lines, repeated lines and wrong argument types', () => {
  assert.deepEqual(diffLines('', '\n'), [{ type: 'insert', line: '' }]);
  assert.deepEqual(diffLines('\n\n', ''), [{ type: 'delete', line: '' }, { type: 'delete', line: '' }]);
  assert.equal(createPatch('', '\n'), '--- a\n+++ b\n@@ -0,0 +1,1 @@\n+\n');
  const pairs = [['', '\n'], ['\n', ''], ['\n\n', ''], ['', '\n\n'], ['\n', '\n\n'], ['a\n\na\n\na\n', '\na\n\na'], ['x\nx\nx\nx\n', 'x\nx\n'],
    ['a', ''], ['', 'a'], ['a', 'a\n'], ['\n', 'a']];
  for (const [oldText, newText] of pairs) {
    assertMinimalScript(oldText, newText);
    for (const context of [0, 3]) assertRoundTrip(oldText, newText, context);
  }
  assert.throws(() => diffLines(null, ''), TypeError);
  assert.throws(() => createPatch('', 1), TypeError);
  assert.throws(() => applyPatch('x', 5), TypeError);
  assert.throws(() => reversePatch(undefined), TypeError);
  assert.throws(() => parsePatch({}), TypeError);
});

// Router
test('router: registration rules and conflicts', () => {
  assert.throws(() => createRouter({ caseSensitive: 'yes' }), RangeError);
  assert.throws(() => createRouter({ trailingSlash: 'loose' }), RangeError);
  const router = createRouter();
  throwsAll([['FETCH', '/x'], ['GET', 'x'], ['GET', '/a//b'], ['GET', '/a?b'], ['GET', '/a#b'], ['GET', '/a/'], ['GET', '/:id/:id'],
    ['GET', '/*rest/more'], ['GET', '/:1bad'], ['GET', '/a:b'], ['GET', '/*'], ['GET', '/:'], ['GET', '/:id/*id']],
  ([method, pattern]) => router.add(method, pattern, 'h'), RouterError);
  assert.throws(() => router.add(1, '/x', 'h'), TypeError);
  assert.throws(() => router.add('GET', 5, 'h'), TypeError);
  throwsAll([{ constraints: { other: /x/ } }, { constraints: { id: /\d+/g } }, { constraints: { id: /\d+/y } }, { constraints: { id: '\\d+' } },
    { name: '' }], options => router.add('GET', '/c/:id', 'h', options), RouterError);
  router.add('GET', '/users/:id', 'h', { name: 'user' });
  assert.throws(() => router.add('GET', '/other', 'h', { name: 'user' }), RouterError);
  assert.throws(() => router.add('GET', '/users/:userId', 'h'), RouterError);
  assert.throws(() => router.add('get', '/USERS/:x', 'h'), RouterError);
  router.add('POST', '/users/:id', 'h');
  router.add('*', '/users/:id', 'h');
  router.add('GET', '/items/:id', 'h', { constraints: { id: /^\d+$/ } });
  router.add('GET', '/items/:slug', 'h', { constraints: { slug: /^[a-z]+$/ } });
  router.add('GET', '/items/:n', 'h', { constraints: { n: /^\d+$/i } });
  router.add('GET', '/items/:any', 'h');
  assert.throws(() => router.add('GET', '/items/:n', 'h', { constraints: { n: /^\d+$/ } }), RouterError);
  router.add('GET', '/files/*p', 'h');
  assert.throws(() => router.add('GET', '/files/*q', 'h'), RouterError);
  const strict = createRouter({ caseSensitive: true });
  strict.add('GET', '/A', 'upper');
  strict.add('GET', '/a', 'lower');
  assert.equal(strict.match('GET', '/a').handler, 'lower');
});

test('router: ranking between methods and segment kinds', () => {
  const router = createRouter();
  router.add('*', '/a/:x', 'any');
  router.add('GET', '/a/:x', 'get');
  assert.equal(router.match('GET', '/a/1').handler, 'get');
  assert.equal(router.match('POST', '/a/1').handler, 'any');
  router.add('GET', '/p/*rest', 'wild');
  router.add('GET', '/p/*rest', 'wild-c', { constraints: { rest: /^\d/ } });
  router.add('GET', '/p/:x', 'param');
  router.add('GET', '/p/:x', 'param-c', { constraints: { x: /^\d+$/ } });
  router.add('GET', '/p/static', 'static');
  const handlers = ['/p/static', '/p/123', '/p/abc', '/p/1/2', '/p/a/b'].map(url => router.match('GET', url).handler);
  assert.deepEqual(handlers, ['static', 'param-c', 'param', 'wild-c', 'wild']);
  router.add('GET', '/m/:a/static', 'A');
  router.add('GET', '/m/static/:b', 'B');
  router.add('GET', '/n/:a/:b', 'N1');
  router.add('GET', '/n/:a/fixed', 'N2');
  router.add('GET', '/q/*all', 'Q2');
  router.add('GET', '/q/:a/*rest', 'Q1');
  assert.deepEqual(['/m/static/static', '/m/x/static', '/n/1/fixed', '/n/1/2', '/q/x/y', '/q/x'].map(url => router.match('GET', url).handler),
    ['B', 'A', 'N2', 'N1', 'Q1', 'Q2']);
  const first = createRouter(), second = createRouter();
  first.add('GET', '/t/:id', 'digits', { constraints: { id: /^\d+$/ } });
  first.add('GET', '/t/:code', 'hex', { constraints: { code: /^[0-9a-f]+$/ } });
  second.add('GET', '/t/:code', 'hex', { constraints: { code: /^[0-9a-f]+$/ } });
  second.add('GET', '/t/:id', 'digits', { constraints: { id: /^\d+$/ } });
  assert.deepEqual([first.match('GET', '/t/42').handler, first.match('GET', '/t/ff').handler], ['digits', 'hex']);
  assert.equal(second.match('GET', '/t/42').handler, 'hex');
});

test('router: case, trailing slashes, double slashes and fragments', () => {
  const router = createRouter();
  router.add('GET', '/Users/:Name', 'u');
  router.add('GET', '/', 'root');
  assert.deepEqual(router.match('GET', '/USERS/Alice'), { handler: 'u', name: null, params: { Name: 'Alice' }, query: {}, pattern: '/Users/:Name' });
  assert.deepEqual(router.match('get', '/users/BOB').params, { Name: 'BOB' });
  assert.equal(router.match('GET', '/Users/a/').handler, 'u');
  assert.equal(router.match('GET', '/').handler, 'root');
  for (const url of ['//', '/Users//a', '/Users/a//', '//Users/a']) assert.equal(router.match('GET', url), null, url);
  assert.deepEqual(router.match('GET', '/Users/a#top').params, { Name: 'a' });
  assert.deepEqual(router.match('GET', '/Users/a?x=1#frag?y=2').query, { x: '1' });
  assert.deepEqual(router.match('GET', '/Users/a#b?c=1').query, {});
  const sensitive = createRouter({ caseSensitive: true, trailingSlash: 'strict' });
  sensitive.add('GET', '/Users/:Name', 'u');
  sensitive.add('GET', '/', 'root');
  assert.equal(sensitive.match('GET', '/users/x'), null);
  assert.equal(sensitive.match('GET', '/Users/x').handler, 'u');
  assert.equal(sensitive.match('GET', '/Users/x/'), null);
  assert.equal(sensitive.match('GET', '/').handler, 'root');
  throwsAll([['GET', 'users'], ['FETCH', '/'], ['*', '/']], ([method, url]) => router.match(method, url), RouterError);
  throwsAll([[1, '/'], ['GET', null]], ([method, url]) => router.match(method, url), TypeError);
});

test('router: wildcards and percent-decoding', () => {
  const router = createRouter();
  router.add('GET', '/files/*path', 'files');
  router.add('GET', '/u/:name', 'user');
  router.add('GET', '/tag/:t', 'tag', { constraints: { t: /^[a-z ]+$/ } });
  assert.deepEqual(router.match('GET', '/files/a').params, { path: 'a' });
  assert.deepEqual(router.match('GET', '/files/a/b/c.txt').params, { path: 'a/b/c.txt' });
  assert.equal(router.match('GET', '/files'), null);
  assert.equal(router.match('GET', '/files/'), null);
  assert.deepEqual(router.match('GET', '/files/a%20b/c%2Fd').params, { path: 'a b/c/d' });
  assert.deepEqual(router.match('GET', '/u/John%20Doe').params, { name: 'John Doe' });
  assert.deepEqual(router.match('GET', '/u/a%2Fb').params, { name: 'a/b' });
  assert.equal(router.match('GET', '/tag/hello%20world').handler, 'tag');
  assert.equal(router.match('GET', '/tag/Hello'), null);
  assert.throws(() => router.match('GET', '/u/%ZZ'), RouterError);
  assert.throws(() => router.match('GET', '/nothing/%E0%A4%A'), RouterError);
  const strict = createRouter({ trailingSlash: 'strict' });
  strict.add('GET', '/files/*path', 'files');
  assert.equal(strict.match('GET', '/files/'), null);
  assert.equal(strict.match('GET', '/files/a/'), null);
});

test('router: query strings', () => {
  const router = createRouter();
  router.add('GET', '/s', 's');
  assert.deepEqual(router.match('GET', '/s?q=a+b&tag=x&tag=y&tag=z&flag&&empty=&enc=%26%3D&eq=a=b&a+key=p%2B1').query,
    { q: 'a b', tag: ['x', 'y', 'z'], flag: '', empty: '', enc: '&=', eq: 'a=b', 'a key': 'p+1' });
  const tricky = router.match('GET', '/s?toString=1&constructor=2&hasOwnProperty=3&valueOf=a&valueOf=b').query;
  assert.deepEqual(tricky, { toString: '1', constructor: '2', hasOwnProperty: '3', valueOf: ['a', 'b'] });
  assert.equal(Object.getPrototypeOf(tricky), Object.prototype);
  assert.deepEqual(router.match('GET', '/s').query, {});
  assert.deepEqual(router.match('GET', '/s?').query, {});
  assert.throws(() => router.match('GET', '/s?q=%'), RouterError);
  assert.throws(() => router.match('GET', '/none?q=%E0'), RouterError);
});

test('router: allowedMethods', () => {
  const router = createRouter();
  router.add('GET', '/r/:id', 'h');
  router.add('POST', '/r/:id', 'h');
  router.add('DELETE', '/r/:id', 'h', { constraints: { id: /^\d+$/ } });
  router.add('GET', '/r/:id', 'h', { constraints: { id: /^\d+$/ } });
  router.add('put', '/r/fixed', 'h');
  router.add('*', '/any/:x', 'h');
  router.add('GET', '/any/:x', 'h');
  assert.deepEqual(router.allowedMethods('/r/5'), ['DELETE', 'GET', 'POST']);
  assert.deepEqual(router.allowedMethods('/r/abc'), ['GET', 'POST']);
  assert.deepEqual(router.allowedMethods('/r/fixed'), ['GET', 'POST', 'PUT']);
  assert.deepEqual(router.allowedMethods('/r/5?x=1'), ['DELETE', 'GET', 'POST']);
  assert.deepEqual(router.allowedMethods('/R/5/'), ['DELETE', 'GET', 'POST']);
  assert.deepEqual(router.allowedMethods('/nothing'), []);
  assert.deepEqual(router.allowedMethods('//r/5'), []);
  assert.deepEqual(router.allowedMethods('/any/1'), ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT']);
  assert.throws(() => router.allowedMethods(5), TypeError);
  assert.throws(() => router.allowedMethods('r/5'), RouterError);
});

test('router: buildUrl and the round trip through match', () => {
  const router = createRouter();
  router.add('GET', '/users/:id/files/*path', 'file', { name: 'file', constraints: { id: /^\d+$/ } });
  router.add('GET', '/tag/:t', 'tag', { name: 'tag' });
  router.add('GET', '/', 'home', { name: 'home' });
  assert.equal(router.buildUrl('file', { id: 7, path: 'docs/a b/c&d.txt' }), '/users/7/files/docs/a%20b/c%26d.txt');
  assert.equal(router.buildUrl('file', { id: '1', path: 'x' }, { q: 'a b&c', tags: ['x', 'y'], skip: null, none: undefined, n: 5, flag: false }),
    '/users/1/files/x?q=a%20b%26c&tags=x&tags=y&n=5&flag=false');
  assert.equal(router.buildUrl('file', { id: 1, path: 'x', extra: 'y' }, { gone: null }), '/users/1/files/x');
  assert.equal(router.buildUrl('tag', { t: 'a/b c?' }), '/tag/a%2Fb%20c%3F');
  assert.equal(router.buildUrl('home'), '/');
  assert.equal(router.buildUrl('home', {}, { a: '1' }), '/?a=1');
  throwsAll(['nope', 'file'], name => router.buildUrl(name, {}), RouterError);
  throwsAll([{ path: 'x' }, { id: '', path: 'x' }, { id: 'abc', path: 'x' }, { id: NaN, path: 'x' }, { id: Infinity, path: 'x' },
    { id: {}, path: 'x' }, { id: 1, path: '' }, { id: 1, path: '/a' }, { id: 1, path: 'a//b' }, { id: 1, path: 'a/' }, { id: 1 }],
  params => router.buildUrl('file', params), RouterError);
  const url = router.buildUrl('file', { id: 42, path: 'a b/ü/c%d' }, { q: 'x+y z', list: ['1', '2'], 'to String': 'ok' });
  const matched = router.match('GET', url);
  assert.deepEqual(matched.params, { id: '42', path: 'a b/ü/c%d' });
  assert.deepEqual(matched.query, { q: 'x+y z', list: ['1', '2'], 'to String': 'ok' });
  assert.equal(matched.name, 'file');
});
