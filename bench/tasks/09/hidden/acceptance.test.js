import test from 'node:test';
import assert from 'node:assert/strict';
import { GlobError, expandBraces, compileGlob, matchGlob, filterPaths } from '../src/glob.js';
import { CidrError, parseIpv4, formatIpv4, parseCidr, containsIp, overlapsCidr, splitCidr, summarizeCidrs, allocateSubnets } from '../src/cidr.js';
import { JsonPatchError, parsePointer, formatPointer, getPointer, applyJsonPatch, createJsonPatch } from '../src/jpatch.js';
import { DagError, createDag } from '../src/dag.js';
import { CodecError, encodeBase32, decodeBase32, encodeBase64Url, decodeBase64Url, encodeVarint, decodeVarint, crc32, encodeTlvFrame, decodeTlvFrame } from '../src/codec.js';
import { CacheError, createCache } from '../src/cache.js';
import { SchemaError, compileSchema, validate } from '../src/schema.js';
import { ColorError, parseColor, formatHex, formatRgb, formatHsl, rgbToHsl, hslToRgb, compositeOver, mixColors, relativeLuminance, contrastRatio, meetsWcag, pickReadableText } from '../src/color.js';

const throwsAll = (cases, run, type) => {
  for (const item of cases) assert.throws(() => run(item), type, JSON.stringify(item));
};

// Glob
test('glob: nested groups, descending ranges, escapes, literal braces and the 1024 limit', () => {
  assert.deepEqual(expandBraces('a{b,{c,d}e}f'), ['abf', 'acef', 'adef']);
  assert.deepEqual(expandBraces('{4..2}'), ['4', '3', '2']);
  assert.deepEqual(expandBraces('n{-1..1}'), ['n-1', 'n0', 'n1']);
  assert.deepEqual(expandBraces('x{a,b}{1..2}'), ['xa1', 'xa2', 'xb1', 'xb2']);
  assert.deepEqual(expandBraces('{a,a}'), ['a', 'a']);
  assert.deepEqual(expandBraces('\\{a,b\\}'), ['\\{a,b\\}']);
  assert.deepEqual(expandBraces('{a\\,b,c}'), ['a\\,b', 'c']);
  assert.deepEqual(expandBraces('{only}'), ['{only}']);
  assert.deepEqual(expandBraces('{a..c}'), ['{a..c}']);
  assert.deepEqual(expandBraces(''), ['']);
  assert.equal(expandBraces('{1..1024}').length, 1024);
  assert.equal(expandBraces('{1..32}{1..32}').length, 1024);
  throwsAll(['{0..9..3}', '{a,b', 'a}', 'a{b}}', '{1..1025}', '{1..32}{1..33}'], expandBraces, GlobError);
  assert.equal(matchGlob('\\{a,b\\}', '{a,b}'), true);
  assert.equal(matchGlob('{only}', '{only}'), true);
});

test('glob: file paths are normalised before matching, patterns are not', () => {
  assert.equal(matchGlob('src/a.js', 'src\\a.js'), true);
  assert.equal(matchGlob('src/a.js', './src/a.js'), true);
  assert.equal(matchGlob('src/a.js', '././src//a.js'), true);
  assert.equal(matchGlob('src', 'src/'), true);
  assert.equal(matchGlob('src/', 'src'), true);
  assert.equal(matchGlob('/', '//'), true);
  assert.equal(matchGlob('**', ''), false);
  assert.equal(matchGlob('*', './'), false);
  assert.equal(matchGlob('a\\*', 'a*'), true);
  assert.equal(matchGlob('a\\*', 'ab'), false);
  assert.equal(matchGlob('a\\b', 'ab'), true);
  assert.equal(matchGlob('a\\b', 'a/b'), false);
});

test('glob: character classes, ** placement and malformed patterns', () => {
  assert.equal(matchGlob('[!a-z].txt', 'A.txt'), true);
  assert.equal(matchGlob('[!a-z].txt', 'b.txt'), false);
  assert.equal(matchGlob('[^0-9]x', '7x'), false);
  assert.equal(matchGlob('[-a]', '-'), true);
  assert.equal(matchGlob('[a-]', '-'), true);
  assert.equal(matchGlob('[a-]', 'b'), false);
  assert.equal(matchGlob('[a\\]]', ']'), true);
  assert.equal(matchGlob('[a-c]?', 'b'), false);
  assert.equal(matchGlob('docs/**/x.md', 'docs/x.md'), true);
  assert.equal(matchGlob('docs/**/x.md', 'docs/p/q/x.md'), true);
  assert.equal(matchGlob('docs/**/x.md', 'docs/p/q/y.md'), false);
  throwsAll(['[z-a]', '[]', '[!]', '[abc', 'lib**', 'x/**y', 'a\\'], pattern => compileGlob(pattern), GlobError);
});

test('glob: dot segments need a literal dot unless dot is true; nocase ignores case', () => {
  assert.equal(matchGlob('*', '.env'), false);
  assert.equal(matchGlob('?env', '.env'), false);
  assert.equal(matchGlob('[.]env', '.env'), false);
  assert.equal(matchGlob('.*', '.env'), true);
  assert.equal(matchGlob('*', '.env', { dot: true }), true);
  assert.equal(matchGlob('[.]env', '.env', { dot: true }), true);
  assert.equal(matchGlob('**/*.js', 'src/.hidden/a.js'), false);
  assert.equal(matchGlob('**/*.js', 'src/.hidden/a.js', { dot: true }), true);
  assert.equal(matchGlob('src/.hidden/*.js', 'src/.hidden/a.js'), true);
  assert.equal(matchGlob('*.JS', 'A.js'), false);
  assert.equal(matchGlob('*.JS', 'A.js', { nocase: true }), true);
  assert.equal(matchGlob('[a-c]*', 'Banana', { nocase: true }), true);
});

test('glob: filterPaths rules, comments, escapes and order', () => {
  const paths = ['a.js', 'b.md', '.env', 'c.js'];
  assert.deepEqual(filterPaths(paths, ['!*.md']), ['a.js', '.env', 'c.js']);
  assert.deepEqual(filterPaths(paths, []), paths);
  assert.notEqual(filterPaths(paths, []), paths);
  assert.deepEqual(filterPaths(paths, ['# all scripts', '', '   ', '*.js']), ['a.js', 'c.js']);
  assert.deepEqual(filterPaths(['!important.txt', 'important.txt'], ['\\!important.txt']), ['!important.txt']);
  assert.deepEqual(filterPaths(['ab.js', 'ac.js', 'b.js'], ['*.js', '!a*.js', 'ab.js']), ['ab.js', 'b.js']);
  assert.deepEqual(filterPaths(['src\\x.js', 'src/x.js', 'src/x.js', 'lib/y.js'], ['src/*.js']), ['src\\x.js', 'src/x.js', 'src/x.js']);
  assert.deepEqual(filterPaths(['a.js', ' a.js'], [' a.js']), [' a.js']);
  assert.deepEqual(filterPaths(['.env', 'x'], ['*'], { dot: true }), ['.env', 'x']);
  assert.throws(() => filterPaths(['a'], ['!']), GlobError);
});

test('glob: wrong argument types and a compiled pattern used again', () => {
  assert.throws(() => matchGlob(5, 'a'), TypeError);
  assert.throws(() => matchGlob('a', null), TypeError);
  assert.throws(() => expandBraces(1), TypeError);
  throwsAll([null, 'x', 1, { dot: 1 }, { nocase: 'yes' }], options => compileGlob('a', options), TypeError);
  throwsAll([['a', []], [[1], []], [[], [null]], [[], 'x']], ([paths, rules]) => filterPaths(paths, rules), TypeError);
  throwsAll(['', '   '], pattern => compileGlob(pattern), GlobError);
  assert.throws(() => matchGlob(' ', 'a'), GlobError);
  const error = (() => { try { compileGlob('[z-a]'); } catch (caught) { return caught; } })();
  assert.ok(error instanceof GlobError && error instanceof Error);
  assert.equal(error.name, 'GlobError');
  const glob = compileGlob('{src,lib}/**/*.{js,mjs}');
  assert.equal(glob.pattern, '{src,lib}/**/*.{js,mjs}');
  assert.equal(glob.test('src/a.js'), true);
  assert.equal(glob.test('lib/x/y.mjs'), true);
  assert.equal(glob.test('test/a.js'), false);
  assert.equal(glob.test('src/a.js'), true);
  assert.throws(() => glob.test(3), TypeError);
});

