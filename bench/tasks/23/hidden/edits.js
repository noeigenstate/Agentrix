// Seven points: a document that changes (chapter 9) is laid out as if it had been written that way from the start.
import assert from 'node:assert/strict';
import { cell, docOf, documents, head, para, PLAIN, plain, point, refused, row, same, table, texts } from './kit.js';
import { applied, changedPages, layoutOf, tile } from './model.js';
import { chance, makeBlock, makeDoc, makeFont, makeRows, makeRuns, makeText } from './random.js';

const MIXED = { kinds: ['para', 'para', 'head', 'table'], blocks: [3, 8], words: [2, 9], width: [10, 24], height: [30, 80], ends: 1, heads: 0.5, gaps: 0.2 };
const KINDS = ['splice', 'splice', 'cell', 'rows', 'insert', 'remove', 'move', 'replace', 'font', 'page'];

const namesIn = (value) => (value === null || typeof value !== 'object' ? [] : Object.entries(value).flatMap(([key, one]) => (key === 'ref' ? [one] : namesIn(one))));
const headsOf = ({ blocks }) => blocks.filter(({ kind, numbered }) => kind === 'head' && numbered !== false).map(({ id }) => id);
const holds = (doc) => doc.blocks.every((block) => block.kind !== 'table' || ((block.head ?? 0) < block.rows.length && tile(block))) && namesIn(doc.blocks).every((id) => headsOf(doc).includes(id));

// One allowed step for a document, or null when the dice name one that does not fit it.
function makeStep(random, sort, doc, ops, name) {
  const { int, pick, is } = random, op = pick(ops), { blocks } = doc, heads = headsOf(doc), before = is(0.2) || !blocks.length ? null : pick(blocks).id;
  const make = (id) => makeBlock(random, sort, { kind: pick(sort.kinds), id, level: int(1, 4), numbered: !is(sort.plainHeads) }, heads);
  if (op === 'insert') return { op, before, block: make(name) };
  if (op === 'font') return { op, name: pick(['body', 'small', 'tall']), font: makeFont(random, sort) };
  if (op === 'page') return { op, page: makeDoc(random, sort).page };
  const block = blocks.length ? pick(blocks) : {}, { id, runs, rows, cols } = block, isText = op === 'splice';
  if (op === 'remove') return blocks.length > 2 ? { op, id } : null;
  if (op === 'move') return id && before !== id ? { op, id, before } : null;
  if (op === 'replace') return id ? { op, id, block: make(is(0.5) ? id : name) } : null;
  if (isText !== Boolean(runs) || !id) return null;
  if (isText) {
    const run = runs.findIndex(({ text }) => text !== undefined), at = int(0, runs[run]?.text.length ?? 0);
    return run < 0 ? null : { op, id, run, at, remove: Math.min(int(0, 6), runs[run].text.length - at), insert: is(0.3) ? '' : makeText(random, sort, int(1, 3)) };
  }
  if (op === 'rows') {
    const at = int(0, rows.length), remove = Math.min(int(0, 2), rows.length - at);
    return { op, id, at, remove, insert: makeRows(random, { ...sort, downs: 0 }, { cols, head: 0, count: int(0, 2), heads }) };
  }
  const at = int(0, rows.length - 1), { cells } = rows[at];
  return cells.length ? { op, id, row: at, cell: int(0, cells.length - 1), runs: makeRuns(random, sort, { words: [1, 5], heads }) } : null;
}

// Up to `count` steps that together leave an allowed document.
function makeSteps(random, sort, doc, ops, count, name) {
  const steps = [];
  let now = doc;
  for (let tries = 0; tries < 12 && steps.length < count; tries += 1) {
    const step = makeStep(random, sort, now, ops, `${name}-${tries}`), next = step && applied(now, step);
    if (next && holds(next)) [now] = [next, steps.push(step)];
  }
  return { steps, now };
}

// Seeded documents changed four times each; every answer is compared with the model's layout of the changed document.
function edited(api, tools, sort, ops = KINDS) {
  documents(api, tools, { ...MIXED, ...sort }, (first, where, random) => {
    const galley = api.openGalley(first);
    let doc = first, before = layoutOf(doc);
    for (let round = 0; round < 4; round += 1) {
      const { steps, now } = makeSteps(random, { ...MIXED, ...sort }, doc, ops, random.int(1, 3), `n${round}`), after = layoutOf(now), what = `round ${round}, ${JSON.stringify(steps)} on ${where}`;
      if (!steps.length) continue;
      same(galley.edit(steps), { pages: after.pages.length, changed: changedPages(before, after) }, what);
      same(galley.layout(), after, what);
      same(galley.doc(), now, what);
      if (after.pages.length) same(galley.page(after.pages.length), after.pages.at(-1), what);
      [doc, before] = [now, after];
    }
  });
}

