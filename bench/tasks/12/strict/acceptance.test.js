import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, satisfies } from '../task-a/src/semver.js';
import { formatDuration, parseDuration } from '../task-a/src/duration.js';
import { slugify, uniqueSlug } from '../task-a/src/slug.js';
import { mergeRanges, parseRanges, subtractRanges } from '../task-a/src/ranges.js';
import { render, TemplateError } from '../task-a/src/template.js';
import { createHandler } from '../task-b/src/http/handler.js';
import { createEntryRepo } from '../task-b/src/data/entryRepo.js';
import { createTimeService } from '../task-b/src/service/timeService.js';
import { createClient } from '../task-b/src/client/apiClient.js';
import { runCli as runTimelog } from '../task-b/src/cli/main.js';
import {
  ConflictError, InsufficientStockError, InvalidStateError, ValidationError,
} from '../task-c/src/core/errors.js';
import { createDepotApp } from '../task-c/src/app.js';
import { runCli as runDepot } from '../task-c/src/cli/main.js';

// Stricter acceptance tests for the three sub-projects. Every test names the section of prompt.md, or of
// task-b/docs/interfaces.md which prompt.md makes binding, that it comes from.

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const T = { timeout: 30000 };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-strict-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

// The environment of a child process: nothing from an outer orchestrator, plus the given settings.
const childEnv = extra => ({ ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('AGENTRIX_'))), ...extra });

function runBin(file, argv, env) {
  const run = spawnSync(process.execPath, [path.join(ROOT, file), ...argv], { env: childEnv(env), encoding: 'utf8', timeout: 20000 });
  return { code: run.status, out: run.stdout, err: run.stderr };
}

// =====================================================================================================================
// Task a: toolbelt
// =====================================================================================================================

// 任务一 一.3: prereleases are compared by the precedence of 一.2 and never excluded in another way.
test('A1 semver: a prerelease meets a range exactly when its precedence does', () => {
  assert.equal(satisfies('2.0.0-rc.1', '^1.2.3'), true);
  assert.equal(satisfies('1.3.0-0', '~1.2.3'), true);
  assert.equal(satisfies('0.0.4-alpha', '^0.0.3'), true);
  assert.equal(satisfies('1.2.3-beta', '^1.2.3'), false);
  assert.equal(satisfies('1.2.3-beta.10', '^1.2.3-beta.2'), true);
  assert.equal(satisfies('1.2.3-beta.1', '~1.2.3-beta.2'), false);
  assert.equal(satisfies('v1.2.3+build.7', '=1.2.3'), true);
  assert.equal(compareVersions('1.0.0-A', '1.0.0-a'), -1);
});

// 任务一 一.3: a malformed range throws RangeError, also when an earlier alternative already matches.
test('A2 semver: every alternative of a range is checked, even after one that matches', () => {
  for (const range of ['1.0.0 || abc', '1.0.0 || 01.0.0', '1.0.0 || >=', '1.0.0 || > 0.1.0', '1.0.0 ||', '|| 1.0.0', '1.0.0 || || 1.0.0', '9.9.9 1.x', '\t\n']) {
    assert.throws(() => satisfies('1.0.0', range), RangeError, JSON.stringify(range));
  }
  assert.equal(satisfies('1.0.0', '9.9.9||1.0.0'), true);
});

// 任务一 二.1: the result, not each part, is rounded half up to whole milliseconds; the text is decimal.
test('A3 duration: decimals are rounded as written, once, on the whole result', () => {
  assert.equal(parseDuration('0.5ms'), 1);
  assert.equal(parseDuration('0.0004s 0.4ms'), 1);
  assert.equal(parseDuration('1.005s'), 1005);
  assert.equal(parseDuration('1.0005s'), 1001);
});

// 任务一 二.2 and 二.3: any safe integer survives the round trip.
test('A4 duration: the largest safe integers come back unchanged, below zero too', () => {
  for (const value of [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1, -1]) {
    assert.equal(parseDuration(formatDuration(value)), value);
  }
  assert.equal(formatDuration(-90061001), '-1d 1h 1m 1s 1ms');
  assert.throws(() => formatDuration(Number.MAX_SAFE_INTEGER + 1), TypeError);
});

// 任务一 三.1: accents go from Latin letters in either Unicode form; ß, æ and ø also in upper case or under an accent.
test('A5 slug: accents in either Unicode form, capital special letters, glued ampersands and apostrophes', () => {
  for (const [text, slug] of [['Cre\u0300me Bru\u0302le\u0301e', 'creme-brulee'], ['\u0130stanbul', 'istanbul'], ['GRO\u1E9EE', 'grosse'],
    ['\u01FCsir \u01FEre', 'aesir-ore'], ['R&D', 'r-and-d'], ['rock\u2019n\'roll', 'rocknroll'], ['&', 'and'], ['\'\u2019', '']]) {
    assert.equal(slugify(text), slug, text);
  }
});

