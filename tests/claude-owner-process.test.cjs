// The owner's local Claude Code: started as the SDK starts it, and gone only when its own process has exited.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// Patched before the SDK and the module under test take their spawn.
const spawns = [], { spawn } = childProcess;
childProcess.spawn = (...args) => { spawns.push(args); return spawn(...args); };
syncBuiltinESMExports();
const { startLocalProcess } = require('../electron/features/claude-sdk/owner-process.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { createSdkLoader } = require('../electron/features/claude-sdk/runtime.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

// Writes half of a character at a time to stderr, which must arrive whole, and fails.
const FAILS = `const bytes = Buffer.from('broken é');
process.stderr.write(bytes.subarray(0, -1), () => setTimeout(() => process.stderr.write(bytes.subarray(-1), () => process.exit(3)), 50));`;

test('the owner’s Claude Code is started with the command, arguments, environment, folder and options of the SDK’s own start, and fails alike', async t => {
  const sdk = await createSdkLoader()(), root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-owner-cli-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const file = path.join(root, 'claude.js');
  fs.writeFileSync(file, FAILS);
  const run = async spawnClaudeCodeProcess => {
    let stderr = '';
    const heard = text => { stderr += text; };
    const query = sdk.query({ prompt: (async function* () { await new Promise(() => {}); })(), options: { pathToClaudeCodeExecutable: file, cwd: root, model: 'm',
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_OPTIONS: '--no-warnings', NAME: 'value' }, settingSources: ['project'],
      mcpServers: { own: { type: 'stdio', command: 'x' } }, strictMcpConfig: true, includePartialMessages: true, stderr: heard,
      ...(spawnClaudeCodeProcess && { spawnClaudeCodeProcess: options => spawnClaudeCodeProcess(options, heard).process }) } });
    query.initializationResult().catch(() => {});
    const error = await (async () => { for await (const _ of query); })().then(() => null, failure => failure);
    const [command, args, { signal, ...options }] = spawns.pop();
    return { command, args, options, aborts: signal instanceof AbortSignal, stderr, failure: [error.errorClass, error.exitCode] };
  };
  const own = await run(startLocalProcess), sdks = await run();
  assert.deepEqual(own, sdks);
  assert.deepEqual([own.stderr, own.failure, own.options.windowsHide, own.options.env.NAME], ['broken é', ['process_exited_nonzero', 3], true, 'value']);
});

test('a CLI that cannot be started counts as gone, and its error reaches the SDK', async () => {
  const cli = startLocalProcess({ command: path.join(os.tmpdir(), 'agx-no-such-program'), args: [], env: {} }, () => {});
  assert.equal(cli.exited(), true);
  await cli.ended;
  assert.equal((await new Promise(resolve => cli.process.once('error', resolve))).code, 'ENOENT');
});

function open(t, cli) {
  const fake = fakeSdk({ cli, preflightSource: 'none', source: 'none', tokenSource: 'claude.ai' }), key = { version: 1 }, events = [];
  const session = createClaudeSession({ owner: 'gui', kind: 'local', cwd: os.tmpdir(), runtimeSessionId: 'r', env: { CLAUDE_CONFIG_DIR: path.join(os.tmpdir(), 'agx-no-claude') } },
    event => events.push(event), { loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath, credentials: { read: () => null },
      credentialVersion: () => key.version, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } });
  t.after(async () => { await fake.kill(); await session.close(); });
  return { fake, session, key, send: text => session.send({ clientMessageId: text, text, images: [] }),
    idle: () => waitFor(() => session.snapshot().state === 'idle' && !session.activity().count && events.some(event => event.type === 'turn.completed'), 'the turn ends') };
}

test('a renewed CLI starts only once the one before has exited; a stop or a close does not wait for that', async t => {
  const f = open(t, 'stays'), { query } = f.fake.sdk, beside = [];
  f.fake.sdk.query = input => { beside.push(f.fake.alive().length); return query(input); };
  await f.session.start();
  await f.send('one'); await f.idle();
  f.key.version++;
  const stopped = f.send('two');
  await waitFor(() => f.fake.closes.length, 'the first query is ended');
  await f.session.interrupt({ keepQueue: false });
  assert.equal((await stopped).reason, 'interrupted');
  const next = f.send('three');
  assert.deepEqual([f.fake.calls.length, f.session.exited()], [1, false]);
  await f.fake.kill();
  assert.equal((await next).status, 'queued');
  assert.deepEqual([f.fake.calls.length, f.fake.alive().length], [2, 1]);
  await f.idle();
  f.key.version++;
  const last = f.send('four');
  last.catch(() => {});
  await waitFor(() => f.fake.closes.includes(f.fake.calls[1]), 'the second query is ended');
  await f.session.close();
  await assert.rejects(last);
  assert.equal(f.session.exited(), false);
  const gone = f.session.whenExited();
  await f.fake.kill();
  await gone;
  assert.equal(f.session.exited(), true);
  assert.deepEqual(beside, [0, 0], 'no process ran when one was started');
});

test('a CLI that leaves when its input ends is gone when the close is done', async t => {
  const f = open(t, 'leaves');
  assert.equal(f.session.exited(), null, 'nothing was started yet');
  await f.session.start();
  await f.send('one'); await f.idle();
  await f.session.close();
  await f.session.whenExited();
  assert.deepEqual([f.session.exited(), f.fake.processes.length, f.fake.alive().length], [true, 1, 0]);
});
