import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createEntryRepo } from '../src/data/entryRepo.js';
import { createTimeService } from '../src/service/timeService.js';
import { createHandler } from '../src/http/handler.js';
import { createClient } from '../src/client/apiClient.js';
import { runCli } from '../src/cli/main.js';
import { startServer } from '../src/server.js';
import { ApiError, NotFoundError, ValidationError } from '../src/errors.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timelog-06-hidden-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const entry = (project, minutes, date, note = '') => ({ project, minutes, date, note });

// A layer-1 repo in memory that records the calls made to it.
function memoryRepo(initial = []) {
  const entries = initial.map((item, index) => ({ id: index + 1, ...item }));
  const calls = [];
  let nextId = entries.length + 1;
  const matches = ({ project, from, to }) => item => (project === undefined || item.project === project)
    && (from === undefined || item.date >= from) && (to === undefined || item.date <= to);
  return {
    calls,
    entries,
    add(input) { calls.push(['add', input]); const saved = { id: nextId++, ...input }; entries.push(saved); return { ...saved }; },
    get(id) { calls.push(['get', id]); const found = entries.find(item => item.id === id); return found ? { ...found } : null; },
    list(filter = {}) {
      calls.push(['list', filter]);
      return entries.filter(matches(filter)).sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id).map(item => ({ ...item }));
    },
    remove(id) {
      calls.push(['remove', id]);
      const index = entries.findIndex(item => item.id === id);
      if (index === -1) return false;
      entries.splice(index, 1);
      return true;
    },
  };
}

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

function fakeFetch(reply) {
  const calls = [];
  const fetch = async (url, init = {}) => { calls.push({ url, init }); return reply(url, init); };
  return { fetch, calls };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function cli(argv, client) {
  let stdout = '', stderr = '';
  const code = await runCli(argv, { client, stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } } });
  return { code, stdout, stderr };
}

// A layer-4 client that records the calls made to it.
function fakeClient(replies = {}) {
  const calls = [];
  const method = name => async (...args) => {
    calls.push([name, ...args]);
    const reply = replies[name];
    return typeof reply === 'function' ? reply(...args) : reply;
  };
  return { calls, logTime: method('logTime'), listEntries: method('listEntries'), deleteEntry: method('deleteEntry'), summary: method('summary') };
}

// 1. Data layer
test('data: add, get, filters and order', t => {
  const repo = createEntryRepo(path.join(tempDir(t), 'nested', 'deeper', 'timelog.json'));
  const first = repo.add({ ...entry('web', 30, '2024-03-05', 'a'), secret: 'drop me' });
  assert.deepEqual(first, { id: 1, project: 'web', minutes: 30, date: '2024-03-05', note: 'a' });
  repo.add(entry('api', 60, '2024-03-01'));
  repo.add(entry('web', 15, '2024-03-05'));
  repo.add(entry('web', 45, '2024-03-02'));
  assert.deepEqual(repo.list().map(item => item.id), [2, 4, 1, 3]);
  assert.deepEqual(repo.list({ project: 'web' }).map(item => item.id), [4, 1, 3]);
  assert.deepEqual(repo.list({ from: '2024-03-02', to: '2024-03-05' }).map(item => item.id), [4, 1, 3]);
  assert.deepEqual(repo.list({ to: '2024-03-02' }).map(item => item.id), [2, 4]);
  assert.deepEqual(repo.list({ project: 'we' }), []);
  assert.deepEqual(repo.get(2), { id: 2, project: 'api', minutes: 60, date: '2024-03-01', note: '' });
  assert.equal(repo.get(99), null);
});

test('data: returned entries are copies', t => {
  const repo = createEntryRepo(path.join(tempDir(t), 'timelog.json'));
  const added = repo.add(entry('web', 30, '2024-03-05'));
  added.minutes = 999;
  repo.list()[0].project = 'changed';
  repo.get(1).note = 'changed';
  assert.deepEqual(repo.get(1), { id: 1, project: 'web', minutes: 30, date: '2024-03-05', note: '' });
});

