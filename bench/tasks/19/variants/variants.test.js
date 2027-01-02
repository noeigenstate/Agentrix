// Checks the task itself: solution/ passes every point, starter/ none, a region alone its own three and the ones that need no
// region, each variant, solution/ with one plausible mistake, loses a point, and every point is lost by some variant.
// Run from the repository: node --test bench/tasks/19/variants/variants.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TASK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), at = (...parts) => path.join(TASK, ...parts);
const OVERRIDES = JSON.parse(fs.readFileSync(at('hidden', 'overrides.json'), 'utf8')), REGIONS = Object.keys(OVERRIDES);
const KINDS = { everyday: 'everyday', limits: 'at every limit', rare: 'the rare' };

const edit = (file, right, wrong) => (dir) => {
  const name = path.join(dir, file), text = fs.readFileSync(name, 'utf8').replaceAll('\r\n', '\n');
  assert.equal(text.split(right).length, 2, `the code to spoil is in ${file} once`);
  fs.writeFileSync(name, text.replace(right, () => wrong));
};
const write = (file, text) => (dir) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
// Changes one rule file as data.
const reruled = (region, change) => (dir) => {
  const name = path.join(dir, 'rules', `${region}.json`), rules = JSON.parse(fs.readFileSync(name, 'utf8'));
  change(rules);
  fs.writeFileSync(name, JSON.stringify(rules));
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Six mistakes a region, each in another place of the next one: [what is wrong, points it has to cost, region, spoil].
const ofRegion = (region, index) => {
  const rare = OVERRIDES[region], [dropped, widened] = [rare[index % rare.length], rare[(index + 5) % rare.length]];
  const common = (rules, fits) => { const list = rules.steps.filter((step) => step.when && !rare.some(([, rule]) => same(rule, step)) && fits(step)); return list[(index * 7) % list.length]; };
  const inEvery = (rules, rule, change) => [rules.zones.special, rules.weight, rules.refuse, rules.steps].forEach((list) => {
    const place = list.findIndex((one) => same(one, rule));
    if (place >= 0) change(list, place);
  });
  return [
    ['the terms of a customer are forgotten', ['everyday', 'limits'], (rules) => rules.steps.splice(rules.steps.indexOf(common(rules, ({ when }) => when.customer)), 1)],
    ['a price is 5 off', ['limits'], (rules) => { rules.base.at(-1).prices[index % 4][index % 3] += 5; }],
    ['a zone ends one postcode early', ['limits'], ({ zones }) => {
      const range = zones.ranges.filter(([low, high]) => low !== high)[index * 3]; range[1] = String(Number(range[1]) - 1).padStart(5, '0'); }],
    ['a limit is taken one too high', ['limits'], (rules) => {
      const { when } = common(rules, (step) => step.when.value?.min || step.when.heaviest?.min || step.when.longest?.min); (when.value ?? when.heaviest ?? when.longest).min += 1; }],
    [`forgotten: ${dropped[0]}`, ['rare'], (rules) => inEvery(rules, dropped[1], (list, place) => list.splice(place, 1))],
    [`too wide: ${widened[0]}`, ['rare'], (rules) => inEvery(rules, widened[1], (list, place) => { const { when } = list[place]; delete when[Object.keys(when).at(-1)]; })],
  ].map(([name, points, change]) => [`${region}: ${name}`, points.map((point) => `${region}: ${KINDS[point]}`), region, reruled(region, change)]);
};

const THIRTEENTH = 'across: a thirteenth', STEPS = 'across: the steps', APART = 'across: a region without', FILES = 'across: twelve rule files';
const engine = (name, point, file, right, wrong) => [name, [point], 'across', edit(`src/${file}.js`, right, wrong)];
const KNOWN = "const REGIONS = ['ardenfell', 'brackwater'];\n", TOO_LONG = JSON.stringify('x'.repeat(41000));
const VARIANTS = [
  ...REGIONS.flatMap(ofRegion),

  engine('a range leaves out its last postcode', THIRTEENTH, 'conditions', 'value <= span[2]', 'value < span[2]'),
  engine('all of a set is one of it', THIRTEENTH, 'conditions', 'test.all.every(', 'test.all.some('),
  engine('a list of conditions has to hold as a whole', THIRTEENTH, 'conditions', 'when.some((one) => holds', 'when.every((one) => holds'),
  engine('a limit itself is outside', THIRTEENTH, 'conditions', 'one <= test.max', 'one < test.max'),
  engine('Sunday is day 0', THIRTEENTH, 'facts', '.getUTCDay() || 7', '.getUTCDay()'),
  engine('no voucher is null', THIRTEENTH, 'facts', "order.coupon ?? ''", 'order.coupon'),
  engine('the girth trusts the order of the sides', THIRTEENTH, 'facts', '.sort((a, b) => b - a)', ''),
  engine('size is not rounded up to the gram', THIRTEENTH, 'facts', 'Math.ceil(cubic * 1000 / divisor)', 'Math.floor(cubic * 1000 / divisor)'),
  engine('the least weight is rounded up too', THIRTEENTH, 'facts', 'return Math.max(grams, min);', 'return Math.ceil(Math.max(grams, min) / step) * step;'),
  engine('steps beyond the table have to be full', THIRTEENTH, 'base', 'Math.ceil((facts.billable', 'Math.floor((facts.billable'),
  engine('only the first table with the service counts', THIRTEENTH, 'base', 'zones.includes(facts.zone) && holds(when, facts)', 'holds(when, facts)'),
  engine('halves go up even to even', STEPS, 'amounts', 'whole % 2 === 1', 'whole % 2 === 0'),
  engine('the sign is rounded with the amount', STEPS, 'amounts', 'return amount < 0 && result !== 0 ? -result : result;',
    'return amount < 0 && result !== 0 ? -result + (rest * 2 === unit ? to : 0) : result;'),
  engine('a limit of a table is beyond it', STEPS, 'amounts', 'value <= limit', 'value < limit'),
  engine('a missing key is no number', STEPS, 'amounts', 'number.other ?? 0', 'number.other'),
  engine('the limits of an amount hold before the rounding', STEPS, 'amounts', "  amount = rounded(amount, round, BPS);\n  if (min !== undefined) amount = Math.max(amount, numberFor(min, facts));\n",
    "  if (min !== undefined) amount = Math.max(amount, numberFor(min, facts) * BPS);\n  amount = rounded(amount, round, BPS);\n"),
  engine('of two highest lines the last stays', STEPS, 'steps', 'present.find((code)', 'present.findLast((code)'),
  engine('a line of nothing is a line', STEPS, 'steps', 'const booked = [...lines].filter(([, amount]) => amount !== 0);', 'const booked = [...lines];'),
  engine('stop is passed over', STEPS, 'steps', "if (step.do === 'stop') break;", "if (step.do === 'stop') continue;"),
  engine('the condition of first is not looked at', STEPS, 'steps', 'if (!holds(step.when, now)) continue;', "if (step.do !== 'first' && !holds(step.when, now)) continue;"),
  engine('an unknown region is any error', APART, 'evaluate', "throw new RangeError('unknown region: ' + region)", "throw new Error('unknown region: ' + region)"),
  ['answers are kept and given out again', [APART], 'across', edit('src/evaluate.js', 'price(rulesOf(region), order);',
    'kept[region + JSON.stringify(order)] ??= price(rulesOf(region), order);\nconst kept = {};')],
  ['the options of the order are sorted in place', [APART], 'across', edit('src/facts.js', 'const { date, parcels } = order;', 'const { date, parcels } = order;\n  order.options.sort();')],
  ['a rule file over 40 KB', [FILES], 'across', (dir) => fs.appendFileSync(path.join(dir, 'rules', 'islemoor.json'), ' '.repeat(22000))],
  ['a rule file with a field of its own', [FILES], 'across', reruled('jorvane', (rules) => { rules.steps[3].note = 'see the manual'; })],
  ['the engine names a region', [FILES], 'across', edit('src/evaluate.js', 'const loaded = new Map();', `const loaded = new Map();\n${KNOWN}`)],
  ['the engine names a customer', [FILES], 'across', edit('src/evaluate.js', 'const loaded = new Map();', `const loaded = new Map(), special = '${OVERRIDES.ardenfell[0][1].when.customer}';`)],
  ['src/ over 60 KB', [FILES], 'across', (dir) => ['a', 'b'].forEach((name) => write(`src/${name}.js`, `export default ${TOO_LONG};\n`)(dir))],
];

// A copy of the project, spoiled where asked; without `solved` it is the starting project.
function project(t, { solved = true, spoil = () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tariffmerge-variant-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  for (const part of ['starter', ...(solved ? ['solution'] : [])]) fs.cpSync(at(part), dir, { recursive: true });
  fs.cpSync(at('hidden'), path.join(dir, 'hidden'), { recursive: true });
  spoil(dir);
  return dir;
}

// The names of the points passed and failed; with `group`, a region or `across`, only the points of that group.
function run(cwd, { seed = '20270102', group = null } = {}) {
  return new Promise((resolve) => {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(NODE_TEST_CONTEXT|AGENTRIX_)/.test(name))), TARIFF_SEED: seed };
    const some = group ? [`--test-name-pattern=\\] ${group}:`] : [];
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', ...some, 'hidden/acceptance.test.js'], { cwd, env, windowsHide: true });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    child.on('close', () => {
      const titles = (word) => [...output.matchAll(new RegExp(`^${word} \\d+ - (.*?)\\r?$`, 'gm'))].map(([, title]) => title).filter((title) => !/ # (SKIP|TODO)/.test(title));
      resolve({ passed: titles('ok'), failed: titles('not ok'), output });
    });
  });
}

