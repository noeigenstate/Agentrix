// Checks the task itself: solution/ passes every point and guard, starter/ only the guards; each cause left in alone loses its
// own four points, each plausible mistake loses something, every point and guard is lost by something, and other right repairs
// lose nothing. Run from the repository: node --test bench/tasks/20/variants/variants.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TASK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEED = '20270101';
const AT_ONCE = Math.min(4, Math.max(1, Math.floor(os.availableParallelism() / 2)));

// [file of the cause under src/, the file of hidden/ with its points]
const CAUSES = {
  clock: ['clock/stamp-clock.js', 'clock.js'],
  batch: ['sync/batcher.js', 'batches.js'],
  key: ['sync/uploader.js', 'delivery.js'],
  merge: ['merge/table.js', 'merging.js'],
  compact: ['hub/compactor.js', 'compaction.js'],
  resume: ['sync/resume-point.js', 'position.js'],
  index: ['hub/sheet-rebuild.js', 'sheet-index.js'],
};

const [CLOCK, BATCH, KEY, MERGE, COMPACT, RESUME, INDEX] = Object.values(CAUSES).map(([file]) => file);
const MOVED = 'bytes = batch.reduce((sum, carried) => sum + sizeOf(carried), 0);';
const SEEN = 'seen.wall > wall || (seen.wall === wall && seen.count > count)';
const KEYED = '`${notebookId}:${from}-${to}`';
const FOUND = 'const row = mergeOp(before, op);';
const SKIP = 'if (firstSeq === replica.position() + 1) replica.skipTo(lastSeq);';
const WANTED = 'const wanted = ({ seq, op }) =>\n';
const GONE = 'const gone = new Set(sealed.flatMap(segment => segment.entries).filter(({ op }) => op.type === \'withdraw\').map(({ op }) => op.reading));\n  ';
const early = condition => `if (${condition} && before.latest !== null && op.stamp <= before.latest) return { row: before, changed: false };\n      ${FOUND}`;

// What is wrong, then edits to the solution as [file, the right code, the mistaken code].
const MISTAKES = [
  ['a stamp of the same time always brings its count', [CLOCK, SEEN, 'seen.wall >= wall']],
  ['own stamps of the same time are passed over', [CLOCK, SEEN, 'seen.wall > wall || (seen.wall === wall && seen.count > count && seen.node !== node)']],
  ['odd place: stamps an hour ahead fall back to the clock on the wall', [CLOCK, 'if (time > wall) {', 'if (time > wall || wall - time > 3_600_000) {']],
  ['the moved ops count, but one cut is thought to be enough', [BATCH, 'while (batch.length && (batch', 'if (batch.length && (batch']],
  ['a second cut, but the moved ops count nothing', [BATCH, MOVED, 'bytes = 0;']],
  ['the size of the batch before is taken along', [BATCH, MOVED, '']],
  ['visits are cut wherever a batch is full', [BATCH, 'const cut = cutBefore(batch, op);', 'const cut = batch.length;']],
  ['ops are measured in characters', [BATCH, 'byteLength(JSON.stringify(op))', 'JSON.stringify(op).length']],
  ['the envelope is forgotten', [BATCH, 'maxBytes - ENVELOPE_BYTES', 'maxBytes']],
  ['the key does not say whose batch it is', [KEY, KEYED, '`${from}-${to}`']],
  ['the key says only how many ops there are', [KEY, KEYED, '`${notebookId}:${ops.length}`']],
  ['the key lasts until the app starts again', [KEY, KEYED, '`${notebookId}:${started}:${from}-${to}`'], [KEY, '  return {\n', '  const started = Math.random();\n  return {\n']],
  ['the key changes with what else waits', [KEY, KEYED, '`${notebookId}:${from}-${to}/${outbox.pending().length}`']],
  ['early amendments are still passed over', [MERGE, FOUND, early("op.type === 'amend'")]],
  ['early withdrawals are still passed over', [MERGE, FOUND, early("op.type === 'withdraw'")]],
  ['a record that comes late is still passed over', [MERGE, FOUND, early("op.type === 'record'")]],
  ['early ops count only until the record is there', [MERGE, FOUND, early('before.recorded')]],
  ['the table always says that something changed', [MERGE, 'changed: row !== before', 'changed: true']],
  ['one change decides for the whole reading', [COMPACT, '`${op.reading}|${field}`', 'op.reading']],
  ['a change has to decide all its fields to stay', [COMPACT, 'Object.keys(op.fields).some(', 'Object.keys(op.fields).every(']],
  ['nothing is ever dropped', [COMPACT, "op.type !== 'amend' ||", 'true ||']],
  ['odd place: a withdrawn reading goes altogether', [COMPACT, WANTED, `${GONE}${WANTED}    !gone.has(op.reading) && (`], [COMPACT, '.seq === seq);', '.seq === seq));']],
  ['odd place: of a withdrawn reading only the withdrawal stays', [COMPACT, WANTED, `${GONE}${WANTED}    (!gone.has(op.reading) || op.type === 'withdraw') && (`], [COMPACT, '.seq === seq);', '.seq === seq));']],
  ['own batches are always fetched again', [RESUME, SKIP, '']],
  ['a small gap is passed over', [RESUME, SKIP, 'if (firstSeq > replica.position() && firstSeq <= replica.position() + 3) replica.skipTo(lastSeq);']],
  ['an old receipt takes the position back', [RESUME, SKIP, 'if (firstSeq <= replica.position() + 1) replica.skipTo(lastSeq);']],
  ['the open segment is taken as read', [INDEX, 'sheets.markThrough(lastSeq);', 'sheets.markThrough(log.lastSeq());']],
  ['the mark stays at the beginning', [INDEX, 'sheets.markThrough(lastSeq);', '']],
  ['the mark asks for a last entry where none is left', [INDEX, 'sheets.markThrough(lastSeq);', 'sheets.markThrough(entries.at(-1).seq);']],
  ['odd place: numbers go on behind the highest one that waits', ['notebook/numbers.js', 'let next = reserved + 1;',
    "const waiting = (disk.read('outbox.jsonl') ?? '').split('\\n').filter(Boolean).map(line => JSON.parse(line.slice(9)).number);\n  let next = Math.max(0, ...waiting) + 1;"]],
];