test('data: ids are never reused, also after reopening the file', t => {
  const file = path.join(tempDir(t), 'timelog.json');
  const repo = createEntryRepo(file);
  for (let index = 0; index < 3; index += 1) repo.add(entry('web', 10, '2024-03-01'));
  assert.equal(repo.remove(3), true);
  assert.equal(repo.remove(3), false);
  assert.equal(repo.add(entry('web', 10, '2024-03-01')).id, 4);
  assert.equal(repo.remove(4), true);
  assert.equal(createEntryRepo(file).add(entry('api', 5, '2024-03-02')).id, 5);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.nextId, 6);
  assert.deepEqual(saved.entries.map(item => item.id), [1, 2, 5]);
});

test('data: two repos on one file, and an older file without nextId', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shared.json');
  const left = createEntryRepo(file), right = createEntryRepo(file);
  assert.equal(left.add(entry('web', 10, '2024-03-01')).id, 1);
  assert.equal(right.add(entry('api', 20, '2024-03-01')).id, 2);
  assert.deepEqual(left.list().map(item => item.id), [1, 2]);
  assert.equal(right.remove(1), true);
  assert.equal(left.get(1), null);
  const old = path.join(dir, 'old.json');
  fs.writeFileSync(old, JSON.stringify({ entries: [{ id: 4, ...entry('web', 10, '2024-01-01') }, { id: 9, ...entry('api', 5, '2024-01-02') }] }));
  const repo = createEntryRepo(old);
  assert.equal(repo.list().length, 2);
  assert.equal(repo.add(entry('ops', 1, '2024-01-03')).id, 10);
});

// 2. Service layer
const NOW = () => new Date('2024-03-10T23:30:00-05:00'); // 2024-03-11 in UTC

test('service: logTime validates and cleans its input before saving', () => {
  const repo = memoryRepo();
  const service = createTimeService(repo, { now: NOW });
  const bad = [{ project: '', minutes: 10 }, { project: '   ', minutes: 10 }, { project: 'x'.repeat(41), minutes: 10 },
    { project: 7, minutes: 10 }, { minutes: 10 }, { project: 'web', minutes: 0 }, { project: 'web', minutes: 1441 },
    { project: 'web', minutes: 1.5 }, { project: 'web', minutes: '30' }, { project: 'web', minutes: 10, note: 5 },
    { project: 'web', minutes: 10, note: 'n'.repeat(201) }];
  for (const input of bad) assert.throws(() => service.logTime(input), ValidationError, JSON.stringify(input));
  assert.equal(repo.calls.filter(([name]) => name === 'add').length, 0);
  const saved = service.logTime({ project: `  ${'x'.repeat(40)}  `, minutes: 1440, note: `  ${'n'.repeat(200)} ` });
  assert.deepEqual(saved, { id: 1, project: 'x'.repeat(40), minutes: 1440, date: '2024-03-11', note: 'n'.repeat(200) });
  assert.deepEqual(repo.calls.find(([name]) => name === 'add')[1], { project: 'x'.repeat(40), minutes: 1440, date: '2024-03-11', note: 'n'.repeat(200) });
});

test('service: dates default to today in UTC, must exist and cannot be in the future', () => {
  const service = createTimeService(memoryRepo(), { now: NOW });
  assert.equal(service.logTime({ project: 'web', minutes: 10 }).date, '2024-03-11');
  assert.equal(service.logTime({ project: 'web', minutes: 10, date: '2024-02-29' }).date, '2024-02-29');
  assert.equal(service.logTime({ project: 'web', minutes: 10, date: '2024-03-11' }).date, '2024-03-11');
  for (const date of ['2024-03-12', '2023-02-29', '2024-02-30', '2024-2-3', '2024/03/01', '', null, 20240301]) {
    assert.throws(() => service.logTime({ project: 'web', minutes: 10, date }), ValidationError, String(date));
  }
});

