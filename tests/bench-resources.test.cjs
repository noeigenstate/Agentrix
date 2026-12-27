// bench/lib/resources.cjs: which group each process counts to, what resources.json says of a run, and on Windows the real
// sampler, which must see programs that end at once and children whose parent has already gone.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Record, Resources, startSampler, cleanCommand, GROUPS } = require('../bench/lib/resources.cjs');
const { ownFolders } = require('../bench/lib/program.cjs');

const root = path.resolve(__dirname, '..');
const ELECTRON = 'C:\\repo\\electron.exe', NODE = 'C:\\node\\node.exe';
const proc = (pid, parent, file, command = '') => ({ key: pid + ':1', pid, startedAt: 1000 + pid, parent, parentKey: parent ? parent + ':1' : null, file, command });
const SEEN = [proc(1, null, NODE), proc(2, 1, 'C:\\Windows\\cmd.exe'), proc(3, 2, ELECTRON, 'electron.exe entry.cjs'),
  proc(4, 3, ELECTRON, 'electron.exe --type=renderer'), proc(5, 3, ELECTRON, 'electron.exe --type=gpu-process'), proc(6, 3, ELECTRON, 'electron.exe --type=utility'),
  proc(7, 3, 'C:\\bin\\claude.exe'), proc(8, 7, NODE, NODE + ' "' + path.join(root, 'integration', 'role-tools.cjs') + '" mcp'),
  proc(9, 7, 'C:\\git\\git.exe', 'git status'), proc(10, 9, NODE, 'node --test'), proc(11, 3, 'C:\\bin\\codex.exe'), proc(12, null, null)];

test('each process counts to its group by what it is and what started it; the driver, its shell and strays are not the app\'s', () => {
  const record = new Record();
  record.add({ at: 5, system: {}, seen: SEEN, procs: [] }, 0);
  assert.equal(record.group('4:1'), 'driver', 'nothing is the app\'s until its main process is known');
  record.setMain(3);
  assert.deepEqual(SEEN.map(item => record.group(item.key)),
    ['driver', 'driver', 'main', 'window', 'graphics', 'helpers', 'cli', 'helpers', 'commands', 'commands', 'cli', 'driver']);
  assert.deepEqual(record.seen(), { total: 9, byGroup: { window: 1, graphics: 1, main: 1, helpers: 2, cli: 2, commands: 2 } });
});

test('a packaged program\'s own scripts and helper programs count as its helpers, and a CLI it brings along as a CLI', () => {
  const file = 'C:\\Pro grams\\Agentrix.exe', resources = 'C:\\Pro grams\\resources\\', record = new Record(ownFolders({ path: file, packaged: true }));
  const seen = [proc(1, null, NODE), proc(3, 1, file, '"' + file + '" --inspect=0'), proc(4, 3, file, '"' + file + '" --type=renderer'),
    proc(5, 3, NODE, 'node "' + resources.replaceAll('\\', '/') + 'integration/role-tools.cjs" mcp'), proc(6, 3, resources + 'integration\\file-clipboard.exe'),
    proc(7, 3, resources + 'app.asar.unpacked\\node_modules\\@anthropic-ai\\claude-agent-sdk-win32-x64\\claude.exe'),
    proc(8, 3, NODE, NODE + ' "' + path.join(root, 'integration', 'role-tools.cjs') + '"')];
  record.add({ at: 5, system: {}, seen, procs: [] }, 0);
  record.setMain(3);
  assert.deepEqual(seen.map(item => record.group(item.key)), ['driver', 'main', 'window', 'helpers', 'helpers', 'cli', 'commands']);
});

test('a sample sums each group, counts an ended process\'s last share but not the process, and leaves an unread value null', () => {
  const record = new Record();
  record.add({ at: 1500, system: { cpu: 9, memUsedMB: 100 }, seen: SEEN, procs: [['3:1', 1, 10, 50, 0], ['5:1', 1, 2, 30, 200.04], ['9:1', 0, 40, null, null],
    ['10:1', 1, 5, 20, 0], ['7:1', 1, null, 300, 0], ['1:1', 1, 1, 60, 0]] }, 2);
  record.setMain(3);
  const { t, rolesRunning, system, groups } = record.sample(record.looks[0], 2000);
  assert.deepEqual([t, rolesRunning, system, Object.keys(groups)], [-500, 2, { cpu: 9, memUsedMB: 100 }, GROUPS]);
  assert.deepEqual([groups.graphics, groups.commands, groups.cli, groups.window], [{ n: 1, cpu: 2, memMB: 30, gpuMB: 200 }, { n: 1, cpu: 45, memMB: 20 },
    { n: 1, cpu: null, memMB: 300 }, { n: 0, cpu: 0, memMB: 0 }]);
  assert.deepEqual(record.left(record.looks[0]).map(item => [item.pid, item.name, item.group, item.parent, item.startedAt]),
    [[3, 'electron.exe', 'main', 2, 1003], [5, 'electron.exe', 'graphics', 3, 1005], [10, 'node.exe', 'commands', 9, 1010], [7, 'claude.exe', 'cli', 3, 1007]]);
});