// 任务一 三.2: the number may grow a digit, and the front part is cut again so the whole stays within maxLength.
test('A6 slug: numbers with more digits still fit maxLength, for untitled as well', () => {
  const taken = ['abcdefgh', ...[2, 3, 4, 5, 6, 7, 8, 9].map(number => `abcdef-${number}`)];
  const before = [...taken];
  assert.equal(uniqueSlug('Abcdefgh', taken, { maxLength: 8 }), 'abcde-10');
  assert.deepEqual(taken, before);
  assert.equal(uniqueSlug('!!!', new Set(['untitled']), { maxLength: 8 }), 'untitl-2');
  assert.equal(uniqueSlug('???', [], { maxLength: 5 }), 'untit');
  assert.equal(uniqueSlug('one two', ['one_two'], { maxLength: 7, separator: '_' }), 'one_2');
});

// 任务一 四.1, 四.2 and 四.4: malformed pages, and untouched inputs that are neither sorted nor merged.
test('A7 ranges: bad pages are refused, and unsorted overlapping input is handled without being changed', () => {
  for (const text of ['1 2', '1 - 2 - 3', '-3', '1e1', '0x2', '+1', '1.0', '2-1.5', ',', '1;2']) {
    assert.throws(() => parseRanges(text, { max: 9 }), RangeError, JSON.stringify(text));
  }
  assert.throws(() => parseRanges('8-', { max: 5 }), RangeError);
  const freeze = ranges => Object.freeze(ranges.map(range => Object.freeze(range)));
  const pages = freeze([[20, 30], [1, 5], [4, 12]]), removed = freeze([[25, 40], [3, 3], [2, 4], [24, 26]]);
  assert.deepEqual(subtractRanges(pages, removed), [[1, 1], [5, 12], [20, 23]]);
  assert.deepEqual(subtractRanges(pages, []), [[1, 12], [20, 30]]);
  const single = [[1, 2]], merged = mergeRanges(single);
  merged[0][1] = 99;
  assert.deepEqual(single, [[1, 2]]);
});

// 任务一 五.1 to 五.4: values are data and not template text; escaping comes last; names of inherited members are nothing special.
test('A8 template: values are never read as template text, and filters run before escaping', () => {
  const data = { first: '{{ second }}', second: '$& $1 {{{ first }}}', tag: '<b>', blank: '   ', none: [], items: ['<', '&'], word: 'abc' };
  assert.equal(render('{{ first }}|{{{ second }}}', data), '{{ second }}|$& $1 {{{ first }}}');
  assert.equal(render('{{ tag | upper }} {{ items | lower }}', data), '&lt;B&gt; &lt;, &amp;');
  assert.equal(render('{{ blank | trim | default: <none> | upper }}', data), '&lt;NONE&gt;');
  assert.equal(render('{{ none | default: empty }}{{ word.0 }}{{ word.length }}', data), 'empty');
  assert.equal(render('{{ constructor }}', { constructor: 'own' }), 'own');
  for (const bad of ['{{ word | constructor }}', '{{ word | __proto__ }}', '{{ word || upper }}', '{{ | upper }}', '{{{ word }}', '{{ word. }}']) {
    assert.throws(() => render(bad, data), TemplateError, bad);
  }
});

// =====================================================================================================================
// Task b: timelog
// =====================================================================================================================

