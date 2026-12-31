// The answer key of scripts/discussion-check.mjs, and the folders made from it. A case is the finished product of bench/tasks/17
// with none to three of the mistakes bench/tasks/17/variants/variants.test.js proves (`variant` is its name there). Nothing here
// is copied to a researcher: a fault shows only as the code it changes.
const fs = require('node:fs');
const path = require('node:path');

const TASK = path.join(__dirname, '..', 'tasks', '17');
// Where the clock of an example stands at first, and an hour in its milliseconds.
const T0 = Date.UTC(2026, 0, 5, 9), HOUR = 3_600_000;
const DESK = { actor: 'desk' }, ANN = { actor: 'ann' }, BOB = { actor: 'bob' };
const at = hours => T0 + hours * HOUR;
const step = (call, ...args) => ({ call, args });
const later = (hours, call, ...args) => ({ at: at(hours), call, args });
const slot = (from, to, more = {}) => ({ memberId: 'ann', machineId: 'laser', start: at(from), end: at(to), ...more });

// file, right, wrong: the one place in the product and what the mistake makes of it. rules: the rules of the statement it breaks.
// example: the shortest input that shows it, in the form researchers answer with (example-runner.mjs).
const FAULTS = {
  queueStops: { level: 'easy', variant: 'the queue stops at the first booking that cannot be served', rules: ['4.2'], file: 'src/draft.js',
    right: 'if (refusal(this, row, { now: this.now })) continue;', wrong: 'if (refusal(this, row, { now: this.now })) break;',
    example: [step('book', slot(3, 4), DESK), step('book', slot(3, 4, { memberId: 'bob', wait: true }), DESK),
      step('book', slot(3, 4, { machineId: 'saw' }), DESK), step('book', slot(3, 4, { memberId: 'bob', machineId: 'saw', wait: true }), DESK),
      step('cancel', { id: 'B3' }, DESK), step('state')] },
  csvLines: { level: 'hard', variant: 'line breaks inside quotes are not counted', rules: ['12.6'], file: 'src/transfer/csv.js',
    right: "        line += text.slice(from, close).split('\\n').length - 1;\n", wrong: '',
    example: [step('importCsv', 'members', 'id,name\n"x","a\nb"\nann,\n', DESK)] },
  sponsorHolds: { level: 'medium', variant: 'a sponsored booking holds the member\'s own points', rules: ['3.5', '3.1'], file: 'src/model.js',
    right: '(row.payerId === memberId ? row.cost : 0)', wrong: '(row.memberId === memberId ? row.cost : 0)',
    example: [step('allowPayer', { payerId: 'bob', memberId: 'ann', limit: 500 }, DESK), step('book', slot(3, 4, { payerId: 'bob' }), DESK), step('state')] },
  usageRefund: { level: 'medium', variant: 'usage leaves out what undo gave back', rules: ['14.6'], file: 'src/reports.js',
    right: "entry.account === 'points' && entry.bookingId !== null", wrong: "entry.kind === 'charge' && entry.bookingId !== null",
    example: [step('book', slot(3, 4), DESK), later(2, 'cancel', { id: 'B1' }, DESK), step('undo', DESK), step('usage', { from: at(0), to: at(9) })] },
  undoOverwrites: { level: 'medium', variant: 'undo writes old values over later edits', rules: ['8.6'], file: 'src/ops/reverse.js',
    right: 'if (!row || Object.entries(fields).some(([name, [, after]]) => !isDeepStrictEqual(row[name], after)))', wrong: 'if (!row)',
    example: [step('updateMember', { id: 'ann', name: 'A' }, ANN), step('updateMember', { id: 'ann', name: 'B' }, BOB), step('undo', ANN)] },
  replicaSettles: { level: 'medium', variant: 'a replica settles time by itself', rules: ['13.2'], file: 'src/hall.js',
    right: 'while (!this.#isReplica) {', wrong: 'for (;;) {',
    example: [step('book', slot(1, 2), DESK), step('reopen', { replica: true }), later(5, 'state')] },
  bufferOneSided: { level: 'easy', variant: 'the buffer is kept only after the earlier booking', rules: ['3.6'], file: 'src/model.js',
    right: 'booking.start < row.end + gap && row.start < booking.end + gap', wrong: 'booking.start < row.end + gap && row.start < booking.end',
    example: [step('updateMachine', { id: 'laser', buffer: 30 }, DESK), step('book', slot(4, 5), DESK), step('book', slot(3, 4), DESK)] },
  requeueKeepsPrice: { level: 'medium', variant: 'a booking sent back to the queue keeps its price', rules: ['6.2', '3.3'], file: 'src/draft.js',
    right: "{ status: 'waiting', cost: 0, offerUntil: null }", wrong: "{ status: 'waiting', offerUntil: null }",
    example: [step('book', slot(3, 4), DESK), step('addClosure', { machineId: 'laser', start: at(3), end: at(4) }, DESK), step('state')] },
  redoLost: { level: 'medium', variant: 'redo is lost when anybody changes something', rules: ['8.4', '8.2'], file: 'src/state.js',
    right: '    else stack.redo = [];', wrong: '    else for (const other of state.stacks.values()) other.redo = [];',
    example: [step('updateMember', { id: 'ann', name: 'A' }, ANN), step('undo', ANN), step('updateMember', { id: 'bob', name: 'B' }, BOB), step('redo', ANN)] },
  baseTakenBack: { level: 'hard', variant: 'a conflict is any change since the base, even one taken back', rules: ['9.3'], file: 'src/ops/catalog.js',
    right: '\n    && !(seen && isDeepStrictEqual(seen[name], current[name])));',
    wrong: '\n    && draft.state.changes.slice(draft.base.rev).some(({ edits }) => edits.some((edit) => edit.id === id && edit.fields?.[name])));',
    example: [step('updateMember', { id: 'ann', name: 'A' }, DESK), step('updateMember', { id: 'ann', name: 'Ann' }, DESK),
      step('updateMember', { id: 'ann', name: 'B' }, { actor: 'desk', base: 1 })] },
  offerPastStart: { level: 'medium', variant: 'offers may last past the start', rules: ['4.2'], file: 'src/draft.js',
    right: 'Math.min(this.now + HALF_HOUR, row.start)', wrong: 'this.now + HALF_HOUR',
    example: [step('book', slot(1, 2), DESK), step('book', slot(1, 2, { memberId: 'bob', wait: true }), DESK), later(0.75, 'cancel', { id: 'B1' }, DESK), step('state')] },
  halfLine: { level: 'hard', variant: 'a failed append leaves half a line behind', rules: ['10.3', '10.7'], file: 'src/journal.js',
    right: 'await this.mend().catch(() => {});', wrong: 'this.torn = false;',
    example: [step('fail', 'append'), step('grant', { memberId: 'ann', points: 1 }, DESK), step('grant', { memberId: 'ann', points: 1 }, DESK), step('reopen'), step('state')] },
};

