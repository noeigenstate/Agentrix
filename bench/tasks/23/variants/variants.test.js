// Checks the task itself: solution/ passes every point, starter/ none, each variant, solution/ with one plausible mistake,
// loses a point, and every point is lost by some variant. Run from the repository: node --test bench/tasks/23/variants/variants.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { everyWay } from './every-way.js';
import { layoutOf } from '../hidden/model.js';
import { chance } from '../hidden/random.js';

const TASK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEED = '20270102';

// [what is wrong, the right code in src/engine.js, the mistaken code]
const VARIANTS = [
  ['a soft hyphen stays before a marker', ' && !marks.has(at + 1))) continue;', ')) continue;'],
  ['of two soft hyphens in a row one stays', '!(isVisible(chars[at - 1]) && ', '!(isVisible(clean.chars.at(-1)) && '],
  ['of several spaces the last one stays', 'waiting ??= fonts[at];', 'waiting = fonts[at];'],
  ['a line may end between a hyphen and a marker', " && chars[at + 1] !== '-' && !marks.has(at + 1)) {", " && chars[at + 1] !== '-') {"],
  ['a line may end between two hyphens', "chars[at + 1] !== '-' && !marks.has(at + 1)) {", '!marks.has(at + 1)) {'],
  ['a line may end after a hyphen that starts a word', "char === '-' && isVisible(chars[at - 1]) && ", "char === '-' && "],
  ['the added hyphen is as wide as in the font of the letter before it', "extra: charWidth(fonts[at], '-')", "extra: charWidth(fonts[at - 1], '-')"],
  ['the second of two hyphens in a row costs no more than the first', 'costs.hyphen * (afterSoft ? 2 : 1)', 'costs.hyphen'],
  ['a clash counts only when the tight line comes first', 'one + other === TIGHT + LOOSE && one !== other', 'one === TIGHT && other === LOOSE'],
  ['a closing line counts as loose', 'return !final && 4 * spare > width', 'return 4 * spare > width'],
  ['a line just at the limit counts as loose', '4 * spare > width ? LOOSE', '4 * spare >= width ? LOOSE'],
  ['a line too wide to fit is not tight', 'const mood = moodOf(spare, width, stop.final);', 'const mood = fits ? moodOf(spare, width, stop.final) : EVEN;'],
  ['a tight closing line costs nothing', 'if (spare < 0) return 9 * spare * spare;', 'if (spare < 0 && !final) return 9 * spare * spare;'],
  ['of equal ways the one with the shorter line wins', 'total === bestCost[slot] && lines > bestLines[slot]', 'total === bestCost[slot] && lines >= bestLines[slot]'],
  ['the width of the first line also holds after a break in the text', 'const width = from ? room.rest : room.first;', 'const width = from && !stops[from - 1].final ? room.rest : room.first;'],
  ['a line too wide is moved to the left', "if (spare > 0 && shape.align === 'right')", "if (shape.align === 'right')"],
  ['a tight closing line keeps its spaces', '(spare < 0 || !stop.final)', '!stop.final'],
  ['a closing line is spread out too', 'gaps.length > 0 && (spare < 0 || !stop.final)', 'gaps.length > 0'],
  ['spaces give way evenly, whatever their own limit', '      if (taken[at] === limits[at]) continue;\n', ''],
  ['what is left of a stretch goes to the last spaces', '(at < left % gaps.length ? 1 : 0)', '(at >= gaps.length - (left % gaps.length) ? 1 : 0)'],
  ['a space does not count for the height of its line', 'height = Math.max(height, font.lead);', 'if (char !== SPACE) height = Math.max(height, font.lead);'],
  ['the added hyphen does not count for the height of its line', 'stop.soft ? fonts[stop.end].lead : 0', '0'],
  ['an empty line is as high as the text before it', 'height || shape.font.lead', 'height || (fonts[start - 1] ?? shape.font).lead'],
  ['the space before a block also stands at the top of a page', 'if (at > start.block) top += Math.max(this.blocks[at - 1].after, before);',
    'top += at > start.block ? Math.max(this.blocks[at - 1].after, before) : before;'],
  ['both spaces between two blocks are counted', 'Math.max(this.blocks[at - 1].after, block.before)', 'this.blocks[at - 1].after + block.before'],
  ['a block that wants a new page does not end the chain before it', 'this.blocks[at + 1].newPage || !block.keepNext', '!block.keepNext'],
  ['a page may end with a soft hyphen', 'lines.length - at - 1 >= widows && !line.soft', 'lines.length - at - 1 >= widows'],
  ['two lines at the end of a paragraph are not asked for', 'orphans = 2, widows = 2', 'orphans = 2, widows = 1'],
  ['a heading may be parted', 'keep = isHead, keepNext', 'keep = false, keepNext'],
  ['a heading may end a page', 'keepNext = isHead', 'keepNext = false'],
  ['a chain that does not fit gives up one line only', 'const loose = this.findEnd(start, carried, true);', 'const loose = { best: null, reach };'],
  ['left-over notes do not keep the text waiting', 'if (!end && carried.length) {',
    'if (!end && carried.length && (start.block === this.blocks.length || !this.findEnd(start, carried, true).best)) {'],
  ['the last note has to fit whole', '+ this.last.tops[1]', '+ this.last.tops.at(-1)'],
  ['left-over notes are not counted when the text is placed', 'this.gap + this.fixed +', 'this.gap +'],
  ['the space above the notes is not counted when the text is placed', 'return this.gap + this.fixed', 'return this.fixed'],
  ['the space above the notes is kept on pages without notes', '    if (!this.any && !this.last) return 0;\n', ''],
  ['notes stand in the order of the lines of a row', 'notes.sort((a, b) => a.number - b.number).map(', 'notes.map('],
  ['the last note is the one met last', '!this.last || note.number > this.last.number', 'note'],
  ['a note too high for its page starts above it', 'Math.max(this.noteGap, this.height - used)', 'this.height - used'],
  ['a line too high for its page still takes a line of its notes', 'this.noteGap - end.height, false)', 'this.noteGap - end.height, true)'],
  ['new notes stand before those left over', '[...carried, ...this.freshNotes(start, end)]', '[...this.freshNotes(start, end), ...carried]'],
  ['the indent of a note does not make its lines shorter', 'rest: Math.max(1, page.width - indent)', 'rest: page.width'],
  ['a marker always has the font of its block', 'strand.mark(this.addNote(run.note), runFont)', 'strand.mark(this.addNote(run.note), font)'],
  ['the first line of a note is as high as one of the page\'s font', 'this.notes.set(number, { number, lines,',
    'if (lines[0]) lines[0].height = this.setting.fonts[page.font].lead;\n    this.notes.set(number, { number, lines,'],
  ['deeper counts go on after a higher heading', '    counts.fill(0, block.level);\n', ''],
  ['headings without a number are counted', '    if (!numbered) continue;\n', ''],
  ['what is left of the width goes to the first columns of any kind', 'if (col.share && over > 0)', 'if (over > 0)'],
  ['the gaps are not taken off before the columns share', 'width - fixed - gap * (cols.length - 1)', 'width - fixed'],
  ['a cell over several rows makes the first one higher', 'heights[last] += ', 'heights[cell.row] += '],
  ['the gaps under a cell over several rows are forgotten', 'sum + height, gap * (cell.down - 1))', 'sum + height, 0)'],
  ['cells over several rows are taken from the top one on', 'a.row + a.down - b.row - b.down', 'a.row - b.row'],
  ['rows joined step by step are parted', 'end = Math.max(end, row + cell.down);', 'end = Math.max(row + 1, row + cell.down);'],
  ['a part of a row has inner space on top only', 'return 2 * this.pad + Math.max(', 'return this.pad + Math.max('],
  ['a head of just half the page is not repeated', '2 * this.headHeight <= pageHeight', '2 * this.headHeight < pageHeight'],
  ['a repeated head is never too high', 'from === 0 || 2 * this.headHeight <= pageHeight', 'true'],
  ['the gap under the head is forgotten', '? this.headHeight + this.gap : 0', '? this.headHeight : 0'],
  ['the notes of a head wait for the last row', 'units[0].notes.unshift(', 'units.at(-1).notes.unshift('],
  ['a row may be parted although it would fit the next page', 'legal: !keep && k === group.size - 1', 'legal: !keep'],
  ['a table that wants to stay whole is parted', 'legal: !keep && k === group.size - 1', 'legal: k === group.size - 1'],
  ['a reference keeps the number it had', ', ...entry.refs.map((ref) => headNumbers.get(ref))]', ']'],
  ['later notes keep the numbers they had', '[entry.notes ? firstNote : 0, ', '[0, '],
  ['every page laid out again counts as changed', 'at >= now.pages.length || !samePage(page, now.pages[at])', 'page !== now.pages[at]'],
  ['a refused reference leaves the edit in place', 'const nextState = applyOps(state, ops);', 'const nextState = applyOps(state, ops);\n      state = nextState;'],
  ['old pages are taken again whatever notes were left over', '?.find((index) => sameCarried(old.pages[index].carried, carried))', '?.[0]'],
  ['a page is kept although the block after it changed', 'reach: Math.max(reach, next.block)', 'reach: end.block'],
  ['every edit breaks every line again', 'if (entry.key !== key || entry.setting !== setting) {', 'if (entry) {'],
  ['a splice counts characters', 'target.text.slice(0, at) + insert + target.text.slice(at + remove)',
    "[...target.text].slice(0, at).join('') + insert + [...target.text].slice(at + remove).join('')"],
  ['the head shrinks with its rows', "invalid('a table has 1 to 10000 rows');\n    return { entries: entries.with(index, entryOf({ ...block, rows }, fonts)) };",
    "invalid('a table has 1 to 10000 rows');\n    const head = Math.max(0, (block.head ?? 0) - Math.max(0, Math.min(remove, (block.head ?? 0) - at)));\n"
      + "    return { entries: entries.with(index, entryOf({ ...block, rows, ...(block.head && { head }) }, fonts)) };"],
  ['an id in use is told before a missing place', '    const at = placeBefore(entries, before);\n', '    refuseTaken(entries, entry.id);\n    const at = placeBefore(entries, before);\n'],
  ['constructor passes for a font', 'for (const font of fontNames) if (!Object.hasOwn(fonts, font))', 'for (const font of fontNames) if (!(font in fonts))'],
  ['the returned document is the galley\'s own', 'doc: () => structuredClone({ page: state.page, fonts: state.fonts, blocks: state.entries.map(({ block }) => block) })',
    'doc: () => ({ page: state.page, fonts: state.fonts, blocks: state.entries.map(({ block }) => block) })'],
  ['the returned gaps are the galley\'s own', 'gaps: [...line.gaps]', 'gaps: line.gaps'],
  ['a new page keeps the old lines', 'setting: isSameMeasure ? setting : makeSetting(page, fonts)', 'setting'],
  ['a new space above the notes is overlooked', ' || (old.page.noteGap ?? 0) !== (page.noteGap ?? 0)', ''],
];

