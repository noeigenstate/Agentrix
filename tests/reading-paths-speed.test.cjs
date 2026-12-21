const { test } = require('node:test');
const assert = require('node:assert/strict');
const v8 = require('node:v8');
const vm = require('node:vm');
// The React the app is built with: the development one records a call stack for thousands of elements a second.
process.env.NODE_ENV = 'production';
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { findLinkCandidates, findPathCandidates } = require('../src/features/terminal/terminal-links.ts');

// The patterns the scan stands for, as they were first written: what they find is the rule. They read the rest of a line
// again from each of its characters, so they are only asked about short text here.
const NAME = String.raw`[\p{L}\p{N}_.@~%$+&=()[\]-]`, LINE = String.raw`(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)?`;
const PATHS = new RegExp(String.raw`(?:[a-z]:[\\/]|[\\/]{2}|~[\\/]|\.{1,2}[\\/]|[\\/]|[a-z\d_@]${NAME}*[\\/])(?:${NAME}+[\\/])*${NAME}*${LINE}`, 'giu');
const FILES = new RegExp(String.raw`(?:[a-z]:[\\/]|[\\/]{2}|[\\/])?(?:${NAME}+[\\/])*${NAME}+\.[a-z][a-z\d]{0,15}${LINE}`, 'giu');
function byPatterns(text, includeDirectories) {
  const links = [];
  const add = (start, end, target) => { if (target.length <= 4096 && !links.some(link => start < link.end && end > link.start)) links.push({ start, end, target }); };
  const looksLikeLink = (value, bareName) => /^(?:https?:\/\/|file:\/\/|www\.)/i.test(value) || /\.[a-z][a-z\d]{0,15}(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)?$/i.test(value)
    || includeDirectories && (/[\\/]/.test(value) || bareName && /^(?:\.{1,2}|~|[\p{L}_][\p{L}\p{N}_.-]*)$/u.test(value));
  const trimmed = (target, pairs) => {
    for (const [open, close] of pairs) while (target.endsWith(close) && target.split(close).length > target.split(open).length) target = target.slice(0, -1);
    return target;
  };
  for (const match of text.matchAll(/\[[^\]\r\n]+\]\(((?:[^()\r\n]|\([^()\r\n]*\))+)\)/g)) {
    const target = match[1].replace(/^<|>$/g, '');
    if (looksLikeLink(target)) add(match.index, match.index + match[0].length, target);
  }
  for (const match of text.matchAll(/(["'`])([^\r\n]+?)\1|[“「‘]([^\r\n]+?)[”」’]/g)) {
    const target = match[2] ?? match[3];
    if (looksLikeLink(target, match[1] === '`')) add(match.index + 1, match.index + match[0].length - 1, target);
  }
  for (const match of text.matchAll(/(?:https?:\/\/|file:\/\/|www\.)[^\s<>"'`，。；！？]+/gi)) {
    const target = trimmed(match[0].replace(/[.,;，。；]+$/, ''), ['()', '[]', '{}']);
    add(match.index, match.index + target.length, target);
  }
  const beside = /[\p{L}\p{N}_~%$+&=./\\-]/u;
  for (const match of text.matchAll(/\(((?:[^()\r\n]|\([^()\r\n]*\))+)\)|\[([^\[\]\r\n]+)\]|（([^（）\r\n]+)）/g)) {
    const target = match[1] ?? match[2] ?? match[3], end = match.index + match[0].length;
    if (match[3] === undefined && (beside.test(text[match.index - 1] || '') || beside.test(text[end] || ''))) continue;
    if (looksLikeLink(target)) add(match.index + 1, end - 1, target);
  }
  if (includeDirectories) for (const match of text.matchAll(PATHS)) {
    const target = trimmed(match[0].replace(/[.,;]+$/, ''), ['()', '[]']);
    if (target.length > 1 || target === '/') add(match.index, match.index + target.length, target);
  }
  for (const match of text.matchAll(FILES)) {
    let target = match[0], start = match.index;
    const closing = { '(': ')', '[': ']' };
    while (closing[target[0]] && target.split(target[0]).length > target.split(closing[target[0]]).length) { target = target.slice(1); start++; }
    add(start, match.index + match[0].length, target);
  }
  return links.sort((a, b) => a.start - b.start);
}

const PIECES = ['a', 'Z', '7', '_', '@', '字', '项目', '\u{20BB7}', '😀', '\u0345', 'ſ', '\u212a', '\ud840', '.', '..', '~', '-', '$', ':', ':12', ':12:3', '#L4C2',
  '/', '\\', '//', 'C:\\', 'c:/', './', '../',
  '~/', '.md', '.ts', '.html', 'src/', 'docs', 'App.tsx',
  'a.abcdefghijklmnopqrstu', '(', ')', '[', ']', '](', '[x](', '（', '）', '"', "'", '`', '“', '”', '「', '」', '<', '>', '{', '}', ' ', '，', '。', ';', ',',
  '\n', '\r', 'https://', 'file://', 'www.', 'http://a.b/c'];
test('the scan finds every path, link and line number its patterns find, at the same places, in the terminal and the reading view', () => {
  let seed = 20261217, found = 0;
  const pick = count => (seed = seed * 48271 % 2147483647) % count;
  for (let round = 0; round < 40_000; round++) {
    const text = Array.from({ length: 1 + pick(14) }, () => PIECES[pick(PIECES.length)]).join('');
    for (const directories of [false, true]) {
      const links = findLinkCandidates(text, directories);
      assert.deepEqual(links, byPatterns(text, directories), JSON.stringify(text));
      found += links.length;
    }
  }
  assert.ok(found > 60_000, `${found} links compared`);
});

// Time is only ever compared with time on the same machine: ten times the text may take some ten times as long, never a hundred.
// The runs start on a heap just collected, so no collection of what came before falls in them; the first, slowed by the
// emptied heap, is outrun by the others. On macOS they are timed by the thread's own CPU time, which other processes keeping a
// busy runner's cores do not stretch; elsewhere that time may be counted in scheduler ticks (15.6 ms on Windows), too
// coarse for a run of a millisecond, and the wall clock times them.
v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc');
const cpu = () => { const { user, system } = process.threadCpuUsage(); return (user + system) / 1000; };
const clock = process.platform === 'darwin' ? cpu : () => performance.now();
const best = (runs, work) => {
  gc();
  return Math.min(...Array.from({ length: runs }, () => { const from = clock(); work(); return clock() - from; }));
};
test('a 2,900-character label is scanned many times faster than its patterns read it', t => {
  const label = `flowchart LR\nA[${'长标签文字'.repeat(580)}] --> B`;
  assert.deepEqual(findPathCandidates(label), []);
  const before = best(3, () => byPatterns(label, true)), now = best(3, () => findPathCandidates(label));
  t.diagnostic(`patterns ${before.toFixed(1)} ms, scan ${now.toFixed(2)} ms`);
  assert.ok(now * 10 < before, `scan ${now} ms, patterns ${before} ms`);
});

const fill = (piece, size) => piece.repeat(Math.ceil(size / piece.length)).slice(0, size);
const shapes = [...PIECES.filter(piece => piece !== '\n'), 'a/', 'a.b/', 'a.b ', 'a:1/', '[a](b', '[a](b(c)', '[[a](b) ', '((a)',
  '(a.b) ', '[a.b] ', '"a', '`a`', '“a”', 'a.b:1', 'https://a) ', '字/字.md，', ')(', '"\n']
  .map(piece => [JSON.stringify(piece), size => fill(piece, size)]);
shapes.push(['( then (b)', size => '(' + fill('(b)', size - 1)],
  ['[a]( then [b](c)', size => '[a](' + fill('[b](c)', size - 4)],
  ['https:// then )', size => 'https://' + fill(')', size - 8)],
  ['a/ then .', size => `a/${fill('.', size - 3)}x`], ['[ then ](', size => fill('[', size - 2) + '](']);
test('the scan grows with the length of the text, whatever it holds', t => {
  const slowest = [];
  for (const [name, shape] of shapes) {
    const short = shape(30_000), long = shape(300_000), small = best(5, () => findPathCandidates(short));
    const large = best(3, () => findPathCandidates(long));
    assert.ok(large < small * 50 + 1, `${name}: 30,000 characters ${small.toFixed(2)} ms, 300,000 characters ${large.toFixed(2)} ms`);
    slowest.push([large, name]);
  }
  t.diagnostic(`300,000 characters, slowest: ${slowest.sort((a, b) => b[0] - a[0]).slice(0, 5).map(([ms, name]) => `${name} ${ms.toFixed(1)} ms`).join(', ')}`);
});

// markReadingPaths over a reply whose text nodes hold these words: the text of every element it makes.
function marker(t) {
  stubGlobals(t, { NodeFilter: { SHOW_TEXT: 4 }, document: {
    createDocumentFragment: () => ({ parts: [], append(part) { this.parts.push(part); } }), createElement: () => ({ dataset: {} }) } });
  const { markReadingPaths } = rendererLoader({ './platform': {}, './i18n': { t: text => text }, './file-popup.ts': {},
    './reply-links.ts': { isPicture: () => false, isGeneratedPicture: () => false } })('src/features/reading/reading-paths.ts');
  return (texts, short = false, links = []) => {
    const names = [], nodes = texts.map(data => ({ data, parentElement: { tagName: 'P', closest: () => null }, replaceWith: ({ parts }) => {
      assert.equal(parts.map(part => part.title?.includes('\n') ? part.title.split('\n')[0] : part.textContent ?? part).join(''), data, 'no word is lost');
      for (const part of parts) if (part.dataset) names.push(part.textContent);
    } }));
    document.createTreeWalker = () => { let at = -1; return { get currentNode() { return nodes[at]; }, nextNode: () => ++at < nodes.length }; };
    markReadingPaths({ querySelectorAll: () => links }, short);
    return names;
  };
}

test('a reply of nothing but paths has 2,000 marked and the rest left as words; slashes and dots alone are no path', t => {
  const mark = marker(t);
  assert.deepEqual(mark(['见 / 和 // 和 ../ 或 ./ 、`..`、`/` 与 \\\\ ；a/ ~/ src/a.ts:12 ../b C:\\ /x']), ['a/', '~/', 'src/a.ts:12', '../b', 'C:\\', '/x']);
  assert.equal(mark(['a/b '.repeat(5000)]).length, 2000);
  assert.equal(mark(Array(5000).fill('见 a/b 和 c.md')).length, 2000);
  assert.deepEqual(mark(['/', ' . ', '`docs`', 'docs']), ['docs']);
  assert.deepEqual(mark(['/ '.repeat(150_000) + 'a.md']), ['a.md'], 'what is no path takes no place of one');
  const links = Array.from({ length: 2100 }, () => ({ getAttribute: () => 'docs/a.md', dataset: {} }));
  assert.deepEqual(mark(['a.md'], false, links), []);
  assert.equal(links.filter(link => link.dataset.readingPath).length, 2000);
});

test('300,000 characters of anything are marked within some 50 ms', t => {
  const mark = marker(t), times = [], yardstick = best(5, () => findPathCandidates('/'.repeat(300_000)));
  const replies = [...shapes.map(([name, shape]) => [name, [shape(300_000)]]), // Each "*,/* " of a reply is a text node of its own.
    ...['/', ',/', 'a/b', '.', '字'].map(word => [`60,000 nodes of ${word}`, Array(60_000).fill(word)])];
  for (const [name, texts] of replies) {
    let made;
    const ms = best(3, () => { made = mark(texts).length; });
    assert.ok(made <= 2000, `${name}: ${made} elements`);
    times.push([ms, name]);
  }
  times.sort((a, b) => b[0] - a[0]);
  t.diagnostic(`slowest: ${times.slice(0, 5).map(([ms, name]) => `${name} ${ms.toFixed(1)} ms`).join(', ')}; the scan of 300,000 slashes ${yardstick.toFixed(1)} ms`);
  assert.ok(times[0][0] < Math.max(50, yardstick * 6), times[0].join(' ms: '));
});

// PathText shows a long reply's words until its Markdown is ready, with the same paths markReadingPaths marks in it.
test('a long reply waiting for its layout marks the same paths, 2,000 at most, within some 50 ms', t => {
  const { PathText } = rendererLoader({ './platform': {}, './i18n': { t: text => text }, './file-popup.ts': {} }, /\/reading-paths$/)('src/features/reading/PathText.tsx');
  const render = text => renderToStaticMarkup(createElement(PathText, { text }));
  const paths = html => Array.from(html.matchAll(/<span data-reading-path="([^"]*)"/g), match => match[1]);
  const words = '见 / 和 // 和 ../ 或 `..` ；a/ ~/ src/a.ts:12 ../b C:\\ /x 与 docs/图.png', html = render(words);
  assert.deepEqual(paths(html), ['a/', '~/', 'src/a.ts:12', '../b', 'C:\\', '/x', 'docs/图.png']);
  assert.deepEqual(paths(html), marker(t)([words]));
  assert.equal(html.replace(/<[^>]+>/g, ''), words, 'no word is lost');
  assert.equal(paths(render('/ '.repeat(150_000) + 'a.md')).join(), 'a.md', 'what is no path takes no place of one');
  const times = [], yardstick = best(5, () => findPathCandidates('/'.repeat(300_000)));
  for (const [name, shape] of shapes) {
    const text = shape(300_000);
    let shown;
    const ms = best(3, () => { shown = render(text); }), made = paths(shown).length;
    assert.ok(made <= 2000, `${name}: ${made} elements`);
    times.push([ms, name]);
  }
  times.sort((a, b) => b[0] - a[0]);
  t.diagnostic(`slowest: ${times.slice(0, 5).map(([ms, name]) => `${name} ${ms.toFixed(1)} ms`).join(', ')}`);
  assert.ok(times[0][0] < Math.max(50, yardstick * 6), times[0].join(' ms: '));
});

test('paths shown short in a role\'s report are cut to their names without reading a long run of slashes again and again', t => {
  const mark = marker(t), shown = text => mark([text], true);
  assert.deepEqual(shown('见 src/a.md、C:\\work\\dir\\、docs/ 和 b.md'), ['a.md', 'dir', 'docs/', 'b.md']);
  const line = slashes => `\`a${'/'.repeat(slashes)}b.md\`\n`.repeat(40), small = best(5, () => shown(line(400))), large = best(3, () => shown(line(4000)));
  t.diagnostic(`40 paths with 4,000 slashes each: ${large.toFixed(1)} ms`);
  assert.ok(large < small * 50 + 1, `400 slashes ${small.toFixed(2)} ms, 4,000 slashes ${large.toFixed(2)} ms`);
});
