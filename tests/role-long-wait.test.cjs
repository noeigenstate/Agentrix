const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRoleArtifacts, createRoleResultTools, readRoleWaits, roleLogSize, roleResultServer, readRoleResultFile } = require('../integration/role-artifacts.cjs');
const { briefOf } = require('../integration/dispatch.cjs');

const request = { what: 'Build', minutes: 12, done: 'Build exits' };
async function fixture(t) {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agx-long-wait-')));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const { folder } = await createRoleArtifacts(cwd), runId = randomUUID();
  let at = 100;
  const now = () => at, advance = ms => { at += ms; };
  const server = options => createRoleResultTools({ folder, runId, cwd, now, sleep: advance, ...options });
  return { cwd, folder, runId, server, now, advance, read: () => readRoleWaits(folder, runId, cwd) };
}

test('long_wait and its reader reject shares, devices and controls before filesystem access; saved paths must be absolute', async t => {
  const f = await fixture(t), wait = f.server().tools.long_wait;
  await wait(request);
  const file = path.join(f.folder, '.agentrix-waits.json'), record = JSON.parse(await fs.readFile(file, 'utf8'));
  const unsafe = ['\\\\host\\share\\x', '//host/share/x', '\\\\?\\C:\\x', '\\\\.\\pipe\\x', f.cwd + '\x1b', f.cwd + '\x7f'];
  const accessed = [];
  for (const name of ['lstat', 'realpath', 'open']) {
    const original = fs[name];
    t.mock.method(fs, name, async (value, ...args) => {
      if (value === 'relative' || /^[\\/]{2}|[\x00-\x1f\x7f]/.test(value)) { accessed.push(value); throw new Error('unsafe'); }
      return original(value, ...args);
    });
  }
  for (const value of [...unsafe, 'relative']) {
    for (const key of ['log', 'doneFile']) {
      if (value !== 'relative') await assert.rejects(wait({ ...request, [key]: value }), /Invalid long_wait file path/);
      record.waits[0][key] = value;
      await fs.writeFile(file, JSON.stringify(record));
      await assert.rejects(f.read(), /Invalid role waits/);
      record.waits[0][key] = null;
    }
    assert.equal(await roleLogSize(value), null);
  }
  assert.deepEqual(accessed, []);
});

test('exit codes stay in the real project, role or temp folder even after a link swap; logs may live elsewhere', async t => {
  const f = await fixture(t), outside = path.join(f.cwd, 'project-copy'), cwd = path.join(f.cwd, 'project'), temp = path.join(f.cwd, 'temp');
  for (const dir of [cwd, temp, outside]) await fs.mkdir(dir);
  t.mock.method(os, 'tmpdir', () => temp);
  const wait = f.server({ cwd }).tools.long_wait, log = path.join(outside, 'log'), link = path.join(cwd, 'out');
  await fs.writeFile(log, '12');
  for (const dir of [cwd, temp, f.folder]) {
    const doneFile = path.join(dir, 'exit');
    await fs.writeFile(doneFile, '0');
    assert.equal((await wait({ ...request, doneFile, log })).outcome, 'done');
  }
  await fs.symlink(temp, path.join(cwd, 'tmp'), 'junction');
  assert.equal((await wait({ ...request, doneFile: 'tmp/exit' })).outcome, 'done');
  await fs.link(log, path.join(cwd, 'alias'));
  await assert.rejects(wait({ ...request, doneFile: 'alias' }), /Invalid long_wait file path/);
  await fs.mkdir(link);
  const doneFile = path.join(link, 'log');
  const pending = f.server({ cwd, sleep: async ms => {
    f.advance(ms);
    await fs.rmdir(link);
    await fs.symlink(outside, link, 'junction');
  } }).tools.long_wait({ ...request, doneFile });
  await assert.rejects(pending, /Invalid long_wait file path/);
  await assert.rejects(readRoleWaits(f.folder, f.runId, cwd), /Invalid role waits/);
  await assert.rejects(wait({ ...request, doneFile }), /Invalid long_wait file path/);
  await assert.rejects(wait({ ...request, doneFile: log }), /Invalid long_wait file path/);
  assert.equal(await roleLogSize(log), 2);
});

test('long_wait registers first and attaches a doneFile to the same record after launch', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.read(), []);
  const wait = f.server({ sleep: async ms => {
    f.advance(ms);
    await fs.writeFile(path.join(f.cwd, 'exit'), '0\r\n');
  } }).tools.long_wait;
  const { id, status } = await wait(request);
  assert.deepEqual([status, f.now()], ['registered', 100]);
  const row = { id, ...request, startedAt: 100, pid: null, doneFile: null, log: null, endedAt: null, outcome: null };
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.folder, '.agentrix-waits.json'), 'utf8')), { v: 1, runId: f.runId, waits: [row] });
  const result = await wait({ id, ...request, doneFile: 'exit', log: 'build.log' });
  assert.deepEqual(result, { id, outcome: 'done' });
  assert.deepEqual(await f.read(), [{ ...row, doneFile: path.join(f.cwd, 'exit'), log: path.join(f.cwd, 'build.log'), endedAt: 1100, outcome: 'done' }]);
  await assert.rejects(readRoleWaits(f.folder, randomUUID()), /Invalid role waits/);
});

