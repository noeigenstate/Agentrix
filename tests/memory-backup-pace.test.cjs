const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createBackupScheduler, exportBackupJsonl, rebuildFromBackup } = require('../electron/features/memory/backup.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');

const MIB = 1024 * 1024, CURRENT = 'memory-backup.jsonl', MINUTE = 60_000;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix-backup-pace-'));
  const filename = path.join(dir, 'memory.db'), backupDir = path.join(dir, 'backups');
  const db = openMemoryDb(filename, { backupDir, spoolDir: dir, drain: false });
  const schedulers = [];
  t.after(() => {
    for (const scheduler of schedulers) scheduler.dispose();
    if (db.isOpen) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // The tests report every write themselves.
  t.mock.method(fs, 'watch', () => ({ on() {}, close() {} }));
  const write = (id, body = 'Evidence ' + id, target = db) => createMemoryWriter(target, { spoolDir: dir })
    .appendTimeline({ id, kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body });
  const schedule = (options = {}) => {
    const scheduler = createBackupScheduler({ getDb: () => db, backupDirOf: () => backupDir, pollMs: 86_400_000, ...options });
    schedulers.push(scheduler);
    return scheduler;
  };
  return { dir, filename, backupDir, db, write, schedule, file: path.join(backupDir, CURRENT) };
}

// The clock stands still; every timer the scheduler arms is kept and run by hand.
function captureTimers(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const timers = [], real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => {
    if (ms <= 15_000) return real(fn, ms, ...rest); // The export's own deadline and shorter waits run in real time.
    const timer = { fn, ms, due: Date.now() + ms, unref() {} };
    timers.push(timer);
    return timer;
  });
  const clear = globalThis.clearTimeout;
  t.mock.method(globalThis, 'clearTimeout', timer => { if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1); else clear(timer); });
  // The last thing an export does is ask the size of the file it wrote.
  let sizeAsked = () => {};
  const stat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', (file, ...rest) => { if (path.basename(String(file)) === CURRENT) sizeAsked(); return stat(file, ...rest); });
  // A look is the promise of its timer. An export leaves no timer armed; flushAll then hands over its promise and, with nothing unsaved, begins none.
  const run = async (scheduler, timer) => {
    const written = new Promise(resolve => { sizeAsked = resolve; });
    timers.splice(timers.indexOf(timer), 1);
    await timer.fn();
    if (timers.length) return;
    await written;
    await scheduler.flushAll(15_000);
  };
  // Half a minute at a time, each timer at its time; an export or a look ends before the next step begins.
  const pass = async (scheduler, minutes) => {
    for (let steps = minutes * 2; steps; steps--) {
      t.mock.timers.setTime(Date.now() + MINUTE / 2);
      for (const timer of timers.filter(({ due }) => due <= Date.now())) if (timers.includes(timer)) await run(scheduler, timer);
    }
  };
  return { pass, waits: () => timers.map(timer => timer.ms).sort((a, b) => a - b), fire: ms => timers.splice(timers.findIndex(timer => timer.ms === ms), 1)[0].fn() };
}

function backupSizeIs(t, size) {
  const stat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async (file, ...rest) => path.basename(String(file)) === CURRENT ? { size } : stat(file, ...rest));
}

async function until(check) {
  for (let turn = 0; turn < 400 && !check(); turn++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check());
}

const rowsOf = async ({ filename, backupDir, dir }) => {
  fs.writeFileSync(filename, 'damaged database');
  await rebuildFromBackup(filename, backupDir, { spoolDir: dir });
  using restored = openMemoryDb(filename, { readOnly: true });
  return restored.prepare("SELECT id FROM timeline WHERE kind='owner_ask' ORDER BY seq").all().map(row => row.id);
};

test('the wait grows with the size of the last backup, from a minute to ten, also for a write made while it is still being read', async t => {
  const { db, write, schedule } = fixture(t);
  write('one');
  await exportBackupJsonl(db);
  const timers = captureTimers(t);
  for (const [size, wait] of [[1 * MIB, 1], [40 * MIB, 5], [80 * MIB, 10], [800 * MIB, 10]]) {
    backupSizeIs(t, size);
    const scheduler = schedule(), loading = scheduler.watch('project');
    scheduler.markDirty('project');
    await loading;
    assert.deepEqual(timers.waits(), wait === 1 ? [MINUTE] : [MINUTE, wait * MINUTE], size / MIB + ' MiB');
    scheduler.dispose();
    assert.deepEqual(timers.waits(), []);
  }
});

