import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEntryRepo } from '../src/data/entryRepo.js';
import { createTimeService } from '../src/service/timeService.js';
import { createClient } from '../src/client/apiClient.js';
import { runCli } from '../src/cli/main.js';
import { startServer } from '../src/server.js';
import { ApiError, NotFoundError, ValidationError } from '../src/errors.js';

test('repo ids keep counting after a removal and a reopen', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timelog-solution-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a', 'timelog.json');
  const repo = createEntryRepo(file);
  repo.add({ project: 'web', minutes: 5, date: '2024-03-01', note: '' });
  repo.add({ project: 'web', minutes: 5, date: '2024-03-01', note: '' });
  assert.equal(repo.remove(2), true);
  assert.equal(createEntryRepo(file).add({ project: 'api', minutes: 1, date: '2024-03-01', note: '' }).id, 3);
});

test('service rules: future dates, daily limit and missing entries', () => {
  const entries = [];
  const repo = {
    add: entry => { entries.push({ id: entries.length + 1, ...entry }); return entries.at(-1); },
    list: ({ from, to }) => entries.filter(entry => (!from || entry.date >= from) && (!to || entry.date <= to)),
    remove: () => false,
  };
  const service = createTimeService(repo, { now: () => new Date('2024-03-01T00:30:00Z') });
  assert.throws(() => service.logTime({ project: 'web', minutes: 5, date: '2024-03-02' }), ValidationError);
  service.logTime({ project: 'web', minutes: 1400 });
  assert.throws(() => service.logTime({ project: 'api', minutes: 41 }), ValidationError);
  assert.throws(() => service.deleteEntry(1), NotFoundError);
});

test('client errors carry the status and the server message', async () => {
  const fetch = async () => new Response(JSON.stringify({ error: 'bad minutes' }), { status: 400 });
  await assert.rejects(createClient('http://example.test/', { fetch }).logTime({}),
    error => error instanceof ApiError && error.status === 400 && error.message === 'bad minutes');
});

test('the command line works against the real service', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timelog-solution-'));
  const server = await startServer({ file: path.join(dir, 'timelog.json'), port: 0, now: () => new Date('2024-03-06T12:00:00Z') });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const client = createClient(`http://127.0.0.1:${server.address().port}`);
  let out = '', err = '';
  const io = { client, stdout: { write: text => { out += text; } }, stderr: { write: text => { err += text; } } };
  assert.equal(await runCli(['log', 'web', '1h'], io), 0);
  assert.equal(await runCli(['log', 'a|b', '30'], io), 0);
  assert.equal(await runCli(['report', '--format', 'md'], io), 0);
  assert.equal(await runCli(['rm', '9'], io), 1);
  assert.equal(await runCli(['log', 'web', '1.5h'], io), 2);
  assert.equal(out, 'logged #1 web 1:00 on 2024-03-06\nlogged #2 a|b 0:30 on 2024-03-06\n| Project | Time | Share |\n'
    + '| --- | ---: | ---: |\n| web | 1:00 | 66.7% |\n| a\\|b | 0:30 | 33.3% |\n| **Total** | 1:30 | 100.0% |\n');
  assert.match(err, /^error: entry 9 not found\nerror: .+\n$/);
});