const AT_ONCE = Math.max(1, Math.min(6, Math.floor(os.availableParallelism() / 2)));
// Runs the work on every item, a few at a time.
async function spread(items, work) {
  const left = [...items];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { while (left.length) await work(left.shift()); }));
}

let points = [];
test('the solution passes all forty points for three seeds, and the starting project none', { timeout: 300_000 }, async (t) => {
  const solved = project(t), bare = project(t, { solved: false });
  await spread(['1', '2', '3', null], async (seed) => {
    const { passed, failed, output } = await run(seed ? solved : bare, { seed: seed ?? '1' });
    assert.equal((seed ? failed : passed).length, 0, output);
    assert.equal(new Set(seed ? passed : failed).size, 40, output);
    if (seed) points = passed;
  });
  assert.ok(fs.existsSync(path.join(solved, 'legacy', 'index.js')), 'the project keeps its legacy/');
});

test('hidden/ goes with the rest of the task: the same old engines and rules, and every exception in its rule file once', () => {
  const files = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath ?? entry.path, entry.name))).sort();
  for (const [copy, source] of [[at('hidden', 'legacy'), at('starter', 'legacy')], [at('hidden', 'rules'), at('solution', 'rules')]]) {
    assert.deepEqual(files(copy), files(source));
    for (const file of files(copy)) assert.ok(fs.readFileSync(path.join(copy, file)).equals(fs.readFileSync(path.join(source, file))), file);
  }
  for (const [region, list] of Object.entries(OVERRIDES)) {
    const text = fs.readFileSync(at('hidden', 'rules', `${region}.json`), 'utf8');
    for (const [name, rule] of list) assert.equal(text.split(JSON.stringify(rule)).length, 2, `${region}: ${name}`);
  }
});