test('a clock set back an hour never stretches the wait past an hour, nor puts it off again with every write', async t => {
  const { db, write, schedule } = fixture(t);
  write('one');
  await exportBackupJsonl(db);
  backupSizeIs(t, 800 * MIB);
  const timers = captureTimers(t), scheduler = schedule();
  await scheduler.watch('project');
  scheduler.markDirty('project');
  t.mock.timers.setTime(Date.now() - 60 * MINUTE);
  scheduler.markDirty('project');
  assert.equal(timers.waits().at(-1), 10 * MINUTE);
  t.mock.timers.setTime(Date.now() + 54 * MINUTE);
  scheduler.markDirty('project');
  assert.equal(timers.waits().at(-1), 6 * MINUTE);
});

test('an export that took long lengthens the next wait, and a failed one keeps the first retry at a minute', async t => {
  const { write, schedule, file } = fixture(t), errors = [];
  const scheduler = schedule({ onError: (_id, error) => errors.push(error.code) }), timers = captureTimers(t);
  let skew = 0, full = false;
  const now = performance.now.bind(performance), rename = fs.promises.rename;
  t.mock.method(performance, 'now', () => now() + skew);
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (full) throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
    if (to === file) skew += 60_000;
    return rename(from, to);
  });
  await scheduler.watch('project');
  write('one');
  scheduler.markDirty('project');
  await scheduler.flushAll();
  write('two');
  scheduler.markDirty('project');
  assert.deepEqual(timers.waits(), [MINUTE, 10 * MINUTE]);
  full = true;
  timers.fire(10 * MINUTE);
  await until(() => errors.length && timers.waits().length);
  assert.deepEqual([errors, timers.waits()], [['ENOSPC'], [MINUTE]]);
});

test('unsaved receipts start a backup at a quarter of the soft limits, by number and by size, and the look costs no read per write', async t => {
  const { dir, db, write, schedule, file } = fixture(t);
  write('one');
  await exportBackupJsonl(db);
  backupSizeIs(t, 80 * MIB);
  const timers = captureTimers(t), recovery = path.join(dir, 'recovery-writes');
  const readdir = t.mock.method(fs.promises, 'readdir'), looks = () => readdir.mock.calls.filter(call => call.arguments[0] === recovery).length;
  const saved = id => fs.readFileSync(file, 'utf8').includes('"' + id + '"');
  for (const [limit, bodies] of [[{ softMaxFiles: 12 }, ['a', 'b']], [{ softMaxBytes: 40_000 }, ['c'.repeat(12_000)]]]) {
    const scheduler = schedule({ recoveryBudget: limit });
    await scheduler.watch('project');
    const add = id => { write(id, bodies[0]); scheduler.markDirty('project'); };
    const before = looks(), tag = Object.keys(limit)[0];
    if (limit.softMaxFiles) for (const name of ['1', '2']) add(tag + name);
    else { write(tag + '1', 'small'); scheduler.markDirty('project'); }
    assert.equal(looks(), before);
    timers.fire(MINUTE);
    await until(() => timers.waits().includes(MINUTE));
    assert.deepEqual([looks(), timers.waits(), saved(tag + '1')], [before + 1, [MINUTE, 10 * MINUTE], false]);
    add(tag + 'last');
    timers.fire(MINUTE);
    await until(() => saved(tag + 'last') && !fs.existsSync(path.join(dir, 'backups', 'db-init.lock')) && !timers.waits().length);
    scheduler.dispose();
  }
});

// What is on the disk now, with the database damaged and, for `without`, that backup too, rebuilt somewhere else.
async function rebuiltCopy({ dir }, without) {
  const copy = path.join(dir, 'copy-' + randomUUID()), backupDir = path.join(copy, 'backups');
  for (const name of ['backups', 'recovery-writes']) fs.cpSync(path.join(dir, name), path.join(copy, name), { recursive: true });
  if (without) fs.truncateSync(path.join(backupDir, without), 20);
  return rowsOf({ filename: path.join(copy, 'memory.db'), backupDir, dir: copy });
}

