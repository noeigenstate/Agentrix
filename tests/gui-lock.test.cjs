const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

// A copy in a temporary folder keeps its lock file away from the checkout's real GUI lock.
function lockCopy(t) {
  // The real path: a module knows itself by that, and macOS reaches its temporary folder through a link.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-gui-lock-')));
  const children = [];
  t.after(async () => {
    await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(child => { child.kill(); return once(child, 'exit'); }));
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'gui-lock.mjs'), path.join(root, 'scripts', 'gui-lock.mjs'));
  const output = path.join(root, '.test-output');
  return { root, children, url: pathToFileURL(path.join(root, 'scripts', 'gui-lock.mjs')).href, lock: path.join(output, 'gui-probe.lock'),
    queue: path.join(output, 'gui-queue'), log: path.join(root, 'log.txt') };
}
function run(code, extra = {}) {
  const env = { ...process.env, ...extra };
  if (!extra.AGENTRIX_GUI_LOCK) delete env.AGENTRIX_GUI_LOCK;
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 20000, env });
}

test('a smoke started inside a held GUI lock runs at once instead of waiting on its parent', t => {
  const { url } = lockCopy(t);
  const inner = `import { withGuiLock } from ${JSON.stringify(url)}; await withGuiLock('smoke', async () => console.log('inner ran'));`;
  const outer = run(`import { spawnSync } from 'node:child_process'; import { withGuiLock } from ${JSON.stringify(url)};
    await withGuiLock('ci-preflight:step', async () => {
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(inner)}], { encoding: 'utf8', timeout: 15000 });
      process.stdout.write(child.stdout); if (child.status !== 0) process.exit(1);
    });
    console.log(process.env.AGENTRIX_GUI_LOCK === undefined ? 'released' : 'still set');`);
  assert.equal(outer.status, 0, outer.stderr);
  assert.deepEqual(outer.stdout.trim().split(/\r?\n/), ['inner ran', 'released']);
});

test('an inherited value that is not the held lock does not bypass a lock held by someone else', t => {
  const { url, lock } = lockCopy(t);
  fs.mkdirSync(path.dirname(lock)); fs.writeFileSync(lock, 'other-worker 2026-01-01T00:00:00.000Z\n');
  const result = run(`import { withGuiLock } from ${JSON.stringify(url)};
    const timer = setTimeout(() => { console.log('waited'); process.exit(0); }, 1500);
    await withGuiLock('smoke', async () => { clearTimeout(timer); console.log('bypassed'); });`, { AGENTRIX_GUI_LOCK: 'stale-parent\n' });
  assert.equal(result.stdout.trim(), 'waited');
});

const until = async (check, what) => {
  for (const end = Date.now() + 20000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 20))) if (check()) return;
  assert.fail(`never happened: ${what}`);
};
const SINCE = '2026-01-01T00:00:00.000Z';
function hold(copy, owner = 'holder') {
  fs.mkdirSync(path.dirname(copy.lock), { recursive: true }); fs.writeFileSync(copy.lock, `${owner} ${SINCE}\n`);
}
const untouched = (file, ms) => { const then = new Date(Date.now() - ms); fs.utimesSync(file, then, then); };
const events = copy => fs.existsSync(copy.log) ? fs.readFileSync(copy.log, 'utf8').trim().split('\n') : [];