// Other ways to keep to docs/, which cost nothing.
const OTHERS = [
  ['a receipt may begin before the position', [RESUME, SKIP, 'if (firstSeq <= replica.position() + 1 && lastSeq > replica.position()) replica.skipTo(lastSeq);']],
  ['the key names the first number only', [KEY, KEYED, '`${notebookId}/${from}`']],
  ['the latest op is known by its stamp', [MERGE, FOUND, `if (op.stamp === before.latest) return { row: before, changed: false };\n      ${FOUND}`]],
  ['the open segment has a say in what is superseded', [COMPACT, 'of sealed.flatMap(segment => segment.entries)) {', 'of log.entriesAfter(0)) {']],
  ['the mark is set once, behind the last sealed segment', [INDEX, 'sheets.markThrough(lastSeq);', 'void lastSeq;'], [INDEX, 'return catchUp(sheets, log);', 'sheets.markThrough(log.sealed().at(-1)?.lastSeq ?? 0);\n  return catchUp(sheets, log);']],
  ['numbers are saved one by one', ['notebook/numbers.js', 'BLOCK = 50', 'BLOCK = 1']],
];

const readText = file => fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');

// A project with the hidden tests in it. `left` names files that stay as in the starting project.
function project(t, { solved = true, edits = [], left = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidewell-variant-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  for (const part of ['starter', ...(solved ? ['solution'] : [])]) fs.cpSync(path.join(TASK, part), dir, { recursive: true });
  fs.cpSync(path.join(TASK, 'hidden'), path.join(dir, 'hidden'), { recursive: true });
  for (const file of left) fs.copyFileSync(path.join(TASK, 'starter/src', file), path.join(dir, 'src', file));
  for (const [name, right, wrong] of edits) {
    const file = path.join(dir, 'src', name), text = readText(file);
    assert.equal(text.split(right).length, 2, `the code to change is in ${name} once: ${right}`);
    fs.writeFileSync(file, text.replace(right, () => wrong));
  }
  return dir;
}

// Six weekends a point, always the same ones: a mistake has to be caught by little, and every time.
function run(cwd, weekends = '6') {
  return new Promise(resolve => {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(NODE_TEST_CONTEXT|AGENTRIX_)/.test(name))), TIDEWELL_SEED: SEED, TIDEWELL_WEEKENDS: weekends };
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', 'hidden/acceptance.test.js'], { cwd, env, windowsHide: true });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    child.on('close', () => {
      const titles = word => [...output.matchAll(new RegExp(`^${word} \\d+ - (.*?)\\r?$`, 'gm'))].map(([, title]) => title);
      resolve({ passed: titles('ok'), failed: titles('not ok'), output });
    });
  });
}

