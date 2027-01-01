// One long reply in sight: its blocks out of sight wait as whole turns do, and what a streamed piece costs beside its own words.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { foldWhenFree } = require('../src/features/reading/round-notes.ts');

const BLOCK = ':is(.reading-assistant, .room-report) .reading-markdown > ';
const unit = (elements, nested = []) => ({ dataset: {}, getElementsByTagName: () => ({ length: elements }), nested });

test('a long reply in sight settles by its blocks, a few in each frame, and no mark is left', t => {
  let frames = [];
  stubGlobals(t, { requestAnimationFrame: run => frames.push(run), cancelAnimationFrame() {} });
  const tick = () => { const due = frames; frames = []; due.forEach(run => run()); };
  const { holdTurns } = rendererLoader()('src/shared/held-turns.ts');
  const blocks = Array.from({ length: 6 }, () => unit(60)), message = unit(370, blocks), step = unit(380, [message]), units = [step, message, ...blocks];
  for (const each of units) {
    each.querySelectorAll = selector => (selector.includes('.reading-markdown') ? blocks : [message]).filter(one => each.nested.includes(one) || each === step && blocks.includes(one));
  }
  const conversation = { checkVisibility: () => true, querySelectorAll: selector => (selector.includes('.reading-markdown') ? units : units.slice(0, 2)) };
  const shell = { dataset: {}, querySelectorAll: selector => (selector === '.reading-scroll' ? [] : selector === '.reading-content' ? [conversation] : units.filter(each =>
    'turnSettled' in each.dataset)) };
  const settled = () => units.filter(each => 'turnSettled' in each.dataset).length;
  holdTurns(shell)(); tick();
  const each = [];
  while (frames.length) { tick(); each.push(settled()); }
  assert.deepEqual(each, [4, 6, 0], 'the turn and its message count only what is theirs, and each frame lays out about 120 elements');
  assert.equal('turnsHeld' in shell.dataset, false);
});

// The browser keeps the words in view in their place only while the turns are held.
test('an earlier page that lands while the turns settle settles too, a few in each frame, before they are let go', t => {
  let frames = [], asked = 0;
  stubGlobals(t, { requestAnimationFrame: run => frames.push(run), cancelAnimationFrame() {} });
  const tick = () => { const due = frames; frames = []; due.forEach(run => run()); };
  const plain = () => Object.assign(unit(120), { querySelectorAll: () => [] }), turns = [plain(), plain()], landed = [plain(), plain()];
  const conversation = { checkVisibility: () => { asked++; return true; }, querySelectorAll: () => turns };
  const shell = { dataset: {}, querySelectorAll: selector => (selector === '.reading-scroll' ? [] : selector === '.reading-content' ? [conversation] : turns.filter(each =>
    'turnSettled' in each.dataset)) };
  rendererLoader()('src/shared/held-turns.ts').holdTurns(shell)(); tick(); tick();
  turns.unshift(...landed);
  const each = [];
  while (frames.length) { tick(); each.push(['turnsHeld' in shell.dataset, landed.filter(turn => 'turnSettled' in turn.dataset).length]); }
  assert.deepEqual(each, [[true, 0], [true, 0], [true, 1], [true, 2], [true, 2], [false, 0]],
    'let go of in a frame that lays none of it out');
  assert.equal(asked, 1, 'whether the conversation is shown is asked once');
});