// One process asking for the lock. It logs "in" and "out" while it still holds it, and stays in until leave().
function asker(copy, name, { url = copy.url, before = '', after = '' } = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import fs from 'node:fs'; import { once } from 'node:events';
    import { withGuiLock } from ${JSON.stringify(url)};
    const LOCK = ${JSON.stringify(copy.lock)}, log = word => fs.appendFileSync(${JSON.stringify(copy.log)}, word + ' ${name}\\n');
    ${before}
    const done = withGuiLock('${name}', async () => { log('in'); await once(process.stdin, 'data'); log('out'); });
    ${after}
    await done; process.exit(0);`], { env: { ...process.env, AGENTRIX_GUI_LOCK: '' } });
  copy.children.push(child);
  const one = { name, child, said: '', isIn: () => events(copy).includes(`in ${name}`), leave: () => child.stdin.write('\n'),
    place: () => Number(one.said.match(/place (\d+)/g)?.at(-1).slice(6)) };
  child.stderr.on('data', data => { one.said += data; });
  return one;
}
// Lets whoever gets in leave again until all have been in; the log must never show two in at once.
async function serve(copy, askers) {
  const left = new Set(askers), order = [];
  while (left.size) {
    await until(() => [...left].some(one => one.isIn()), `one of ${[...left].map(one => one.name)} gets in`);
    const next = [...left].find(one => one.isIn());
    left.delete(next); order.push(next.name); next.leave();
  }
  await until(() => events(copy).length === askers.length * 2, 'all are out');
  assert.deepEqual(events(copy), order.flatMap(name => [`in ${name}`, `out ${name}`]));
  return order;
}

test('waiters are served in the order they asked, and each says once who holds the lock, since when, and its place', async t => {
  const copy = lockCopy(t), askers = [];
  hold(copy);
  for (const name of ['first', 'second', 'third']) {
    askers.push(asker(copy, name));
    await until(() => askers.at(-1).place() === askers.length, `${name} says place ${askers.length}`);
  }
  assert.equal(askers[0].said.trim(), `GUI lock: held by holder since ${SINCE}; place 1 in the queue`);
  fs.unlinkSync(copy.lock);
  await until(() => /held by first since .*Z; place 2 /.test(askers[2].said), 'the third says the first has it now');
  assert.deepEqual(await serve(copy, askers), ['first', 'second', 'third']);
  await until(() => !fs.existsSync(copy.lock) && !fs.readdirSync(copy.queue).length, 'lock and queue are empty');
});

test('a waiter that died or stopped looking is passed over', async t => {
  const copy = lockCopy(t);
  hold(copy);
  const dead = asker(copy, 'dead');
  await until(() => dead.place() === 1, 'the first waits');
  const next = asker(copy, 'next');
  await until(() => next.place() === 2, 'the second waits behind it');
  dead.child.kill(); await once(dead.child, 'exit');
  const [ticket] = fs.readdirSync(copy.queue).sort();
  untouched(path.join(copy.queue, ticket), 11000);
  await until(() => next.place() === 1, 'the second moves up');
  fs.unlinkSync(copy.lock);
  assert.deepEqual(await serve(copy, [next]), ['next']);
});

test('a lock untouched for five minutes is abandoned, a younger one is not', async t => {
  const copy = lockCopy(t);
  hold(copy, 'crashed'); untouched(copy.lock, 4 * 60 * 1000);
  const next = asker(copy, 'next');
  await until(() => next.place() === 1, 'it waits at four minutes');
  untouched(copy.lock, 5 * 60 * 1000 + 1000);
  assert.deepEqual(await serve(copy, [next]), ['next']);
});

test('a lock another process took while the abandoned one was being cleared is left to it', async t => {
  const copy = lockCopy(t);
  hold(copy, 'crashed'); untouched(copy.lock, 6 * 60 * 1000);
  const next = asker(copy, 'next', { before: `const stat = fs.statSync; let swapped = false;
    fs.statSync = (file, ...rest) => {
      const seen = stat(file, ...rest);
      if (file === LOCK && !swapped) { swapped = true; fs.unlinkSync(LOCK); fs.writeFileSync(LOCK, 'quicker ${SINCE}\\n'); }
      return seen;
    };` });
  await until(() => /held by quicker/.test(next.said), 'it waits for the quicker one');
  assert.equal(fs.readFileSync(copy.lock, 'utf8'), `quicker ${SINCE}\n`);
  fs.unlinkSync(copy.lock);
  assert.deepEqual(await serve(copy, [next]), ['next']);
});

// The waiting loop of the version before the queue, which processes started earlier still run.
const OLD = `import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const LOCK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.test-output', 'gui-probe.lock');
export async function withGuiLock(owner, run) {
  fs.mkdirSync(path.dirname(LOCK), { recursive: true });
  for (;;) {
    try { fs.writeFileSync(LOCK, owner + ' ' + new Date().toISOString() + '\\n', { flag: 'wx' }); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try { if (Date.now() - fs.statSync(LOCK).mtimeMs > 300000) { fs.unlinkSync(LOCK); continue; } } catch {}
      console.error('place 0'); await new Promise(go => setTimeout(go, 5000));
    }
  }
  try { return await run(); } finally { try { fs.unlinkSync(LOCK); } catch {} }
}`;

test('old and new waiters never hold the lock together, and an old one does not keep a new one out', async t => {
  const copy = lockCopy(t), file = path.join(copy.root, 'scripts', 'old.mjs');
  fs.writeFileSync(file, OLD);
  const url = pathToFileURL(file).href, holder = asker(copy, 'old-holder', { url });
  await until(holder.isIn, 'the old version holds the lock');
  const old = asker(copy, 'old-waiter', { url });
  await until(() => old.place() === 0, 'another old one waits');
  const fresh = asker(copy, 'new-waiter');
  await until(() => fresh.place() === 1, 'the new one waits');
  assert.match(fresh.said, /held by old-holder since/);
  assert.equal((await serve(copy, [holder, old, fresh]))[0], 'old-holder');
});

test('a new holder whose lock an old waiter removed as abandoned waits again, and never removes the lock of another', async t => {
  const copy = lockCopy(t);
  const swap = owner => `fs.unlinkSync(LOCK); fs.writeFileSync(LOCK, '${owner} ${SINCE}\\n');`;
  const next = asker(copy, 'next', { after: swap('old-waiter') });
  await until(() => /held by old-waiter/.test(next.said), 'it sees the lock is no longer its own');
  assert.equal(next.isIn(), false);
  fs.unlinkSync(copy.lock);
  await until(next.isIn, 'it gets in after the old one');
  hold(copy, 'later'); next.leave(); await once(next.child, 'exit');
  assert.equal(fs.readFileSync(copy.lock, 'utf8'), `later ${SINCE}\n`);
});

test('two that ask in the same millisecond get different places and go in one after the other', async t => {
  const copy = lockCopy(t);
  hold(copy);
  // Only the first reading of the clock, which the ticket is named after, is the same for both.
  const before = `const clock = Date.now; Date.now = () => { Date.now = clock; return ${Date.now()}; };`;
  const askers = ['one', 'two'].map(name => asker(copy, name, { before }));
  await until(() => askers.map(one => one.place()).sort().join() === '1,2', 'they have places 1 and 2');
  const order = [...askers].sort((a, b) => a.place() - b.place()).map(one => one.name);
  fs.unlinkSync(copy.lock);
  assert.deepEqual(await serve(copy, askers), order);
});

test('a lock file Windows refuses for a moment does not end the waiting', async t => {
  const copy = lockCopy(t);
  const next = asker(copy, 'next', { before: `const write = fs.writeFileSync; let refused = 0;
    fs.writeFileSync = (file, ...rest) => {
      if (file === LOCK && refused++ < 2) throw Object.assign(new Error('busy'), { code: 'EPERM' });
      return write(file, ...rest);
    };` });
  assert.deepEqual(await serve(copy, [next]), ['next']);
});

test('two that start together on a free lock go in one at a time', async t => {
  const copy = lockCopy(t);
  await serve(copy, ['one', 'two'].map(name => asker(copy, name)));
});