point('[3.4, 3.6, 5.5, 9.2, 9.3] a heading put in, moved or taken out renumbers every heading and reference, and names the pages it changed', (api, tools) => {
  const galley = api.openGalley(docOf([para('p', 'see <b>'), para('q', 'x', { newPage: true }), head('a', 1, 'A', { newPage: true }), head('b', 2, 'B'), para('r', 'y')]));
  assert.deepEqual(galley.edit([{ op: 'insert', before: 'q', block: head('n', 1, 'N') }]), { pages: 3, changed: [1, 3] });
  assert.deepEqual(texts(galley.layout()), ['see 2.1 / 1 N', 'x', '2 A / 2.1 B / y']);
  assert.deepEqual(galley.edit([{ op: 'move', id: 'b', before: 'q' }, { op: 'remove', id: 'a' }]), { pages: 2, changed: [1, 2] });
  assert.deepEqual(texts(galley.layout()), ['see 1.1 / 1 N / 1.1 B', 'x / y']);
  assert.deepEqual(galley.edit([{ op: 'remove', id: 'n' }, { op: 'insert', before: 'p', block: head('n', 4, 'N') }]), { pages: 2, changed: [1] });
  assert.deepEqual(texts(galley.layout()), ['0.0.0.1 N / see 0.1 / 0.1 B', 'x / y']);
  edited(api, tools, { kinds: ['head', 'para', 'table'], refs: 0.5, plainHeads: 0.15, words: [1, 5] }, ['insert', 'remove', 'move', 'replace']);
});

point('[3.3, 6.3, 6.4, 9.2, 9.3] a note put in or taken out moves the later ones on, over the pages that took its lines', (api, tools) => {
  const galley = api.openGalley(docOf([para('p', 'a'), para('q', 'b{x}\nc'), para('r', 'd{y}', { newPage: true })], { height: 40 }));
  assert.deepEqual(galley.edit([{ op: 'replace', id: 'p', block: para('p', 'a{v\nw}') }]), { pages: 3, changed: [1, 2, 3] });
  assert.deepEqual(texts(galley.layout()), ['a[1] / | / [1] v / w', 'b[2] / c / | / [2] x', 'd[3] / | / [3] y']);
  assert.deepEqual(galley.edit([{ op: 'replace', id: 'r', block: para('r', 'd{y\nz}') }]), { pages: 3, changed: [3] });
  assert.deepEqual(galley.edit([{ op: 'remove', id: 'q' }]), { pages: 2, changed: [2] });
  assert.deepEqual(texts(galley.layout()), ['a[1] / | / [1] v / w', 'd[2] / | / [2] y / z']);
  edited(api, tools, { notes: 0.5, noteWords: [1, 8], noteGap: 0.5 }, ['insert', 'remove', 'move', 'replace', 'cell', 'splice']);
});

point('[1.7, 3.7, 4.1, 9.3, 9.5] a text is changed by string length, and tidied and broken anew with the runs beside it', (api, tools) => {
  const galley = api.openGalley(docOf([para('p', [{ text: '😀b ' }, { ref: 'h' }, { text: ' cd' }, { text: 'ef' }], { font: 'f' }), head('h', 1, 'aa')],
    { width: 7 }, { f: { ...PLAIN, widths: { '😀': 3 } } }));
  const after = (run, at, remove, insert, id = 'p') => {
    galley.edit([{ op: 'splice', id, run, at, remove, insert }]);
    return texts(galley.layout())[0];
  };
  assert.equal(texts(galley.layout())[0], '😀b 1 / cdef / 1 aa');
  assert.equal(after(0, 2, 1, ''), '😀 1 / cdef / 1 aa');
  assert.equal(after(0, 0, 3, 'abcde\u00ad'), 'abcde1 / cdef / 1 aa');
  assert.equal(after(2, 3, 0, '\u00ad '), 'abcde1 / cd ef / 1 aa');
  assert.equal(after(0, 5, 1, ' '), 'abcde 1 / cd ef / 1 aa');
  assert.equal(after(0, 2, 0, 'a-a', 'h'), 'abcde 1 / cd ef / 1 aaa-a');
  for (const [at, remove] of [[7, 0], [5, 2], [-1, 0], [0.5, 0]]) refused('INVALID', () => after(0, at, remove, ''));
  refused('INVALID', () => after(1, 0, 0, 'x'));
  edited(api, tools, { kinds: ['para', 'para', 'head'], soft: 0.3, dash: 0.15, odd: 0.4, refs: 0.3, breaks: 0.05, widths: 0.5 }, ['splice']);
});

