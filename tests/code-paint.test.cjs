const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { codeLanguage, replyPainter } = require('../src/features/reading/code-paint.ts');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// The page as the painter reads it: blocks and cells of text nodes, the browser's highlights, and an observer told what is in view.
const textNode = data => ({ nodeType: 3, data });
// A code block's text may stand in several nodes: a path in it is an element of its own.
function block(language, ...parts) {
  const style = new Map(), classes = new Set(), frame = { named: false, querySelector: () => frame.named ? {} : null,
    classList: { contains: name => classes.has(name), toggle: name => classes.delete(name) || classes.add(name) },
    style: { setProperty: (name, value) => style.set(name, value), getPropertyValue: name => style.get(name) ?? '', removeProperty: name => style.delete(name) } };
  const code = { className: `language-${language}`, childNodes: parts.map(textNode), parentElement: { closest: () => null }, closest: () => frame,
    get firstChild() { return this.childNodes[0]; }, get textContent() { return this.childNodes.map(({ data }) => data).join(''); } };
  return { code, pre: code.parentElement, frame, head: () => [classes.has('has-head'), style.get('--code-head')],
    write: more => { code.childNodes[0].data = more; }, rows: () => style.get('--code-rows') };
}
const cell = (...parts) => ({ childNodes: parts.map(textNode), textContent: parts.join('') });
// The module makes one observer for the window, on the first page here: what it does is noted for every page.
const looks = [], unwatched = [];
function page(t) {
  const frames = [], listening = { addEventListener: name => { if (name !== 'selectionchange') heard.add(name); }, removeEventListener: name => heard.delete(name) }, heard = new Set();
  const highlights = new Map(), added = [];
  unwatched.length = 0;
  const painter = replyPainter();
  t.after(() => painter.clear());
  class Highlight extends Set { add(range) { added.push(range); return super.add(range); } }
  stubGlobals(t, {
    Highlight, CSS: { highlights }, NodeFilter: { SHOW_TEXT: 4 }, StaticRange: class { constructor(at) { Object.assign(this, at); } },
    IntersectionObserver: class { constructor(look) { looks.push(look); } observe() {} unobserve(target) { unwatched.push(target); } },
    innerHeight: 1000, window: listening, requestAnimationFrame: run => frames.push(run),
    document: { ...listening, createTreeWalker: box => { let at = -1; return { nextNode: () => ++at < box.childNodes.length, get currentNode() { return box.childNodes[at]; } }; } },
  });
  stubGlobals(t, { getSelection: () => null });
  const reply = { blocks: [], cells: [], querySelectorAll(selector) { return selector.includes('pre > code') ? this.blocks.map(({ code }) => code) : this.cells; } };
  const inked = () => Object.fromEntries([...highlights].map(([name, ranges]) =>
    [name.replace('code-', ''), [...ranges].map(({ startContainer: from, startOffset, endContainer: to, endOffset }) =>
      from === to ? from.data.slice(startOffset, endOffset) : `${from.data.slice(startOffset)}…${to.data.slice(0, endOffset)}`)]).filter(([, words]) => words.length));
  return { painter, reply, heard, frame: () => frames.splice(0).forEach(run => run()), inked, added, unwatched, look: (target, isIntersecting) => looks[0]([{ target, isIntersecting }]) };
}

test('code is colored over its own text: keywords, strings, numbers with the constants, comments; nothing for other words or an unknown language', t => {
  const { painter, reply, inked } = page(t);
  reply.blocks = [block('ts', 'const a = run("x", 1, true); // go'), block('mermaid', 'const a = 1'), block('', 'const a = 1')];
  painter.paint(reply);
  assert.deepEqual(inked(), { keyword: ['const'], string: ['"x"'], number: ['1', 'true'], comment: ['// go'] });
});

test('a word that runs over a path standing in the code as an element of its own is colored from its first letter to its last', t => {
  const { painter, reply, inked, added } = page(t), code = block('ts', "import a from '", './money', "'; // see ", 'src/a.ts', ' now\nlet b');
  reply.blocks = [code];
  painter.paint(reply);
  assert.deepEqual(inked(), { comment: ['// see … now'], keyword: ['import', 'from', 'let'], string: ["'…'"] });
  const before = added.length;
  code.code.childNodes.at(-1).data = ' now\nlet b = 1'; painter.paint(reply);
  assert.equal(added.length, before + 1, 'what stands as it was is marked no second time');
});