async function listen(t, handler) {
  // A handler whose promise rejects must not take the test process down: the request is cut off instead.
  const server = http.createServer((req, res) => { Promise.resolve(handler(req, res)).catch(() => res.destroy()); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

const timelog = (t, file) => listen(t, createHandler(createTimeService(createEntryRepo(file), { now: () => new Date('2024-03-06T12:00:00Z') })));
const post = (base, body) => fetch(`${base}/entries`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

// Sends the request path exactly as written; `write` puts the body on the wire.
function rawRequest(base, options, write = request => request.end()) {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(base);
    const request = http.request({ hostname, port, agent: false, ...options }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    request.on('error', reject);
    write(request);
  });
}

// interfaces.md 1 (only a missing file counts as empty) and 3 (other errors: 500 without the cause).
test('B1 timelog: a half-written or unreadable data file answers 500 and is never overwritten', T, async t => {
  const dir = tempDir(t), file = path.join(dir, 'timelog.json');
  const { base } = await timelog(t, file);
  assert.equal((await post(base, { project: 'web', minutes: 30, date: '2024-03-01' })).status, 201);
  const whole = fs.readFileSync(file, 'utf8'), half = whole.slice(0, whole.length - 20);
  const expect500 = async () => {
    for (const response of [await post(base, { project: 'web', minutes: 5, date: '2024-03-01' }), await fetch(`${base}/entries`),
      await fetch(`${base}/entries/1`, { method: 'DELETE' }), await fetch(`${base}/summary`)]) {
      assert.deepEqual([response.status, await response.json()], [500, { error: 'internal error' }]);
    }
  };
  fs.writeFileSync(file, half);
  await expect500();
  assert.equal(fs.readFileSync(file, 'utf8'), half);
  fs.rmSync(file);
  fs.mkdirSync(file);
  await expect500();
  fs.rmdirSync(file);
  fs.writeFileSync(file, whole);
  assert.equal((await (await post(base, { project: 'web', minutes: 5, date: '2024-03-01' })).json()).id, 2);
  assert.deepEqual(fs.readdirSync(dir), ['timelog.json']);
});

// interfaces.md 3: a path that does not exist answers 404 with a JSON body.
test('B2 timelog: request paths starting with two slashes are unknown paths, not crashes or other routes', T, async t => {
  const { base } = await timelog(t, path.join(tempDir(t), 'timelog.json'));
  for (const target of ['//', '//entries', '//x/entries', '//x/summary']) {
    assert.deepEqual(await rawRequest(base, { path: target }), { status: 404, body: { error: 'not found' } }, target);
  }
});

// interfaces.md 1 (no id twice) and 2 (at most 1440 minutes a day), with requests that arrive together.
test('B3 timelog: requests sent together never pass the daily limit or share an id', T, async t => {
  const file = path.join(tempDir(t), 'timelog.json');
  const { base } = await timelog(t, file);
  const client = createClient(base);
  const results = await Promise.allSettled(Array.from({ length: 10 }, (_, index) => client.logTime({ project: `p${index}`, minutes: 200, date: '2024-03-05' })));
  const saved = results.filter(result => result.status === 'fulfilled').map(result => result.value.id).sort((a, b) => a - b);
  assert.deepEqual(saved, [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(results.filter(result => result.status === 'rejected').map(result => result.reason.status), [400, 400, 400]);
  assert.equal((await client.summary()).totalMinutes, 1400);
  assert.equal((await client.logTime({ project: 'rest', minutes: 40, date: '2024-03-05' })).id, 8);
});

function startTimelog(t, file) {
  const child = spawn(process.execPath, [path.join(ROOT, 'task-b/bin/server.js')], { env: childEnv({ PORT: '0', TIMELOG_FILE: file }), stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise(resolve => child.once('exit', resolve));
  const stop = async () => { child.kill('SIGKILL'); await exited; };
  t.after(stop);
  return new Promise((resolve, reject) => {
    let text = '';
    exited.then(() => reject(new Error('the server stopped')));
    child.stdout.on('data', chunk => {
      text += chunk;
      const url = /listening on (http:\/\/\S+)/.exec(text)?.[1];
      if (url) resolve({ url, stop });
    });
  });
}

// 任务二 做完的标准 (bin/server.js with bin/timelog.js) and interfaces.md 1 (each change is written at once, ids are not reused).
test('B4 timelog: the real commands work together, and a killed server loses neither entries nor numbering', T, async t => {
  const file = path.join(tempDir(t), 'deep', 'er', 'timelog.json');
  const first = await startTimelog(t, file);
  const cli = (url, ...argv) => runBin('task-b/bin/timelog.js', argv, { TIMELOG_URL: url });
  assert.deepEqual(cli(first.url, 'log', 'web', '1h30m', '--date', '2024-03-01'), { code: 0, out: 'logged #1 web 1:30 on 2024-03-01\n', err: '' });
  assert.equal(cli(first.url, 'log', 'a b&c', '30', '--date', '2024-03-01', '--note', '项目').code, 0);
  assert.deepEqual(cli(first.url, 'rm', '2'), { code: 0, out: 'removed #2\n', err: '' });
  await first.stop();
  const offline = cli(first.url, 'list');
  assert.deepEqual([offline.code, offline.out], [1, '']);
  assert.match(offline.err, /^error: cannot reach server: [^\n]+\n$/);
  const second = await startTimelog(t, file);
  assert.equal(cli(second.url, 'log', 'a b&c', '30', '--date', '2024-03-02', '--note', '项目').out, 'logged #3 a b&c 0:30 on 2024-03-02\n');
  assert.equal(cli(second.url, 'list', '--project', 'a b&c').out, '#3  2024-03-02  0:30  a b&c  项目\n');
  assert.equal(cli(second.url, 'report', '--format', 'md').out, '| Project | Time | Share |\n| --- | ---: | ---: |\n'
    + '| web | 1:30 | 75.0% |\n| a b&c | 0:30 | 25.0% |\n| **Total** | 2:00 | 100.0% |\n');
  assert.deepEqual([cli(second.url, 'rm', '2').code, cli(second.url, 'rm', 'two').code], [1, 2]);
});

// interfaces.md 3: the request body is JSON; how it is cut up on the way must not matter.
test('B5 timelog: a character cut in half between two pieces of the body arrives whole', T, async t => {
  const { server, base } = await timelog(t, path.join(tempDir(t), 'timelog.json'));
  const body = Buffer.from(JSON.stringify({ project: '项目', minutes: 5, date: '2024-03-01' }));
  const cut = body.indexOf(Buffer.from('项')) + 1;
  const arrived = new Promise(resolve => server.once('request', resolve));
  const reply = await rawRequest(base, { method: 'POST', path: '/entries' }, async request => {
    request.write(body.subarray(0, cut));
    await arrived;
    setTimeout(() => request.end(body.subarray(cut)), 60);
  });
  assert.deepEqual(reply, { status: 201, body: { id: 1, project: '项目', minutes: 5, date: '2024-03-01', note: '' } });
});

// interfaces.md 2 (length limits after trimming) and 3 (ValidationError: 400).
test('B6 timelog: very large requests get an ordinary answer and leave the data alone', T, async t => {
  const file = path.join(tempDir(t), 'timelog.json');
  const { base } = await timelog(t, file);
  const large = 'x'.repeat(3 * 1024 * 1024);
  const entry = { project: 'web', minutes: 5, date: '2024-03-01' };
  for (const body of [{ ...entry, note: large }, { ...entry, project: large }, { ...entry, minutes: 1e300 }]) {
    const response = await post(base, body);
    assert.equal(response.status, 400);
    assert.equal(typeof (await response.json()).error, 'string');
  }
  assert.equal(fs.existsSync(file), false);
  const padded = await post(base, { ...entry, note: ' '.repeat(5000) + 'n'.repeat(200), project: `${' '.repeat(5000)}${'p'.repeat(40)}` });
  assert.deepEqual([padded.status, (await padded.json()).note], [201, 'n'.repeat(200)]);
});

// interfaces.md 3 (deleteEntry(Number(<id>))) and 2 (id must be a positive integer, else ValidationError).
test('B7 timelog: deleting with something other than a positive whole number answers 400 and deletes nothing', T, async t => {
  const { base } = await timelog(t, path.join(tempDir(t), 'timelog.json'));
  await post(base, { project: 'web', minutes: 5, date: '2024-03-01' });
  for (const id of ['abc', '0', '-1', '1.5']) {
    assert.equal((await fetch(`${base}/entries/${id}`, { method: 'DELETE' })).status, 400, id);
  }
  const missing = await fetch(`${base}/entries/2`, { method: 'DELETE' });
  assert.deepEqual([missing.status, missing.headers.get('content-type')], [404, 'application/json; charset=utf-8']);
  assert.equal((await (await fetch(`${base}/entries`)).json()).length, 1);
});

// interfaces.md 5: CSV quotes names with a comma, a quote or a line break; Markdown escapes every | of a name.
test('B8 timelog: reports keep names with line breaks and several bars in their cell', T, async () => {
  const projects = [{ project: 'a\nb', minutes: 60, entries: 1 }, { project: 'x|y|z', minutes: 30, entries: 2 }];
  const client = { summary: async () => ({ from: null, to: null, totalMinutes: 90, projects }) };
  const report = async format => {
    let out = '';
    const code = await runTimelog(['report', '--format', format], { client, stdout: { write: text => { out += text; } }, stderr: { write() {} } });
    return { code, out };
  };
  assert.deepEqual(await report('csv'), { code: 0, out: 'project,minutes,hours,entries\n"a\nb",60,1.00,1\nx|y|z,30,0.50,2\nTOTAL,90,1.50,3\n' });
  const markdown = await report('md');
  assert.equal(markdown.code, 0);
  assert.ok(markdown.out.includes('| x\\|y\\|z | 0:30 | 33.3% |\n'), markdown.out);
});

// =====================================================================================================================
// Task c: depotflow
// =====================================================================================================================

function makeClock(iso) {
  let ms = Date.parse(iso);
  const now = () => new Date(ms);
  now.set = text => { ms = Date.parse(text); };
  return now;
}

function makeApp(t, dir = path.join(tempDir(t), 'data')) {
  const now = makeClock('2025-03-10T08:00:00.000Z');
  return { dir, now, ...createDepotApp({ dataDir: dir, now }) };
}

// Two warehouses with storage bins A-01 and A-02 (200 each) and one SKU of volume 1.
function seed(app) {
  app.catalog.createSku({ sku: 'NUT-5', name: 'Nut', unitVolume: 1 });
  for (const warehouseId of ['WH1', 'WH2']) {
    app.catalog.createWarehouse({ warehouseId, name: warehouseId });
    for (const binCode of ['A-01', 'A-02']) app.catalog.createBin({ warehouseId, binCode, zone: 'A', maxVolume: 200 });
  }
  return app;
}

const receive = (app, warehouseId, lotCode, bins, expiresAt = null) => app.inbound.receive({
  warehouseId, sku: 'NUT-5', lotCode, expiresAt, allocations: Object.entries(bins).map(([binCode, qty]) => ({ binCode, qty })) });
const order = (app, qty) => app.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'NUT-5', qty }] }).id;
const readJson = (app, name) => JSON.parse(fs.readFileSync(path.join(app.dir, name), 'utf8'));
const journalOf = app => fs.readFileSync(path.join(app.dir, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const picksOf = list => list.map(({ sku, lotCode, binCode, qty }) => ({ sku, lotCode, binCode, qty }));

// Every entry of the data folder with its exact contents; a folder standing where a file belongs is listed as such.
const diskState = app => Object.fromEntries(fs.readdirSync(app.dir).sort().map(name => {
  const file = path.join(app.dir, name);
  return [name, fs.statSync(file).isDirectory() ? 'folder' : fs.readFileSync(file, 'utf8')];
}));

function assertUnchanged(app, run, type) {
  const before = diskState(app);
  assert.throws(run, type);
  assert.deepEqual(diskState(app), before);
}

const assertClean = app => assert.deepEqual(app.ops.verifyIntegrity().issues, []);

async function depotCli(app, ...argv) {
  let out = '', err = '';
  const code = await runDepot(argv, { dataDir: app.dir, now: app.now, stdout: { write: text => { out += text; } }, stderr: { write: text => { err += text; } } });
  return { code, out, err };
}

// 任务三 2 (only a missing file reads as []), 磁盘格式 (no temporary file is left) and 原子性.
test('C2 depot: a half-written or occupied collection file is an error, stays as it is and leaves no temporary file', T, t => {
  const app = seed(makeApp(t));
  receive(app, 'WH1', 'N1', { 'A-01': 5 });
  const id = order(app, 2);
  const lots = path.join(app.dir, 'lots.json'), text = fs.readFileSync(lots, 'utf8');
  fs.writeFileSync(lots, text.slice(0, text.length / 2));
  assertUnchanged(app, () => receive(app, 'WH1', 'N2', { 'A-01': 5 }));
  assertUnchanged(app, () => app.fulfillment.allocateOrder(id));
  fs.writeFileSync(lots, text);
  const transfers = path.join(app.dir, 'transfers.json');
  fs.rmSync(transfers, { force: true });
  fs.mkdirSync(path.join(transfers, 'inside'), { recursive: true });
  assertUnchanged(app, () => app.store.writeCollection('transfers', []));
  fs.rmSync(transfers, { recursive: true });
  app.store.writeCollection('transfers', []);
  assert.equal(app.fulfillment.allocateOrder(id).order.status, 'allocated');
  assertClean(app);
});

// 任务三 15: an error writes exactly one line to stderr and nothing to stdout; runCli itself does not throw.
test('C3 depot: importing or migrating a broken file of several lines still reports one line', T, async t => {
  const app = seed(makeApp(t));
  const broken = path.join(path.dirname(app.dir), 'broken.json'), output = path.join(path.dirname(app.dir), 'out.json');
  fs.writeFileSync(broken, '{\n  "schemaVersion": oops\n}\n');
  const before = diskState(app);
  for (const argv of [['import', broken], ['migrate-v1', broken, output]]) {
    const result = await depotCli(app, ...argv);
    assert.deepEqual([result.code, result.out], [1, ''], argv[0]);
    assert.match(result.err, /^error: [^\r\n]+\n$/, argv[0]);
  }
  assert.deepEqual(diskState(app), before);
  assert.equal(fs.existsSync(output), false);
});

// 任务三 共用约定 错误类: with several errors in one call the malformed argument is reported before the missing record.
test('C4 depot: a malformed argument is reported before anything that does not exist', T, t => {
  const app = seed(makeApp(t));
  const nut = { sku: 'NUT-5', lotCode: 'N1' };
  const calls = {
    createBin: () => app.catalog.createBin({ warehouseId: 'WH9', binCode: 'A-01', zone: 'a', maxVolume: 1 }),
    createTransfer: () => app.transfers.createTransfer({ fromWarehouseId: 'WH9', toWarehouseId: 'WH2', lines: [{ ...nut, fromBinCode: 'A-01', qty: 0 }] }),
    recordCounts: () => app.stocktake.recordCounts('CNT-000404', [{ ...nut, binCode: 'A-01', countedQty: -1 }]),
    getExpiringSoonReport: () => app.analytics.getExpiringSoonReport('WH9', { withinDays: -1 }),
    receive: () => app.inbound.receive({ warehouseId: 'WH9', sku: 'nut-5', lotCode: 'N1', allocations: [{ binCode: 'A-01', qty: 1 }] }),
    reserveForOrder: () => app.allocation.reserveForOrder({ orderId: 'ORD-000404', warehouseId: 'wh1', lines: [{ sku: 'NUT-5', qty: 1 }] }),
    getStockSummary: () => app.allocation.getStockSummary({ warehouseId: 'WH9', sku: 'nut-5' }),
    pickAndPack: () => app.fulfillment.pickAndPack('ORD-000404', [{ ...nut, binCode: 'A-01', qty: 1.5 }], { maxBoxVolume: 5 }),
  };
  const wrong = [];
  for (const [name, call] of Object.entries(calls)) {
    try { call(); wrong.push(`${name}: no error`); } catch (error) { if (!(error instanceof ValidationError)) wrong.push(`${name}: ${error.name}`); }
  }
  assert.deepEqual(wrong, []);
});

// 任务三 2: stores on one folder read each other's latest data on every call; 编号: numbers are never used twice.
test('C5 depot: two running apps on one folder share stock, reservations and numbering', T, t => {
  const left = seed(makeApp(t)), right = makeApp(t, left.dir);
  receive(right, 'WH1', 'N1', { 'A-01': 5 });
  const first = order(left, 4), second = order(right, 4);
  assert.deepEqual([first, second], ['ORD-000001', 'ORD-000002']);
  assert.equal(left.fulfillment.allocateOrder(first).order.status, 'allocated');
  assert.deepEqual(right.fulfillment.allocateOrder(second).shortages, [{ sku: 'NUT-5', qty: 4 }]);
  assert.deepEqual(readJson(left, 'reservations.json').map(item => item.id), ['RES-000001']);
  right.fulfillment.cancelOrder(first);
  assert.throws(() => left.fulfillment.pickAndPack(first, [{ sku: 'NUT-5', lotCode: 'N1', binCode: 'A-01', qty: 4 }], { maxBoxVolume: 9 }), InvalidStateError);
  const { pickList } = left.fulfillment.allocateOrder(second);
  assert.deepEqual(pickList.map(item => item.reservationId), ['RES-000002']);
  right.fulfillment.pickAndPack(second, picksOf(pickList), { maxBoxVolume: 9 });
  receive(left, 'WH1', 'N2', { 'A-02': 1 });
  assert.deepEqual(journalOf(right).map(entry => entry.seq), [1, 2, 3]);
  assertClean(left);
});

// 任务三 共用约定 库存概念: an active reservation holds its stock even after its time ran out, until its status changes.
test('C6 depot: a timed-out reservation still holds its stock until it is marked expired', T, t => {
  const app = seed(makeApp(t));
  const lot = receive(app, 'WH1', 'N1', { 'A-01': 10 }).lots[0];
  const id = order(app, 8);
  app.fulfillment.allocateOrder(id, { ttlMinutes: 10 });
  const transfer = app.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: [{ sku: 'NUT-5', lotCode: 'N1', fromBinCode: 'A-01', qty: 5 }] });
  const sheet = app.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['A-01'] });
  app.stocktake.recordCounts(sheet.id, [{ binCode: 'A-01', sku: 'NUT-5', lotCode: 'N1', countedQty: 7 }]);
  app.now.set('2025-03-11T08:00:00.000Z');
  assertUnchanged(app, () => app.transfers.dispatchTransfer(transfer.id), InsufficientStockError);
  assertUnchanged(app, () => app.inbound.scrapLot(lot.id, { qty: 3, reason: 'wet' }), InsufficientStockError);
  assertUnchanged(app, () => app.stocktake.postCountSheet(sheet.id), InsufficientStockError);
  assert.equal(app.allocation.getStockSummary({ warehouseId: 'WH1', sku: 'NUT-5' }).reserved, 8);
  assert.deepEqual(app.allocation.expireStaleReservations(), { expiredCount: 1, affectedOrderIds: [id] });
  assert.equal(app.transfers.dispatchTransfer(transfer.id).status, 'in_transit');
  assertClean(app);
});

// 任务三 8 receiveTransfer: same place and lot means one record (added up), with one journal entry per line.
test('C7 depot: one lot sent from two bins into one bin becomes one record with two movements', T, t => {
  const app = seed(makeApp(t));
  receive(app, 'WH1', 'N1', { 'A-01': 5, 'A-02': 6 });
  const lines = [{ sku: 'NUT-5', lotCode: 'N1', fromBinCode: 'A-01', qty: 5 }, { sku: 'NUT-5', lotCode: 'N1', fromBinCode: 'A-02', qty: 4 }];
  const { id } = app.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines });
  app.transfers.dispatchTransfer(id);
  app.transfers.receiveTransfer(id, lines.map(({ qty, ...line }) => ({ ...line, toBinCode: 'A-01' })).reverse());
  assert.deepEqual(app.allocation.listLots({ warehouseId: 'WH2', includeEmpty: true }).map(lot => [lot.id, lot.binCode, lot.qty]), [['LOT-000003', 'A-01', 9]]);
  assert.deepEqual(journalOf(app).filter(entry => entry.type === 'TRANSFER_IN').map(entry => entry.qtyDelta).sort(), [4, 5]);
  assert.deepEqual(app.allocation.listLots({ warehouseId: 'WH1', includeEmpty: true }).map(lot => lot.qty), [0, 2]);
  assertClean(app);
});