test('each client returns before its deadline and can resume after a server restart without resetting the estimate', async t => {
  for (const [agent, limit] of [['codex', 50_000], ['claude', 45_000], ['agy', 120_000], [undefined, 15_000]]) {
    const f = await fixture(t);
    const { id, status, message } = await f.server({ agent, isAlive: () => true }).tools.long_wait({ ...request, pid: 42 });
    assert.deepEqual([status, f.now(), (await f.read())[0].endedAt], ['running', 100 + limit, null]);
    assert.match(message, /same id/);
    const resume = f.server({ agent, isAlive: () => false }).tools.long_wait;
    assert.deepEqual(await resume({ id, ...request }), { id, outcome: 'exited' });
    f.advance(1000);
    await resume({ id, ...request });
    assert.deepEqual((await f.read()).map(row => [row.id, row.startedAt, row.endedAt, row.outcome]), [[id, 100, 100 + limit, 'exited']]);
  }
});

test('concurrent waits keep both results and a missing exit file never turns process exit into success', async t => {
  const f = await fixture(t), wait = f.server({ isAlive: () => false }).tools.long_wait;
  await fs.writeFile(path.join(f.cwd, 'error'), '1\n');
  const results = await Promise.all(['missing', 'error'].map(doneFile => wait({ ...request, pid: 7, doneFile })));
  assert.deepEqual(results.map(row => row.outcome), ['exited', 'failed']);
  assert.deepEqual((await f.read()).map(({ id, outcome }) => ({ id, outcome })), results);
});

test('closing the MCP channel ends only the pending call and leaves an unknown process resumable', async t => {
  const f = await fixture(t);
  const wait = f.server({ sleep: undefined, isAlive: () => null }).tools.long_wait;
  await assert.rejects(wait({ ...request, pid: 42 }, AbortSignal.abort()), { name: 'AbortError' });
  const [row] = await f.read();
  assert.deepEqual([row.endedAt, row.outcome], [null, null]);
});

test('long_wait rejects malformed input, unknown ids and changed estimates without creating a second record', async t => {
  const f = await fixture(t), roles = f.server(), wait = roles.tools.long_wait;
  const tool = roles.list().find(tool => tool.name === 'long_wait');
  assert.deepEqual(tool.inputSchema.required, ['what', 'minutes', 'done']);
  assert.match(tool.description, /Prefer.*doneFile.*Windows.*Git Bash \$!/);
  for (const bad of [{ what: '' }, { done: ' ' }, { minutes: 0 }, { minutes: Infinity }, { minutes: '12' }, { pid: 0 }, { pid: 1.5 },
    { pid: 2147483648 }, { doneFile: '\0' }, { log: false }, { command: 'build' }]) {
    await assert.rejects(wait({ ...request, ...bad }), /Invalid long_wait/);
  }
  await assert.rejects(wait({ ...request, id: randomUUID() }), /Unknown long_wait id/);
  const { id } = await wait(request);
  await assert.rejects(wait({ ...request, id, minutes: 100 }), /original arguments/);
  assert.deepEqual((await f.read()).map(row => row.minutes), [12]);
});

test('local roles get wait and risk guidance while SSH keeps its original tools and handback', async t => {
  const { cwd, folder, runId, server } = await fixture(t);
  const prompt = env => briefOf({ agent: 'codex', cwd, allow: [], small: true }, Buffer.from('Check'), null, { id: runId, env }).toString();
  assert.match(prompt({}), /5 minutes.*long_wait.*background[\s\S]*risks.*kind, where, why/);
  assert.doesNotMatch(prompt({ AGENTRIX_REMOTE_ROLE_TOOLS: '1' }), /long_wait|risks/);
  const remote = server({ ssh: true });
  assert.equal(roleResultServer('dispatch.cjs', runId, folder).toolNames.includes('long_wait'), true);
  assert.equal(roleResultServer('dispatch.cjs', runId, folder, true).toolNames.includes('long_wait'), false);
  assert.deepEqual([Object.keys(remote.tools), remote.list()[0].inputSchema.required], [['finish_role'], ['answer', 'deadEnds']]);
  await remote.tools.finish_role({ answer: 'OK', deadEnds: [] });
  assert.deepEqual((await readRoleResultFile(folder, runId)).risks, []);
});