test('a block being written marks only what is new in it, and what reads as before is left alone', t => {
  const { painter, reply, inked, added } = page(t), settled = block('ts', 'let b = 2'), growing = block('ts', 'const a = 1;\nlet');
  reply.blocks = [settled, growing];
  painter.paint(reply);
  const before = added.length;
  growing.write('const a = 1;\nlet c = "x'); painter.paint(reply);
  assert.deepEqual(added.slice(before).map(({ startOffset }) => startOffset), [21], 'only the new string');
  painter.paint(reply);
  assert.equal(added.length, before + 1);
  assert.deepEqual(inked(), { keyword: ['let', 'const', 'let'], number: ['2', '1'], string: ['"x'] });
});

test('only blocks in view hold their marks; those of a block or a reply that leaves the page go with it', t => {
  const { painter, reply, inked, look, unwatched } = page(t), [one, two] = reply.blocks = [block('ts', 'let a'), block('ts', 'const b')];
  painter.paint(reply);
  look(one.pre, false);
  assert.deepEqual(inked(), { keyword: ['const'] });
  one.write('let a = 1'); painter.paint(reply);
  assert.deepEqual(inked(), { keyword: ['const'] }, 'written on out of view, it waits');
  look(one.pre, true);
  assert.deepEqual(inked(), { keyword: ['const', 'let'], number: ['1'] });
  reply.blocks = [one]; painter.paint(reply);
  assert.deepEqual([inked(), unwatched], [{ keyword: ['let'], number: ['1'] }, [two.pre]]);
  painter.clear();
  assert.deepEqual([inked(), unwatched.length], [{}, 2]);
});

test('a tall block holds only the marks of its lines near the view, read again before a frame as it grows, is scrolled or is folded', t => {
  const { painter, reply, inked, frame, heard, added } = page(t), source = rows => Array.from({ length: rows }, (_, row) => `let a = ${row}`).join('\n');
  const code = reply.blocks[0] = block('ts', source(1000)), held = () => inked().number ?? [];
  let top = -10_000;
  let folded = false;
  stubGlobals(t, { getComputedStyle: () => ({ lineHeight: '20px' }) });
  code.pre.getBoundingClientRect = () => ({ top, height: folded ? 160 : code.code.textContent.split('\n').length * 20 });
  painter.paint(reply); frame();
  assert.deepEqual([held()[0], held().at(-1), [...heard]], ['485', '565', ['scroll', 'resize']], 'the lines in view, 500 to 550, and 300px on either side');
  const before = added.length;
  top = -10_200; code.write(source(1001)); painter.paint(reply); frame();
  assert.deepEqual([held()[0], added.length], ['485', before], 'a short scroll moves none');
  top = -19_000; code.write(source(1000)); painter.paint(reply); frame();
  assert.deepEqual([held()[0], held().at(-1)], ['935', '999']);
  top = 100; folded = true; painter.look(); frame();
  assert.deepEqual([held()[0], held().at(-1)], ['0', '23'], 'folded to eight lines, only those and 300px more');
  code.write(source(3)); painter.paint(reply);
  assert.deepEqual([held(), heard.size], [['0', '1', '2'], 0], 'a short one holds them all, and nothing listens');
});

test('a diff’s added and removed rows are layers of its frame, one for each run, and go once it is other code', t => {
  const { painter, reply, inked } = page(t), diff = reply.blocks[0] = block('diff', '@@ -1 +1 @@\n same\n-old\n+new\n+more\n\n-gone');
  painter.paint(reply);
  const layer = (color, from, rows) => `linear-gradient(var(--code-${color}) 0 0) 0 ${from}lh / 100% ${rows}lh no-repeat`;
  assert.equal(diff.rows(), [layer('removed', 2, 1), layer('added', 3, 2), layer('removed', 6, 1)].join(', '));
  assert.deepEqual(inked(), { comment: ['@@ -1 +1 @@'], fewer: ['-', '-'], more: ['+', '+'] }, 'its signs in the counts’ colors, its head quiet');
  diff.write('+a\n-b\n'.repeat(201)); painter.paint(reply);
  assert.equal(diff.rows(), undefined, 'too many runs to lay');
  diff.write('+a'); painter.paint(reply);
  diff.code.className = 'language-ts'; painter.paint(reply);
  assert.equal(diff.rows(), undefined);
});