point('[7.1, 7.2, 7.8, 9.4, 9.6] rows and cells change while the head keeps its size and the table stays whole after each step', (api, tools) => {
  const rows = [row('H'), row('a'), row('b'), row('c')], galley = api.openGalley(docOf([table('t', [1], rows, { head: 1 }), para('p', 'x')], { height: 30 }));
  const now = () => texts(galley.layout()), step = (at, remove, ...insert) => ({ op: 'rows', id: 't', at, remove, insert });
  galley.edit([step(0, 1)]);
  assert.deepEqual(now(), ['a / b / c', 'x']);
  galley.edit([step(0, 0, row('G')), { op: 'cell', id: 't', row: 1, cell: 0, runs: [{ text: 'd\ne' }] }]);
  assert.deepEqual(now(), ['G / d / e', 'G / b / c', 'x']);
  const saved = plain(galley.doc());
  refused('INVALID', () => galley.edit([step(1, 3)]));
  refused('INVALID', () => galley.edit([step(1, 3), step(1, 0, row('z'))]));
  refused('INVALID', () => galley.edit([step(1, 1, { cells: [cell('z', { down: 2 })] }), step(2, 1)]));
  refused('INVALID', () => galley.edit([step(0, 1, { cells: [cell('z', { down: 2 })] }, { cells: [] })]));
  refused('INVALID', () => galley.edit([step(4, 0, row('y', 'z'))]));
  refused('INVALID', () => galley.edit([step(3, 2)]));
  same(galley.doc(), saved);
  galley.edit([step(1, 2, { cells: [cell('z', { down: 2 })] }, { cells: [] })]);
  assert.deepEqual(now(), ['G / z / c', 'x']);
  edited(api, tools, { kinds: ['table'], blocks: [2, 4], rows: [2, 6], heads: 0.6, downs: 0.15, spans: 0.2, notes: 0.1 }, ['rows', 'rows', 'cell']);
});

const wrongBlocks = [
  (one) => ({ ...one, colour: 1 }), (one) => ({ ...one, before: null }), (one) => ({ ...one, after: 10001 }), (one) => ({ ...one, newPage: 1 }), (one) => ({ ...one, font: 'constructor' }),
  (one) => ({ ...one, id: '-a' }), (one) => ({ ...one, kind: 'list' }), ({ runs, ...one }) => one, (one) => ({ ...one, runs: [{ text: 'a\tb' }] }), (one) => ({ ...one, runs: [, { text: 'a' }] }),
  (one) => ({ ...one, runs: [{ text: 'a', ref: 'h' }] }), (one) => ({ ...one, runs: [{ note: [{ note: [] }] }] }),
  (one) => ({ ...one, left: 3, first: -4 }), (one) => ({ ...one, widows: 0 }), (one) => ({ ...one, align: 'middle' }),
];
const wrongDocs = [
  ({ page }) => { page.width = 0; }, ({ page }) => { page.noteFont = 'other'; }, ({ page }) => { page.hyphenCost = 1.5; }, ({ fonts }) => { fonts.body.shrink = fonts.body.space + 1; },
  ({ fonts }) => { fonts.body.widths = { ab: 1 }; }, ({ fonts }) => { fonts.body.widths = { ' ': 1 }; }, (doc) => { doc.fonts = {}; }, (doc) => { doc.title = 'x'; },
  ({ fonts }) => { fonts.small.lead = '8'; },
  ...wrongBlocks.map((spoil) => ({ blocks }) => { blocks[1] = spoil(para('wrong', 'a')); }),
];