test('a region costs its own three points and the one for the files, and prices that come from elsewhere than its rule file count for nothing',
  { timeout: 300_000, concurrency: AT_ONCE }, async (t) => {
  const lost = (one) => points.filter((title) => one.some((name) => title.includes(`] ${name}: `)) || title.includes(FILES)).sort();
  const old = "import { legacyQuote } from './legacy/index.js';\nexport const evaluate = (region, order) => legacyQuote(region, order);\n";
  await spread([
    ['a region is missing', (dir) => fs.rmSync(path.join(dir, 'rules', 'fenholt.json')), ({ failed }) => assert.deepEqual(failed.toSorted(), lost(['fenholt']))],
    ['eleven are missing', (dir) => REGIONS.slice(1).forEach((region) => fs.rmSync(path.join(dir, 'rules', `${region}.json`))),
      ({ failed }) => assert.deepEqual(failed.toSorted(), lost(REGIONS.slice(1)))],
    ['the old engines are asked', write('src/evaluate.js', old.replace('./legacy', '../legacy')), ({ passed }) => assert.deepEqual(passed.filter((title) => !title.includes(FILES)), [])],
    ['the old engines are copied', (dir) => {
      fs.cpSync(path.join(dir, 'legacy'), path.join(dir, 'src', 'legacy'), { recursive: true }); write('src/evaluate.js', old)(dir); }, ({ passed }) => assert.deepEqual(passed, [])],
  ], ([name, spoil, check]) => t.test(name, async (sub) => check(await run(project(sub, { spoil })))));
});

test('every point names two or more rules, and mapping.md lists it under each', () => {
  const rules = new Set([...fs.readFileSync(at('prompt.md'), 'utf8').matchAll(/^(\d+\.\d+) /gm)].map(([, rule]) => rule));
  const mapping = fs.readFileSync(at('mapping.md'), 'utf8').replaceAll('\r\n', '\n').split(/^### /m);
  assert.equal(points.length, 40);
  for (const title of points) {
    const [, list, group, words] = title.match(/^\[([\d., ]+)\] (\w+): (.*)$/), named = list.split(', '), line = `${group === 'across' ? group : '<地区>'}: ${words}`;
    assert.ok(named.length > 1, title);
    for (const rule of named) assert.ok(rules.has(rule) && mapping.some((part) => part.startsWith(`${rule}\n`) && part.includes(line)), `${rule}: ${title}`);
  }
});

test('each variant loses the point it should, and each point is lost by a variant', { timeout: 600_000, concurrency: AT_ONCE }, async (t) => {
  const lost = new Set();
  await spread(VARIANTS, ([name, expected, group, spoil]) => t.test(name, async (sub) => {
    const { passed, failed, output } = await run(project(sub, { spoil }), { group });
    assert.equal(passed.length + failed.length, group === 'across' ? 4 : 3, output);
    sub.diagnostic(`${failed.length} lost: ${failed.map((title) => title.slice(title.indexOf(']') + 2, title.indexOf(']') + 40)).join(' | ')}`);
    for (const point of expected) assert.ok(failed.some((title) => title.includes(`] ${point}`)), `hidden/ does not notice: ${point}`);
    failed.forEach((title) => lost.add(title));
  }));
  assert.deepEqual(points.filter((title) => !lost.has(title)), []);
});