test('with its file in the bar a diff’s rows are laid from the first line shown, after the head, and all of its text stays in the block', t => {
  const { painter, reply } = page(t), source = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new', diff = reply.blocks[0] = block('diff', source);
  diff.frame.named = true; painter.paint(reply);
  assert.deepEqual(diff.head(), [true, '3']);
  assert.match(diff.rows(), /removed\) 0 0\) 0 1lh .*added\) 0 0\) 0 2lh /);
  assert.equal(diff.code.textContent, source, 'what is copied is whole');
  diff.frame.named = false; diff.write(`${source}\n--- a/b.ts\n+++ b/b.ts\n+c`); painter.paint(reply);
  assert.deepEqual(diff.head(), [false, undefined], 'a second file, and every head is shown');
  assert.match(diff.rows(), /removed\) 0 0\) 0 4lh /);
});

test('a cell or a code span that is a count of changed lines and nothing else is colored, a zero grey; other signs are left', t => {
  const { painter, reply, inked } = page(t);
  reply.cells = [cell('+12 −3'), cell('+1,204', ' / ', '-0'), cell('+0 −7'), cell('+5'), cell('-3'), cell('a +1 −2'), cell('2026-12-01'), cell('+1 −2 行'), cell('x+1-2')];
  painter.paint(reply);
  assert.deepEqual(inked(), { more: ['+12', '+1,204'], fewer: ['−3', '−7'], none: ['-0', '+0'] });
});

test('a code block’s language is read whole, c# and c++ included', () => {
  for (const [className, language] of [['language-c#', 'c#'], ['language-c++', 'c++'], ['hljs language-shell-session', 'shell-session'], ['', '']]) {
    assert.equal(codeLanguage({ className }), language);
  }
  assert.equal(codeLanguage(null), '');
  assert.doesNotThrow(() => replyPainter().paint({}), 'a window without highlights shows plain code');
});

test('every color reads at 4.5:1 or more on the code’s ground in both themes, a diff’s rows included', () => {
  const read = file => fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8');
  const themes = read('shared/styles/themes.css'), paint = read('features/reading/code-paint.css');
  const tokens = selector => Object.fromEntries([...themes.slice(themes.indexOf(`\n${selector} {`)).split('}')[0].matchAll(/(--[\w-]+): ([^;]+);/g)].map(([, name, value]) => [name, value]));
  const rgb = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)), mix = (a, b, part) => a.map((value, at) => value * part + b[at] * (1 - part));
  const light = color => color.map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
    .reduce((sum, value, at) => sum + value * [.2126, .7152, .0722][at], 0);
  const contrast = (a, b) => { const [high, low] = [light(a), light(b)].sort((x, y) => y - x); return (high + .05) / (low + .05); };
  const dark = tokens(':root'), bright = { ...dark, ...tokens(':root[data-theme="light"]') };
  const share = Number(/--quiet-ground: color-mix\(in srgb, var\(--text-1\) (\d+)%, var\(--reading-surface/.exec(read('features/reading/reading.css'))[1]) / 100;
  // On a reply and on a role's report card.
  const grounds = [['dark', dark, 'var(--text-3)'], ['light', bright, 'var(--text-2)']].flatMap(theme => ['--bg-card', '--soft'].map(surface => [...theme, surface]));
  for (const [name, theme, comment, surface] of grounds) {
    const color = value => { while (value.startsWith('var(')) value = theme[value.slice(4, -1)]; return rgb(value); }, ground = mix(rgb(theme['--text-1']), rgb(theme[surface]), share);
    const sign = mix(color('var(--success-text)'), color('var(--text-1)'), Number(/var\(--success-text\) (\d+)%/.exec(paint)[1]) / 100);
    const inks = [...paint.matchAll(/code\)?::highlight\(([\w-]+)\) \{ color: (var[^;]+);/g)].map(([, ink, value]) => [ink, value === 'var(--code-comment)' ? comment : value]);
    assert.equal(inks.length, 7);
    for (const [ink, value] of inks) assert.ok(contrast(color(value), ground) >= 4.5, `${name} ${ink}: ${contrast(color(value), ground)}`);
    for (const row of ['--success', '--danger']) {
      const tinted = mix(color(`var(${row})`), ground, .08), signed = row === '--danger' ? color('var(--danger-text)') : sign;
      for (const ink of [color('var(--text-1)'), signed]) assert.ok(contrast(ink, tinted) >= 4.5, `${name} ${row} row on ${surface}: ${contrast(ink, tinted)}`);
    }
  }
  assert.match(paint, /:where\(:root\[data-theme="light"\]\) \.reading-code \{ --code-comment: var\(--text-2\); \}/);
});
