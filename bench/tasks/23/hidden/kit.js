// What the points share: one test per point, short ways to write a document, and the comparison with the model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { layoutOf } from './model.js';
import { chance, makeDoc } from './random.js';

const SEED = Number(process.env.GALLEY_SEED ?? process.env.BENCH_SEED ?? randomInt(2 ** 31));
const DOCS = Number(process.env.GALLEY_DOCS ?? 60);

// A point imports the engine itself, so a broken engine loses points instead of the whole file.
export function point(title, run) {
  test(title, { timeout: 100_000 }, async (t) => {
    t.diagnostic(`GALLEY_SEED=${SEED}`);
    const api = await import('../src/engine.js'), seed = [...title].reduce((hash, letter) => (hash * 31 + letter.charCodeAt(0)) >>> 0, SEED);
    await run(api, { seed, t });
  });
}

// Results are compared as the JSON a caller would save.
export const plain = (value) => JSON.parse(JSON.stringify(value));
export const same = (actual, expected, message) => assert.deepEqual(plain(actual), plain(expected), message);
export const refused = (code, work, message) => assert.throws(work, (error) => {
  if (typeof error.code !== 'string') throw error;
  assert.deepEqual([error.name, error.code], ['GalleyError', code], message);
  return true;
}, message);

// Every letter is 1 wide, every line 10 high and every space 1, unless a point says otherwise.
export const PLAIN = { lead: 10, space: 1, shrink: 0, other: 1 };
export const docOf = (blocks, page = {}, fonts = {}) => ({
  page: { width: 20, height: 100, font: 'body', hyphenCost: 0, clashCost: 0, ...page }, fonts: { body: PLAIN, ...fonts }, blocks,
});

// 'see <h>{why}' is a text, a reference to h and a note; a note can hold references too.
export const rich = (text) => text.split(/(\{[^}]*\}|<\w+>)/).filter(Boolean).map((part) => {
  if (part.startsWith('{')) return { note: rich(part.slice(1, -1)) };
  return part.startsWith('<') ? { ref: part.slice(1, -1) } : { text: part };
});
const runsOf = (text) => (typeof text === 'string' ? rich(text) : text);
export const para = (id, text, more = {}) => ({ kind: 'para', id, align: 'left', orphans: 1, widows: 1, runs: runsOf(text), ...more });
export const head = (id, level, text, more = {}) => ({ kind: 'head', id, level, runs: runsOf(text), ...more });
export const cell = (text, more = {}) => ({ runs: runsOf(text), ...more });
export const row = (...cells) => ({ cells: cells.map((one) => (typeof one === 'string' ? cell(one) : one)) });
export const table = (id, cols, rows, more = {}) => ({ kind: 'table', id, cols: cols.map((share) => ({ share })), rows, ...more });

// The texts of each page: the body, then, where there are notes, '|' and the notes.
export const texts = ({ pages }) => pages.map(({ body, notes }) => [...body, ...(notes.length ? [{ text: '|' }, ...notes] : [])].map(({ text }) => text).join(' / '));
export const field = ({ pages }, name, part = 'body') => pages.map((page) => page[part].map((line) => line[name]));

// Seeded documents of one sort, each laid out and compared with the model. `check` takes the place of the comparison.
export function documents({ layout }, { seed }, sort, check = (doc, where) => same(layout(doc), layoutOf(doc), where)) {
  for (let nth = 0; nth < DOCS; nth += 1) {
    const random = chance(seed + nth), doc = makeDoc(random, sort);
    check(doc, `document ${nth} of GALLEY_SEED=${SEED}: ${JSON.stringify(doc)}`, random, nth);
  }
}