test('service: the daily limit counts every project on that date', () => {
  const repo = memoryRepo([entry('web', 1000, '2024-03-04'), entry('api', 400, '2024-03-04'), entry('web', 1440, '2024-03-05')]);
  const service = createTimeService(repo, { now: NOW });
  assert.throws(() => service.logTime({ project: 'ops', minutes: 41, date: '2024-03-04' }), ValidationError);
  assert.equal(service.logTime({ project: 'ops', minutes: 40, date: '2024-03-04' }).id, 4);
  assert.throws(() => service.logTime({ project: 'ops', minutes: 1, date: '2024-03-04' }), ValidationError);
  assert.equal(service.logTime({ project: 'ops', minutes: 1440, date: '2024-03-06' }).id, 5);
});

test('service: list filters, delete and summary', () => {
  const repo = memoryRepo([entry('web', 30, '2024-03-01'), entry('api', 90, '2024-03-02'), entry('web', 60, '2024-03-03'),
    entry('docs', 90, '2024-03-03'), entry('ops', 5, '2024-03-09')]);
  const service = createTimeService(repo, { now: NOW });
  assert.deepEqual(service.listEntries({ project: ' web ', from: '2024-03-01' }).map(item => item.id), [1, 3]);
  assert.deepEqual(repo.calls.at(-1), ['list', { project: 'web', from: '2024-03-01' }]);
  service.listEntries();
  assert.deepEqual(repo.calls.at(-1), ['list', {}]);
  for (const filter of [{ from: '2024-03-05', to: '2024-03-01' }, { from: '2024-13-01' }, { to: 'today' }]) {
    assert.throws(() => service.listEntries(filter), ValidationError, JSON.stringify(filter));
    assert.throws(() => service.summary(filter), ValidationError, JSON.stringify(filter));
  }
  assert.throws(() => service.listEntries({ project: '  ' }), ValidationError);
  assert.deepEqual(service.summary({ to: '2024-03-08' }), {
    from: null, to: '2024-03-08', totalMinutes: 270,
    projects: [{ project: 'api', minutes: 90, entries: 1 }, { project: 'docs', minutes: 90, entries: 1 }, { project: 'web', minutes: 90, entries: 2 }],
  });
  assert.deepEqual(service.summary({ from: '2024-03-09', to: '2024-03-09' }).projects, [{ project: 'ops', minutes: 5, entries: 1 }]);
  for (const id of [0, -1, 1.5, '1', null]) assert.throws(() => service.deleteEntry(id), ValidationError, String(id));
  assert.throws(() => service.deleteEntry(42), NotFoundError);
  assert.equal(service.deleteEntry(2), undefined);
  assert.deepEqual(service.listEntries().map(item => item.id), [1, 3, 4, 5]);
});

// 3. HTTP interface
test('http: routes call the service and answer in JSON', async t => {
  const calls = [];
  const service = {
    logTime: input => { calls.push(['logTime', input]); return { id: 1, ...input }; },
    listEntries: async filter => { calls.push(['listEntries', filter]); return []; },
    deleteEntry: id => { calls.push(['deleteEntry', id]); },
    summary: async range => { calls.push(['summary', range]); return { totalMinutes: 0 }; },
  };
  const base = await listen(t, createHandler(service));
  const posted = await fetch(`${base}/entries`, { method: 'POST', body: JSON.stringify({ project: '项目 A', minutes: 5 }) });
  assert.equal(posted.status, 201);
  assert.match(posted.headers.get('content-type'), /^application\/json; charset=utf-8$/i);
  assert.deepEqual(await posted.json(), { id: 1, project: '项目 A', minutes: 5 });
  const listed = await fetch(`${base}/entries?project=a+b%26c&from=&to=2024-03-01&other=1`);
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), []);
  const removed = await fetch(`${base}/entries/7`, { method: 'DELETE' });
  assert.equal(removed.status, 204);
  assert.equal(await removed.text(), '');
  const summary = await fetch(`${base}/summary?from=2024-03-01`);
  assert.deepEqual([summary.status, await summary.json()], [200, { totalMinutes: 0 }]);
  assert.deepEqual(calls, [['logTime', { project: '项目 A', minutes: 5 }], ['listEntries', { project: 'a b&c', to: '2024-03-01' }],
    ['deleteEntry', 7], ['summary', { from: '2024-03-01' }]]);
});