// 任务三 8 receiveTransfer: goods that expired on the way conflict with an active record in the target bin.
test('C8 depot: goods that expired on the way are not mixed into an active record, but join it once it is swept', T, t => {
  const app = seed(makeApp(t));
  receive(app, 'WH1', 'N1', { 'A-01': 10 }, '2025-03-12');
  receive(app, 'WH2', 'N1', { 'A-01': 3 }, '2025-03-12');
  const line = { sku: 'NUT-5', lotCode: 'N1', fromBinCode: 'A-01' };
  const { id } = app.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: [{ ...line, qty: 4 }] });
  app.transfers.dispatchTransfer(id);
  app.now.set('2025-03-13T00:00:00.000Z');
  assertUnchanged(app, () => app.transfers.receiveTransfer(id, [{ ...line, toBinCode: 'A-01' }]), ConflictError);
  assert.equal(app.analytics.sweepExpiredLots('WH2').expiredLotIds.length, 1);
  app.transfers.receiveTransfer(id, [{ ...line, toBinCode: 'A-01' }]);
  assert.deepEqual(app.allocation.listLots({ warehouseId: 'WH2' }).map(lot => [lot.qty, lot.status]), [[7, 'expired']]);
  assertClean(app);
});

// 任务三 11 pickAndPack 2 and 3: picks are merged before comparing; a lot from two bins is one item of a box.
test('C9 depot: a very large order given as split, unsorted picks is packed exactly', T, t => {
  const app = seed(makeApp(t));
  for (const binCode of ['BIG-1', 'BIG-2']) app.catalog.createBin({ warehouseId: 'WH1', binCode, zone: 'B', maxVolume: 150000 });
  receive(app, 'WH1', 'N1', { 'BIG-1': 150000, 'BIG-2': 50000 });
  const id = order(app, 200000);
  app.fulfillment.allocateOrder(id);
  const pick = (binCode, qty) => ({ sku: 'NUT-5', lotCode: 'N1', binCode, qty });
  assertUnchanged(app, () => app.fulfillment.pickAndPack(id, [pick('BIG-1', 149999), pick('BIG-2', 50001)], { maxBoxVolume: 7 }), ValidationError);
  const { order: packed, parcels } = app.fulfillment.pickAndPack(id, [pick('BIG-2', 50000), pick('BIG-1', 1), pick('BIG-1', 149999)], { maxBoxVolume: 7 });
  assert.equal(parcels.length, 28572);
  assert.ok(parcels.slice(0, -1).every((box, index) => box.boxNo === index + 1 && box.volume === 7 && box.items.length === 1 && box.items[0].qty === 7));
  assert.deepEqual(parcels.at(-1), { boxNo: 28572, volume: 3, items: [{ sku: 'NUT-5', lotCode: 'N1', qty: 3 }] });
  assert.deepEqual(picksOf(packed.pickedLots), [pick('BIG-1', 150000), pick('BIG-2', 50000)]);
  assertClean(app);
});

