import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from '../src/cli/args.js';
import { runCli } from '../src/cli/main.js';
import { openHub } from '../src/hub/hub.js';
import { serveHub } from '../src/hub/http.js';
import { createMemDisk } from '../src/disk/mem-disk.js';
import { openNotebook } from '../src/notebook/notebook.js';
import { createHttpLink } from '../src/sync/http-link.js';
import { MINUTE, START, createTime } from '../sim/kit.js';

const code = expected => error => error.code === expected;

async function inFolder(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tidewell-cli-')), time = createTime();
  async function cli(folder, ...argv) {
    const output = { out: '', err: '' };
    time.pass(MINUTE);
    const status = await runCli([path.join(root, folder), ...argv], { now: time.now,
      stdout: { write: text => { output.out += text; } }, stderr: { write: text => { output.err += text; } } });
    return { status, ...output };
  }
  try { await run(cli, root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('arguments are matched with the description of a command', () => {
  const shape = { params: ['id', 'owner'], optional: 1, options: { note: 'text', all: 'flag' } };
  assert.deepEqual(parseArgs(['n01', '--all', '--note', 'a b'], shape), { id: 'n01', owner: undefined, all: true, note: 'a b' });
  for (const argv of [[], ['a', 'b', 'c'], ['a', '--other'], ['a', '--note'], ['a', '--all', '--all']]) {
    assert.throws(() => parseArgs(argv, shape), code('USAGE'));
  }
});

test('a notebook is used from the command line', () => inFolder(async cli => {
  assert.equal((await cli('n', 'init-notebook', 'n01', 'http://127.0.0.1:1')).status, 0);
  const { out } = await cli('n', 'record', 'W-03', 'level', '1.25', '--note', 'lid open', '--at', '2026-03-06T10:00Z');
  const id = out.trim();
  assert.equal(id, 'n01:1');
  assert.equal((await cli('n', 'amend', id, '--value', '1.5')).status, 0);
  assert.match((await cli('n', 'list')).out, /n01:1\s+W-03\s+2026-03-06 10:00\s+level\s+1\.500 m\s+good\s+lid open/);
  assert.match((await cli('n', 'waiting')).out, /n01: 2 waiting, 0 refused/);
  const sync = await cli('n', 'sync');
  assert.equal(sync.status, 1);
  assert.match(sync.err, /^LINK_DOWN: /);
  assert.equal((await cli('n', 'withdraw', id)).status, 0);
  assert.match((await cli('n', 'list', '--all')).out, /n01:1 \(withdrawn\)/);
}));

test('mistakes on the command line end with 2, others with 1', () => inFolder(async cli => {
  assert.equal((await cli('n', 'dance')).status, 2);
  assert.equal((await cli('n', 'list')).status, 2);
  await cli('h', 'init-hub');
  assert.equal((await cli('h', 'init-hub')).status, 2);
  assert.equal((await cli('h', 'record', 'W-03', 'level', '1')).status, 2);
  assert.equal((await cli('h', 'permit', '2026-13')).status, 2);
  const missing = await cli('h', 'sheet', 'W-77', '2026-03-06');
  assert.equal(missing.status, 1);
  assert.match(missing.err, /^NOT_FOUND: /);
  assert.match((await cli('h', 'help')).out, /import-paper <file>/);
}));

test('a hub is used from the command line', () => inFolder(async cli => {
  await cli('h', 'init-hub');
  await cli('h', 'enrol', 'n02');
  await cli('h', 'enrol', 'n01', 'north crew');
  assert.match((await cli('h', 'notebooks')).out, /n01\s+north crew\nn02/);
  assert.match((await cli('h', 'housekeeping')).out, /0 entries dropped/);
  assert.match((await cli('h', 'hub-status')).out, /lastSeq: 0/);
  assert.match((await cli('h', 'gaps', '2026-03-06', '2026-03-06', '--stretch', 'south')).out, /W-13 Oyster beds: 2026-03-06/);
}));

test('a paper sheet with mistakes names its lines', () => inFolder(async (cli, root) => {
  await cli('n', 'init-notebook', 'n01', 'http://127.0.0.1:1');
  const file = path.join(root, 'sheet.csv');
  fs.writeFileSync(file, 'well,time,measure,value,unit,note\nW-03,2026-03-06T10:00Z,level,x,m,\n');
  const { status, err } = await cli('n', 'import-paper', file);
  assert.equal(status, 1);
  assert.match(err, /line 2: not a number: x/);
  assert.equal((await cli('n', 'import-paper', path.join(root, 'none.csv'))).status, 1);
}));

test('notebooks sync over HTTP, and people look at sheets in a browser', async () => {
  const hub = openHub({ disk: createMemDisk().attach(), now: () => START });
  hub.enrol('n01');
  const server = await serveHub(hub), base = `http://127.0.0.1:${server.port}`;
  try {
    const notebook = openNotebook({ id: 'n01', disk: createMemDisk().attach(), now: () => START, link: createHttpLink(base) });
    notebook.record({ well: 'W-03', measure: 'level', value: 1.5, note: 'trüb' });
    assert.equal((await notebook.sync()).delivered, 1);
    const sheet = await fetch(`${base}/sheets/W-03/2026-03-06`);
    assert.match(await sheet.text(), /n01:1.*1\.500 m.*trüb/);
    assert.deepEqual(await (await fetch(`${base}/readings`)).json(), notebook.readings());
    assert.equal((await (await fetch(`${base}/status`)).json()).lastSeq, 1);
    assert.equal((await fetch(`${base}/sheets/W-77/2026-03-06`)).status, 404);
    assert.equal((await fetch(`${base}/nothing`)).status, 404);
  } finally { await server.close(); }
  const offline = openNotebook({ id: 'n01', disk: createMemDisk().attach(), link: createHttpLink(base) });
  assert.equal((await offline.sync()).reason, 'LINK_DOWN');
  assert.throws(() => createHttpLink('ftp://hub'), code('INVALID'));
});