test('in steady work a large backup is written once an hour and a small one every ten minutes, and its last save comes as soon as before', async t => {
  for (const [size, gaps, last] of [[8 * MIB, [10, 10, 10, 10, 10, 10], 1], [20 * MIB, [10, 10, 10, 10, 10, 10], 3], [60 * MIB, [30, 30], 8], [121 * MIB, [60], 10]]) {
    await t.test(size / MIB + ' MiB', async t => {
      const { backupDir, db, write, schedule } = fixture(t);
      write('one');
      await exportBackupJsonl(db);
      backupSizeIs(t, size);
      const timers = captureTimers(t), scheduler = schedule(), seen = [], from = Date.now();
      const rename = fs.promises.rename;
      t.mock.method(fs.promises, 'rename', (...args) => { if (args[1] === path.join(backupDir, CURRENT)) seen.push((Date.now() - from) / MINUTE); return rename(...args); });
      await scheduler.watch('project');
      const work = async minutes => { for (; minutes; minutes -= 0.5) { write(randomUUID()); scheduler.markDirty('project'); await timers.pass(scheduler, 0.5); } };
      await work(60);
      assert.deepEqual(seen.map((at, n) => at - (seen[n - 1] ?? 0)), gaps);
      await work(1);
      const stopped = (Date.now() - from) / MINUTE, before = seen.length;
      await timers.pass(scheduler, 12);
      assert.equal(seen.length, before + 1);
      assert.ok(Math.abs(seen.at(-1) - stopped - last) <= 1, 'saved ' + (seen.at(-1) - stopped) + ' minutes after the last write');
    });
  }
});

test('a database damaged at any moment of the hour is rebuilt whole, also without the newest or the older backup', async t => {
  const place = fixture(t), { db, write, schedule, file } = place, ids = ['first', 'second'];
  for (const id of ids) { write(id); await exportBackupJsonl(db); }
  backupSizeIs(t, 121 * MIB);
  const timers = captureTimers(t), scheduler = schedule();
  await scheduler.watch('project');
  let saves = 0, saved = fs.readFileSync(file, 'utf8');
  for (let minute = 0; minute < 130; minute += 5) {
    ids.push('at-' + minute);
    write(ids.at(-1));
    scheduler.markDirty('project');
    for (const without of minute % 10 ? [] : [null, CURRENT, 'memory-backup.1.jsonl']) assert.deepEqual(await rebuiltCopy(place, without), ids, `minute ${minute}, without ${without}`);
    await timers.pass(scheduler, 5);
    const now = fs.readFileSync(file, 'utf8');
    if (now !== saved) { saves++; saved = now; }
  }
  assert.equal(saves, 2);
});

test('with the real limits work that fills the recovery folder is saved before half of what it may hold, and nothing is dropped', async t => {
  const place = fixture(t), { dir, db, write, schedule, file } = place, ids = ['first'];
  write('first');
  await exportBackupJsonl(db);
  backupSizeIs(t, 121 * MIB);
  const timers = captureTimers(t), scheduler = schedule();
  await scheduler.watch('project');
  let most = 0, saves = 0, saved = fs.statSync(file).ino;
  for (let minute = 0; minute < 20; minute++) {
    for (let n = 0; n < 20; n++) { ids.push(minute + '-' + n); write(ids.at(-1)); }
    scheduler.markDirty('project');
    most = Math.max(most, fs.readdirSync(path.join(dir, 'recovery-writes')).length);
    await timers.pass(scheduler, 1);
    if (fs.statSync(file).ino !== saved) { saves++; saved = fs.statSync(file).ino; }
  }
  assert.ok(saves >= 2 && most < 512, `${saves} saves, at most ${most} files`);
  assert.deepEqual(await rebuiltCopy(place, CURRENT), ids);
});

// Writes `ids` in a process of its own that is watching the project, then runs `end` there.
function inOtherProcess({ filename, backupDir, dir }, ids, end) {
  const child = spawnSync(process.execPath, ['--no-warnings', '-e', `
    const [filename, backupDir, spoolDir, ids] = process.argv.slice(1);
    const fs = require('node:fs');
    const db = require('./electron/features/memory/db.cjs').openMemoryDb(filename, { backupDir, spoolDir, drain: false });
    const writer = require('./electron/features/memory/write.cjs').createMemoryWriter(db, { spoolDir });
    const scheduler = require('./electron/features/memory/backup.cjs').createBackupScheduler({ getDb: () => db, backupDirOf: () => backupDir });
    (async () => {
      await scheduler.watch('project');
      for (const id of ids.split(',')) writer.appendTimeline({ id, kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: id });
      scheduler.markDirty('project');
      ${end}
    })();
  `, filename, backupDir, dir, ids.join()], { cwd: path.join(__dirname, '..'), windowsHide: true, encoding: 'utf8', timeout: 30_000 });
  assert.equal(child.stderr, '');
  return child;
}