test('http: a body that is not a JSON object is refused before the service', async t => {
  let called = false;
  const base = await listen(t, createHandler({ logTime: () => { called = true; return {}; } }));
  for (const body of ['not json', '[1]', 'null', '42', '']) {
    const response = await fetch(`${base}/entries`, { method: 'POST', body });
    assert.equal(response.status, 400, body);
    assert.deepEqual(await response.json(), { error: 'invalid JSON body' });
  }
  assert.equal(called, false);
});

test('http: service errors become 400, 404 and a 500 that hides the cause', async t => {
  const service = {
    logTime: () => { throw new ValidationError('minutes must be a whole number'); },
    listEntries: async () => { throw new Error('secret disk path'); },
    deleteEntry: async () => { throw new NotFoundError('entry 9 not found'); },
    summary: () => { throw new ValidationError('from must not be after to'); },
  };
  const base = await listen(t, createHandler(service));
  const checks = [['POST', '/entries', 400, 'minutes must be a whole number'], ['GET', '/entries', 500, 'internal error'],
    ['DELETE', '/entries/9', 404, 'entry 9 not found'], ['GET', '/summary?from=2024-03-02&to=2024-03-01', 400, 'from must not be after to']];
  for (const [method, url, status, error] of checks) {
    const response = await fetch(base + url, { method, body: method === 'POST' ? '{}' : undefined });
    assert.equal(response.status, status, `${method} ${url}`);
    assert.deepEqual(await response.json(), { error });
  }
});

test('http: unknown paths are 404 and wrong methods 405 with Allow', async t => {
  const service = { logTime: () => ({}), listEntries: () => [], deleteEntry: () => {}, summary: () => ({}) };
  const base = await listen(t, createHandler(service));
  for (const url of ['/nope', '/entries/1/extra', '/summaryx']) {
    const response = await fetch(base + url);
    assert.deepEqual([response.status, await response.json()], [404, { error: 'not found' }], url);
  }
  for (const [method, url, allow] of [['PUT', '/entries', 'GET, POST'], ['GET', '/entries/3', 'DELETE'], ['POST', '/summary', 'GET'],
    ['DELETE', '/entries?x=1', 'GET, POST']]) {
    const response = await fetch(base + url, { method });
    assert.equal(response.status, 405, `${method} ${url}`);
    assert.equal(response.headers.get('allow'), allow);
    assert.deepEqual(await response.json(), { error: 'method not allowed' });
  }
});