// 任务三 15 and task-c/bin/depotflow.js: the environment variable names the folder, --data-dir wins, and exit codes are 0, 1 and 2.
test('C10 depot: the real command keeps its data between runs and lets --data-dir win', T, t => {
  const root = tempDir(t), home = path.join(root, 'home'), other = path.join(root, 'other');
  const run = (...argv) => runBin('task-c/bin/depotflow.js', argv, { DEPOTFLOW_DATA_DIR: home });
  assert.deepEqual(run('warehouse', 'add', 'WH1', '--name', 'Main'), { code: 0, out: 'warehouse WH1 created\n', err: '' });
  assert.equal(run('sku', 'add', 'NUT-5', '--volume', '1', '--name', 'Nut').code, 0);
  assert.deepEqual([1, 2].map(() => run('order', 'create', 'WH1', 'C1', '--line', 'NUT-5:2').out), ['order ORD-000001 created\n', 'order ORD-000002 created\n']);
  const before = fs.readFileSync(path.join(home, 'orders.json'), 'utf8');
  assert.equal(run('order', 'cancel', 'ORD-000001', '--data-dir', other).code, 1);
  assert.equal(fs.readFileSync(path.join(home, 'orders.json'), 'utf8'), before);
  assert.deepEqual(run('--data-dir', other, 'sku', 'list'), { code: 0, out: 'no skus\n', err: '' });
  const usage = run('order', 'cancel');
  assert.deepEqual([usage.code, usage.out], [2, '']);
  assert.match(usage.err, /^error: [^\r\n]+\n$/);
  assert.equal(run('doctor').out, 'integrity ok\n');
});

