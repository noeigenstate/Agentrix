// Checks the task itself: solution/ passes every point whatever the seed, starter/ none, each service alone its own four, and a
// service that cannot be loaded, hangs or exits costs no other's points. Each variant, solution/ with one plausible mistake
// in one service, loses at least one of that service's points, and every point is lost by some variant.
// Run from the repository: node --test bench/tasks/22/variants/variants.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { points } from '../hidden/points.js';

const TASK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVICES = [...new Set(points.map(({ name }) => name))];
const titlesOf = (...names) => points.filter(({ name }) => names.includes(name)).map(({ title }) => title).sort();

// [what is wrong, service, the right code, the mistaken code]
const VARIANTS = [
  ['turns stand still outside the hours of the day', 'roster', 'const first = Math.floor((at - start) / turn) % people.length;',
    'const first = Math.floor((at - start - (at % DAY)) / turn + 1) % people.length;'],
  ['the turn goes back to the first one present', 'roster', '[...people.slice(first), ...people.slice(0, first)]', '[people[first], ...people]'],
  ['the first override entered wins', 'roster', '.findLast((one) => covers(one, at))', '.find((one) => covers(one, at))'],
  ['a stretch of duty ends where its source changes', 'roster',
    'join(segments(from, to).map(({ start, end, person }) => ({ start, end, person })), (a, b) => a.person === b.person)', 'segments(from, to)'],
  ['the night is counted in the evening only', 'roster', 'at % DAY < MORNING || at % DAY >= EVENING', 'at % DAY >= EVENING'],
  ['a trade with somebody never on duty goes through', 'roster', '.size < to.size)', '.size < 1)'],
  ['rest of just the wanted length is too little', 'roster', 'start - left.get(person) < rest)', 'start - left.get(person) <= rest)'],
  ['the next stretch is not cut after 400 days', 'roster', 'Math.min(at + LONGEST, MAX_TIME)', 'MAX_TIME'],

  ['a reading at the limit is a bad one', 'alarms', 'reading > limit : reading < limit', 'reading >= limit : reading <= limit'],
  ['coming back from easing is a new alarm', 'alarms', "to === 'silent' ? rule.burning : to === 'firing' || to === 'easing'", "to === 'silent' ? rule.burning : to === 'firing'"],
  ['the end of an alarm looks at the muting of that moment', 'alarms', '      loud = rule.loud;\n', '      loud = rule.loud && at >= rule.mutedUntil;\n'],
  ['the alarm that starts now is not counted as flapping', 'alarms', 'start > at - flap.within && start <= at', 'start > at - flap.within && start < at'],
  ['silence forgets that the rule was firing', 'alarms', "to === 'silent' ? rule.burning : to", "to === 'silent' ? false : to"],
  ['a shortened wait fires at the moment it would have ended', 'alarms', 'at: Math.max(one.at, floor), rule', 'at: one.at, rule'],
  ['a refused call still lets time pass', 'alarms', '      state = before;\n', ''],
  ['an alarm counts where it lasted, not where it started', 'alarms', 'start >= from && start < to).length', 'start < to).length'],

  ['the next step counts from when it was due to be looked at', 'paging', 'at: at + steps[next.step - 1].wait', 'at: at + steps[step - 1].wait'],
  ['the same person is called twice at one moment', 'paging', '    if (incident.pagedAt.get(person) === at) return;\n', ''],
  ['quiet hours end at midnight', 'paging', 'second >= from || second < to;', 'second >= from;'],
  ['a stand-in is called asleep or not', 'paging', 'standIn !== null && quietEnd(contactOf(standIn), at) === null', 'standIn !== null'],
  ['a newer held back call replaces the older', 'paging', 'if (!incident.waiting.has(person)) incident', 'incident'],
  ['a hold that ran out waits for the first step again', 'paging', '          runStep(incident, at);\n',
    "          Object.assign(incident, { state: 'open', next: { at: at + incident.steps[0].wait, step: 1, round: 1 } });\n"],
  ['taking over keeps the held back calls', 'paging', 'firstAck: incident.firstAck ?? at });\n        incident.waiting.clear();', 'firstAck: incident.firstAck ?? at });'],
  ['the answer time is that of the last one to take over', 'paging', 'firstAck: incident.firstAck ?? at', 'firstAck: at'],

  ['groups without news are not repeated in time', 'groups', 'at - group.lastSent >= repeat', 'at - group.lastSent > repeat'],
  ['alerts stand in the order of their text', 'groups', 'const inOrder = (alerts) => sortBy(alerts, ({ labels }) => pairs(labels));',
    'const inOrder = (alerts) => sortBy(alerts, ({ labels }) => Object.values(labels).join());'],
  ['an alert reported again keeps its old end', 'groups', "{ until, since: known.status === 'firing' ? known.since : at, status: 'firing' }",
    "{ until: until ?? known.until, since: known.status === 'firing' ? known.since : at, status: 'firing' }"],
  ['an alert that came back is news', 'groups', "since: known.status === 'firing' ? known.since : at, status: 'firing' }",
    "since: known.status === 'firing' ? known.since : at, told: known.told && known.status === 'firing', status: 'firing' }"],
  ['what is over but held back stays in the group', 'groups', "for (const alert of members) if (alert.status === 'resolved')", "for (const alert of shown) if (alert.status === 'resolved')"],
  ['a label that is missing fits no silence', 'groups', 'return wanted.every(({ name, op, value }) => {',
    'return wanted.every(({ name, op, value }) => {\n    if (!Object.hasOwn(labels, name)) return false;'],
  ['a silence ended at its very start stays listed', 'groups', "phase(entry) === 'waiting' || entry.start === at", "phase(entry) === 'waiting'"],
  ['an alert held back holds nobody back', 'groups', "other.status === 'firing' && other.key !== own",
    "other.status === 'firing' && silencedBy(other.labels, state.now).length === 0 && other.key !== own"],

  ['slow goes before down', 'uptime', "['planned', 'blind', 'down', 'slow'].find", "['planned', 'blind', 'slow', 'down'].find"],
  ['a pause breaks a stretch of bad time', 'uptime', "if (kind === 'good') isOpen = false;", "if (kind !== 'down' && kind !== 'slow') isOpen = false;"],
  ['a share is rounded to the nearest', 'uptime', 'return Number(((all - BigInt(bad)) * BigInt(FULL)) / all);', 'return Math.round(Number(all - BigInt(bad)) * FULL / Number(all));'],
  ['a place ahead of UTC has its midnight later', 'uptime', '- offset * 60;', '+ offset * 60;'],
  ['a pause for all holds for the services of that day', 'uptime', 'pause.services?.forEach(serviceOf);', 'pause.services?.forEach(serviceOf);\n      pause.services ??= [...services.keys()];'],
  ['members that do not count are taken for good ones', 'uptime', 'if (counted.length < need) sums.uncounted += length;', 'if (counted.length === 0) sums.uncounted += length;'],
  ['the worst are those with the lowest share', 'uptime', '(row) => row.availability - row.target, (row)', '(row) => row.availability, (row)'],
  ['spending just everything is overspending', 'uptime', 'if (weight * length > rest) return { at: start + Math.floor(rest / weight) + 1 };',
    'if (weight * length >= rest && weight) return { at: start + Math.ceil(rest / weight) };'],
  ['the window of a burn rate starts before time', 'uptime', 'if (counted === 0) return null;\n    return Number((BigInt(bad)', 'if (counted === 0) return 0;\n    return Number((BigInt(bad)'],

  ['lateness is measured against the newest of earlier calls', 'rollup', 'at < series.newest - late', 'at < newest - late'],
  ['a counter that starts again rises by nothing', 'rollup', 'value >= before ? value - before : value }', 'value >= before ? value - before : 0 }'],
  ['a bucket is kept by its start', 'rollup', 'start + size > series.newest - keep', 'start > series.newest - keep'],
  ['an empty bucket holds only what is still kept', 'rollup', 'find(([at]) => at < bucket.start)?.[1]',
    'find(([at]) => at < bucket.start && isKept(series, levels[0], startOf(at, levels[0].size)))?.[1]'],
  ['half is rounded up, also below zero', 'rollup', 'return Number(above < 0n ? -whole : whole);', 'return Math.floor(Number(above) / Number(below) + 0.5);'],
  ['peaks go on over an empty bucket', 'rollup', 'if (last?.end === start) Object', 'if (last) Object'],
  ['a series without a point in the bucket counts as nothing', 'rollup', 'missing: sortBy(tables.filter((table) => !has(table))', 'missing: sortBy(tables.filter(([, table]) => !table.size)'],

  ['a soft need passes on a warning', 'health', "one === 'down' ? 'warn' : 'ok')", "one === 'down' || one === 'warn' ? 'warn' : 'ok')"],
  ['a pool with silent members is down', 'health', "members.filter((one) => one === 'lost').length >= least ? 'lost'", "0 >= least ? 'lost'"],
  ['changes stand in the order of the ids', 'health', 'sortBy(touched, (key) => level.get(key) ?? 0, unique)', 'sortBy(touched, unique)'],
  ['every bad need is to blame', 'health', "effects(node).filter((one) => one.status === now)", "effects(node).filter((one) => one.status !== 'ok')"],
  ['a pinned node passes the blame on', 'health', "now === 'ok' || node.pinned !== null", "now === 'ok'"],
  ['a node written again starts afresh', 'health', "nodes.get(node.id) ?? { own", '{ own'],
  ['pools do not count as needing', 'health', "const usersOf = (key) => sortBy([...nodes.values()].filter((node) => needsOf(node.id).includes(key))",
    "const usersOf = (key) => sortBy([...nodes.values()].filter((node) => node.needs.some((need) => need.id === key))"],
  ['what is pinned counts when looking for the critical ones', 'health', "(node.id === one ? 'down' : 'ok'), () => null)", "(node.id === one ? 'down' : 'ok'))"],

  ['nothing in a field is unlike everything', 'filter', 'if (isEmpty(value)) return false;', "if (isEmpty(value)) return op === '!=';"],
  ['a bare word is looked for in texts only', 'filter', "['text', 'list'].includes(fields[name]) && holds", "fields[name] === 'text' && holds"],
  ['a field that does not exist is found while sorting only', 'filter', 'if (!Object.hasOwn(fields, word.text))', 'if (!(word.text in fields))'],
  ['a quoted number is a number', 'filter', "if (type === 'number') read = kind === 'word' && ", "if (type === 'number') read = "],
  ['a saved line is taken as it was when it was used', 'filter', "case 'saved': return matches(saved.get(node.name), one);",
    "case 'saved': return matches((node.was ??= saved.get(node.name)), one);"],
  ['a line may use itself through another', 'filter', "if (reaches(other, name))", 'if (other === name)'],
  ['and inside or gets parentheses', 'filter', "inside === 'not' || (inside === 'and' && node.kind === 'or')", "inside === 'not' || inside !== node.kind"],
  ['what is missing comes first when sorting down', 'filter', 'if (gone !== 0) return gone;', 'if (gone !== 0) return down ? -gone : gone;'],

  ['the tile just touched waits its turn', 'tiles', '(tile) => Number(!moved.includes(tile.id)), ', ''],
  ['a tile never rises past a pinned one', 'tiles', '      tile.y = 0;\n',
    "      tile.y = Math.max(0, ...placed.filter((other) => other.pinned && other.y + other.h <= tile.y && overlap({ ...tile, y: other.y }, other)).map((other) => other.y + other.h));\n"],
  ['a narrower board keeps the place and cuts the tile', 'tiles', 'x: Math.min(tile.x, columns - Math.min(tile.w, columns)) }', 'x: tile.x + tile.w > columns ? 0 : tile.x }'],
  ['packing goes by the order of the ids alone', 'tiles', '(one) => -one.w * one.h, (one) => -one.w, (one) => one.id', '(one) => one.id'],
  ['a call without effect is remembered too', 'tiles', '    if (picture(before) === picture(state)) return {};\n', ''],
  ['what was taken back can still be done after a change', 'tiles', '    future.length = 0;\n', ''],
  ['a screen ends above the first tile it would cut', 'tiles', 'for (let line = start + rows; line > start; line -= 1)', 'for (let line = start + 1; line <= start + rows; line += 1)'],
  ['a title is cut by its length, not its letters', 'tiles', 'Array.from(tile.title || tile.id)', "(tile.title || tile.id).split('')"],

  ['a put without a time to live keeps the old one', 'feed', 'ttl: optional(ttl, null), expect', 'ttl: optional(ttl), expect'],
  ['keys that end at different times share a number', 'feed', 'filter(([, fact]) => fact.until === until)', 'filter(([, fact]) => fact.until !== null && fact.until <= at)'],
  ['a step of a batch expects the number of the step before', 'feed', 'const rev = last(name).value === null ? 0 : last(name).rev;', 'const rev = before.value === null ? 0 : last(name).rev;'],
  ['a batch counts every key it wrote', 'feed', 'filter(([name, { value }]) => !same(value, last(name).value))', 'filter(([name, { value }]) => outcome.size > 1 || !same(value, last(name).value))'],
  ['the last number still known is forgotten too', 'feed', 'rev < state.rev - keep', 'rev <= state.rev - keep && rev < state.rev'],
  ['a page is cut in the middle of a number', 'feed', '    while (count > 0 && count < all.length && all[count - 1].rev === all[count].rev) count -= 1;\n', ''],
  ['a key that came and went is listed', 'feed', ' && (last(name).value ?? entryAt(fact, after).value) !== null', ''],
  ['a reader may confirm what nobody gave out', 'feed', 'rev > reader.offered', 'rev > state.rev'],
];