// 4. Client
test('client: URLs, methods, bodies and query strings', async () => {
  const { fetch, calls } = fakeFetch((url, init) => (init.method === 'DELETE' ? new Response(null, { status: 204 }) : json({ ok: true })));
  const client = createClient('http://example.test:4300/api/', { fetch });
  assert.deepEqual(await client.logTime({ project: 'web', minutes: 5 }), { ok: true });
  assert.deepEqual(await client.listEntries({ project: 'a b&c 项目', from: '2024-03-01', to: '' }), { ok: true });
  await client.listEntries();
  await client.summary({ to: '2024-03-02' });
  await client.summary();
  assert.equal(await client.deleteEntry(12), undefined);
  const [post, list, listAll, summary, summaryAll, remove] = calls;
  assert.equal(post.url, 'http://example.test:4300/api/entries');
  assert.equal(post.init.method, 'POST');
  assert.deepEqual(JSON.parse(post.init.body), { project: 'web', minutes: 5 });
  const contentType = Object.entries(post.init.headers ?? {}).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
  assert.match(String(contentType), /^application\/json/);
  const listUrl = new URL(list.url);
  assert.equal(listUrl.origin + listUrl.pathname, 'http://example.test:4300/api/entries');
  assert.deepEqual([...listUrl.searchParams], [['project', 'a b&c 项目'], ['from', '2024-03-01']]);
  assert.equal(list.init.method ?? 'GET', 'GET');
  assert.equal(listAll.url, 'http://example.test:4300/api/entries');
  assert.deepEqual([...new URL(summary.url).searchParams], [['to', '2024-03-02']]);
  assert.equal(summaryAll.url, 'http://example.test:4300/api/summary');
  assert.deepEqual([remove.url, remove.init.method], ['http://example.test:4300/api/entries/12', 'DELETE']);
});

test('client: a base URL with or without a trailing slash', async () => {
  for (const base of ['http://example.test:4300', 'http://example.test:4300/']) {
    const { fetch, calls } = fakeFetch(() => json([]));
    await createClient(base, { fetch }).listEntries({});
    assert.equal(calls[0].url, 'http://example.test:4300/entries', base);
  }
});

test('client: error responses become ApiError with the status and the server message', async () => {
  const cases = [[json({ error: 'minutes must be a whole number' }, 400), 400, 'minutes must be a whole number'],
    [new Response('Bad gateway', { status: 502 }), 502, 'HTTP 502'], [json({ message: 'nope' }, 404), 404, 'HTTP 404'],
    [json({ error: 5 }, 409), 409, 'HTTP 409']];
  for (const [response, status, message] of cases) {
    const client = createClient('http://example.test', { fetch: async () => response });
    await assert.rejects(client.logTime({}), error => error instanceof ApiError && error.status === status && error.message === message);
  }
});