test('the messages and blocks in and near the view are laid out with their turn, so none above it grows a step late; the rest waits', t => {
  stubGlobals(t, { innerHeight: 100 });
  const { holdTurns } = rendererLoader()('src/shared/held-turns.ts'), at = (top, height, parts = {}) => ({ ...unit(1), getBoundingClientRect: () => ({ top, bottom: top + height,
    height }), querySelectorAll: selector =>
    (selector === '.reading-step' ? parts.steps : selector === '.reading-turn-message' ? parts.messages : parts.blocks) ?? [] });
  const blocks = Array.from({ length: 20 }, (_, index) => at(index * 50 - 500, 50)), far = at(-900, 300, { blocks: [at(-900, 50)] }), message = at(-500, 1000, { blocks });
  const folded = at(0, 0), step = at(-900, 1400, { messages: [far, folded, message] }), scroller = at(0, 100, { steps: [step] }), hidden = at(0, 0, { steps: [at(0, 50)] });
  const all = [step, far, folded, message, ...blocks]; for (const each of all) each.closest = () => step;
  const shell = { dataset: {}, querySelectorAll: selector => (selector === '.reading-scroll' ? [scroller, hidden] : selector === '[data-turn-settled]' ? all.filter(each =>
    'turnSettled' in each.dataset) : []) };
  stubGlobals(t, { requestAnimationFrame() {}, cancelAnimationFrame() {} });
  const release = holdTurns(shell);
  assert.deepEqual([step, far, folded, message].map(each => 'turnSettled' in each.dataset), [false, false, false, true],
    'a turn itself comes a step later, where the words in view keep their place');
  // A window and a half past the view, 0 to 100: from -150 to 250.
  assert.deepEqual(blocks.flatMap((each, index) => ('turnSettled' in each.dataset ? [index * 50 - 500] : [])), [-150, -100, -50, 0, 50, 100, 150, 200]);
  release();
  assert.deepEqual([step, far].map(each => 'turnSettled' in each.dataset), [true, false], 'let go, the turn in view comes first, before a frame that settles what is above');
});

test('a reply’s blocks keep the height they last had, and one held in sight stands where it stood', () => {
  const css = readCss('src/features/reading/held-blocks.css'), held = css.blocks.find(({ properties }) => properties['content-visibility']);
  assertRule(css, `${BLOCK}:is(p, ul, ol, table, .reading-code)`, { 'contain-intrinsic-block-size': 'auto 48px' });
  assert.equal(held.selector.replace(/\s+/g, ' '),
    `.app-shell[data-turns-held] ${BLOCK}:is(p, ul, ol, table, .reading-code):not(.is-unheld, [data-turn-settled])`);
  assert.deepEqual(held.properties, { 'content-visibility': 'auto', 'overflow-clip-margin': '8px' });
  // Contained, a list no longer shares its last item's margin with its own: the same lists take it back, and no others.
  const back = css.blocks.find(({ selector }) => selector.endsWith('::after'));
  assert.equal(back.selector.replace(/\s+/g, ' '), `.app-shell[data-turns-held] ${BLOCK}:is(ul, ol):not(:last-child, .is-unheld, [data-turn-settled])::after`);
  assert.deepEqual(back.properties, { content: "''", display: 'block', 'margin-top': 'calc(-1 * var(--space-1))' });
});

test('a block that is laid out always is marked as the reply is laid out: a paragraph with a display formula, a list with a box or a large heading in it', t => {
  stubGlobals(t, { window: {}, document: {}, MutationObserver: class { observe() {} } });
  const parts = ['dompurify', './markdown-escape', './PathText', './reading-paths', './owner-mention.ts', './code-paint.ts', './markdown-diagram.ts', './reply-lead.ts', './useLongMarkdown', './i18n'];
  const { markUnheld } = rendererLoader(Object.fromEntries(parts.map(name => [name, { DOCUMENTS: {}, __esModule: true, default: () => ({}) }])))('src/features/reading/Markdown.tsx');
  const marks = [], asked = [], block = { classList: { add: name => marks.push(name) } };
  markUnheld({ querySelectorAll: selector => { asked.push(selector); return [block]; } });
  assert.deepEqual(asked, [':scope > :is(p:has(> .reading-math-display), :is(ul, ol):has(table, blockquote, hr, h1, h2, .reading-code, .reading-math-display))']);
  assert.deepEqual(marks, ['is-unheld']);
});