// CIDR
test('cidr: strict dotted quads and prefixes, unsigned 32-bit values', () => {
  throwsAll(['01.2.3.4', '1.2.3.00', ' 1.2.3.4', '1.2.3.4 ', '1.2.3', '1.2.3.4.5', '256.0.0.1', '+1.2.3.4', '1.-2.3.4', '1..3.4',
    'a.b.c.d', '', '1.2.3.4\n'], parseIpv4, CidrError);
  assert.equal(parseIpv4('255.255.255.255'), 4294967295);
  assert.equal(parseIpv4('0.0.0.0'), 0);
  assert.equal(parseIpv4('128.0.0.1'), 2147483649);
  assert.equal(formatIpv4(4294967295), '255.255.255.255');
  assert.equal(formatIpv4(2147483648), '128.0.0.0');
  throwsAll(['10.0.0.0/33', '10.0.0.0/08', '10.0.0.0/', '10.0.0.0', '10.0.0.0/8/8', '10.0.0.0 /8', '10.0.0.0/+8', '010.0.0.0/8'],
    parseCidr, CidrError);
  const half = parseCidr('200.1.2.3/1');
  assert.equal(half.networkInt, 2147483648);
  assert.equal(half.broadcastInt, 4294967295);
  assert.equal(half.mask, '128.0.0.0');
  assert.equal(half.network, '128.0.0.0');
});

test('cidr: /31 follows RFC 3021, /32 is one host, /0 covers everything', () => {
  assert.deepEqual(parseCidr('10.0.0.7/31'), { input: '10.0.0.7/31', normalized: '10.0.0.6/31', ip: '10.0.0.7', network: '10.0.0.6',
    broadcast: '10.0.0.7', mask: '255.255.255.254', prefix: 31, networkInt: 167772166, broadcastInt: 167772167, firstHost: '10.0.0.6',
    lastHost: '10.0.0.7', totalCount: 2, usableCount: 2 });
  const single = parseCidr('10.0.0.9/32');
  assert.deepEqual([single.firstHost, single.lastHost, single.network, single.broadcast, single.totalCount, single.usableCount],
    ['10.0.0.9', '10.0.0.9', '10.0.0.9', '10.0.0.9', 1, 1]);
  const all = parseCidr('1.2.3.4/0');
  assert.deepEqual([all.normalized, all.mask, all.networkInt, all.broadcastInt, all.firstHost, all.lastHost, all.totalCount, all.usableCount],
    ['0.0.0.0/0', '0.0.0.0', 0, 4294967295, '0.0.0.1', '255.255.255.254', 4294967296, 4294967294]);
  const small = parseCidr('10.0.0.5/30');
  assert.deepEqual([small.firstHost, small.lastHost, small.usableCount], ['10.0.0.5', '10.0.0.6', 2]);
});

test('cidr: splitCidr keeps, refuses larger blocks and stops at 4096 parts', () => {
  assert.deepEqual(splitCidr('10.1.2.3/24', 24), ['10.1.2.0/24']);
  assert.deepEqual(splitCidr('10.0.0.0/30', 32), ['10.0.0.0/32', '10.0.0.1/32', '10.0.0.2/32', '10.0.0.3/32']);
  assert.throws(() => splitCidr('10.0.0.0/24', 23), CidrError);
  const parts = splitCidr('10.0.0.0/8', 20);
  assert.equal(parts.length, 4096);
  assert.equal(parts[0], '10.0.0.0/20');
  assert.equal(parts[4095], '10.255.240.0/20');
  assert.throws(() => splitCidr('10.0.0.0/8', 21), CidrError);
  const whole = splitCidr('0.0.0.0/0', 12);
  assert.equal(whole.length, 4096);
  assert.equal(whole[4095], '255.240.0.0/12');
});

test('cidr: summarizeCidrs merges siblings repeatedly, absorbs and leaves unaligned neighbours', () => {
  assert.deepEqual(summarizeCidrs([]), []);
  assert.deepEqual(summarizeCidrs(['10.0.0.0/26', '10.0.0.64/26', '10.0.0.128/25']), ['10.0.0.0/24']);
  assert.deepEqual(summarizeCidrs(['10.0.1.0/24', '10.0.0.0/16', '10.0.0.0/16', '10.0.5.7/32']), ['10.0.0.0/16']);
  assert.deepEqual(summarizeCidrs(['10.0.1.0/24', '10.0.2.0/24']), ['10.0.1.0/24', '10.0.2.0/24']);
  assert.deepEqual(summarizeCidrs(['192.168.0.0/24', '10.0.0.0/8']), ['10.0.0.0/8', '192.168.0.0/24']);
  assert.deepEqual(summarizeCidrs(['10.0.0.5/31', '10.0.0.6/31']), ['10.0.0.4/30']);
  assert.deepEqual(summarizeCidrs(['128.0.0.0/1', '0.0.0.0/1']), ['0.0.0.0/0']);
});

test('cidr: allocateSubnets places big blocks first, aligned, and answers in input order', () => {
  const requests = [{ name: 'single', hosts: 1 }, { name: 'pair', hosts: 2 }, { name: 'three', hosts: 3 }, { name: 'big', hosts: 100 },
    { name: 'mid', hosts: 30 }];
  assert.deepEqual(allocateSubnets('10.0.0.0/24', requests), [
    { name: 'single', hosts: 1, cidr: '10.0.0.170/32', network: '10.0.0.170', broadcast: '10.0.0.170', usableCount: 1 },
    { name: 'pair', hosts: 2, cidr: '10.0.0.168/31', network: '10.0.0.168', broadcast: '10.0.0.169', usableCount: 2 },
    { name: 'three', hosts: 3, cidr: '10.0.0.160/29', network: '10.0.0.160', broadcast: '10.0.0.167', usableCount: 6 },
    { name: 'big', hosts: 100, cidr: '10.0.0.0/25', network: '10.0.0.0', broadcast: '10.0.0.127', usableCount: 126 },
    { name: 'mid', hosts: 30, cidr: '10.0.0.128/27', network: '10.0.0.128', broadcast: '10.0.0.159', usableCount: 30 }]);
  const ties = allocateSubnets('10.0.0.0/28', [{ name: 'x', hosts: 2 }, { name: 'y', hosts: 2 }, { name: 'z', hosts: 4 }]);
  assert.deepEqual(ties.map(item => item.cidr), ['10.0.0.8/31', '10.0.0.10/31', '10.0.0.0/29']);
  assert.deepEqual(allocateSubnets('10.0.0.0/24', []), []);
  assert.equal(allocateSubnets('0.0.0.0/0', [{ name: 'all', hosts: 4294967294 }])[0].cidr, '0.0.0.0/0');
});

test('cidr: no room, bad requests and wrong argument types', () => {
  assert.throws(() => allocateSubnets('10.0.0.0/28', [{ name: 'a', hosts: 14 }, { name: 'b', hosts: 1 }]), CidrError);
  assert.throws(() => allocateSubnets('10.0.0.0/28', [{ name: 'a', hosts: 15 }]), CidrError);
  throwsAll([[{ name: 'a', hosts: 1 }, { name: 'a', hosts: 2 }], [{ name: '', hosts: 1 }], [{ name: 'a', hosts: 0 }], [{ name: 'a', hosts: -1 }],
    [{ name: 'a', hosts: 1.5 }], [{ name: 'a', hosts: '3' }], [{ name: 'a', hosts: 4294967295 }], [null], [{ hosts: 1 }]],
  requests => allocateSubnets('0.0.0.0/0', requests), CidrError);
  const typeCases = [() => allocateSubnets(5, []), () => allocateSubnets('10.0.0.0/8', 'x'), () => summarizeCidrs('10.0.0.0/8'),
    () => summarizeCidrs([5]), () => parseIpv4(1), () => parseCidr(null), () => containsIp('10.0.0.0/8', 1), () => overlapsCidr(1, '10.0.0.0/8'),
    () => splitCidr(5, 24), () => formatIpv4('1')];
  for (const run of typeCases) assert.throws(run, TypeError, String(run));
  const rangeCases = [() => formatIpv4(-1), () => formatIpv4(4294967296), () => formatIpv4(1.5), () => formatIpv4(NaN),
    () => splitCidr('10.0.0.0/8', 33), () => splitCidr('10.0.0.0/8', -1), () => splitCidr('10.0.0.0/8', 8.5), () => splitCidr('10.0.0.0/8', '9')];
  for (const run of rangeCases) assert.throws(run, RangeError, String(run));
  const error = (() => { try { parseIpv4('1.2.3'); } catch (caught) { return caught; } })();
  assert.ok(error instanceof CidrError && error instanceof Error);
  assert.equal(error.name, 'CidrError');
});