test('client: network failures and responses that are not JSON', async () => {
  const offline = createClient('http://example.test', { fetch: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(offline.summary(), error => error instanceof ApiError && error.status === 0
    && error.message === 'cannot reach server: fetch failed');
  const garbled = createClient('http://example.test', { fetch: async () => new Response('<html>', { status: 200 }) });
  await assert.rejects(garbled.listEntries(), error => error instanceof ApiError && error.status === 200
    && error.message === 'invalid JSON response');
});

// 5. Command line and reports
test('cli: log reads durations and sends only the options given', async () => {
  const client = fakeClient({ logTime: input => ({ id: 3, date: '2024-03-04', note: '', ...input }) });
  assert.deepEqual(await cli(['log', 'web', '1h30m'], client), { code: 0, stdout: 'logged #3 web 1:30 on 2024-03-04\n', stderr: '' });
  assert.equal((await cli(['log', 'api', '45m', '--note', 'fix bug', '--date', '2024-03-01'], client)).stdout, 'logged #3 api 0:45 on 2024-03-01\n');
  assert.equal((await cli(['log', 'x', '2h'], client)).stdout, 'logged #3 x 2:00 on 2024-03-04\n');
  assert.equal((await cli(['log', 'x', '1440'], client)).stdout, 'logged #3 x 24:00 on 2024-03-04\n');
  assert.deepEqual(client.calls, [['logTime', { project: 'web', minutes: 90 }],
    ['logTime', { project: 'api', minutes: 45, note: 'fix bug', date: '2024-03-01' }], ['logTime', { project: 'x', minutes: 120 }],
    ['logTime', { project: 'x', minutes: 1440 }]]);
  for (const duration of ['1.5h', 'abc', '1m30h', '', 'h', '30 m', '-5']) {
    const result = await cli(['log', 'web', duration], client);
    assert.equal(result.code, 2, duration);
    assert.match(result.stderr, /^error: .+\n$/);
  }
  assert.equal(client.calls.length, 4);
});

test('cli: list and rm', async () => {
  const entries = [{ id: 1, project: 'web', minutes: 90, date: '2024-03-01', note: '' },
    { id: 12, project: 'api docs', minutes: 5, date: '2024-03-02', note: 'review' }];
  const client = fakeClient({ listEntries: filter => (filter.project === 'none' ? [] : entries) });
  assert.deepEqual(await cli(['list', '--from', '2024-03-01', '--project', 'web'], client),
    { code: 0, stdout: '#1  2024-03-01  1:30  web\n#12  2024-03-02  0:05  api docs  review\n', stderr: '' });
  assert.equal((await cli(['list', '--project', 'none'], client)).stdout, 'no entries\n');
  await cli(['list'], client);
  assert.deepEqual(await cli(['rm', '7'], client), { code: 0, stdout: 'removed #7\n', stderr: '' });
  for (const argv of [['rm', 'abc'], ['rm', '-1'], ['rm'], ['rm', '1', '2'], ['list', 'extra'], ['list', '--format', 'md']]) {
    assert.equal((await cli(argv, client)).code, 2, argv.join(' '));
  }
  assert.deepEqual(client.calls, [['listEntries', { from: '2024-03-01', project: 'web' }], ['listEntries', { project: 'none' }],
    ['listEntries', {}], ['deleteEntry', 7]]);
});

test('cli: reports as text, csv and markdown', async () => {
  const summary = { from: null, to: null, totalMinutes: 600, projects: [{ project: 'a,"b"', minutes: 450, entries: 3 },
    { project: 'x|y', minutes: 100, entries: 1 }, { project: 'web', minutes: 50, entries: 2 }] };
  const client = fakeClient({ summary: range => (range.from === '2030-01-01' ? { ...summary, totalMinutes: 0, projects: [] } : summary) });
  assert.equal((await cli(['report'], client)).stdout, '7:30  a,"b"\n1:40  x|y\n0:50  web\n10:00  total\n');
  assert.equal((await cli(['report', '--format', 'csv', '--to', '2024-03-31'], client)).stdout,
    'project,minutes,hours,entries\n"a,""b""",450,7.50,3\nx|y,100,1.67,1\nweb,50,0.83,2\nTOTAL,600,10.00,6\n');
  assert.equal((await cli(['report', '--format', 'md'], client)).stdout, '| Project | Time | Share |\n| --- | ---: | ---: |\n'
    + '| a,"b" | 7:30 | 75.0% |\n| x\\|y | 1:40 | 16.7% |\n| web | 0:50 | 8.3% |\n| **Total** | 10:00 | 100.0% |\n');
  for (const format of ['text', 'csv', 'md']) {
    assert.equal((await cli(['report', '--from', '2030-01-01', '--format', format], client)).stdout, 'no entries\n', format);
  }
  const before = client.calls.length;
  assert.equal((await cli(['report', '--format', 'pdf'], client)).code, 2);
  assert.equal(client.calls.length, before);
  assert.deepEqual(client.calls.slice(0, 3).map(([, range]) => range), [{}, { to: '2024-03-31' }, {}]);
});

test('cli: usage errors exit 2 without calling the client, client errors exit 1', async () => {
  const client = fakeClient({ logTime: () => { throw new ApiError(400, 'only 30 minutes left on 2024-03-04'); },
    summary: () => { throw new ApiError(0, 'cannot reach server: fetch failed'); } });
  for (const argv of [[], ['nope'], ['log', 'web'], ['log', 'web', '30', 'extra'], ['list', '--bogus', 'x'], ['list', '--from'],
    ['report', '--note', 'x'], ['log', 'web', '30', '--date']]) {
    const result = await cli(argv, client);
    assert.equal(result.code, 2, argv.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^error: [^\n]+\n$/, argv.join(' '));
  }
  assert.equal(client.calls.length, 0);
  assert.deepEqual(await cli(['log', 'web', '45'], client), { code: 1, stdout: '', stderr: 'error: only 30 minutes left on 2024-03-04\n' });
  assert.deepEqual(await cli(['report'], client), { code: 1, stdout: '', stderr: 'error: cannot reach server: fetch failed\n' });
});

// The whole chain
async function serve(t, file) {
  const server = await startServer({ file, port: 0, now: () => new Date('2024-03-06T12:00:00Z') });
  const close = () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); });
  t.after(close);
  return { client: createClient(`http://127.0.0.1:${server.address().port}/`), close };
}

