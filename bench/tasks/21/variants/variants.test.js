// Checks the task itself: solution/ passes every point, starter/ none, each variant, solution/ with one plausible mistake,
// loses a point, and every point is lost by some variant. Run from the repository: node --test bench/tasks/21/variants/variants.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TASK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEED = '20270101';

// [what is wrong, file under src/, the right code, the mistaken code]
const VARIANTS = [
  ['a sale is valued at the rate of the month it is looked at', 'earnings.js', 'home = inHome(state, sale, net)', 'home = inHome(state, { ...sale, date: lastDay(asOf) }, net)'],
  ['each refund is changed into home money by itself', 'earnings.js', 'home = inHome(state, sale, net)',
    'home = net && inHome(state, sale, own.amount) - sum(counted.map(({ amount }) => inHome(state, sale, amount)))'],
  ['every tier is rounded', 'earnings.js', 'total += BigInt(top - below) * BigInt(bps)', 'total += BigInt(divideRounded(BigInt(top - below) * BigInt(bps), 10000n)) * 10000n'],
  ['home money is worked out with floating point', 'money.js', 'return divideRounded(BigInt(amount) * top * 10n ** BigInt(homeDigits), bottom * 10n ** BigInt(digits));',
    'return Math.round(amount * (Number(top) / Number(bottom)) * 10 ** (homeDigits - digits));'],
  ['a void sale needs no rate', 'closing.js',
    'const facts = [...state.sales.values(), ...state.items];', 'const facts = [...[...state.sales.values()].filter(({ voided }) => !voided), ...state.items];'],
  ['an item taken back needs no rate', 'closing.js',
    'const facts = [...state.sales.values(), ...state.items];', 'const facts = [...state.sales.values(), ...state.items.filter(({ removed }) => !removed)];'],
  ['a rate is wanted for everybody\'s currency, paid out or not', 'closing.js', 'needRates(state, paying.map(', 'needRates(state, statements.map('],
  ['the client\'s terms are copied when the sale is entered', 'facts.js', 'state.sales.set(sale.id, { ...sale, currency',
    'const { planId, shares } = termsOf(state, sale, sale);\n      state.sales.set(sale.id, { ...sale, planId, shares, currency'],
  ['the client\'s terms are those of the day of looking', 'facts.js', 'termIn(state.agreements, clientId, month)', "termIn(state.agreements, clientId, '2099-12')"],
  ['corrections count in the order they came in', 'facts.js', 'sale.events.findLastIndex((other) => other.date <= event.date) + 1', 'sale.events.length'],
  ['a refund of the same day goes before what was there', 'facts.js', 'other.date <= event.date', 'other.date < event.date'],
  ['a correction sets back what an earlier one changed', 'earnings.js',
    'else Object.assign(own, change);', 'else Object.assign(own, { amount: sale.amount, planId: sale.planId, shares: sale.shares }, change);'],
  ['the clawback days stay those of the plan at the sale', 'earnings.js', '<= (plan.clawbackDays ?? Infinity)', '<= (termsOf(state, sale, sale).plan.clawbackDays ?? Infinity)'],
  ['refunds are held against the amount only once all are added', 'facts.js',
    '    if (refunded > amount) fail(\'EXCEEDS\', \'more refunded than sold\');\n  }', '  }\n    if (refunded > amount) fail(\'EXCEEDS\', \'more refunded than sold\');'],
  ['a refused refund uses a number', 'facts.js',
    'sale.events = withEvent(sale, { type: \'refund\', date: day, amount });\n      state.refunds += 1;',
    'state.refunds += 1;\n      sale.events = withEvent(sale, { type: \'refund\', date: day, amount });'],
  ['the last clawback day no longer counts', 'earnings.js', 'daysBetween(sale.date, date) <= (', 'daysBetween(sale.date, date) < ('],
  ['facts of later months are seen already', 'earnings.js', 'of sale.events.filter(datedBy(asOf))', 'of sale.events'],
  ['the last day in service is not in service', 'earnings.js', 'end === null || day <= end', 'end === null || day < end'],
  ['the part of someone not in service is lost', 'earnings.js', 'split(commission, present.map(({ parts }) => parts))',
    'split(commission, [...present, ...shares.filter((share) => !present.includes(share))].map(({ parts }) => parts))'],
  ['left-over units go to the first in the list', 'money.js', "a.rest === b.rest ? a.index - b.index : a.rest > b.rest ? -1 : 1", 'a.index - b.index'],
  ['the target has to be passed, not reached', 'earnings.js', 'own >= target.amount', 'own > target.amount'],
  ['the bonus comes on top of the cap', 'earnings.js', 'const allowed = Math.min(own + bonus, cap?.monthly ?? Infinity,', 'const allowed = Math.min(Math.min(own, cap?.monthly ?? Infinity) + bonus,'],
  ['the yearly cap never starts again', 'earnings.js', '`${id} ${month.slice(0, 4)}`', '`${id}`'],
  ['the cap of today is used for old months', 'earnings.js', 'termIn(state.caps, id, month)', 'termIn(state.caps, id, asOf)'],
  ['the lead of today gets what belongs to old months', 'earnings.js', 'termIn(state.leads, id, month)', 'termIn(state.leads, id, asOf)'],
  ['a lead gets a part of what the cap cut off', 'earnings.js', 'portion(rows.get(id).allowed, lead.bps)', 'portion(rows.get(id).gross, lead.bps)'],
  ['a lead has to be in service on the first day', 'earnings.js', 'atWork(state.people.get(lead.leadId), lastDay(month))', 'atWork(state.people.get(lead.leadId), firstDay(month))'],
  ['the guarantee leaves out what a lead gets', 'earnings.js', 'reached = row.allowed + sum(row.overrides.map(({ amount }) => amount))', 'reached = row.allowed'],
  ['the guarantee is paid whole for a part of a month', 'earnings.js', 'BigInt(daysBetween(from, to) + 1)', 'BigInt(Number(last.slice(8)))'],
  ['holdback is also taken from items', 'closing.js', "kind === 'earned' || kind === 'adjust').map", "kind === 'earned' || kind === 'adjust' || kind === 'item').map"],
  ['holdback is taken from the month\'s own commission only', 'closing.js', "filter(({ kind }) => kind === 'earned' || kind === 'adjust').map", "filter(({ kind }) => kind === 'earned').map"],
  ['an item follows the rate of the month being closed', 'closing.js', 'inHome(state, item, item.amount)', 'inHome(state, { ...item, date: lastDay(month) }, item.amount)'],
  ['a lead keeps a part that has come down to nothing', 'closing.js',
    'const key = lineKey(line), current = open.get(key) ?? { ...line, amount: 0 };', 'const key = lineKey(line), current = open.get(key);\n    if (!current) continue;'],
  ['holdback comes back by the terms of the month being closed', 'closing.js', 'termIn(state.holdbacks, person.id, origin).months', 'termIn(state.holdbacks, person.id, month).months'],
  ['someone who left waits for the holdback like the others', 'closing.js', '(left || addMonths(origin,', '(addMonths(origin,'],
  ['holdback is still taken from someone who left', 'closing.js', '!left && term && base > 0', 'term && base > 0'],
  ['the least payout also holds for someone who left', 'closing.js', '  if (hasLeft(person, month)) return total;\n', ''],
  ['a debt written off is taken from later money', 'closing.js', '    total = 0;\n', ''],
  ['the least payout is compared before taking whole units', 'closing.js', 'rounded < person.minPayout', 'total < person.minPayout'],
  ['item numbers are sorted as texts', 'closing.js', "a.kind === 'item' ? byNumber(a.ref, b.ref) : ", ''],
  ['statements stand in the order people were added', 'closing.js', 'const people = [...state.people.values()].sort((a, b) => byText(a.id, b.id));', 'const people = [...state.people.values()];'],
  ['a payout uses the first rate there was', 'closing.js', 'rateIn(state, currency, month)', 'rateIn(state, currency, state.rates.get(currency)?.[0].from ?? month)'],
  ['a payout of nothing in the other currency is left out', 'closing.js',
    'return { month, version, statements, payouts };', 'return { month, version, statements, payouts: payouts.filter(({ payAmount }) => payAmount) };'],
  ['what was paid before the reopening is paid again', 'closing.js', "payout.status === 'paid' && payout.month === month && payout.personId === person.id", 'false'],
  ['what was paid in the last closing only is taken off', 'closing.js',
    "payout.status === 'paid' && payout.month === month &&", "payout.status === 'paid' && payout.version === version - 1 && payout.month === month &&"],
  ['lines of reopened months still count', 'closing.js', 'closed: closedClosings(state) };', 'closed: state.closings };'],
  ['an old statement cannot be told from the one in force', 'queries.js',
    "version === undefined ? each.status === 'closed' : each.version === version", "version === undefined ? each.status === 'closed' : each.version >= version"],
  ['a last day already entered in a closed month can be changed', 'terms.js', '...[person.end, date].filter(Boolean)', '...[date].filter(Boolean)'],
  ['a target can be set for a closed month', 'terms.js', '      needOpen(state, target);\n', ''],
  ['reopening goes from the first month to the last', 'closing.js', 'filter((each) => each.month >= month).reverse();', 'filter((each) => each.month >= month);'],
  ['reopening also takes payments back', 'closing.js', " && kind !== 'payment');", ');'],
  ['the balance carries on from a reopened month', 'queries.js', 'closedClosings(state).at(-1)?.statements.find(', 'state.closings.at(-1)?.statements.find('],
  ['a failed batch keeps the steps before', 'book.js', 'draft = structuredClone(this.state);\n    const results', 'draft = this.state;\n    const results'],
  ['answers are the book\'s own objects', 'book.js',
    'return structuredClone(queries[name].run(this.state, readInput(queries[name], given, this.state)));', 'return queries[name].run(this.state, readInput(queries[name], given, this.state));'],
  ['the log keeps the object as it was given', 'book.js',
    'this.log.push({ op, input });\n    return structuredClone(result);', 'this.log.push({ op, input: structuredClone(given ?? {}) });\n    return structuredClone(result);'],
  ['an entry of a saved book is not looked at closely', 'book.js', 'const { op, input } = entry(logged);', 'const { op, input } = { ...logged };'],
  ['a dry run enters the sales', 'book.js', 'if (!input.dryRun) {', 'if (input.text) {'],
  ['the decimals are checked before the currency is known', 'tables.js',
    'const digits = state.currencies.get(currency);', 'const digits = state.currencies.get(currency ?? state.home) ?? state.currencies.get(state.home);'],
  ['a table stops at the first bad row', 'tables.js', 'problems.push({ line, code: error.code });', 'problems.push({ line, code: error.code });\n      break;'],
  ['a payout table shows the home decimals for every currency', 'tables.js', 'majorText(payout.payAmount, state.currencies.get(payout.currency))', 'home(payout.payAmount)'],
  ['a statement table leaves out what was paid before', 'tables.js', "...(paid ? [[personId, 'paid', null, null, home(-paid)]] : []),", ''],
  ['earnings leave out the rates of void sales', 'earnings.js',
    'needRates(state, ratesUsed(state.sales.values(), asOf));', 'needRates(state, ratesUsed([...state.sales.values()].filter(({ voided }) => !voided), asOf));'],
  ['earnings of a past month want all the rates', 'earnings.js', 'needRates(state, ratesUsed(state.sales.values(), asOf));', "needRates(state, ratesUsed(state.sales.values(), '2099-12'));"],
  ['a missing file is a failure of the disk', 'cli.js', "error.code === 'ENOENT' ? 'NOT_FOUND' : 'STORAGE'", "'STORAGE'"],
  ['the command line reads the book before its arguments', 'cli.js', "if (!METHODS.includes(method) || more.length) misuse('call takes a method and one argument');", ''],
];