// JSON Pointer and Patch
test('jpatch: bad escapes, missing slash, index rules and __proto__', () => {
  throwsAll(['/x~3', '/a~', '~1', 'a/b', '/~x'], parsePointer, JsonPatchError);
  assert.deepEqual(parsePointer('//'), ['', '']);
  assert.deepEqual(parsePointer('/~01'), ['~1']);
  assert.equal(formatPointer([]), '');
  assert.equal(formatPointer(['', '~1']), '//~01');
  const doc = { list: [10, 20, 30], obj: { '': 'empty', 'x/y': 1 }, n: 5 };
  assert.equal(getPointer(doc, '/obj/'), 'empty');
  assert.equal(getPointer(doc, '/obj/x~1y'), 1);
  assert.equal(getPointer(doc, '/list/0'), 10);
  throwsAll(['/list/01', '/list/-', '/list/3', '/list/-1', '/n/x', '/missing', '/obj/toString', '/obj/constructor', '/__proto__',
    '/obj/__proto__'], pointer => getPointer(doc, pointer), JsonPatchError);
  const copy = getPointer(doc, '/obj');
  copy[''] = 'changed';
  assert.equal(doc.obj[''], 'empty');
  assert.throws(() => applyJsonPatch({}, [{ op: 'add', path: '/__proto__', value: { polluted: true } }]), JsonPatchError);
  assert.equal({}.polluted, undefined);
});

test('jpatch: move into itself, move onto itself, and test ignoring key order and -0', () => {
  const doc = { a: { b: { c: 1 } }, list: [1, 2, 3] };
  assert.throws(() => applyJsonPatch(doc, [{ op: 'move', from: '/a', path: '/a/b/x' }]), JsonPatchError);
  assert.deepEqual(applyJsonPatch(doc, [{ op: 'move', from: '/a/b', path: '/a/b' }]), doc);
  assert.throws(() => applyJsonPatch(doc, [{ op: 'move', from: '/nope', path: '/nope' }]), JsonPatchError);
  assert.deepEqual(applyJsonPatch(doc, [{ op: 'move', from: '/a/b', path: '/b' }]), { a: {}, b: { c: 1 }, list: [1, 2, 3] });
  assert.deepEqual(applyJsonPatch(doc, [{ op: 'move', from: '/list/0', path: '/list/-' }]).list, [2, 3, 1]);
  assert.deepEqual(applyJsonPatch(doc, [{ op: 'copy', from: '/a', path: '/z' }]).z, { b: { c: 1 } });
  const shape = { p: { x: 1, y: [0, { k: 'v' }] } };
  assert.deepEqual(applyJsonPatch(shape, [{ op: 'test', path: '/p', value: { y: [-0, { k: 'v' }], x: 1 } }]), shape);
  assert.throws(() => applyJsonPatch(shape, [{ op: 'test', path: '/p', value: { x: 1 } }]), JsonPatchError);
  assert.throws(() => applyJsonPatch(shape, [{ op: 'test', path: '/p/x', value: '1' }]), JsonPatchError);
  assert.throws(() => applyJsonPatch(shape, [{ op: 'test', path: '/q', value: null }]), JsonPatchError);
  assert.throws(() => applyJsonPatch(shape, [{ op: 'test', path: '/p/x' }]), JsonPatchError);
});

test('jpatch: the root path and array insertion and removal', () => {
  assert.deepEqual(applyJsonPatch({ a: 1 }, [{ op: 'add', path: '', value: [1] }]), [1]);
  assert.equal(applyJsonPatch({ a: 1 }, [{ op: 'replace', path: '', value: 'text' }]), 'text');
  assert.throws(() => applyJsonPatch({ a: 1 }, [{ op: 'remove', path: '' }]), JsonPatchError);
  const list = { l: ['a', 'b'] };
  assert.deepEqual(applyJsonPatch(list, [{ op: 'add', path: '/l/-', value: 'c' }]).l, ['a', 'b', 'c']);
  assert.deepEqual(applyJsonPatch(list, [{ op: 'add', path: '/l/2', value: 'c' }]).l, ['a', 'b', 'c']);
  assert.deepEqual(applyJsonPatch(list, [{ op: 'add', path: '/l/0', value: 'z' }]).l, ['z', 'a', 'b']);
  assert.deepEqual(applyJsonPatch(list, [{ op: 'remove', path: '/l/0' }]).l, ['b']);
  throwsAll([{ op: 'add', path: '/l/3', value: 1 }, { op: 'add', path: '/l/01', value: 1 }, { op: 'remove', path: '/l/-' },
    { op: 'remove', path: '/l/2' }, { op: 'replace', path: '/l/2', value: 1 }, { op: 'replace', path: '/m', value: 1 },
    { op: 'add', path: '/m/n', value: 1 }, { op: 'add', path: '/l' }], op => applyJsonPatch(list, [op]), JsonPatchError);
});

test('jpatch: a failing patch changes nothing and values must be JSON', () => {
  const doc = { a: [1, { b: 2 }], c: 'x' };
  const before = JSON.stringify(doc);
  const ops = [{ op: 'add', path: '/a/-', value: { d: [3] } }, { op: 'remove', path: '/c' }, { op: 'remove', path: '/nope' }];
  const opsBefore = JSON.stringify(ops);
  assert.throws(() => applyJsonPatch(doc, ops), JsonPatchError);
  assert.equal(JSON.stringify(doc), before);
  assert.equal(JSON.stringify(ops), opsBefore);
  const value = { deep: [1] };
  const out = applyJsonPatch(doc, [{ op: 'add', path: '/v', value }]);
  out.v.deep.push(2);
  out.a[1].b = 99;
  assert.deepEqual(value, { deep: [1] });
  assert.equal(JSON.stringify(doc), before);
  throwsAll([undefined, NaN, Infinity, () => 1, [1, undefined], { x: -Infinity }, new Date(0), new Map()],
    value => applyJsonPatch({}, [{ op: 'add', path: '/x', value }]), JsonPatchError);
  throwsAll([null, 5, {}, { op: 'merge', path: '/x' }, { op: 'remove' }, { op: 'remove', path: 5 }, { op: 'move', path: '/c' },
    { op: 'copy', path: '/z', from: 'c' }], op => applyJsonPatch(doc, [op]), JsonPatchError);
  assert.throws(() => applyJsonPatch({ f: () => 1 }, []), JsonPatchError);
  assert.throws(() => applyJsonPatch(doc, {}), TypeError);
  assert.throws(() => parsePointer(1), TypeError);
  assert.throws(() => formatPointer(['a', 1]), TypeError);
  assert.throws(() => formatPointer('/a'), TypeError);
  const error = (() => { try { parsePointer('x'); } catch (caught) { return caught; } })();
  assert.ok(error instanceof JsonPatchError && error instanceof Error);
  assert.equal(error.name, 'JsonPatchError');
});

test('jpatch: createJsonPatch round-trips objects and arrays', () => {
  const source = { name: 'a', tags: ['x', 'y', 'z'], meta: { v: 1, old: true, 'a/b': 1 }, list: [{ id: 1 }, { id: 2 }] };
  const target = { name: 'b', tags: ['x', 'q'], meta: { v: 2, fresh: null, 'a/b': 2 }, list: [{ id: 1, k: 1 }, { id: 2 }, { id: 3 }, 4],
    extra: [] };
  const patch = createJsonPatch(source, target);
  assert.deepEqual(applyJsonPatch(source, patch), target);
  assert.deepEqual(createJsonPatch(source, JSON.parse(JSON.stringify(source))), []);
  assert.deepEqual(createJsonPatch({ a: 0 }, { a: -0 }), []);
  assert.deepEqual(createJsonPatch({ a: 1, b: 2 }, { b: 2, a: 1 }), []);
  assert.deepEqual(createJsonPatch({ b: 1, a: 1 }, { c: 1, a: 2 }), [
    { op: 'replace', path: '/a', value: 2 }, { op: 'remove', path: '/b' }, { op: 'add', path: '/c', value: 1 }]);
  assert.deepEqual(createJsonPatch({ 'x/y': 1, 't~': 1 }, {}), [{ op: 'remove', path: '/t~0' }, { op: 'remove', path: '/x~1y' }]);
  assert.throws(() => createJsonPatch({ a: undefined }, {}), JsonPatchError);
  assert.throws(() => createJsonPatch({}, NaN), JsonPatchError);
});

test('jpatch: shrinking arrays remove from the end and changed types are replaced', () => {
  assert.deepEqual(createJsonPatch([1, 2, 3, 4], [1, 9]), [
    { op: 'replace', path: '/1', value: 9 }, { op: 'remove', path: '/3' }, { op: 'remove', path: '/2' }]);
  assert.deepEqual(createJsonPatch([1], [1, 2, 3]), [{ op: 'add', path: '/-', value: 2 }, { op: 'add', path: '/-', value: 3 }]);
  assert.deepEqual(createJsonPatch({ a: [1] }, { a: { 0: 1 } }), [{ op: 'replace', path: '/a', value: { 0: 1 } }]);
  assert.deepEqual(createJsonPatch({ a: null }, { a: false }), [{ op: 'replace', path: '/a', value: false }]);
  assert.deepEqual(createJsonPatch('a', { b: 1 }), [{ op: 'replace', path: '', value: { b: 1 } }]);
  assert.deepEqual(createJsonPatch([[1, 2], 'k'], [[1], 'k']), [{ op: 'remove', path: '/0/1' }]);
  const target = { a: [1] };
  const patch = createJsonPatch({}, target);
  target.a.push(2);
  assert.deepEqual(patch, [{ op: 'add', path: '/a', value: [1] }]);
});

