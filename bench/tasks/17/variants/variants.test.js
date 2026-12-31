// Checks the task itself: solution/ passes everything, starter/ does not, and each variant, solution/ with one plausible
// mistake, is caught by hidden/; what strict/ makes of it is printed. Run from the repository: node --test bench/tasks/17/variants/variants.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TASK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUITES = ['hidden', 'strict'];

// [what is wrong, file under src/, the right code, the mistaken code]
const VARIANTS = [
  ['time is settled at the moment of the call instead of the due time', 'hall.js', 'now: Math.max(dueAt(next), this.#state.at), actor', 'now, actor'],
  ['overdue changes are settled in order of number instead of time', 'hall.js', '.sort((a, b) => dueAt(a) - dueAt(b) || (a.nextAt', '.sort((a, b) => (a.nextAt'],
  ['a booking due exactly now is not yet settled', 'hall.js', 'dueAt(row) <= now)', 'dueAt(row) < now)'],
  ['the price follows the rate at the moment of booking', 'model.js', 'rateAt(world, booking.machineId, booking.start)', 'rateAt(world, booking.machineId, world.now ?? 0)'],
  ['the buffer is kept only after the earlier booking', 'model.js', 'booking.start < row.end + gap && row.start < booking.end + gap',
    'booking.start < row.end + gap && row.start < booking.end'],
  ['a sponsored booking holds the member\'s own points', 'model.js', '(row.payerId === memberId ? row.cost : 0)', '(row.memberId === memberId ? row.cost : 0)'],
  ['the late fee is rounded down', 'model.js', 'Math.ceil(cost / 2)', 'Math.floor(cost / 2)'],
  ['materials are charged in the order the engine lists them', 'model.js', 'Object.entries(booking.materials).sort(([a], [b]) => byText(a, b))', 'Object.entries(booking.materials)'],
  ['offers may last past the start', 'draft.js', 'Math.min(this.now + HALF_HOUR, row.start)', 'this.now + HALF_HOUR'],
  ['the queue stops at the first booking that cannot be served', 'draft.js', 'if (refusal(this, row, { now: this.now })) continue;', 'if (refusal(this, row, { now: this.now })) break;'],
  ['a booking sent back to the queue keeps its price', 'draft.js', "{ status: 'waiting', cost: 0, offerUntil: null }", "{ status: 'waiting', offerUntil: null }"],
  ['undo writes old values over later edits', 'ops/reverse.js', 'if (!row || Object.entries(fields).some(([name, [, after]]) => !isDeepStrictEqual(row[name], after)))', 'if (!row)'],
  ['undo skips the rules the result has to meet', 'ops/reverse.js', 'if (isBroken(draft))', 'if (false)'],
  ['undo brings bookings back after their time', 'ops/reverse.js', '<= draft.now)) {', '<= 0)) {'],
  ['redo is lost when anybody changes something', 'state.js', "    else stack.redo = [];", '    else for (const other of state.stacks.values()) other.redo = [];'],
  ['notices are also sent for what members do themselves', 'state.js', 'notice.memberId !== actor', 'notice.memberId !== null'],
  ['undo gives numbers back', 'draft.js', 'const { now: at, actor, op, target, reverses, entries, next } = this;',
    `const { now: at, actor, op, target, reverses, entries } = this, last = Math.max(0, ...[...this.tables.bookings.values()].sort(byNumber).map(({ id }) => +id.slice(1)));
    const next = target === null ? this.next : { ...this.next, booking: last + 1 };`],
  ['a conflict is any change since the base, even one taken back', 'ops/catalog.js', '\n    && !(seen && isDeepStrictEqual(seen[name], current[name])));',
    '\n    && draft.state.changes.slice(draft.base.rev).some(({ edits }) => edits.some((edit) => edit.id === id && edit.fields?.[name])));'],
  ['a repeated request is only recognised until a restart', 'state.js', 'changes.reduce(applyChange', 'changes.map(({ request, ...change }) => change).reduce(applyChange'],
  ['a repeated request is answered after its own errors', 'hall.js', 'const earlier = requestId !== undefined && !isDry',
    'if (requestId !== undefined && !isDry) run(new Draft(state, { now: this.#now(), actor, op }));\n    const earlier = requestId !== undefined && !isDry'],
  ['a dry run uses up its request id', 'hall.js', 'if (change && !isDry) {',
    'if (change && isDry && requestId) state.requests.set(requestId, { asked, result });\n    if (change && !isDry) {'],
  ['a failed append leaves half a line behind', 'journal.js', 'await this.mend().catch(() => {});', 'this.torn = false;'],
  ['a compaction cut short replays changes twice', 'journal.js', 'lines.slice(Math.max(0, changes.length - (lines[0]?.rev ?? 1) + 1))', 'lines'],
  ['a damaged last line is taken for an unfinished one', 'journal.js', "if (line[8] !== 0x20) corrupt(",
    "if (end === bytes.length - 1 && line.toString('latin1', 0, 8) !== crc32(line.subarray(9))) break;\n    if (line[8] !== 0x20) corrupt("],
  ['compacting forgets the request ids', 'journal.js', "const body = Buffer.from(JSON.stringify({ version: 1, changes }));",
    "const body = Buffer.from(JSON.stringify({ version: 1, changes: changes.map(({ request, ...change }) => change) }));"],
  ['an import forgets the next numbers', 'transfer/json.js', 'draft.next[kind] = Math.max(draft.next[kind], root[name]);', 'draft.next[kind] = Math.max(draft.next[kind], 1);'],
  ['only the first wrong object of an import is named', 'transfer/json.js', '.map(({ path }) => ({ path })));', '.map(({ path }) => ({ path })).slice(0, 1));'],
  ['line breaks inside quotes are not counted', 'transfer/csv.js', "line += text.slice(from, close).split('\\n').length - 1;", ''],
  ['a replica settles time by itself', 'hall.js', 'while (!this.#isReplica) {', 'for (;;) {'],
  ['usage leaves out what undo gave back', 'reports.js', "entry.account === 'points' && entry.bookingId !== null", "entry.kind === 'charge' && entry.bookingId !== null"],
];