test('a crash inside the long wait loses nothing: the next start sees the unsaved writes and a rebuild replays them', async t => {
  const place = fixture(t), { db, write, schedule, file } = place;
  write('saved');
  await exportBackupJsonl(db);
  inOtherProcess(place, ['crash-1', 'crash-2'], "process.kill(process.pid, 'SIGKILL');");
  backupSizeIs(t, 80 * MIB);
  const timers = captureTimers(t);
  await schedule().watch('project');
  assert.deepEqual(timers.waits(), [MINUTE, 10 * MINUTE]);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /crash-1/);
  db.close();
  assert.deepEqual(await rowsOf(place), ['saved', 'crash-1', 'crash-2']);
});

test('a quit that cuts off a large export keeps the old backup whole and every unsaved write; the next export clears what it left', async t => {
  const place = fixture(t), { db, write, file, backupDir } = place;
  write('saved');
  await exportBackupJsonl(db);
  const before = fs.readFileSync(file, 'utf8');
  // The export's file is created and its content never finishes, as when 80 MB do not fit the time a quit allows.
  const child = inOtherProcess(place, ['quit'], `
    const open = fs.promises.open;
    fs.promises.open = async (...args) => { const fd = await open(...args); fd.writeFile = () => new Promise(() => {}); return fd; };
    await scheduler.flushAll(1500);
    scheduler.dispose();
    process.exit(0);`);
  assert.equal(child.status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const leftovers = () => fs.readdirSync(backupDir).filter(name => name.endsWith('.tmp'));
  assert.equal(leftovers().length, 1);
  const damaged = path.join(place.dir, 'copy');
  for (const name of ['backups', 'recovery-writes']) fs.cpSync(path.join(place.dir, name), path.join(damaged, name), { recursive: true });
  assert.deepEqual(await rowsOf({ filename: path.join(damaged, 'memory.db'), backupDir: path.join(damaged, 'backups'), dir: damaged }), ['saved', 'quit']);
  await exportBackupJsonl(db);
  assert.match(fs.readFileSync(file, 'utf8'), /"quit"/);
  assert.deepEqual(leftovers(), []);
});

test('two schedulers on one database keep every write in a backup or a receipt', async t => {
  const place = fixture(t), { db, write, schedule, filename, backupDir, dir } = place;
  const other = openMemoryDb(filename, { backupDir, spoolDir: dir, drain: false });
  const first = schedule(), second = schedule({ getDb: () => other }), ids = [];
  await Promise.all([first.watch('project'), second.watch('project')]);
  for (let round = 0; round < 4; round++) {
    for (const [target, scheduler] of [[db, first], [other, second]]) {
      const id = 'round-' + round + '-' + ids.length;
      write(id, id, target);
      ids.push(id);
      scheduler.markDirty('project');
    }
    await Promise.all(round % 2 ? [first.flushAll(15_000), second.flushAll(15_000)] : [first.flushAll(15_000)]);
  }
  write('tail'); ids.push('tail');
  db.close(); other.close();
  fs.truncateSync(place.file, 20);
  assert.deepEqual(await rowsOf(place), ids);
});

test('the sweep removes the older leftover name without a process number only once it is a day old, and no similar name', async t => {
  const { backupDir, db, write } = fixture(t), old = new Date(Date.now() - 25 * 3_600_000);
  const place = (name, time) => { const file = path.join(backupDir, name); fs.writeFileSync(file, 'partial'); if (time) fs.utimesSync(file, time, time); return name; };
  fs.mkdirSync(backupDir, { recursive: true });
  const stale = place(`${CURRENT}.${randomUUID()}.tmp`, old);
  const kept = [
    place(`${CURRENT}.${randomUUID()}.tmp`), place(`${CURRENT}.${randomUUID()}.tmp.previous`, old), place(`${CURRENT}.${randomUUID()}.tmp.bak`, old),
    place(`${CURRENT}.notes.tmp`, old), place(`x${CURRENT}.${randomUUID()}.tmp`, old), place(`memory-backup.1.jsonl.${randomUUID()}.tmp`, old),
  ];
  write('one');
  await exportBackupJsonl(db);
  const names = fs.readdirSync(backupDir);
  assert.equal(names.includes(stale), false);
  assert.deepEqual(kept.filter(name => !names.includes(name)), []);
});