const titlesIn = name => [...readText(path.join(TASK, 'hidden', name)).matchAll(/^(?:point|weekend)\('(.*?)', /gm)].map(([, title]) => title);
const GUARDS = titlesIn('guards.js'), WEEKENDS = titlesIn('weekends.js');
const POINTS = [...Object.values(CAUSES).flatMap(([, tests]) => titlesIn(tests)), ...WEEKENDS];
const ALL = [...POINTS, ...GUARDS].sort(), lost = new Set();

const filesUnder = dir => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'));

test('the grader\'s neighbours and its sim/ are the starting project\'s, apart from the causes', () => {
  const changed = (part, from) => filesUnder(path.join(TASK, 'hidden', part))
    .filter(file => readText(path.join(TASK, 'hidden', part, file)) !== readText(path.join(TASK, 'starter', from, file))).sort();
  assert.deepEqual(changed('sim', 'sim'), []);
  assert.deepEqual(changed('src', 'src'), [...Object.values(CAUSES).map(([file]) => file), 'errors.js'].sort());
});

test('thirty-six points and three guards, each listed with its rules in mapping.md', () => {
  assert.deepEqual([POINTS.length, WEEKENDS.length, GUARDS.length, new Set(ALL).size], [36, 8, 3, 39]);
  const docs = ['rules', 'protocol', 'storage', 'interfaces'].map(name => readText(path.join(TASK, `starter/docs/${name}.md`))).join('\n');
  const mapping = readText(path.join(TASK, 'mapping.md'));
  for (const title of ALL) {
    const [, rules, words] = title.match(/^\[(.+?)\] (.*)$/);
    for (const rule of rules.split(', ')) assert.ok(/^end \d(-\d)?$/.test(rule) || new RegExp(`^${rule} `, 'm').test(docs), `${rule}: ${title}`);
    assert.ok(mapping.includes(`| ${rules} | ${words} |`), title);
  }
});

test('the solution passes everything, the starting project only the guards', { timeout: 120_000 }, async t => {
  const [answer, bare] = await Promise.all([run(project(t), '24'), run(project(t, { solved: false }), '24')]);
  assert.deepEqual(answer.passed.toSorted(), ALL, answer.output);
  assert.deepEqual(bare.passed.toSorted(), GUARDS.toSorted());
  assert.deepEqual(bare.failed.toSorted(), POINTS.toSorted());
});

test('causes, mistakes and other right ways', { concurrency: AT_ONCE }, async t => {
  const note = (sub, { passed, failed, output }) => {
    assert.equal(passed.length + failed.length, ALL.length, output);
    sub.diagnostic(`${failed.length} lost: ${failed.map(title => title.split(']')[0].slice(1)).join(' | ')}`);
    failed.forEach(title => lost.add(title));
  };
  const causes = Object.entries(CAUSES).map(([name, [file, tests]]) => t.test(`left in alone: ${name}`, { timeout: 120_000 }, async sub => {
    const result = await run(project(sub, { left: [file] }), '24'), others = [...WEEKENDS, ...titlesIn(tests)];
    note(sub, result);
    assert.deepEqual(result.failed.filter(title => !WEEKENDS.includes(title)).sort(), titlesIn(tests).sort());
    assert.ok(result.failed.some(title => WEEKENDS.includes(title)) && result.failed.every(title => others.includes(title)));
  }));
  // The project's own index then hides the lines that come twice, but the module is still wrong.
  const hidden = t.test('left in alone: index, and sheets.js passes over what it has', { timeout: 120_000 }, async sub => {
    const edits = [['hub/sheets.js', 'sheets.get(key).push(op.reading);', 'if (!sheets.get(key).includes(op.reading)) sheets.get(key).push(op.reading);']];
    const result = await run(project(sub, { left: [INDEX], edits }));
    note(sub, result);
    assert.deepEqual(result.failed.sort(), titlesIn(CAUSES.index[1]).sort());
  });
  const mistakes = MISTAKES.map(([name, ...edits]) => t.test(name, { timeout: 120_000 }, async sub => {
    const result = await run(project(sub, { edits }));
    note(sub, result);
    assert.ok(result.failed.length, 'hidden/ does not notice');
    if (name.startsWith('odd place')) assert.ok(result.failed.some(title => GUARDS.includes(title)), 'no guard notices');
  }));
  const others = OTHERS.map(([name, ...edits]) => t.test(`right as well: ${name}`, { timeout: 120_000 }, async sub => {
    const { failed, output } = await run(project(sub, { edits }));
    assert.deepEqual(failed, [], output);
  }));
  await Promise.all([...causes, hidden, ...mistakes, ...others]);
  assert.deepEqual(ALL.filter(title => !lost.has(title)), []);
});