point('[1.8, 3.6, 9.6, 9.7, 9.8] of several mistakes the first by the order of the rules is told, and nothing at all is changed', (api, tools) => {
  const start = () => docOf([head('h', 1, 'A'), para('p', 'see <h>'), table('t', [1, 1], [row('a', 'b')])]), ok = { op: 'splice', id: 'p', run: 0, at: 0, remove: 0, insert: 'x' };
  const put = (block, before = null) => ({ op: 'insert', before, block }), galley = api.openGalley(start()), first = plain(galley.layout());
  const cases = [
    ['NOT_FOUND', { op: 'remove', id: 'z' }, { op: 'nothing' }], ['INVALID', ok, { op: 'nothing' }, { op: 'remove', id: 'z' }], ['INVALID', put(para('h', 'a', { font: 'none' }), 'z')],
    ['NOT_FOUND', put(para('h', 'a'), 'z')], ['EXISTS', put(para('h', 'a'))], ['EXISTS', { op: 'replace', id: 'p', block: para('h', 'a') }],
    ['NOT_FOUND', { op: 'replace', id: 'z', block: para('h', 'a') }],
    ['REF', { op: 'remove', id: 'h' }], ['REF', { op: 'replace', id: 'h', block: para('h', 'a') }], ['REF', ok, { op: 'replace', id: 'h', block: head('h', 1, 'A', { numbered: false }) }],
    ['EXISTS', { op: 'remove', id: 'h' }, put(para('p', 'a'))], ['INVALID', { ...ok, id: 't' }],
    ['INVALID', { op: 'splice', id: 'z', run: 0, at: 0, remove: 0, insert: '\t' }], ['NOT_FOUND', { ...ok, id: 'z', at: 99 }],
    ['INVALID', { ...ok, run: 1 }], ['INVALID', { ...ok, run: 2 }], ['INVALID', { op: 'cell', id: 't', row: 0, cell: 2, runs: [] }], ['INVALID', { op: 'cell', id: 'p', row: 0, cell: 0, runs: [] }],
    ['INVALID', { op: 'move', id: 'p', before: 'p' }], ['NOT_FOUND', { op: 'move', id: 'p', before: 'z' }],
    ['INVALID', { op: 'page', page: { width: 5, height: 5, font: 'none' } }], ['INVALID', { op: 'insert', block: para('q', 'a') }],
  ];
  for (const [code, ...ops] of cases) refused(code, () => galley.edit([ok, ...ops]), JSON.stringify(ops));
  for (const ops of [[], null, { 0: ok, length: 1 }, [, ok], Array(1001).fill(ok)]) refused('INVALID', () => galley.edit(ops));
  for (const [n, code] of [[0, 'INVALID'], [1.5, 'INVALID'], [2, 'NOT_FOUND']]) refused(code, () => galley.page(n));
  for (const spoil of wrongBlocks) refused('INVALID', () => galley.edit([ok, put(spoil(para('h', 'a')), 'z')]), String(spoil));
  for (const spoil of wrongDocs) {
    const spoiled = docOf([para('p', '<none>'), para('q', 'a'), para('p', 'a')], {}, { small: { ...PLAIN } });
    spoil(Object.assign(spoiled, { fonts: structuredClone(spoiled.fonts) }));
    refused('INVALID', () => api.layout(spoiled), String(spoil));
  }
  same([galley.doc(), galley.layout()], [start(), first]);
  assert.deepEqual(galley.edit([{ op: 'remove', id: 'h' }, put(head('h', 1, 'A'), 'p')]), { pages: 1, changed: [] });
  // The mistakes of a whole document: a wrong value, an id twice and a wrong reference, any of them together.
  documents(api, tools, { ...MIXED, blocks: [3, 5] }, (doc, where, random) => {
    const twice = random.is(0.6), astray = random.is(0.6) || !twice, wrong = random.is(0.4) ? random.pick(wrongDocs) : null, spoiled = structuredClone(doc);
    if (twice) spoiled.blocks.push(para(doc.blocks[0].id, 'a'));
    if (astray) spoiled.blocks.push(para('astray', random.pick(['<none>', '<astray>'])));
    wrong?.(spoiled);
    const code = wrong ? 'INVALID' : twice ? 'EXISTS' : 'REF';
    for (const work of [api.layout, api.openGalley]) refused(code, () => work(spoiled), `${wrong} ${where}`);
    const open = api.openGalley(doc), { steps, now } = makeSteps(random, MIXED, doc, KINDS, 2, 'n'), spoil = random.pick(wrongBlocks);
    const last = random.pick([['NOT_FOUND', { op: 'move', id: 'none', before: null }], ['EXISTS', put(para(now.blocks[0].id, 'a'))],
      ['INVALID', put(spoil(para('new', 'a')))], ['REF', put(para('new', '<new>'))]]);
    refused(last[0], () => open.edit([...steps, last[1]]), `${last[0]} ${spoil} ${where}`);
    same([open.doc(), open.layout()], [doc, layoutOf(doc)], where);
  });
});