test('a recorded command line keeps no key, home folder, account or computer name', () => {
  const who = { home: 'C:\\Users\\someone', user: 'someone', host: 'DESK-1' };
  const text = cleanCommand('"c:/users/someone/bin/x.exe" --api-key=abc123 --token tok9 -H "Authorization: Bearer zz.yy" sk-abcdefghijklmnop /d/someone DESK-1', who);
  assert.equal(text, '"<home>/bin/x.exe" --api-key=<secret> --token <secret> -H "Authorization: Bearer <secret>" <secret> /d/<user> <host>');
  assert.equal(cleanCommand(null), null);
  assert.equal(cleanCommand('x'.repeat(900) + ' y', who).length, 301);
});

test('the sampler sees programs that end at once and a child whose parent is gone, and ends only the process that was seen',
  { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
    const record = new Record(), sampler = await startSampler({ intervalMs: 500, onLook: look => record.add(look, 0) });
    t.after(() => sampler.stop());
    const brief = () => new Promise(resolve => execFile('cmd.exe', ['/d', '/c', 'ver'], { windowsHide: true }, resolve));
    for (let run = 0; run < 5; run += 1) await brief();
    const orphan = "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' }).unref()";
    const parent = spawn(process.execPath, ['-e', orphan], { stdio: 'ignore', windowsHide: true });
    await new Promise(resolve => parent.once('exit', resolve));
    const look = await sampler.look(), named = name => [...record.procs.values()].filter(item => path.win32.basename(item.file ?? '').toLowerCase() === name);
    assert.ok(named('cmd.exe').length >= 5);
    const child = named('node.exe').find(item => item.parent === parent.pid);
    assert.equal(record.procs.get(child.parentKey).pid, parent.pid);
    assert.ok(look.procs.some(([key, running, , memMB]) => key === child.key && running && memMB > 0));
    const { counted, seen } = await sampler.count();
    assert.equal(counted, seen);
    assert.equal((await sampler.kill(child.pid + ':1')).ended, false, 'the number alone is not the process');
    assert.equal((await sampler.kill(child.key)).ended, true);
  });

// A stand-in app: a process that leaves a child running when it is asked to quit.
test('a child that outlives the app is listed at each check and then ended by its own number', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bench-left-')), file = path.join(dir, 'resources.json');
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const resources = await Resources.start({ file, intervalMs: 500, checksMs: [100, 600] });
  t.after(() => resources.stop());
  const leaves = "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });"
    + "c.unref(); process.stdout.write(String(c.pid)); process.stdin.once('data', () => process.exit())";
  const child = spawn(process.execPath, ['-e', leaves], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const left = Number(await new Promise(resolve => child.stdout.once('data', resolve)));
  await resources.setMain({ evaluate: async () => child.pid });
  await resources.quit({ app: { evaluate: async () => {} }, page: { evaluate: async () => { child.stdin.write('quit'); } } });
  assert.ok(resources.afterQuit.exitMs > 0);
  assert.deepEqual(resources.afterQuit.checks.map(check => check.left.map(item => [item.pid, item.name, item.parent])), Array(2).fill([[left, 'node.exe', child.pid]]));
  assert.deepEqual(await resources.clear(), { ended: 1, failed: [] });
  assert.throws(() => process.kill(left, 0), { code: 'ESRCH' });
  assert.equal((await resources.finish(null)).left, 1);
});

test('a run\'s resources.json has the agreed fields with times counted from the sent task', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bench-resources-')), file = path.join(dir, 'resources.json');
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const record = new Record(), sampler = { pid: 1, count: async () => ({ counted: 12, seen: 12 }), stop() {} };
  record.add({ at: 900, system: { cpu: null, memUsedMB: 1 }, seen: SEEN, procs: [['1:1', 1, 3, 20, 0]] }, 0);
  record.setMain(3);
  const resources = new Resources({ file, intervalMs: 2000, record, sampler, startedAt: 500 });
  for (const [name, at] of [['open', 500], ['work', 1000], ['settle', 4000], ['quit', 6000]]) resources.phase(name, at);
  resources.phases.at(-1).to = 7000;
  resources.afterQuit = { exitMs: 1000, checks: [{ afterMs: 30010, left: [] }] };
  assert.deepEqual(await resources.finish(1000), { file, missed: 0, sampler: { cpu: 3, memMB: 20 }, left: 0 });
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(value), ['version', 'intervalMs', 'cores', 'memoryTotalMB', 'startedAt', 'samples', 'phases', 'seen', 'afterQuit']);
  assert.deepEqual([value.version, value.samples[0].t, value.phases.map(phase => [phase.name, phase.from, phase.to])],
    [1, -100, [['open', -500, 0], ['work', 0, 3000], ['settle', 3000, 5000], ['quit', 5000, 6000]]]);
});
