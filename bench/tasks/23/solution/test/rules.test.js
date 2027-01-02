import test from 'node:test';
import assert from 'node:assert/strict';
import { layout, openGalley } from '../src/engine.js';

const FONT = { lead: 10, space: 1, shrink: 0, other: 1 };
const para = (id, text = 'a', more = {}) => ({ kind: 'para', id, runs: [{ text }], ...more });
const head = (id, more = {}) => ({ kind: 'head', id, level: 1, runs: [], ...more });
const seeing = (id, ref) => ({ kind: 'para', id, runs: [{ ref }] });
const table = (id, rows, more = {}) => ({ kind: 'table', id, cols: [{ share: 1 }, { share: 1 }], rows: rows.map((cells) => ({ cells })), ...more });
const cell = (more = {}) => ({ runs: [], ...more });
const docOf = (blocks, page = {}, fonts = { body: FONT }) => ({ page: { width: 20, height: 60, font: 'body', ...page }, fonts, blocks });
const codeOf = (work) => { try { work(); return null; } catch (error) { return error.code ?? error; } };

test('wrong documents are refused with the first code in order', () => {
  const pair = [cell(), cell()];
  const wrong = [
    null, [], { ...docOf([]), extra: 1 }, docOf([], { width: 0 }), docOf([], { font: 'none' }), docOf([], { noteFont: 'none' }), docOf([], {}, {}),
    docOf([], {}, { body: { ...FONT, shrink: 2 } }), docOf([], {}, { body: { ...FONT, widths: { ab: 1 } } }), docOf([], {}, { body: { ...FONT, widths: { ' ': 1 } } }),
    docOf([para('-p')]), docOf([para('p', 'a\tb')]), docOf([para('p', 'a', { first: -1 })]), docOf([para('p', 'a', { keep: null })]), docOf(new Array(1)),
    docOf([{ ...para('p'), runs: [{ text: 'a', ref: 'p' }] }]), docOf([{ ...para('p'), runs: [{ note: [{ note: [] }] }] }]), docOf([head('h', { keep: true })]),
    docOf([table('t', [[cell()]])]), docOf([table('t', [[cell(), cell({ span: 2 })]])]), docOf([table('t', [[...pair, cell()]])]),
    docOf([table('t', [pair], { head: 1 })]), docOf([table('t', [[cell({ down: 2 }), cell()], [cell()]], { head: 1 })]), docOf([table('t', [[cell({ down: 2 }), cell()]])]),
    docOf([para('p'), para('p'), para('q', 'a', { font: 'constructor' })]),
  ];
  wrong.forEach((doc, at) => assert.equal(codeOf(() => layout(doc)), 'INVALID', `document ${at}`));
  assert.equal(codeOf(() => layout(docOf([para('p'), seeing('p', 'none')]))), 'EXISTS');
  for (const target of ['none', 'q', 'h']) assert.equal(codeOf(() => layout(docOf([seeing('p', target), para('q'), head('h', { numbered: false })]))), 'REF');
  assert.equal(codeOf(() => layout(docOf([para('p', 'a', { keep: undefined })]))), null);
});

test('a refused edit names the first wrong step and changes nothing', () => {
  const galley = openGalley(docOf([head('h'), seeing('p', 'h'), table('t', [[cell(), cell()], [cell(), cell()]], { head: 1 })]));
  const before = [galley.doc(), galley.layout()];
  const cases = [
    ['INVALID', []], ['INVALID', {}], ['INVALID', [{ op: 'toString' }]], ['INVALID', [{ op: 'move', id: 'none', before: 'none' }]],
    ['INVALID', [{ op: 'insert', before: 'none', block: para('p', 'a', { font: 'none' }) }]], ['NOT_FOUND', [{ op: 'insert', before: 'none', block: para('p') }]],
    ['EXISTS', [{ op: 'replace', id: 'p', block: para('h') }, { op: 'remove' }]], ['NOT_FOUND', [{ op: 'splice', id: 'none', run: 9, at: 9, remove: 9, insert: '' }]],
    ['INVALID', [{ op: 'splice', id: 'p', run: 0, at: 0, remove: 0, insert: '' }]], ['INVALID', [{ op: 'splice', id: 't', run: 0, at: 0, remove: 0, insert: '' }]],
    ['INVALID', [{ op: 'rows', id: 't', at: 1, remove: 1, insert: [] }]], ['INVALID', [{ op: 'rows', id: 't', at: 2, remove: 1, insert: [] }]],
    ['INVALID', [{ op: 'rows', id: 't', at: 2, remove: 0, insert: [{ cells: [cell()] }] }]], ['INVALID', [{ op: 'cell', id: 't', row: 0, cell: 2, runs: [] }]],
    ['REF', [{ op: 'remove', id: 'h' }]], ['NOT_FOUND', [{ op: 'remove', id: 'h' }, { op: 'remove', id: 'h' }]], ['INVALID', [{ op: 'page', page: { width: 5, height: 5 } }]],
  ];
  for (const [code, ops] of cases) {
    assert.equal(codeOf(() => galley.edit(ops)), code, JSON.stringify(ops));
    assert.deepEqual([galley.doc(), galley.layout()], before);
  }
  assert.equal(codeOf(() => galley.edit([{ op: 'remove', id: 'h' }, { op: 'insert', before: 'p', block: head('h') }])), null);
  for (const n of [0, 1.5, '1', undefined]) assert.equal(codeOf(() => galley.page(n)), 'INVALID');
});

test('nothing is shared with the caller', () => {
  const doc = docOf([para('p', 'a b')]);
  const galley = openGalley(doc);
  const before = galley.layout();
  doc.blocks[0].runs[0].text = 'changed';
  galley.page(1).body[0].gaps.push(9);
  galley.doc().blocks.length = 0;
  assert.deepEqual(galley.layout(), before);
});

test('edits and long paragraphs keep their time', () => {
  const words = (from, count) => Array.from({ length: count }, (_, at) => 'abcdefg'.slice(0, 1 + ((from * 5 + at * at) % 7))).join(' ');
  const doc = docOf(Array.from({ length: 2000 }, (_, at) => para(`p${at}`, words(at, 100))), { width: 60, height: 600 });
  const time = (work) => { const start = performance.now(); work(); return performance.now() - start; };
  const galley = openGalley(doc);
  const full = time(() => layout(doc));
  const edits = time(() => { for (let at = 0; at < 50; at += 1) galley.edit([{ op: 'splice', id: `p${at * 39}`, run: 0, at: 0, remove: 1, insert: 'some more ' }]); });
  assert.ok(edits <= 10 * full, `${edits} ms for 50 edits, ${full} ms for one layout`);
  assert.ok(time(() => layout(docOf([para('p', words(1, 20000))], { width: 60 }))) < 5000);
});