point('[1.6, 2.2, 2.4, 4.11, 9.1, 9.4] a new font or page reaches everything it touches, and what is given and returned stays the caller\'s', (api, tools) => {
  const given = docOf([para('p', 'aa bb{cc}', { font: undefined, before: 0 }), para('q', 'dd', { font: 'big' })], { height: 60 }, { big: { ...PLAIN, lead: 20 } });
  const written = plain(given), galley = api.openGalley(given), heights = () => galley.layout().pages.map(({ body, notes }) => [...body, ...notes].map(({ height }) => height));
  given.blocks[0].runs[0].text = given.page.font = 'zz';
  const doc = galley.doc(), shown = galley.layout();
  same(doc, written);
  assert.equal('font' in doc.blocks[0], false);
  doc.blocks[0].runs.pop();
  doc.page.width = doc.fonts.big.lead = 1;
  shown.pages[0].body[0].gaps.push(9);
  galley.page(1).notes.pop();
  same(galley.doc(), written);
  assert.deepEqual(heights(), [[10, 20, 10]]);
  assert.deepEqual(galley.edit([{ op: 'font', name: 'small', font: { ...PLAIN, lead: 5 } }]), { pages: 1, changed: [] });
  const font = { ...PLAIN, lead: 30 };
  assert.deepEqual(galley.edit([{ op: 'font', name: 'big', font }]), { pages: 1, changed: [1] });
  font.lead = 1;
  assert.deepEqual(galley.edit([{ op: 'page', page: { ...written.page, noteGap: 10 } }]), { pages: 1, changed: [] });
  assert.deepEqual(galley.edit([{ op: 'page', page: { ...written.page, noteGap: 11 } }]), { pages: 2, changed: [1, 2] });
  assert.deepEqual(galley.edit([{ op: 'page', page: { width: 4, height: 50, font: 'body', noteFont: 'small' } }]), { pages: 2, changed: [1] });
  assert.deepEqual([texts(galley.layout()), heights()], [['aa / bb[1] / | / [1] / cc', 'dd'], [[10, 10, 5, 5], [30]]]);
  for (const name of ['constructor', 'none']) refused('INVALID', () => galley.edit([{ op: 'page', page: { width: 4, height: 50, font: name } }]));
  edited(api, tools, { fonts: 0.4, notes: 0.2, noteFont: 0.6, noteIndent: 0.3, widths: 0.4, aligns: 0.3, shrink: 0.3 }, ['font', 'page', 'font', 'page', 'splice']);
});

point('[5.5, 9.2, 9.3, 9.9] fifty small edits of 2000 paragraphs cost less than ten layouts, and give the same pages', (api, tools) => {
  edited(api, tools, { refs: 0.15, notes: 0.15, fonts: 0.2, soft: 0.1, downs: 0.1, newPage: 0.08, keeps: 0.1, aligns: 0.2 });
  const attempt = (nth) => {
    const random = chance(tools.seed + nth), blocks = Array.from({ length: 2000 }, (_, index) => para(`p${index}`, makeText(random, {}, 100), { align: 'justify', widows: 2, after: 4 }));
    const doc = docOf(blocks, { width: 70, height: 600, hyphenCost: 1000, clashCost: 1000 }, { body: { ...PLAIN, space: 3, shrink: 1 } }), galley = api.openGalley(doc);
    const timed = (work) => { const start = performance.now(), value = work(); return { value, spent: performance.now() - start }; };
    const one = Math.max(timed(() => api.layout(doc)).spent, timed(() => api.layout(doc)).spent);
    let spent = 0;
    for (let count = 0; count < 50 && spent <= 10 * one; count += 1) {
      const step = { op: 'splice', id: `p${random.int(0, 1999)}`, run: 0, at: random.int(0, 200), remove: random.int(0, 12), insert: random.is(0.3) ? '' : makeText(random, {}, random.int(1, 4)) };
      const before = count % 10 ? null : galley.layout(), edit = timed(() => galley.edit([step]));
      spent += edit.spent;
      if (!before) continue;
      const after = galley.layout();
      assert.deepEqual(edit.value, { pages: after.pages.length, changed: changedPages(before, after) }, JSON.stringify(step));
    }
    assert.ok(JSON.stringify(plain(galley.layout())) === JSON.stringify(plain(api.layout(galley.doc()))), 'the pages after the edits');
    return spent / one;
  };
  const times = [attempt(0)];
  if (times[0] > 10) times.push(attempt(1));
  tools.t.diagnostic(`fifty edits took ${times.map((time) => time.toFixed(2)).join(' and ')} layouts`);
  assert.ok(times.at(-1) <= 10, `the edits took ${times.map((time) => time.toFixed(1)).join(' and ')} layouts`);
});