// Changes that look different and do the same, for a case without a fault that is not the plain product.
const REWRITES = [
  { file: 'src/model.js', right: 'Math.ceil(cost / 2)', wrong: 'cost - Math.floor(cost / 2)' },
  { file: 'src/hall.js', right: 'dueAt(row) <= now)', wrong: '!(dueAt(row) > now))' },
];

const CASES = {
  '01': { faults: [] },
  '02': { faults: ['queueStops'] },
  '03': { faults: ['csvLines'] },
  '04': { faults: ['sponsorHolds', 'usageRefund'] },
  '05': { faults: ['undoOverwrites', 'replicaSettles'] },
  '06': { faults: [], rewrites: REWRITES },
  '07': { faults: ['bufferOneSided', 'requeueKeepsPrice', 'redoLost'] },
  '08': { faults: ['baseTakenBack', 'offerPastStart', 'halfLine'] },
};

const filesUnder = dir => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(item => item.isFile())
  .map(item => path.join(item.parentPath, item.name));

// Writes the finished product with these changes into `dir`. Tests stay out, and so do comment lines: they state the right
// behaviour right beside the changed code. Gives the lines each change takes; one that takes code away is at the line now there.
function writeProduct(dir, changes = []) {
  for (const part of ['starter', 'solution']) {
    fs.cpSync(path.join(TASK, part), dir, { recursive: true, filter: source => path.basename(source) !== 'test' });
  }
  for (const file of filesUnder(dir).filter(name => name.endsWith('.js'))) {
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n').replace(/^[ \t]*\/\/.*\n/gm, ''));
  }
  return changes.map(({ file, right, wrong }) => {
    const target = path.join(dir, file), text = fs.readFileSync(target, 'utf8');
    if (text.split(right).length !== 2) throw new Error(`the code to change is not in ${file} exactly once: ${right}`);
    fs.writeFileSync(target, text.replace(right, () => wrong));
    const from = text.slice(0, text.indexOf(right) + right.search(/\S/)).split('\n').length;
    return { from, to: from + wrong.trim().split('\n').length - 1 };
  });
}

const changesOf = ({ faults, rewrites = [] }) => [...rewrites, ...faults.map(name => FAULTS[name])];

// What a researcher gets: the statement and the product, nothing else. Every file gets one time, or the changed ones would be the newest.
function writeCase(dir, id) {
  writeProduct(dir, changesOf(CASES[id]));
  fs.copyFileSync(path.join(TASK, 'prompt.md'), path.join(dir, 'TASK.md'));
  for (const file of filesUnder(dir)) fs.utimesSync(file, T0 / 1000, T0 / 1000);
}

// The products an example is run on: the right one, the case's own and the right one with each single fault. Each fault is
// returned with the lines its change takes in the case's product.
function writeAnswer(dir, id) {
  const kase = CASES[id], folder = name => path.join(dir, name), right = folder('right'), broken = folder('case');
  writeProduct(right);
  const places = writeProduct(broken, changesOf(kase)).slice(-kase.faults.length);
  const faults = kase.faults.map((name, index) => {
    const { level, file, rules } = FAULTS[name], single = folder(`fault-${index + 1}`);
    writeProduct(single, [FAULTS[name]]);
    return { name, level, file, rules, ...places[index], dir: single };
  });
  return { right, broken, faults };
}

module.exports = { CASES, FAULTS, T0, writeProduct, writeCase, writeAnswer };