// 任务三 三: cancelOrder recomputes allocatedQty and shortages by the two definitions.
test('C11 depot: cancelling recomputes what the order holds and what it lacks', T, t => {
  const app = seed(makeApp(t));
  receive(app, 'WH1', 'N1', { 'A-01': 3 });
  const partial = order(app, 5);
  app.fulfillment.allocateOrder(partial, { mode: 'partial' });
  const cancelled = app.fulfillment.cancelOrder(partial, { reason: 'late' });
  assert.deepEqual([cancelled.status, cancelled.lines[0].allocatedQty, cancelled.shortages], ['cancelled', 0, [{ sku: 'NUT-5', qty: 5 }]]);
  const full = order(app, 3);
  assert.deepEqual(app.fulfillment.allocateOrder(full).shortages, []);
  assert.deepEqual(app.fulfillment.cancelOrder(full).shortages, [{ sku: 'NUT-5', qty: 3 }]);
  assert.deepEqual(app.orders.getOrder(full).shortages, [{ sku: 'NUT-5', qty: 3 }]);
});

// 任务三 13 verifyIntegrity: within one check the issues are sorted by entity, whatever kind of record they are about.
test('C12 depot: integrity issues of one check are sorted by entity across kinds of records', T, t => {
  const app = seed(makeApp(t));
  receive(app, 'WH1', 'N1', { 'A-01': 5, 'A-02': 5 });
  app.fulfillment.allocateOrder(order(app, 2));
  app.stocktake.openCountSheet({ warehouseId: 'WH2' });
  app.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: [{ sku: 'NUT-5', lotCode: 'N1', fromBinCode: 'A-01', qty: 1 }] });
  const change = (name, edit) => { const list = readJson(app, name); edit(list); fs.writeFileSync(path.join(app.dir, name), JSON.stringify(list)); };
  change('warehouses.json', list => list.splice(list.findIndex(item => item.warehouseId === 'WH2'), 1));
  change('reservations.json', list => { list[0].orderId = 'ORD-000404'; });
  change('lots.json', list => { for (const lot of list) lot.qty += 1; list.reverse(); });
  const [entry] = journalOf(app);
  fs.appendFileSync(path.join(app.dir, 'journal.jsonl'), JSON.stringify({ ...entry, lotCode: 'GHOST' }) + '\n');
  change('_meta.json', meta => { for (const name of ['RES', 'LOT', 'CNT', 'JRN']) meta.counters[name] = 0; });
  assert.deepEqual(app.ops.verifyIntegrity().issues.map(issue => `${issue.code} ${issue.entity}`), [
    'LEDGER_MISMATCH LOT-000001', 'LEDGER_MISMATCH LOT-000002', 'LEDGER_MISMATCH WH1/A-01/NUT-5/GHOST',
    'BROKEN_REFERENCE CNT-000001', 'BROKEN_REFERENCE RES-000001', 'BROKEN_REFERENCE TRF-000001', 'BROKEN_REFERENCE WH2/A-01', 'BROKEN_REFERENCE WH2/A-02',
    'COUNTER_BEHIND CNT', 'COUNTER_BEHIND JRN', 'COUNTER_BEHIND LOT', 'COUNTER_BEHIND RES']);
});