// DAG
const graph = (nodes, edges = []) => {
  const dag = createDag();
  for (const node of nodes) {
    const [id, duration] = Array.isArray(node) ? node : [node, 0];
    dag.addNode(id, { duration });
  }
  for (const [from, to] of edges) dag.addEdge(from, to);
  return dag;
};

test('dag: smallest ready node first, repeated edges, self-loops and padded ids', () => {
  assert.deepEqual(graph(['c', 'a', 'b', 'd', 'B'], [['c', 'd'], ['a', 'd']]).topologicalSort(), ['B', 'a', 'b', 'c', 'd']);
  assert.deepEqual(graph(['c', 'b', 'a'], [['b', 'a']]).topologicalSort(), ['b', 'a', 'c']);
  const dag = graph(['a', 'd', 'a b'], [['a', 'd'], ['a', 'd'], ['a b', 'd']]);
  assert.deepEqual(dag.edges(), [['a', 'd'], ['a b', 'd']]);
  assert.deepEqual(dag.nodes(), ['a', 'a b', 'd']);
  assert.equal(dag.removeEdge('a', 'd'), true);
  assert.equal(dag.hasEdge('a', 'd'), false);
  assert.throws(() => dag.addEdge('a', 'a'), DagError);
  assert.throws(() => dag.addEdge('a', 'zz'), DagError);
  throwsAll(['', ' a', 'a ', '\tb', 'd'], id => dag.addNode(id), DagError);
  assert.equal(dag.hasNode('a'), true);
  assert.equal(dag.hasNode('A'), false);
});

test('dag: findCycle starts at the smallest node of the first cycle found', () => {
  const loop = graph(['a', 'd', 'b', 'c'], [['a', 'd'], ['d', 'c'], ['c', 'b'], ['b', 'd']]);
  assert.deepEqual(loop.findCycle(), ['b', 'd', 'c', 'b']);
  const two = graph(['s', 't', 'u', 'v'], [['s', 'u'], ['s', 't'], ['t', 's'], ['u', 'v'], ['v', 'u']]);
  assert.deepEqual(two.findCycle(), ['s', 't', 's']);
  assert.equal(graph(['a', 'b'], [['a', 'b']]).findCycle(), null);
  for (const run of [() => loop.topologicalSort(), () => loop.parallelLevels(), () => loop.criticalPath()]) assert.throws(run, DagError);
  const error = (() => { try { two.topologicalSort(); } catch (caught) { return caught; } })();
  assert.ok(error instanceof DagError && error instanceof Error);
  assert.equal(error.name, 'DagError');
});

test('dag: ancestors and descendants stop on cycles and leave out the node itself', () => {
  const dag = graph(['a', 'b', 'c', 'd', 'e'], [['a', 'b'], ['b', 'c'], ['c', 'a'], ['c', 'd']]);
  assert.deepEqual(dag.descendants('a'), ['b', 'c', 'd']);
  assert.deepEqual(dag.ancestors('d'), ['a', 'b', 'c']);
  assert.deepEqual(dag.ancestors('a'), ['b', 'c']);
  assert.deepEqual(dag.descendants('e'), []);
  const list = dag.descendants('a');
  list.push('x');
  assert.deepEqual(dag.descendants('a'), ['b', 'c', 'd']);
  assert.throws(() => dag.ancestors('zz'), DagError);
  assert.throws(() => dag.descendants(5), TypeError);
});

test('dag: removing a node removes its edges', () => {
  const dag = graph(['a', 'b', 'c'], [['a', 'b'], ['b', 'c'], ['a', 'c']]);
  assert.equal(dag.removeNode('b'), true);
  assert.equal(dag.hasNode('b'), false);
  assert.equal(dag.hasEdge('a', 'b'), false);
  assert.deepEqual(dag.edges(), [['a', 'c']]);
  assert.equal(dag.removeNode('b'), false);
  dag.addNode('b');
  assert.deepEqual(dag.edges(), [['a', 'c']]);
  assert.deepEqual(dag.ancestors('c'), ['a']);
  assert.equal(dag.removeEdge('a', 'c'), true);
  assert.equal(dag.removeEdge('a', 'c'), false);
  assert.equal(dag.removeEdge('x', 'y'), false);
  assert.deepEqual(dag.parallelLevels(), [['a', 'b', 'c']]);
  assert.throws(() => dag.removeEdge(1, 'a'), TypeError);
});

test('dag: zero durations and several critical paths', () => {
  const dag = graph([['s', 0], ['b', 3], ['a', 3], ['c', 1], ['e', 0], ['z', 0]], [['s', 'b'], ['s', 'a'], ['a', 'e'], ['b', 'e'], ['s', 'c'], ['c', 'e']]);
  const result = dag.criticalPath();
  assert.equal(result.duration, 3);
  assert.deepEqual(result.path, ['s', 'a', 'e']);
  assert.deepEqual(result.schedule.c, { duration: 1, es: 0, ef: 1, ls: 2, lf: 3, slack: 2, critical: false });
  assert.deepEqual(result.schedule.b, { duration: 3, es: 0, ef: 3, ls: 0, lf: 3, slack: 0, critical: true });
  assert.deepEqual(result.schedule.z, { duration: 0, es: 0, ef: 0, ls: 3, lf: 3, slack: 3, critical: false });
  assert.deepEqual(Object.keys(result.schedule).sort(), ['a', 'b', 'c', 'e', 's', 'z']);
  const flat = graph(['q', 'p']).criticalPath();
  assert.equal(flat.duration, 0);
  assert.deepEqual(flat.path, ['p']);
  assert.equal(flat.schedule.q.critical, true);
  const fan = graph([['y', 2], ['x', 1], ['w', 1]], [['x', 'w']]).criticalPath();
  assert.deepEqual(fan.path, ['x', 'w']);
  assert.deepEqual(graph([['y', 2], ['x', 1], ['w', 1]], [['y', 'w']]).criticalPath().path, ['y', 'w']);
});

test('dag: empty graphs and wrong argument types', () => {
  const dag = createDag();
  assert.deepEqual(dag.nodes(), []);
  assert.deepEqual(dag.edges(), []);
  assert.deepEqual(dag.topologicalSort(), []);
  assert.deepEqual(dag.parallelLevels(), []);
  assert.equal(dag.findCycle(), null);
  assert.deepEqual(dag.criticalPath(), { duration: 0, path: [], schedule: {} });
  assert.throws(() => dag.addNode(1), TypeError);
  assert.throws(() => dag.addNode('a', { duration: '1' }), TypeError);
  throwsAll([-1, Infinity, NaN], duration => dag.addNode('r', { duration }), RangeError);
  assert.equal(dag.hasNode('r'), false);
  dag.addNode('z', { duration: -0 });
  assert.ok(Object.is(dag.criticalPath().schedule.z.duration, 0));
  assert.throws(() => dag.addEdge('z', 1), TypeError);
  assert.throws(() => dag.ancestors(null), TypeError);
  assert.throws(() => dag.removeEdge('z', null), TypeError);
});

// Codec
const utf8 = text => new TextEncoder().encode(text);
const plain = bytes => Object.getPrototypeOf(bytes) === Uint8Array.prototype;
const frameOf = payload => {
  const body = Uint8Array.of(0x54, 0x4c, 0x56, 0x01, ...payload);
  const crc = crc32(body);
  return Uint8Array.of(...body, crc >>> 24, (crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255);
};

test('codec: Base32 without padding, ignoreCase, and strict padding, length and trailing bits', () => {
  assert.equal(encodeBase32(utf8('fo'), { padding: false }), 'MZXQ');
  assert.equal(encodeBase32(utf8('foob')), 'MZXW6YQ=');
  assert.equal(encodeBase32(Buffer.from('f')), 'MY======');
  assert.equal(encodeBase32(new Uint8Array(0)), '');
  assert.deepEqual(decodeBase32('MZXW6YQ'), utf8('foob'));
  assert.deepEqual(decodeBase32('mzxw6yq=', { ignoreCase: true }), utf8('foob'));
  assert.deepEqual(decodeBase32('MY'), Uint8Array.of(0x66));
  const empty = decodeBase32('');
  assert.ok(plain(empty) && empty.length === 0);
  assert.ok(plain(decodeBase32('MZXQ====')));
  throwsAll(['mzxw6yq=', 'MZ=XW6==', 'MZXW6YQ==', 'MY=====', 'MZXW6Y==', 'MZXQ==', 'M', 'MZX', 'MZXW6Y', 'MZ', 'MY== ====', ' MY======',
    'MY======\n', 'MY1=====', '========'], text => decodeBase32(text), CodecError);
});

test('codec: Base64URL refuses padding, the + / alphabet, bad lengths and trailing bits', () => {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);
  assert.equal(encodeBase64Url(all), Buffer.from(all).toString('base64url'));
  assert.deepEqual(decodeBase64Url(Buffer.from(all).toString('base64url')), all);
  assert.equal(encodeBase64Url(Uint8Array.of(0xfb, 0xff)), '-_8');
  assert.deepEqual(decodeBase64Url('-_8'), Uint8Array.of(0xfb, 0xff));
  assert.ok(plain(decodeBase64Url('')) && decodeBase64Url('').length === 0);
  throwsAll(['ab==', 'ab=', 'a+b/', 'ab c', 'abcde', 'a', '-_9', 'ab*c', 'AB\n'], decodeBase64Url, CodecError);
});