test('no rule reaches from the last of something into it, which has every new turn go through each reply there is', () => {
  const files = ['reading', 'room'].flatMap(part => fs.readdirSync(`src/features/${part}`).filter(name => name.endsWith('.css')).map(name => `src/features/${part}/${name}`));
  const reaching = files.flatMap(file => readCss(file).blocks.map(({ selector }) => selector).filter(selector =>
    /:(last-child|last-of-type|only-child|nth-last-[a-z-]+\([^)]*\))\)*\s*[ >+~]\s*[^\s,){]/.test(selector)));
  assert.deepEqual(reaching, []);
  const css = readCss('src/features/reading/reading.css');
  assertRule(css, '.reading-markdown tr:last-child', { '--row-line': '0px' });
  assertRule(css, '.reading-markdown td', { 'border-bottom-width': 'var(--row-line, 1px)' });
});

test('a time is formatted once for each minute it shows, and anew in another time zone or language', t => {
  const { stepTime } = rendererLoader({ './AgentBrandIcon.ts': {} })('src/features/reading/Timeline.tsx');
  const zone = process.env.TZ, plain = Date.prototype.toLocaleTimeString, at = Date.UTC(2026, 0, 1, 14, 5, 30);
  const written = () => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  let formatted = 0;
  t.after(() => { Date.prototype.toLocaleTimeString = plain; if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  stubGlobals(t, { navigator: { language: 'zh-CN' } });
  process.env.TZ = 'UTC';
  const first = written();
  Date.prototype.toLocaleTimeString = function (...given) { formatted++; return plain.apply(this, given); };
  assert.deepEqual([stepTime(at), stepTime(at), stepTime(at + 20_000), formatted], [first, first, first, 1]);
  process.env.TZ = 'Asia/Shanghai';
  assert.equal(stepTime(at), plain.call(new Date(at), [], { hour: '2-digit', minute: '2-digit', hour12: false }));
  assert.notEqual(stepTime(at), first);
  const before = formatted;
  navigator.language = 'en-US'; stepTime(at);
  assert.equal(formatted, before + 1, 'another language is asked for its own words');
  assert.deepEqual([stepTime(null), stepTime(0)], ['', '']);
});

test('whether a note is in view is told from a few of them, not from each', t => {
  let measured = 0;
  const notes = Array.from({ length: 64 }, (_, index) => ({ getBoundingClientRect: () => { measured++; return { top: top + index * 60, bottom: top + index * 60 + 50 }; } }));
  let top = 0;
  const scroller = { style: {}, scrollHeight: 9000, clientHeight: 400, scrollTop: 300, addEventListener() {}, removeEventListener() {}, getBoundingClientRect: () => ({ top: 100, bottom: 500 }) };
  stubGlobals(t, { document: { addEventListener() {}, removeEventListener() {} }, requestAnimationFrame() {}, getSelection: () => ({ isCollapsed: true }) });
  const folds = (place, atEnd = false) => {
    let folded = false; top = place; measured = 0;
    foldWhenFree({ closest: () => scroller, querySelectorAll: () => notes }, () => atEnd, () => { folded = true; });
    return folded;
  };
  for (const [place, free] of [[-1000, false], [90, false], [499, false], [501, true], [-3729, false], [-3731, true], [-3700, false]]) {
    assert.equal(folds(place), free, `notes from ${place}`);
    assert.ok(measured <= 8, `${measured} measured`);
  }
  assert.deepEqual([folds(100, true), measured], [true, 0], 'at the end nothing is measured');
});

// The browser lays the whole page out to tell whether words are selected.
test('a reply that ends asks what is selected only where it has notes, and once until the selection changes', t => {
  const heard = []; let asks = 0, selected = false;
  const note = { getBoundingClientRect: () => ({ top: 0, bottom: 0 }) }, scroller = { style: {}, addEventListener() {}, removeEventListener() {} };
  stubGlobals(t, { requestAnimationFrame() {}, document: { addEventListener: (name, run) => heard.push([name, run]), removeEventListener() {} },
    getSelection: () => ({ get isCollapsed() { asks++; return !selected; }, containsNode: () => selected }) });
  const folds = notes => { let folded = false; foldWhenFree({ closest: () => scroller, querySelectorAll: () => notes }, () => true, () => { folded = true; }); return folded; };
  assert.deepEqual([folds([]), asks], [true, 0]);
  assert.deepEqual([folds([note]), folds([note]), folds([note]), asks], [true, true, true, 1]);
  selected = true; heard.filter(([name]) => name === 'selectionchange').forEach(([, run]) => run());
  assert.deepEqual([folds([note]), asks], [false, 2], 'selected words keep their notes');
});

// The scrolled conversation in a view that counts how often its height is read.
function followed(t) {
  const handlers = {}, frames = []; let resized, reads = 0, height = 1000;
  const node = { scrollTop: 0, clientHeight: 200, get scrollHeight() { reads++; return height; }, removeEventListener() {}, addEventListener: (name, run) => { handlers[name] = run; },
    scrollTo({ top }) { this.scrollTop = Math.max(0, Math.min(top, height - 200)); } };
  stubGlobals(t, { window: { addEventListener() {}, removeEventListener() {} }, cancelAnimationFrame: id => { frames[id - 1] = () => {}; },
    requestAnimationFrame: run => frames.push(run), ResizeObserver: class { constructor(run) { resized = run; } observe() {} disconnect() {} } });
  const view = hookHarness('src/features/reading/useStickToBottom.ts');
  stubGlobals(t, {}, () => view.dispose());
  const container = { current: node }, content = { current: {} }, list = [{ id: 'a' }];
  const draw = () => view.render('useStickToBottom', container, content, list, 's').result;
  draw();
  return { node, handlers, draw, reads: () => reads, frame: () => { for (const run of frames.splice(0)) run(); },
    grow: (to, told = true) => { height = to; if (told) resized(); } };
}

test('the scroll our own pin made reads no height; the reader’s wheel and a way back to the end are still told', t => {
  const { node, handlers, draw, reads, frame, grow } = followed(t);
  frame(); grow(1400);
  const before = reads();
  handlers.scroll();
  assert.deepEqual([reads() - before, node.scrollTop, draw().stuck], [0, 1200, true]);
  frame(); grow(1500);
  handlers.wheel({ deltaY: -5 }); node.scrollTop = 1250; handlers.scroll();
  assert.equal(draw().stuck, false, 'a wheel in the frame of a pin lets go of the end');
  grow(1800); assert.equal(node.scrollTop, 1250);
  node.scrollTop = 1590; handlers.scroll(); frame();
  assert.equal(draw().stuck, true);
});

test('the end of a scroll reads the height for the reader’s and a glide’s, not for our own pin’s', t => {
  const { node, handlers, draw, reads, frame, grow } = followed(t);
  frame(); grow(1400);
  let before = reads();
  handlers.scroll(); handlers.scrollend(); frame();
  assert.equal(reads() - before, 0);
  handlers.wheel({ deltaY: 5 }); node.scrollTop = 1170; handlers.scroll(); handlers.scrollend();
  assert.equal(node.scrollTop, 1200, 'left by the end, the view goes all the way');
  frame(); before = reads();
  draw().toBottom('smooth'); grow(1500, false); node.scrollTop = 1200; handlers.scroll(); handlers.scrollend();
  assert.equal(node.scrollTop, 1300, 'what came during the glide is followed');
});

test('a pin the browser ends a fraction short is no upward move of the reader’s', t => {
  const { node, handlers, draw, frame, grow } = followed(t);
  frame(); grow(1400); node.scrollTop = 1199.6; handlers.scroll(); frame();
  handlers.wheel({ deltaY: 5 }); grow(1900, false); handlers.scroll();
  assert.equal(draw().stuck, true);
});