// The rollup variant on lateness needs the newest moment from before the call.
const ALSO = { 'lateness is measured against the newest of earlier calls': ['for (const { at, value } of points) {\n      if (series.newest',
  'const { newest } = series;\n    for (const { at, value } of points) {\n      if (series.newest'] };

function project(t, { from = ['solution'], variant = null, files = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightboard-variant-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  for (const part of ['starter', ...from]) fs.cpSync(path.join(TASK, part), dir, { recursive: true });
  fs.cpSync(path.join(TASK, 'hidden'), path.join(dir, 'hidden'), { recursive: true });
  const place = (name) => path.join(dir, 'src', 'services', `${name}.js`);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(place(name), text);
  if (variant) {
    const [title, name, right, wrong] = variant;
    let text = fs.readFileSync(place(name), 'utf8').replaceAll('\r\n', '\n');
    for (const [good, bad] of [...(ALSO[title] ? [ALSO[title]] : []), [right, wrong]]) {
      assert.equal(text.split(good).length, 2, `the code to spoil is in ${name} once`);
      text = text.replace(good, () => bad);
    }
    fs.writeFileSync(place(name), text);
    fs.writeFileSync(path.join(dir, 'hidden', 'points.js'), `import './${name}.js';\nexport { points } from './kit.js';\n`);
  }
  return dir;
}

function run(cwd, { files = ['hidden/acceptance.test.js'], seed = 20270102, stories = 15 } = {}) {
  return new Promise((resolve) => {
    const own = Object.entries(process.env).filter(([name]) => !/^(NODE_TEST_CONTEXT|AGENTRIX_|BENCH_SEED)/.test(name));
    const env = { ...Object.fromEntries(own), NIGHTBOARD_SEED: String(seed), NIGHTBOARD_STORIES: String(stories) };
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd, env, windowsHide: true });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    child.on('close', () => {
      const titles = (word) => [...output.matchAll(new RegExp(`^${word} \\d+ - (.*)$`, 'gm'))].map(([, title]) => title).sort();
      resolve({ passed: titles('ok'), failed: titles('not ok'), output });
    });
  });
}