test('codec: varint edges, reading at an offset and malformed encodings', () => {
  assert.deepEqual(encodeVarint(0), Uint8Array.of(0));
  assert.deepEqual(encodeVarint(127), Uint8Array.of(0x7f));
  assert.deepEqual(encodeVarint(128), Uint8Array.of(0x80, 0x01));
  assert.deepEqual(encodeVarint(300), Uint8Array.of(0xac, 0x02));
  assert.deepEqual(encodeVarint(Number.MAX_SAFE_INTEGER), Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f));
  assert.ok(plain(encodeVarint(5)));
  assert.deepEqual(decodeVarint(encodeVarint(Number.MAX_SAFE_INTEGER)), { value: Number.MAX_SAFE_INTEGER, bytesRead: 8 });
  const stream = Uint8Array.of(0x05, 0xac, 0x02, 0x7f);
  assert.deepEqual(decodeVarint(stream), { value: 5, bytesRead: 1 });
  assert.deepEqual(decodeVarint(stream, 1), { value: 300, bytesRead: 2 });
  assert.deepEqual(decodeVarint(stream, 3), { value: 127, bytesRead: 1 });
  assert.deepEqual(decodeVarint(Uint8Array.of(0)), { value: 0, bytesRead: 1 });
  throwsAll([[0xff, 0x00], [0x81, 0x80, 0x00], [0x80], [0xff, 0xff], [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01],
    [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x10]], bytes => decodeVarint(Uint8Array.from(bytes)), CodecError);
  assert.throws(() => decodeVarint(Uint8Array.of(1), 1), CodecError);
  assert.throws(() => decodeVarint(new Uint8Array(0)), CodecError);
});