function project(t, { solved = true, variant = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splitbook-variant-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  for (const part of ['starter', ...(solved ? ['solution'] : [])]) fs.cpSync(path.join(TASK, part), dir, { recursive: true });
  fs.cpSync(path.join(TASK, 'hidden'), path.join(dir, 'hidden'), { recursive: true });
  if (variant) {
    const [, name, right, wrong] = variant, file = path.join(dir, 'src', name), text = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    assert.equal(text.split(right).length, 2, `the code to spoil is in ${name} once`);
    fs.writeFileSync(file, text.replace(right, () => wrong));
  }
  return dir;
}

// Two stories a point, always the same: a variant has to be caught by little, and every time.
function run(cwd, files = ['hidden/acceptance.test.js'], stories = '2') {
  return new Promise((resolve) => {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(NODE_TEST_CONTEXT|AGENTRIX_)/.test(name))), SPLITBOOK_SEED: SEED, SPLITBOOK_STORIES: stories };
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd, env, windowsHide: true });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    child.on('close', () => {
      const titles = (word) => [...output.matchAll(new RegExp(`^${word} \\d+ - (.*)$`, 'gm'))].map(([, title]) => title);
      resolve({ passed: titles('ok'), failed: titles('not ok'), output });
    });
  });
}

const titlesIn = (name) => [...fs.readFileSync(path.join(TASK, 'hidden', name), 'utf8').matchAll(/^point\('(.*)', (?:async )?\(/gm)].map(([, title]) => title.replaceAll("\\'", "'"));
const POINTS = fs.readdirSync(path.join(TASK, 'hidden')).flatMap(titlesIn);

test('the solution passes all forty points and the visible checks; the starting project passes no point', { timeout: 120_000 }, async (t) => {
  const solved = project(t), [answer, bare, own] = await Promise.all([run(solved, undefined, '12'), run(project(t, { solved: false })), run(solved, ['test/book.test.js', 'test/exchange.test.js'])]);
  assert.equal(POINTS.length, 40);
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