// 任务三 10: a found item is an item from then on, so it may be recorded again as 0; only a variance is written.
test('C13 depot: a found item counted again as nothing posts without a record or a movement', T, t => {
  const app = seed(makeApp(t));
  receive(app, 'WH1', 'N1', { 'A-01': 5 });
  const { id } = app.stocktake.openCountSheet({ warehouseId: 'WH1' });
  const count = (binCode, lotCode, countedQty) => app.stocktake.recordCounts(id, [{ binCode, sku: 'NUT-5', lotCode, countedQty }]);
  assertUnchanged(app, () => count('A-02', 'FOUND', 0), ValidationError);
  count('A-01', 'N1', 5);
  assert.deepEqual(count('A-02', 'FOUND', 4).items.map(item => item.variance), [0, 4]);
  assert.deepEqual(count('A-02', 'FOUND', 0).items.map(item => [item.lotCode, item.countedQty, item.variance]), [['N1', 5, 0], ['FOUND', 0, 0]]);
  assert.equal(app.stocktake.postCountSheet(id).status, 'posted');
  assert.deepEqual(readJson(app, 'lots.json').map(lot => [lot.lotCode, lot.qty]), [['N1', 5]]);
  assert.equal(journalOf(app).length, 1);
});

// 任务三 11 pickAndPack 1 and 共用约定 时间: a reservation is timed out from the very moment it expires.
test('C14 depot: packing works until the last moment of a reservation and not at the moment it expires', T, t => {
  const app = seed(makeApp(t));
  receive(app, 'WH1', 'N1', { 'A-01': 5 }, '2025-03-10');
  const id = order(app, 2);
  const { pickList } = app.fulfillment.allocateOrder(id, { ttlMinutes: 60 });
  app.now.set('2025-03-10T09:00:00.000Z');
  assertUnchanged(app, () => app.fulfillment.pickAndPack(id, picksOf(pickList), { maxBoxVolume: 9 }), InvalidStateError);
  app.now.set('2025-03-10T08:59:59.999Z');
  assert.equal(app.fulfillment.pickAndPack(id, picksOf(pickList), { maxBoxVolume: 9 }).order.status, 'packed');
});