test('the solution passes all forty points three times in a row and the visible checks; the starting project passes no point', { timeout: 120_000 }, async (t) => {
  assert.deepEqual([points.length, ...SERVICES.map((name) => titlesOf(name).length)], [40, ...Array(10).fill(4)]);
  const solved = project(t);
  for (const seed of [1, 2, 3]) {
    const { passed, failed, output } = await run(solved, { seed, stories: 40 });
    assert.deepEqual([passed, failed], [titlesOf(...SERVICES), []], output);
  }
  const own = await run(solved, { files: SERVICES.map((name) => `test/${name}.test.js`) }), bare = await run(project(t, { from: [] }));
  assert.deepEqual([own.failed, bare.passed, bare.failed.length], [[], [], 40]);
});

test('each service alone passes exactly its own four points', { timeout: 120_000 }, async (t) => {
  for (const name of SERVICES) {
    const files = { [name]: fs.readFileSync(path.join(TASK, 'solution/src/services', `${name}.js`), 'utf8') };
    assert.deepEqual((await run(project(t, { from: [], files }))).passed, titlesOf(name));
  }
});

test('a service that cannot be read, hangs or exits costs no other\'s points', { timeout: 120_000 }, async (t) => {
  const files = { roster: 'export function createRoster( {', groups: 'export function createGroups() { for (;;); }', feed: 'process.exit(0);' };
  const { passed } = await run(project(t, { files }));
  assert.deepEqual(passed, titlesOf(...SERVICES.filter((name) => !Object.hasOwn(files, name))));
});

