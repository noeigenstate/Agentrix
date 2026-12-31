const { test, resources, deadline, removeTree } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once, EventEmitter } = require('node:events');
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');

test('Windows tree cleanup ignores a missing PID but still reports other taskkill failures', async () => {
  let finish;
  const { stopProcess } = loadWithStubs(require.resolve('../electron/features/codex-app-server/index.cjs'), (name, load) => {
    if (name === 'node:process') return { platform: 'win32', env: {} };
    if (name === 'node:child_process') return { ...load(name), execFile(...args) { finish = args.at(-1); } };
    return load(name);
  });
  for (const code of [128, 5]) {
    const failures = [], child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, signalCode: null });
    const stopped = stopProcess(child, { onTreeStopFailure: error => failures.push(error.message) });
    child.exitCode = 1;
    child.emit('exit', 1);
    finish({ code });
    await stopped;
    assert.deepEqual(failures, code === 128 ? [] : ['taskkill exited with code 5']);
  }
});

test('cleanup observes a signal-terminated peer that exited before the after hook', async t => {
  const lifetime = resources(t);
  const child = lifetime.child(spawn(process.execPath, [path.join(__dirname, 'fixtures/codex-app-server.cjs')],
    { env: { PATH: '' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }));
  const closed = once(child, 'close'); child.kill('SIGKILL');
  await lifetime.wait(closed, 'signal exit');
  assert.equal(child.exitCode, null); assert.equal(child.signalCode, 'SIGKILL');
  // The old exitCode-only cleanup would now subscribe to an exit event that already fired.
});

test('a stalled cleanup wait has a bounded diagnostic instead of an unending promise', async () => {
  await assert.rejects(deadline(new Promise(() => {}), 'synthetic peer cleanup', 25), /Timed out: synthetic peer cleanup \(25 ms\)/);
});

test('test cancellation kills the tracked peer and its cleanup still completes', async t => {
  const controller = new AbortController(), hooks = [];
  const lifetime = resources({ name: 'synthetic cancellation', signal: controller.signal, after: hook => hooks.push(hook) });
  const child = lifetime.child(spawn(process.execPath, [path.join(__dirname, 'fixtures/codex-app-server.cjs')],
    { env: { PATH: '' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }));
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const closed = once(child, 'close'); controller.abort();
  await lifetime.wait(closed, 'cancelled peer close'); await hooks[0]();
  assert.equal(child.signalCode, 'SIGKILL');
});

test('a folder a process still holds is removed once it lets go, and a refusal past the deadline names what is left', { skip: process.platform !== 'win32' && 'Windows refusal' }, async t => {
  const fs = require('node:fs'), os = require('node:os'), lifetime = resources(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-held-')), held = path.join(root, 'held');
  fs.mkdirSync(held); fs.writeFileSync(path.join(held, 'note.txt'), 'x');
  const holder = lifetime.child(spawn(process.execPath, ['-e', "process.stdout.write('at work'); setInterval(() => {}, 60000)"],
    { cwd: held, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }));
  // A process that was only just made may not hold its folder yet: its own word says that it does.
  await once(holder.stdout, 'data');
  await assert.rejects(removeTree(root, Date.now()), error => /still held after 1 attempts: (EBUSY|EPERM) at .*held; \d+ entries left: .*held/.test(error.message));
  const closed = once(holder, 'close'); holder.kill('SIGKILL'); await closed;
  await removeTree(root); assert.equal(fs.existsSync(root), false);
});