test('end to end: the command line logs, lists, reports and removes through the real service', async t => {
  const { client } = await serve(t, path.join(tempDir(t), 'data', 'timelog.json'));
  assert.deepEqual(await cli(['log', ' web ', '1h30m', '--note', ' kickoff '], client), { code: 0, stdout: 'logged #1 web 1:30 on 2024-03-06\n', stderr: '' });
  assert.equal((await cli(['log', 'api, v2', '45', '--date', '2024-03-04'], client)).stdout, 'logged #2 api, v2 0:45 on 2024-03-04\n');
  assert.equal((await cli(['log', 'web', '30m', '--date', '2024-03-05'], client)).stdout, 'logged #3 web 0:30 on 2024-03-05\n');
  assert.equal((await cli(['list'], client)).stdout, '#2  2024-03-04  0:45  api, v2\n#3  2024-03-05  0:30  web\n#1  2024-03-06  1:30  web  kickoff\n');
  assert.equal((await cli(['list', '--project', 'api, v2'], client)).stdout, '#2  2024-03-04  0:45  api, v2\n');
  assert.equal((await cli(['report', '--format', 'csv', '--from', '2024-03-05'], client)).stdout,
    'project,minutes,hours,entries\nweb,120,2.00,2\nTOTAL,120,2.00,2\n');
  assert.equal((await cli(['report'], client)).stdout, '2:00  web\n0:45  api, v2\n2:45  total\n');
  assert.deepEqual(await cli(['rm', '2'], client), { code: 0, stdout: 'removed #2\n', stderr: '' });
  const missing = await cli(['rm', '2'], client);
  assert.deepEqual([missing.code, missing.stdout], [1, '']);
  assert.match(missing.stderr, /^error: .+\n$/);
  const future = await cli(['log', 'web', '10', '--date', '2024-03-07'], client);
  assert.deepEqual([future.code, future.stdout], [1, '']);
  const range = await cli(['list', '--from', '2024-03-06', '--to', '2024-03-01'], client);
  assert.deepEqual([range.code, range.stdout], [1, '']);
});

test('end to end: entries and ids survive a restart, and the daily limit holds', async t => {
  const file = path.join(tempDir(t), 'timelog.json');
  const first = await serve(t, file);
  await cli(['log', 'web', '20h'], first.client);
  await cli(['log', 'api', '4h'], first.client);
  assert.equal((await cli(['rm', '2'], first.client)).code, 0);
  await first.close();
  const second = await serve(t, file);
  assert.equal((await cli(['log', 'api', '3h'], second.client)).stdout, 'logged #3 api 3:00 on 2024-03-06\n');
  const over = await cli(['log', 'ops', '61'], second.client);
  assert.deepEqual([over.code, over.stdout], [1, '']);
  assert.equal((await cli(['log', 'ops', '1h'], second.client)).code, 0);
  assert.equal((await cli(['report', '--format', 'md'], second.client)).stdout, '| Project | Time | Share |\n| --- | ---: | ---: |\n'
    + '| web | 20:00 | 83.3% |\n| api | 3:00 | 12.5% |\n| ops | 1:00 | 4.2% |\n| **Total** | 24:00 | 100.0% |\n');
});
