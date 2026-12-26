const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sweepSettings, startSettingsSweep } = require('../electron/features/claude-sdk/settings-sweep.cjs');
const { queryOptions } = require('../electron/features/claude-sdk/query.cjs');

// Every sweep here is given its own folder; none reads the computer's temp folder.
const DAY = 24 * 60 * 60 * 1000, now = Date.now(), DEAD = 4000000000;
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-sweep-test-')), root = path.join(base, 'temp');
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  function folder(name, { days = 3, files = ['settings.json'], parent = root } = {}) {
    const directory = path.join(parent, name), at = new Date(now - days * DAY);
    fs.mkdirSync(directory, { recursive: true });
    for (const file of files) { fs.writeFileSync(path.join(directory, file), '{}'); fs.utimesSync(path.join(directory, file), at, at); }
    fs.utimesSync(directory, at, at);
    return directory;
  }
  const sweep = options => sweepSettings({ root, now, bootedAt: now - DAY, alive: () => false, pause: async () => {}, ...options });
  return { base, root, folder, sweep, left: () => fs.readdirSync(root).sort() };
}

test('the sweep removes only old folders of this exact name that hold only what Agentrix writes', async t => {
  const f = fixture(t);
  f.folder('agx-claude-settings-aaaaaa'); f.folder(`agx-claude-settings-${DEAD}-bbbbbb`); f.folder('agx-claude-settings-cccccc', { files: [] });
  const kept = [f.folder('agx-claude-settings-young1', { days: 1 }), f.folder('agx-claude-settings-extra1', { files: ['settings.json', 'mine.txt'] }),
    f.folder('agx-claude-settings-other1', { files: ['mine.txt'] }), f.folder('agx-claude-settings-'), f.folder('agx-claude-settings-aaaaaa-more'),
    f.folder('my-agx-claude-settings-aaaaaa'), f.folder('inner')].map(directory => path.basename(directory));
  f.folder('agx-claude-settings-nested', { parent: path.join(f.root, 'inner') });
  fs.mkdirSync(path.join(f.folder('agx-claude-settings-deeper', { files: [] }), 'settings.json'));
  fs.utimesSync(path.join(f.root, 'agx-claude-settings-deeper'), new Date(now - 3 * DAY), new Date(now - 3 * DAY));
  fs.writeFileSync(path.join(f.root, 'agx-claude-settings-afile1'), 'x');
  assert.equal(await f.sweep(), 3);
  assert.deepEqual(f.left(), [...kept, 'agx-claude-settings-afile1', 'agx-claude-settings-deeper'].sort());
  assert.ok(fs.existsSync(path.join(f.root, 'inner', 'agx-claude-settings-nested', 'settings.json')));
});

test('the sweep never follows a link', async t => {
  const f = fixture(t), outside = f.folder('agx-claude-settings-target', { parent: f.base });
  fs.symlinkSync(outside, path.join(f.root, 'agx-claude-settings-linked'), 'junction');
  assert.equal(await f.sweep(), 0);
  assert.ok(fs.existsSync(path.join(outside, 'settings.json')) && fs.lstatSync(path.join(f.root, 'agx-claude-settings-linked')).isSymbolicLink());
});

test('a living session keeps its folder however old: its process runs, or no process is named since this start of the computer', async t => {
  const f = fixture(t);
  f.folder('agx-claude-settings-77-living', { days: 5 }); f.folder('agx-claude-settings-88-ended1', { days: 5 }); f.folder('agx-claude-settings-unsaid', { days: 5 });
  const options = { bootedAt: now - 9 * DAY, alive: pid => pid === 77 };
  assert.equal(await f.sweep(options), 1);
  assert.deepEqual(f.left(), ['agx-claude-settings-77-living', 'agx-claude-settings-unsaid']);
  assert.equal(await f.sweep({ ...options, bootedAt: now - DAY }), 1, 'one that names no process and is older than this start has ended');
  assert.deepEqual(f.left(), ['agx-claude-settings-77-living'], 'a clock that was set never ends a living process');
});

test('the sweep works in small steps, stops when told, and starts once by itself later', async t => {
  const f = fixture(t); let pauses = 0;
  for (let i = 0; i < 45; i++) f.folder(`agx-claude-settings-${String(i).padStart(6, '0')}`);
  assert.equal(await f.sweep({ pause: async () => { pauses++; }, stopped: () => pauses === 1 }), 20);
  assert.equal(await f.sweep({ pause: async () => { pauses++; } }), 25);
  assert.equal(pauses, 2);
  f.folder('agx-claude-settings-later1');
  const timers = [], start = () => startSettingsSweep({ root: f.root, now, bootedAt: now - DAY, setTimer: (run, delay) => { timers.push({ run, delay }); return { unref() {} }; } });
  start(); assert.ok(timers[0].delay >= 30000); assert.equal(f.left().length, 1);
  await timers[0].run(); assert.deepEqual(f.left(), []);
  assert.equal(timers.length, 1);
  f.folder('agx-claude-settings-later2'); const stop = start(); stop(); await timers[1].run();
  assert.equal(f.left().length, 1);
});

test('a session’s settings folder goes with its abort, a living one is never swept, and none is left when the process ends', async t => {
  const f = fixture(t), abort = new AbortController();
  const options = queryOptions({ owner: 'gui', cwd: f.base, env: {} }, { executable: 'x', abort, policy: () => ({}) }), directory = path.dirname(options.settings);
  t.after(() => abort.abort());
  assert.match(path.basename(directory), new RegExp(`^agx-claude-settings-${process.pid}-[A-Za-z0-9]{6}$`));
  abort.abort(); assert.equal(fs.existsSync(directory), false);
  const script = `const { queryOptions } = require(${JSON.stringify(path.resolve('electron/features/claude-sdk/query.cjs'))});
    const { sweepSettings } = require(${JSON.stringify(path.resolve('electron/features/claude-sdk/settings-sweep.cjs'))});
    const open = () => queryOptions({ owner: 'gui', cwd: '.', env: {} }, { executable: 'x', abort: new AbortController(), policy: () => ({}) }).settings;
    open(); open();
    sweepSettings({ now: Date.now() + 9 * ${DAY}, bootedAt: 0 }).then(count => { console.log(count, require('fs').readdirSync(process.env.TEMP).length); process.exit(0); });`;
  const ran = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, TEMP: f.root, TMP: f.root, TMPDIR: f.root }, encoding: 'utf8' });
  assert.deepEqual([ran.stdout.trim(), f.left()], ['0 2', []], ran.stderr);
});