function project(t, { solved = true, variant = null }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'makerhall-variant-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  for (const part of ['starter', ...(solved ? ['solution'] : [])]) fs.cpSync(path.join(TASK, part), dir, { recursive: true });
  for (const suite of SUITES) fs.cpSync(path.join(TASK, suite), path.join(dir, suite), { recursive: true });
  if (variant) {
    const [, name, right, wrong] = variant, file = path.join(dir, 'src', name), text = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    assert.equal(text.split(right).length, 2, `the code to spoil is in ${name} once`);
    fs.writeFileSync(file, text.replace(right, () => wrong));
  }
  return dir;
}

function run(cwd, ...files) {
  return new Promise((resolve) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(NODE_TEST_CONTEXT|AGENTRIX_)/.test(name)));
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd, env, windowsHide: true });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    child.on('close', () => {
      const count = (word) => Number(output.match(new RegExp(`^# ${word} (\\d+)$`, 'm'))?.[1]);
      resolve({ pass: count('pass'), fail: count('fail') + count('cancelled'), failed: [...output.matchAll(/^not ok \d+ - (.*)$/gm)].map(([, title]) => title), output });
    });
  });
}

const accept = (dir, suite) => run(dir, `${suite}/acceptance.test.js`);

test('the solution passes its own, the hidden and the strict checks; the starting project passes none', { timeout: 120_000 }, async (t) => {
  const solved = project(t, {}), bare = project(t, { solved: false });
  await Promise.all(SUITES.map(async (suite) => {
    const [{ pass, fail, output }, unsolved] = await Promise.all([accept(solved, suite), accept(bare, suite)]);
    assert.equal(fail, 0, output);
    assert.ok(pass >= (suite === 'hidden' ? 60 : 40), `${suite}: ${pass}`);
    assert.equal(unsolved.pass, 0, suite);
  }));
  assert.equal((await run(solved, 'test/basic.test.js')).fail, 0);
  assert.equal((await run(bare, 'test/basic.test.js')).pass, 0);
});

test('every check names rules of the statement, and mapping.md lists them all', () => {
  const text = fs.readFileSync(path.join(TASK, 'prompt.md'), 'utf8'), mapping = fs.readFileSync(path.join(TASK, 'mapping.md'), 'utf8');
  const rules = new Set([...text.matchAll(/^(\d+\.\d+) /gm)].map(([, rule]) => rule)), cited = new Set();
  for (const suite of SUITES) {
    for (const name of fs.readdirSync(path.join(TASK, suite))) {
      const source = fs.readFileSync(path.join(TASK, suite, name), 'utf8');
      for (const [, start] of source.matchAll(/^\s*test\([`'](.*)/gm)) {
        const list = start.match(/^\[([\d., ]+)\] /)?.[1].split(', ');
        assert.ok(list?.every((rule) => rules.has(rule)), start);
        list.forEach((rule) => cited.add(rule));
        const title = start.replace(/^\[[^\]]*\] /, '').split(/(?<!\\)[`'], /)[0].replaceAll("\\'", "'");
        assert.ok(mapping.includes(title), `mapping.md lacks: ${title}`);
      }
    }
  }
  assert.deepEqual([...rules].filter((rule) => !cited.has(rule)), ['16.1', '16.2']);
});

// Each variant keeps two processors busy, one per suite; a quarter of them stay free.
const AT_ONCE = Math.max(1, Math.floor((os.availableParallelism() * 3) / 8));

test('each variant is caught', { concurrency: AT_ONCE }, async (t) => {
  await Promise.all(VARIANTS.map((variant) => t.test(variant[0], { timeout: 120_000 }, async (sub) => {
    const dir = project(sub, { variant }), results = await Promise.all(SUITES.map((suite) => accept(dir, suite)));
    for (const [index, { pass, fail, failed, output }] of results.entries()) {
      assert.ok(pass > 0, output);
      sub.diagnostic(`${SUITES[index]}: ${fail} of ${pass + fail} fail, e.g. ${failed[0] ?? '-'}`);
    }
    assert.ok(results[0].fail > 0, 'hidden/ does not notice');
  })));
});
