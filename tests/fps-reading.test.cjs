// The conversation's frame rate: how often a reply being written is cleaned, painted and restyled, and what scrolling reads of the layout.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { readingMarked } = require('../src/features/reading/markdown-escape.ts');
const noop = () => {};

// Markdown over a sanitizer that marks what it has cleaned; root stands in for the element the words are finished in.
function markdown(t, purifiers = []) {
  const purifier = () => {
    const made = { isSupported: true, configured: [], cleaned: [], hooks: 0, addHook() { made.hooks++; }, setConfig: options => made.configured.push(options),
      sanitize: (html, options) => { made.cleaned.push({ html, options }); return html.replace(/<script[^]*?<\/script>| on\w+="[^"]*"/g, ''); } };
    purifiers.push(made); return made;
  };
  const element = () => ({ innerHTML: '', childNodes: [], querySelectorAll: () => [], replaceChildren: noop, append: noop });
  stubGlobals(t, { window: {}, document: { createElement: element }, MutationObserver: class { observe() {} disconnect() {} } });
  const stands = { dompurify: { __esModule: true, default: purifier }, './markdown-escape': { readingMarked: { parse: text => text } }, './PathText': { PathText: noop },
    './reading-paths': { FILE_POSITION: /^$/, markReadingPaths: noop }, './i18n': { t: text => text, currentLanguage: () => 'zh' },
    './owner-mention.ts': { ownerAskParts: () => null }, './code-paint.ts': { replyPainter: () => ({ paint: noop, look: noop, clear: noop }) },
    './markdown-diagram.ts': { drawDiagrams: noop, hasDiagrams: () => false, keepFont: noop, leaveDiagrams: noop }, './reply-lead.ts': { leadText: () => null, placeLead: noop },
    './useLongMarkdown': { QUICK: 1e6, DOCUMENTS: { language: /^md$/, limit: 100 }, parsedMarkdown: noop, parsedDocument: noop, useLongMarkdown: () => null } };
  return stands;
}

test('every piece of a reply is cleaned before it reaches the page, by rules given fresh with each call, which a formula widens for no other reply', t => {
  const purifiers = [], { sanitizeReadingHtml } = rendererLoader(markdown(t, purifiers))('src/features/reading/Markdown.tsx');
  const formula = '<p class="reading-math-display" onload="x()">y</p>';
  for (let piece = 0; piece < 3; piece++) {
    assert.equal(sanitizeReadingHtml(`<p onclick="x()">${piece}</p><script>x()</script>`), `<p>${piece}</p>`);
    sanitizeReadingHtml(formula);
  }
  const [plain, math] = purifiers;
  assert.deepEqual([purifiers.length, plain.cleaned.length, math.cleaned.length], [2, 3, 3], 'a formula has a sanitizer of its own');
  assert.deepEqual([plain.configured, math.configured], [[], []], 'rules kept on a sanitizer would keep what a hook allowed inside a formula');
  assert.equal(new Set(plain.cleaned.map(({ options }) => options)).size, 3);
  for (const { options: rules } of plain.cleaned) {
    assert.deepEqual([rules.ALLOW_DATA_ATTR, rules.ALLOW_ARIA_ATTR], [false, false]);
    for (const tag of ['script', 'img', 'iframe', 'style', 'svg', 'span', 'form']) assert.equal(rules.ALLOWED_TAGS.includes(tag), false, tag);
    assert.ok(!rules.ALLOWED_ATTR.some(name => /^on|^style$|^src$/.test(name)));
  }
  assert.ok(math.hooks > 0 && math.cleaned[0].options.ALLOWED_ATTR.includes('style'));
});

test('as a reply is written only its unfinished blocks are cleaned again, and all of it has been cleaned', t => {
  const purifiers = [], stands = markdown(t, purifiers), reply = { childElementCount: 0, children: [], replaceChildren: noop, append: noop, querySelectorAll: () => [],
    addEventListener: noop, removeEventListener: noop };
  stands['./markdown-escape'].readingMarked.parse = (text, options) => readingMarked.parse(text, options);
  const jsx = require('react/jsx-runtime');
  stands['react/jsx-runtime'] = { ...jsx, jsx: (type, props, key) => { if (props.className === 'reading-markdown') props.ref.current = reply; return jsx.jsx(type, props, key); } };
  const view = hookHarness('src/features/reading/Markdown.tsx', stands);
  t.after(() => view.dispose());
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const exported = view.load('src/features/reading/Markdown.tsx');
  exported.Laid = props => { const text = exported.Markdown(props); return text.type(text.props); };
  const blocks = Array.from({ length: 12 }, (_, index) => `第 ${index} 段<b onclick="x()">字</b>\n\n`);
  let text = '';
  for (const block of blocks) { text += block; view.render('Laid', { text, growing: true }); t.mock.timers.tick(200); view.render('Laid', { text, growing: true }); }
  const { cleaned } = purifiers[0];
  for (const [index] of blocks.entries()) {
    const times = cleaned.filter(({ html }) => html.includes(`第 ${index} 段`)).length;
    assert.ok(times >= 1 && times <= 3, `block ${index} was cleaned ${times} times`);
  }
});

test('a column of numbers keeps its side while a row is being written; the row counts once it is whole', t => {
  const { markTables } = rendererLoader(markdown(t))('src/features/reading/Markdown.tsx');
  const marked = (rows, open) => {
    const made = rows.map((words, index) => {
      const row = { closest: () => row };
      row.cells = words.map(text => ({ tagName: index ? 'TD' : 'TH', textContent: text, childNodes: [], names: [], classList: { add(name) { this.owner.names.push(name); } }, closest: () => row }));
      for (const cell of row.cells) cell.classList.owner = cell;
      return row;
    });
    const table = { rows: made, querySelectorAll: () => [], lastElementChild: made.at(-1).cells.at(-1) };
    markTables({ querySelectorAll: () => [table], lastElementChild: table }, open);
    return made.map(row => row.cells[1].names.includes('is-number'));
  };
  const head = ['项', '数'], first = ['a', '12'];
  assert.deepEqual(marked([head, first, ['b', '3 个文']], true), [true, true, true], 'words that are no number yet leave the column where it is');
  assert.deepEqual(marked([head, first, ['b', '']], true), [true, true, true]);
  assert.deepEqual(marked([head, ['a', '1']], true), [false, false], 'and a first row says nothing before it ends');
  assert.deepEqual(marked([head, first, ['b', '3 个文件']], false), [false, false, false]);
  assert.deepEqual(marked([head, first, ['b', '3']], false), [true, true, true]);
});

test('only a growing reply whose last line has no end has an open row', t => {
  const { growingBlocks } = rendererLoader(markdown(t))('src/features/reading/Markdown.tsx');
  const open = (text, growing) => !!growingBlocks()(text, '', growing).open, table = '| a | b |\n|---|---|\n| 1 | 2';
  assert.deepEqual([open(table, true), open(`${table} |\n`, true), open(table, false)], [true, false, false]);
});

// Frames that run when told, and a reply of blocks 100 high in a view of 200 that stands at `top`.
function ink(t, top, count = 40) {
  const frames = [], looks = [], reads = [];
  const block = index => ({ marks: new Set(), setAttribute(name) { this.marks.add(name); }, removeAttribute(name) { this.marks.delete(name); }, getElementsByTagName: () => ({ length: 59 }),
    getBoundingClientRect() { reads.push(index); return { top: 0, bottom: 0 }; }, near: index * 100 + 100 >= top && index * 100 <= top + 200 });
  const blocks = Array.from({ length: count }, (_, index) => block(index)), view = {};
  const reply = Object.assign(block(0), { children: blocks, closest: () => view });
  // The browser tells an observer of what it watches once the frame is laid out.
  stubGlobals(t, { requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: id => { frames[id - 1] = noop; }, IntersectionObserver: class {
    constructor(seen, { root }) { assert.equal(root, view); this.targets = []; this.tell = () => seen(this.targets.map(target => ({ target, isIntersecting: target.near }))); looks.push(this); }
    observe(target) { this.targets.push(target); } disconnect() { looks.splice(looks.indexOf(this), 1); } } });
  const { brighten } = require('../src/features/reading/quiet-ink.ts');
  const stop = brighten(reply), draw = () => { for (const [index, run] of [...frames.entries()]) { frames[index] = noop; run(); } };
  const tell = () => { for (const look of [...looks]) look.tell(); };
  return { reply, blocks, reads, draw, tell, frame: () => { draw(); tell(); }, stop, quiet: () => blocks.flatMap((each, index) => each.marks.size ? [index] : []) };
}

test('as a reply becomes the answer the blocks in view take its ink together after the next frame, and the others a few in each frame after', t => {
  const h = ink(t, 3850);
  assert.deepEqual([h.reply.marks.size, h.reads.length], [1, 0], 'the commit reads no layout and changes no block');
  h.draw(); assert.deepEqual([h.reply.marks.size, h.quiet()], [1, []], 'nothing changes in the frame the other replies draw in');
  h.tell(); assert.equal(h.reply.marks.size, 0);
  assert.deepEqual(h.quiet(), Array.from({ length: 38 }, (_, index) => index), 'only those out of view are still quiet');
  assert.deepEqual(h.reads, [], 'no place is read, which would lay the page out once more');
  let left = 38, most = 0, frames = 0;
  for (; h.quiet().length && frames < 60; frames++) { h.frame(); most = Math.max(most, left - h.quiet().length); left = h.quiet().length; }
  assert.deepEqual([left, most], [0, 2], '120 elements in a frame at most');
});

test('a reply taken from the page, or quiet again, is left with no mark', t => {
  for (const after of [0, 1, 4]) {
    const h = ink(t, 0);
    for (let step = 0; step < after; step++) h.frame();
    if (!after) h.draw();
    h.stop(); h.frame();
    assert.deepEqual([h.reply.marks.size, h.quiet()], [0, []]);
  }
});

test('the quiet ink that stays is the ink of the words on the way, and gives way to a block’s own; each block is painted as one piece', () => {
  const flow = readCss('src/features/reading/reading-flow.css'), { color } = flow.rule('.reading-assistant.is-progress');
  assertRule(flow, '.reading-markdown[data-quiet]', { color });
  assertRule(flow, ':where(.reading-markdown > [data-quiet])', { color });
  assertRule(flow, ':is(.reading-markdown[data-quiet], .reading-markdown > [data-quiet]) :is(strong, a, mark.reading-mark)', { color: 'inherit' });
  const reading = readCss('src/features/reading/reading.css');
  for (const block of ['p', 'h1', 'h3', 'ul', 'ol', 'table', 'blockquote', '.reading-code']) assertRule(reading, `.reading-markdown > ${block}`, { isolation: 'isolate' });
});

test('a reader who has scrolled up has the layout read once in a frame however many scroll events it holds, and is back at the end as it comes near', t => {
  const handlers = {}, frames = [], box = { top: 1800, height: 2000 };
  let reads = 0;
  const node = { get scrollTop() { return box.top; }, get scrollHeight() { reads++; return box.height; }, clientHeight: 200, removeEventListener: noop,
    addEventListener(name, run) { handlers[name] = run; }, scrollTo({ top }) { box.top = Math.min(top, box.height - 200); } };
  stubGlobals(t, { window: { addEventListener: noop, removeEventListener: noop }, requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: noop,
    ResizeObserver: class { observe() {} disconnect() {} } });
  const h = hookHarness('src/features/reading/useStickToBottom.ts');
  stubGlobals(t, {}, () => h.dispose());
  const container = { current: node }, content = { current: {} }, list = [{ id: 'a' }];
  const draw = () => h.render('useStickToBottom', container, content, list, 's').result, frame = () => { for (const run of frames.splice(0)) run(); };
  const scroll = (deltaY, top) => { handlers.wheel({ deltaY }); box.top = top; handlers.scroll(); };
  draw(); frame();
  scroll(-100, 1000); assert.equal(draw().stuck, false, 'the first move up is told at once');
  reads = 0;
  for (const top of [900, 800, 700]) scroll(-100, top);
  assert.equal(reads, 0); frame(); assert.equal(reads, 1);
  scroll(100, 1790); handlers.scrollend(); frame();
  assert.deepEqual([draw().stuck, box.top], [true, 1800], 'near the end it is followed again, and the view goes the rest of the way');
});

test('while an earlier page is awaited, a commit that changed nothing in the view reads no layout', t => {
  let measured = 0, records = [];
  const anchor = { isConnected: true, getBoundingClientRect: () => { measured++; return { top: 0, bottom: 30 }; } };
  const node = { scrollTop: 150, scrollHeight: 1000, firstElementChild: {}, getBoundingClientRect: () => ({ top: 0 }), querySelectorAll: () => [anchor], scrollTo: noop,
    addEventListener: noop, removeEventListener: noop };
  stubGlobals(t, { ResizeObserver: class { observe() {} disconnect() {} }, MutationObserver: class { observe() {} disconnect() {} takeRecords() { return records.splice(0); } } });
  const { blocks } = require('../src/features/reading/useVisibleTail.ts'), h = hookHarness('src/features/reading/useVisibleTail.ts');
  t.after(() => h.dispose());
  const grouped = blocks([{ id: 'a', role: 'assistant', text: 'm', at: 0 }]), remote = { hasEarlier: true, loading: false, loadEarlier: () => new Promise(noop) };
  const render = () => h.render('useVisibleTail', grouped, 's', { current: node }, false, noop, remote).result;
  void render().showEarlier();
  measured = 0; render(); render();
  assert.equal(measured, 0);
  records = [{ type: 'childList', target: node, addedNodes: [] }]; anchor.compareDocumentPosition = () => 2; render();
  assert.equal(measured, 1);
});