function project(t, { solved = true, variant = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'galley-variant-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  for (const part of ['starter', ...(solved ? ['solution'] : [])]) fs.cpSync(path.join(TASK, part), dir, { recursive: true });
  fs.cpSync(path.join(TASK, 'hidden'), path.join(dir, 'hidden'), { recursive: true });
  if (variant) {
    const [, right, wrong] = variant, file = path.join(dir, 'src', 'engine.js'), text = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    assert.equal(text.split(right).length, 2, 'the code to spoil is there once');
    fs.writeFileSync(file, text.replace(right, () => wrong));
  }
  return dir;
}

// Fewer documents than a real grading and always the same: a variant has to be caught by little, and every time.
function run(cwd, files = ['hidden/acceptance.test.js'], docs = '30') {
  return new Promise((resolve) => {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(NODE_TEST_CONTEXT|AGENTRIX_)/.test(name))), GALLEY_SEED: SEED, GALLEY_DOCS: docs };
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd, env, windowsHide: true });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    child.on('close', () => {
      const titles = (word) => [...output.matchAll(new RegExp(`^${word} \\d+ - (.*)$`, 'gm'))].map(([, title]) => title);
      resolve({ passed: titles('ok'), failed: titles('not ok'), output });
    });
  });
}

const PARTS = { 'lines.js': 6, 'pages.js': 6, 'notes.js': 6, 'tables.js': 5, 'edits.js': 7 };
const titlesIn = (name) => [...fs.readFileSync(path.join(TASK, 'hidden', name), 'utf8').matchAll(/^point\('(.*)', \(/gm)].map(([, title]) => title.replaceAll("\\'", "'"));
const POINTS = Object.keys(PARTS).flatMap(titlesIn);

test('the solution passes all thirty points and its own checks; the starting project passes no point', { timeout: 120_000 }, async (t) => {
  const solved = project(t), [answer, bare, own] = await Promise.all([run(solved, undefined, '60'), run(project(t, { solved: false })), run(solved, ['test/*.test.js'])]);
  assert.deepEqual(Object.keys(PARTS).map((name) => titlesIn(name).length), Object.values(PARTS));
  assert.deepEqual([bare.passed, own.failed], [[], []]);
  assert.deepEqual(answer.failed, [], answer.output);
  assert.deepEqual(answer.passed.toSorted(), POINTS.toSorted());
});

test('every point names two or more rules of different chapters, and mapping.md lists it under each', () => {
  const rules = new Set([...fs.readFileSync(path.join(TASK, 'prompt.md'), 'utf8').matchAll(/^(\d+\.\d+) /gm)].map(([, rule]) => rule));
  const mapping = fs.readFileSync(path.join(TASK, 'mapping.md'), 'utf8').replaceAll('\r\n', '\n').split(/^## /m);
  for (const title of POINTS) {
    const [, list, words] = title.match(/^\[([\d., ]+)\] (.*)$/), named = list.split(', ');
    assert.ok(new Set(named.map((rule) => rule.split('.')[0])).size > 1, title);
    for (const rule of named) assert.ok(rules.has(rule) && mapping.some((part) => part.startsWith(`${rule}\n`) && part.includes(words)), `${rule}: ${title}`);
  }
});

test('the model breaks lines as trying every way does', () => {
  const { int, is, pick } = chance(Number(SEED));
  for (let count = 0; count < 3000; count += 1) {
    const text = Array.from({ length: int(3, 11) }, () => 'abcdefg'.slice(0, int(1, 5)) + pick([' ', ' ', ' ', '\u00ad', '-', '\n'])).join('').slice(0, -1), isJustified = is(0.6);
    const page = { width: int(5, 14), height: 10000, font: 'b', hyphenCost: pick([0, 4, 30]), clashCost: pick([0, 9, 50]) }, font = { lead: 1, space: 3, shrink: int(0, 2), other: 1 };
    const mine = layoutOf({ page, fonts: { b: font }, blocks: [{ kind: 'para', id: 'p', align: isJustified ? 'justify' : 'left', runs: [{ text }] }] }).pages[0].body;
    assert.equal(mine.map((line) => line.text).join(' / '), everyWay(text, page, font, isJustified), JSON.stringify([text, page, font, isJustified]));
  }
});

const AT_ONCE = Math.max(1, Math.floor(os.availableParallelism() / 2));

test('each variant loses a point, and each point is lost by a variant', { concurrency: AT_ONCE }, async (t) => {
  const known = run(project(t)), lost = new Set();
  await Promise.all(VARIANTS.map((variant) => t.test(variant[0], { timeout: 120_000 }, async (sub) => {
    const { passed, failed, output } = await run(project(sub, { variant })), before = await known, fresh = failed.filter((title) => !before.failed.includes(title));
    assert.ok(passed.length > 0, output);
    sub.diagnostic(`${fresh.length} of ${POINTS.length} lost: ${fresh.map((title) => title.split(']')[0].slice(1)).join(' | ')}`);
    assert.ok(fresh.length > 0, 'hidden/ does not notice');
    fresh.forEach((title) => lost.add(title));
  })));
  assert.deepEqual(POINTS.filter((title) => !lost.has(title)), []);
});