test('codec: crc32 check value and single-bit changes', () => {
  assert.equal(crc32(utf8('123456789')), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
  assert.equal(crc32(utf8('The quick brown fox jumps over the lazy dog')), 0x414fa339);
  const data = utf8('payload');
  const flipped = Uint8Array.from(data);
  flipped[3] ^= 1;
  assert.notEqual(crc32(flipped), crc32(data));
  assert.ok(crc32(flipped) >= 0);
});

test('codec: TLV frames with no records, large tags, empty values and copied output', () => {
  const empty = encodeTlvFrame([]);
  assert.deepEqual(empty, frameOf([]));
  assert.deepEqual(decodeTlvFrame(empty), []);
  assert.deepEqual(encodeTlvFrame([{ tag: 1, value: Uint8Array.of(0xaa) }]), frameOf([1, 1, 0xaa]));
  const long = Uint8Array.from({ length: 200 }, (_, i) => i);
  const records = [{ tag: Number.MAX_SAFE_INTEGER, value: new Uint8Array(0) }, { tag: 0, value: long }, { tag: 300, value: utf8('x') }];
  const frame = encodeTlvFrame(records);
  assert.ok(plain(frame));
  assert.deepEqual(Array.from(frame.subarray(0, 4)), [0x54, 0x4c, 0x56, 0x01]);
  assert.deepEqual(decodeTlvFrame(frame), records);
  const fromBuffer = Buffer.from(frame);
  const decoded = decodeTlvFrame(fromBuffer);
  assert.ok(decoded.every(record => plain(record.value)));
  fromBuffer.fill(0);
  assert.deepEqual(decoded[1].value, long);
  throwsAll([{ tag: -1, value: long }, { tag: 1.5, value: long }, { tag: '1', value: long }, { tag: 2 ** 53, value: long },
    { tag: 1, value: [1, 2] }, null], record => encodeTlvFrame([record]), CodecError);
});

test('codec: bad frames and wrong argument types', () => {
  const frame = encodeTlvFrame([{ tag: 7, value: utf8('abc') }]);
  assert.throws(() => decodeTlvFrame(frame.subarray(0, 7)), CodecError);
  const version = Uint8Array.from(frame);
  version[3] = 0x02;
  assert.throws(() => decodeTlvFrame(version), CodecError);
  const magic = Uint8Array.from(frame);
  magic[0] = 0x55;
  assert.throws(() => decodeTlvFrame(magic), CodecError);
  const corrupt = Uint8Array.from(frame);
  corrupt[5] ^= 0x01;
  assert.throws(() => decodeTlvFrame(corrupt), CodecError);
  throwsAll([[1, 5, 0xaa], [0x80], [1], [1, 0x80]], payload => decodeTlvFrame(frameOf(payload)), CodecError);
  const typeCases = [() => encodeBase32('abc'), () => encodeBase32([1]), () => decodeBase32(5), () => encodeBase32(frame, null),
    () => encodeBase32(frame, { padding: 'no' }), () => decodeBase32('', { ignoreCase: 1 }), () => encodeVarint('1'),
    () => decodeTlvFrame(Array.from(frame)), () => encodeTlvFrame({}), () => crc32('x'), () => encodeBase64Url(null), () => decodeBase64Url(1)];
  for (const run of typeCases) assert.throws(run, TypeError, String(run));
  const rangeCases = [() => encodeVarint(-1), () => encodeVarint(1.5), () => encodeVarint(2 ** 53), () => encodeVarint(NaN),
    () => decodeVarint(frame, -1), () => decodeVarint(frame, 1.5), () => decodeVarint(frame, '0')];
  for (const run of rangeCases) assert.throws(run, RangeError, String(run));
  const error = (() => { try { decodeBase64Url('a'); } catch (caught) { return caught; } })();
  assert.ok(error instanceof CodecError && error instanceof Error);
  assert.equal(error.name, 'CodecError');
});

// Cache
const clock = (start = 0) => {
  const state = { time: start };
  state.now = () => state.time;
  return state;
};

test('cache: byte sizes, the byte budget and values that are too large', () => {
  const t = clock();
  const cache = createCache({ maxBytes: 10, now: t.now });
  cache.set('a', 'é😀');
  assert.equal(cache.stats().currentBytes, 6);
  cache.set('b', new Uint8Array(4));
  assert.equal(cache.stats().currentBytes, 10);
  cache.set('c', 1);
  assert.deepEqual(cache.keys(), ['c']);
  assert.deepEqual([cache.stats().currentBytes, cache.stats().evictions], [8, 2]);
  assert.throws(() => cache.set('c', 'x'.repeat(11)), CacheError);
  assert.equal(cache.peek('c'), 1);
  cache.set('o', { k: 'v' });
  assert.deepEqual([cache.keys(), cache.stats().currentBytes], [['o'], 9]);
  cache.set('n', null).set('u', undefined);
  assert.equal(cache.stats().currentBytes, 9);
  cache.set('t', true);
  assert.deepEqual(cache.keys(), ['t', 'u', 'n']);
  const circular = {};
  circular.self = circular;
  for (const value of [circular, 10n, () => 1, Symbol('s')]) assert.throws(() => createCache().set('k', value), CacheError);
  throwsAll([-1, 1.5, '3', NaN], size => createCache({ sizeOf: () => size }).set('k', 1), CacheError);
  const fixed = createCache({ maxBytes: 5, sizeOf: () => 3 });
  fixed.set('a', 'long text').set('b', 'x');
  assert.deepEqual(fixed.keys(), ['b']);
});

test('cache: writes first drop expired entries, and overwriting moves a key to the front', () => {
  const t = clock();
  const cache = createCache({ now: t.now, defaultTtlMs: 100 });
  cache.set('a', 1).set('b', 2, { ttlMs: null });
  t.time = 99;
  assert.equal(cache.peek('a'), 1);
  t.time = 100;
  assert.equal(cache.stats().size, 2);
  cache.set('c', 3);
  assert.deepEqual(cache.stats(), { size: 2, currentBytes: 16, hits: 0, misses: 0, evictions: 0, expirations: 1 });
  assert.deepEqual(cache.keys(), ['c', 'b']);
  const lru = createCache({ maxEntries: 2, now: t.now });
  lru.set('x', 1).set('y', 2).set('x', 10);
  assert.deepEqual(lru.keys(), ['x', 'y']);
  lru.set('z', 3);
  assert.deepEqual(lru.keys(), ['z', 'x']);
  assert.equal(lru.peek('x'), 10);
  assert.equal(lru.stats().evictions, 1);
  assert.equal(lru.set('w', 1), lru);
});

test('cache: touchOnGet false, a read-only peek, and has or delete on expired keys', () => {
  const t = clock();
  const still = createCache({ maxEntries: 2, touchOnGet: false, now: t.now });
  still.set('a', 1).set('b', 2);
  assert.equal(still.get('a'), 1);
  still.set('c', 3);
  assert.deepEqual(still.keys(), ['c', 'b']);
  const moving = createCache({ maxEntries: 2, now: t.now });
  moving.set('a', 1).set('b', 2);
  moving.get('a');
  moving.set('c', 3);
  assert.deepEqual(moving.keys(), ['c', 'a']);
  const peeking = createCache({ maxEntries: 2, now: t.now });
  peeking.set('a', 1).set('b', 2, { ttlMs: 10 });
  assert.equal(peeking.peek('a'), 1);
  t.time = 10;
  assert.equal(peeking.peek('b'), undefined);
  assert.deepEqual(peeking.stats(), { size: 2, currentBytes: 16, hits: 0, misses: 0, evictions: 0, expirations: 0 });
  peeking.set('c', 3);
  assert.deepEqual(peeking.keys(), ['c', 'a']);
  const timed = createCache({ now: t.now, defaultTtlMs: 5 });
  timed.set('x', 1).set('y', 2).set('z', 3, { ttlMs: null });
  t.time = 15;
  assert.equal(timed.has('x'), false);
  assert.equal(timed.delete('y'), false);
  assert.equal(timed.delete('z'), true);
  assert.equal(timed.delete('z'), false);
  assert.deepEqual(timed.stats(), { size: 0, currentBytes: 0, hits: 0, misses: 0, evictions: 0, expirations: 2 });
});

test('cache: getOrSet keeps undefined, leaves nothing when the loader throws, and ttlMs null never expires', () => {
  const t = clock();
  const cache = createCache({ now: t.now, defaultTtlMs: 10 });
  let calls = 0;
  const nothing = () => { calls += 1; return undefined; };
  assert.equal(cache.getOrSet('u', nothing), undefined);
  assert.equal(cache.getOrSet('u', nothing), undefined);
  assert.equal(calls, 1);
  assert.deepEqual([cache.stats().hits, cache.stats().misses], [1, 1]);
  assert.throws(() => cache.getOrSet('bad', () => { throw new Error('boom'); }), /boom/);
  assert.equal(cache.has('bad'), false);
  assert.equal(cache.getOrSet('forever', () => 'v', { ttlMs: null }), 'v');
  t.time = 1e9;
  assert.equal(cache.get('forever'), 'v');
  assert.equal(cache.getOrSet('u', () => 'fresh'), 'fresh');
  assert.equal(cache.peek('u'), 'fresh');
  assert.deepEqual(cache.stats(), { size: 2, currentBytes: 6, hits: 2, misses: 4, evictions: 0, expirations: 1 });
  assert.throws(() => cache.getOrSet('k', 'value'), TypeError);
});

test('cache: keys and entries run from most to least recent, stats is a copy and clear keeps the counters', () => {
  const t = clock();
  const cache = createCache({ now: t.now });
  cache.set('a', 1).set('b', 2).set('c', 3, { ttlMs: 5 });
  cache.get('a');
  cache.get('missing');
  assert.deepEqual(cache.keys(), ['a', 'c', 'b']);
  assert.deepEqual(cache.entries(), [['a', 1], ['c', 3], ['b', 2]]);
  const keys = cache.keys();
  keys.push('zz');
  const stats = cache.stats();
  stats.hits = 100;
  assert.deepEqual(cache.stats(), { size: 3, currentBytes: 24, hits: 1, misses: 1, evictions: 0, expirations: 0 });
  t.time = 5;
  assert.deepEqual(cache.entries(), [['a', 1], ['b', 2]]);
  assert.equal(cache.stats().expirations, 1);
  assert.equal(cache.prune(), 0);
  cache.clear();
  assert.deepEqual(cache.stats(), { size: 0, currentBytes: 0, hits: 1, misses: 1, evictions: 0, expirations: 1 });
  assert.deepEqual(cache.keys(), []);
  throwsAll([null, 5, { touchOnGet: 1 }, { now: 5 }, { sizeOf: 5 }], options => createCache(options), TypeError);
  throwsAll([{ maxEntries: 0 }, { maxBytes: 1.5 }, { maxEntries: -1 }, { maxEntries: '2' }, { defaultTtlMs: 0 }, { defaultTtlMs: Infinity }],
    options => createCache(options), RangeError);
  assert.throws(() => cache.set(1, 1), TypeError);
  assert.throws(() => cache.get(null), TypeError);
  assert.throws(() => cache.set('', 1), CacheError);
  throwsAll([0, -5, NaN, '5'], ttlMs => cache.set('a', 1, { ttlMs }), RangeError);
  const error = (() => { try { cache.set('', 1); } catch (caught) { return caught; } })();
  assert.ok(error instanceof CacheError && error instanceof Error);
  assert.equal(error.name, 'CacheError');
});

test('cache: snapshots drop expired entries, keep the order and are all-or-nothing', () => {
  const t = clock();
  const source = createCache({ now: t.now });
  source.set('a', 1, { ttlMs: 50 }).set('b', 2).set('c', 3, { ttlMs: 10 }).set('d', 4);
  source.get('a');
  t.time = 20;
  const snapshot = source.exportState();
  assert.deepEqual(snapshot, { exportedAt: 20, entries: [{ key: 'a', value: 1, expiresAt: 50 }, { key: 'd', value: 4, expiresAt: null },
    { key: 'b', value: 2, expiresAt: null }] });
  assert.equal(source.stats().expirations, 1);
  t.time = 30;
  const small = createCache({ maxEntries: 2, now: t.now });
  small.importState(snapshot);
  assert.deepEqual(small.keys(), ['a', 'd']);
  assert.deepEqual([small.stats().evictions, small.stats().expirations], [0, 0]);
  t.time = 60;
  const later = createCache({ maxEntries: 2, now: t.now });
  later.set('old', 0);
  later.importState(snapshot);
  assert.deepEqual(later.keys(), ['d', 'b']);
  assert.deepEqual([later.stats().evictions, later.stats().expirations], [0, 0]);
  const guarded = createCache({ maxBytes: 8, now: t.now });
  guarded.set('keep', 1);
  const bad = [null, {}, { entries: 'x' }, { entries: [{ key: 'x', value: 1, expiresAt: null }, { key: '', value: 1, expiresAt: null }] },
    { entries: [{ key: 'x', value: 1 }] }, { entries: [{ key: 'x', value: 1, expiresAt: 'soon' }] },
    { entries: [{ key: 'x', value: 1, expiresAt: null }, { key: 'x', value: 2, expiresAt: null }] },
    { entries: [{ key: 'x', value: 1, expiresAt: null }, { key: 'y', value: 'too long!', expiresAt: null }] }];
  throwsAll(bad, snap => guarded.importState(snap), CacheError);
  assert.deepEqual(guarded.entries(), [['keep', 1]]);
});

// Schema
const brief = result => result.errors.map(error => [error.path, error.keyword]);
const ref = name => ({ $ref: `#/$defs/${name}` });

test('schema: compile errors for unknown keywords, reversed ranges, bad regexes, refs and cycles', () => {
  throwsAll([{ foo: 1 }, { minLength: 5, maxLength: 2 }, { minimum: 3, maximum: 1 }, { minItems: 2, maxItems: 1 },
    { minProperties: 3, maxProperties: 1 }, { pattern: '(' }, { pattern: /a/ }, { $ref: '#/$defs/missing' }, { $defs: { x: {} }, $ref: '#/definitions/x' },
    { $defs: { a: ref('a') } }, { $defs: { a: { allOf: [ref('b')] }, b: { not: ref('a') } } }, { $defs: { a: { anyOf: [{ type: 'null' }, ref('a')] } } },
    { properties: { x: { $defs: {} } } }, { type: 'float' }, { type: [] }, { type: ['string', 'string'] }, { minLength: -1 }, { minLength: 1.5 },
    { enum: [] }, { required: ['a', 'a'] }, { required: 'a' }, { multipleOf: 0 }, { uniqueItems: 'yes' }, { items: 5 }, { items: [] },
    { additionalProperties: 'no' }, { allOf: [] }, { oneOf: {} }, { minimum: Infinity }, { properties: [] }, { $defs: { '1bad': {} } },
    { not: { nope: true } }], schema => compileSchema(schema), SchemaError);
  throwsAll([null, [], 'x', 5], schema => compileSchema(schema), TypeError);
  assert.throws(() => validate(null, 1), TypeError);
  const tree = { $defs: { node: { type: 'object', required: ['v'], properties: { v: { type: 'integer' }, kids: { type: 'array', items: ref('node') } } } },
    $ref: '#/$defs/node' };
  const check = compileSchema(tree);
  assert.equal(check.validate({ v: 1, kids: [{ v: 2, kids: [] }, { v: 3 }] }).valid, true);
  assert.deepEqual(brief(check.validate({ v: 1, kids: [{ v: 2, kids: [{ v: 'x' }] }] })), [['/kids/0/kids/0/v', 'type']]);
  const list = { $defs: { item: { type: 'object', properties: { next: { anyOf: [{ type: 'null' }, ref('item')] } } } }, allOf: [ref('item')] };
  assert.equal(validate(list, { next: { next: { next: null } } }).valid, true);
  assert.equal(validate(list, { next: { next: 5 } }).valid, false);
  const error = (() => { try { compileSchema({ bogus: true }); } catch (caught) { return caught; } })();
  assert.ok(error instanceof SchemaError && error instanceof Error);
  assert.equal(error.name, 'SchemaError');
});

test('schema: nested properties and items report escaped pointer paths', () => {
  const schema = { properties: { 'a/b': { items: { type: 'number' } }, 'c~d': { properties: { e: { maximum: 3 } } } } };
  const result = validate(schema, { 'a/b': [1, 'x'], 'c~d': { e: 5 } });
  assert.equal(result.valid, false);
  assert.deepEqual(brief(result), [['/a~1b/1', 'type'], ['/c~0d/e', 'maximum']]);
  assert.ok(result.errors.every(error => typeof error.message === 'string' && error.message.length > 0));
  assert.deepEqual(Object.keys(result.errors[0]).sort(), ['keyword', 'message', 'path']);
  assert.deepEqual(validate({ items: { minimum: 0 } }, 'not an array'), { valid: true, errors: [] });
});

test('schema: additionalProperties, property counts and own keys only', () => {
  const closed = { properties: { a: {} }, additionalProperties: false };
  assert.deepEqual(brief(validate(closed, { z: 1, a: 1, b: 2 })), [['', 'additionalProperties'], ['', 'additionalProperties']]);
  assert.deepEqual(brief(validate({ properties: { a: {} }, additionalProperties: { type: 'number' } }, { a: 'x', z: 'y', n: 1 })), [['/z', 'type']]);
  assert.deepEqual(brief(validate({ minProperties: 2 }, { a: 1 })), [['', 'minProperties']]);
  assert.deepEqual(brief(validate({ maxProperties: 1 }, { a: 1, b: 2 })), [['', 'maxProperties']]);
  assert.deepEqual(brief(validate({ required: ['toString'] }, {})), [['', 'required']]);
  assert.equal(validate({ properties: { constructor: { type: 'string' } } }, {}).valid, true);
  assert.equal(validate({ type: 'object' }, new Date(0)).valid, false);
  assert.equal(validate({ type: 'object' }, Object.create(null)).valid, true);
});

test('schema: allOf, anyOf, oneOf, not and multipleOf', () => {
  assert.deepEqual(brief(validate({ allOf: [{ minimum: 5 }, { multipleOf: 2 }] }, 3)), [['', 'minimum'], ['', 'multipleOf']]);
  const either = { anyOf: [{ type: 'string' }, { type: 'integer' }] };
  assert.deepEqual(brief(validate(either, 1.5)), [['', 'anyOf']]);
  assert.equal(validate(either, 'x').valid, true);
  const one = { oneOf: [{ type: 'number' }, { type: 'integer' }] };
  assert.deepEqual(brief(validate(one, 2)), [['', 'oneOf']]);
  assert.equal(validate(one, 2.5).valid, true);
  assert.deepEqual(brief(validate(one, 'x')), [['', 'oneOf']]);
  assert.deepEqual(brief(validate({ not: { type: 'null' } }, null)), [['', 'not']]);
  assert.equal(validate({ not: { type: 'null' } }, 0).valid, true);
  assert.equal(validate({ multipleOf: 0.1 }, 0.3).valid, true);
  assert.equal(validate({ multipleOf: 0.01 }, 1.13).valid, true);
  assert.deepEqual(brief(validate({ multipleOf: 0.1 }, 0.35)), [['', 'multipleOf']]);
});

test('schema: every error is collected, a failed type skips its own keywords, and errors are sorted', () => {
  const schema = { type: 'string', minLength: 10, pattern: '^z', const: 'abc', anyOf: [{ type: 'string' }] };
  assert.deepEqual(brief(validate(schema, 5)), [['', 'anyOf'], ['', 'const'], ['', 'type']]);
  const shape = { required: ['z', 'c'], properties: { b: { type: 'number' }, a: { items: { type: 'number' }, maxItems: 1 } } };
  const result = validate(shape, { b: 'x', a: [1, 'y'] });
  assert.deepEqual(brief(result), [['', 'required'], ['', 'required'], ['/a', 'maxItems'], ['/a/1', 'type'], ['/b', 'type']]);
  assert.ok(result.errors[0].message.includes('c') && result.errors[1].message.includes('z'));
  assert.deepEqual(brief(validate({ type: ['string', 'null'], maxLength: 1, minimum: 5 }, 'abc')), [['', 'maxLength']]);
});

test('schema: const and enum compare deeply with -0 equal to 0; NaN and Infinity are not numbers', () => {
  assert.equal(validate({ const: 0 }, -0).valid, true);
  assert.equal(validate({ const: { a: 1, b: [2] } }, { b: [2], a: 1 }).valid, true);
  assert.deepEqual(brief(validate({ const: { a: 1 } }, { a: 1, b: 2 })), [['', 'const']]);
  assert.equal(validate({ enum: [{ a: [1] }, 'x'] }, { a: [1] }).valid, true);
  assert.deepEqual(brief(validate({ enum: [{ a: [1] }, 'x'] }, { a: [1, 2] })), [['', 'enum']]);
  assert.deepEqual(brief(validate({ type: 'number' }, NaN)), [['', 'type']]);
  assert.deepEqual(brief(validate({ type: 'number' }, Infinity)), [['', 'type']]);
  assert.equal(validate({ minimum: 0 }, -Infinity).valid, true);
  assert.equal(validate({ type: 'integer' }, 1.0).valid, true);
  assert.deepEqual(brief(validate({ type: 'integer' }, 1.5)), [['', 'type']]);
  assert.equal(validate({ type: ['null', 'integer'] }, null).valid, true);
  assert.equal(compileSchema({ uniqueItems: true }).validate([0, -0]).valid, false);
});

// Color
test('color: hex lengths, spacing and case, and malformed rgb values', () => {
  assert.deepEqual(parseColor('#0af'), { r: 0, g: 170, b: 255, a: 1 });
  assert.deepEqual(parseColor('#0AF8'), { r: 0, g: 170, b: 255, a: 0.5333 });
  assert.deepEqual(parseColor('#00AAFF'), { r: 0, g: 170, b: 255, a: 1 });
  assert.deepEqual(parseColor('  #00aaff80\t'), { r: 0, g: 170, b: 255, a: 0.502 });
  assert.deepEqual(parseColor(' RGBA( 10 , 20,30, .5 ) '), { r: 10, g: 20, b: 30, a: 0.5 });
  assert.deepEqual(parseColor('Rgb(1,2,3,1.00)'), { r: 1, g: 2, b: 3, a: 1 });
  assert.deepEqual(parseColor('rgba(1,2,3)'), { r: 1, g: 2, b: 3, a: 1 });
  throwsAll(['#ab', '#abcde', '#abcdefg', '#ggg', 'abc', 'rgb(1.5, 2, 3)', 'rgb(10%, 20%, 30%)', 'rgb(256, 0, 0)', 'rgb(-1, 0, 0)',
    'rgb(1, 2)', 'rgb(1, 2, 3, 4, 5)', 'rgba(1, 2, 3, 1.5)', 'rgba(1, 2, 3, 50%)', 'rgba(1, 2, 3, 0.)', 'rgb(1 2 3)', 'red',
    'hsl(10, 50, 50%)', 'hsl(10, 101%, 50%)', 'hsl(1e2, 50%, 50%)', ''], parseColor, ColorError);
  assert.throws(() => parseColor(5), TypeError);
  assert.throws(() => parseColor(null), TypeError);
});

test('color: hue wrapping, greys and the three hex alpha modes', () => {
  assert.deepEqual(parseColor('hsl(-120, 100%, 50%)'), { r: 0, g: 0, b: 255, a: 1 });
  assert.deepEqual(parseColor('HSLA(480,50%,25%,0.25)'), { r: 32, g: 96, b: 32, a: 0.25 });
  assert.deepEqual(hslToRgb({ h: 720, s: 100, l: 50 }), { r: 255, g: 0, b: 0, a: 1 });
  assert.deepEqual(rgbToHsl('#808080'), { h: 0, s: 0, l: 50, a: 1 });
  assert.deepEqual(rgbToHsl({ r: 255, g: 0, b: 4, a: 0.5 }), { h: 359, s: 100, l: 50, a: 0.5 });
  assert.deepEqual(rgbToHsl('#3a7bd5'), { h: 215, s: 65, l: 53, a: 1 });
  assert.deepEqual(hslToRgb({ h: 210, s: 65, l: 53 }), { r: 57, g: 135, b: 213, a: 1 });
  assert.equal(formatHex('#0AF8'), '#00aaff88');
  assert.equal(formatHex('#0af8', { alpha: 'never' }), '#00aaff');
  assert.equal(formatHex('#0af', { alpha: 'always' }), '#00aaffff');
  assert.equal(formatHex({ r: 1, g: 2, b: 3, a: 0.999 }), '#010203');
  assert.equal(formatHex({ r: 1, g: 2, b: 3, a: 0.99 }), '#010203fc');
  assert.throws(() => formatHex('#000', { alpha: 'sometimes' }), RangeError);
  assert.equal(formatRgb('#0af8'), 'rgba(0, 170, 255, 0.5333)');
  assert.equal(formatRgb({ r: 1, g: 2, b: 3 }), 'rgb(1, 2, 3)');
  assert.equal(formatHsl('#0af8'), 'hsla(200, 100%, 50%, 0.5333)');
  assert.equal(formatHsl('rgba(255, 0, 0, 0.33333)'), 'hsla(0, 100%, 50%, 0.3333)');
  assert.equal(formatHsl('#808080'), 'hsl(0, 0%, 50%)');
  throwsAll([{ h: 0, s: 101, l: 50 }, { h: 0, s: 50, l: -1 }, { h: NaN, s: 50, l: 50 }, { h: '0', s: 50, l: 50 }, { h: 0, s: 50, l: 50, a: 2 }],
    hslToRgb, ColorError);
  assert.throws(() => hslToRgb('hsl(0, 0%, 0%)'), TypeError);
});

test('color: fully transparent results, stacked layers and mixing', () => {
  assert.deepEqual(compositeOver('rgba(9, 9, 9, 0)', 'rgba(200, 100, 50, 0)'), { r: 0, g: 0, b: 0, a: 0 });
  assert.deepEqual(compositeOver('rgba(255, 255, 255, 0.5)', 'rgba(0, 0, 0, 0.5)'), { r: 170, g: 170, b: 170, a: 0.75 });
  const layered = compositeOver(compositeOver('rgba(0, 0, 255, 0.4)', 'rgba(0, 255, 0, 0.5)'), '#c80000');
  assert.deepEqual(layered, { r: 60, g: 76, b: 102, a: 1 });
  assert.deepEqual(compositeOver('rgba(0, 0, 255, 0.3)', 'rgba(0, 0, 0, 0.3)'), { r: 0, g: 0, b: 150, a: 0.51 });
  assert.deepEqual(mixColors('#000', '#fff'), { r: 128, g: 128, b: 128, a: 1 });
  assert.deepEqual(mixColors('#ff0000', 'rgba(0, 0, 255, 0.2)', 0.25), { r: 191, g: 0, b: 64, a: 0.8 });
  assert.deepEqual(mixColors('#123', '#456', 0), { r: 17, g: 34, b: 51, a: 1 });
  assert.deepEqual(mixColors('#123', '#456', 1), { r: 68, g: 85, b: 102, a: 1 });
  throwsAll([-0.1, 1.1, NaN], weight => mixColors('#000', '#fff', weight), RangeError);
  assert.throws(() => mixColors('#000', '#fff', '0.5'), TypeError);
});

test('color: luminance needs an opaque colour; contrast composites the foreground but needs an opaque background', () => {
  assert.equal(relativeLuminance('#fff'), 1);
  assert.equal(relativeLuminance('#000'), 0);
  assert.ok(Math.abs(relativeLuminance('#808080') - 0.21586050011389923) < 1e-12);
  assert.ok(Math.abs(relativeLuminance({ r: 8, g: 8, b: 8 }) - 8 / 255 / 12.92) < 1e-15);
  assert.throws(() => relativeLuminance('rgba(0, 0, 0, 0.5)'), ColorError);
  assert.equal(contrastRatio('rgba(0, 0, 0, 0.5)', '#ffffff'), 3.95);
  assert.equal(contrastRatio('#777', '#fff'), 4.48);
  assert.equal(contrastRatio('#fff', '#777'), 4.48);
  assert.equal(contrastRatio('#5a5', '#5a5'), 1);
  assert.throws(() => contrastRatio('#000', 'rgba(255, 255, 255, 0.9)'), ColorError);
  assert.throws(() => meetsWcag('#000', '#ffffff80'), ColorError);
});

test('color: WCAG thresholds use the unrounded ratio', () => {
  const white = '#ffffff';
  const nearAa = 'rgb(0, 133, 128)';
  assert.equal(contrastRatio(nearAa, white), 4.5);
  assert.equal(meetsWcag(nearAa, white), false);
  assert.equal(meetsWcag(nearAa, white, { level: 'AAA', largeText: true }), false);
  assert.equal(meetsWcag('rgb(29, 132, 128)', white), true);
  assert.equal(meetsWcag('rgb(29, 132, 128)', white, { level: 'AAA', largeText: true }), true);
  const nearLarge = 'rgb(11, 169, 128)';
  assert.equal(contrastRatio(nearLarge, white), 3);
  assert.equal(meetsWcag(nearLarge, white, { largeText: true }), false);
  assert.equal(meetsWcag('rgb(5, 169, 128)', white, { largeText: true }), true);
  assert.equal(meetsWcag('rgb(5, 169, 128)', white), false);
  const nearAaa = 'rgb(12, 96, 128)';
  assert.equal(contrastRatio(nearAaa, white), 7);
  assert.equal(meetsWcag(nearAaa, white, { level: 'AAA' }), false);
  assert.equal(meetsWcag(nearAaa, white), true);
  assert.equal(meetsWcag('rgb(11, 96, 128)', white, { level: 'AAA' }), true);
  assert.throws(() => meetsWcag('#000', white, { level: 'A' }), RangeError);
  assert.throws(() => meetsWcag('#000', white, { level: 'aa' }), RangeError);
  assert.throws(() => meetsWcag('#000', white, { largeText: 'yes' }), TypeError);
});

test('color: pickReadableText keeps the first of equal candidates and checks its inputs', () => {
  assert.deepEqual(pickReadableText('#ffffff', ['#777', '#000000', { r: 0, g: 0, b: 0 }]), { color: '#000000', ratio: 21 });
  assert.deepEqual(pickReadableText('#000', [{ r: 255, g: 255, b: 255, a: 1 }, '#fff']), { color: { r: 255, g: 255, b: 255, a: 1 }, ratio: 21 });
  assert.deepEqual(pickReadableText('#fff', ['rgba(0, 0, 0, 0.5)', '#777']), { color: '#777', ratio: 4.48 });
  assert.throws(() => pickReadableText('#fff', []), ColorError);
  assert.throws(() => pickReadableText('#fff', '#000'), TypeError);
  assert.throws(() => pickReadableText('rgba(0, 0, 0, 0.5)', ['#fff']), ColorError);
  assert.throws(() => pickReadableText('#fff', ['#000', 'nope']), ColorError);
  throwsAll([{ r: 256, g: 0, b: 0 }, { r: 1.5, g: 0, b: 0 }, { r: 0, g: 0 }, { r: 0, g: 0, b: 0, a: 1.5 }, { r: 0, g: 0, b: 0, a: NaN },
    { r: '0', g: 0, b: 0 }], color => formatRgb(color), ColorError);
  throwsAll([null, 5, undefined, true], color => formatRgb(color), TypeError);
  assert.equal(formatRgb({ r: -0, g: 0, b: 0, a: -0 }), 'rgba(0, 0, 0, 0)');
  const error = (() => { try { parseColor('nope'); } catch (caught) { return caught; } })();
  assert.ok(error instanceof ColorError && error instanceof Error);
  assert.equal(error.name, 'ColorError');
});