test('every point names several rules of its service, and mapping.md lists it under each', () => {
  const rules = new Set([...fs.readFileSync(path.join(TASK, 'prompt.md'), 'utf8').matchAll(/^(\d+\.\d+) /gm)].map(([, rule]) => rule));
  const mapping = fs.readFileSync(path.join(TASK, 'mapping.md'), 'utf8').replaceAll('\r\n', '\n').split(/^## /m);
  for (const { title } of points) {
    const [, list, words] = title.match(/^\[([\d., ]+)\] (.*)$/), named = list.split(', ');
    assert.ok(named.filter((rule) => !rule.startsWith('1.')).length > 1, title);
    for (const rule of named) assert.ok(rules.has(rule) && mapping.some((part) => part.startsWith(`${rule}\n`) && part.includes(words)), `${rule}: ${title}`);
  }
});

const AT_ONCE = Math.max(1, Math.floor(os.availableParallelism() / 2));

test('each variant loses a point, and each point is lost by a variant', { concurrency: AT_ONCE }, async (t) => {
  const lost = new Set();
  await Promise.all(VARIANTS.map((variant) => t.test(variant[0], { timeout: 120_000 }, async (sub) => {
    const { passed, failed, output } = await run(project(sub, { variant })), [, name] = variant, own = titlesOf(name);
    assert.deepEqual([...passed, ...failed].sort(), own, output);
    sub.diagnostic(`${name}: ${failed.map((title) => own.indexOf(title) + 1).join(', ') || 'nothing'} of 4 lost`);
    assert.ok(failed.length > 0, 'hidden/ does not notice');
    failed.forEach((title) => lost.add(title));
  })));
  assert.deepEqual(points.map(({ title }) => title).filter((title) => !lost.has(title)), []);
});
