// An app that ends without having quit opens again by itself. Real programs of names and folders of their own (never the app's), a random guid,
// mutex and profile; the limits of the watcher come from tests/helpers/watch-limits.cs where a scene needs others than the released ones.
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, fork, spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAbnormalExit } = require('../electron/app/abnormal-exit.cjs');

const MINUTE = 60_000, env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('AGENTRIX_')));

// By any name but `tool.exe` it is a program: it notes `pid started|which of the programs noted before still run|its command line` in log.txt beside it, holds the
// lock of the profile named in profile.txt when it was told to open, and waits. It also ends by itself after a minute.
const PROGRAM = `using System; using System.Diagnostics; using System.IO; using System.Linq; using System.Runtime.InteropServices; using System.Threading; using System.Windows.Forms;
class ReopenProbe {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Kind { public uint style; public IntPtr procedure;
    public int extra, windowExtra; public IntPtr instance, icon, cursor, background; public string menu, name; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandleW(string name);
  [DllImport("kernel32.dll", CharSet = CharSet.Ansi)] static extern IntPtr GetProcAddress(IntPtr module, string name);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern ushort RegisterClassW(ref Kind kind);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowExW(uint extended, string kind, string title, uint style,
    int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr data);
  static long Started(Process p) { return p.StartTime.ToFileTimeUtc() / 10000 - 11644473600000; }
  static bool Same(string[] who, bool end) { try { var p = Process.GetProcessById(int.Parse(who[0])); if (p.HasExited || Started(p) != long.Parse(who[1])) return false;
    if (end) { p.Kill(); p.WaitForExit(5000); } return true; } catch (Exception) { return false; } }
  static int Main(string[] a) {
    new Thread(() => { Thread.Sleep(60000); Environment.Exit(0); }) { IsBackground = true }.Start();
    var self = Process.GetCurrentProcess(); string file = self.MainModule.FileName, folder = Path.GetDirectoryName(file), log = Path.Combine(folder, "log.txt");
    if (Path.GetFileName(file) == "tool.exe") {
      if (a[0] == "hold") { var held = new Mutex(false, a[1]); Console.Out.Write("held"); Console.Out.Flush(); Thread.Sleep(Timeout.Infinite); GC.KeepAlive(held); }
      return Same(new[] { a[1], a[2] }, a[0] == "end") ? 0 : 1; }
    if (a.Contains("parent")) Process.Start(new ProcessStartInfo(file, "orphan") { UseShellExecute = false });
    Action note = () => { using (var alone = new Mutex(false, @"Local\\" + folder.Replace('\\\\', '/'))) { alone.WaitOne();
      var left = File.Exists(log) ? File.ReadAllLines(log).Select(line => line.Split('|')[0].Split(' ')).Where(who => Same(who, false)).Select(who => who[0]).ToArray() : new string[0];
      File.AppendAllText(log, self.Id + " " + Started(self) + "|" + String.Join(",", left) + "|" + String.Join("|", a) + "\\n"); alone.ReleaseMutex(); } };
    if (a.Contains("--reopened") || a.Contains("open")) {
      note(); var kind = new Kind { procedure = GetProcAddress(GetModuleHandleW("user32.dll"), "DefWindowProcW"), instance = GetModuleHandleW(null), name = "Chrome_MessageWindow" };
      RegisterClassW(ref kind);
      CreateWindowExW(0, kind.name, File.ReadAllText(Path.Combine(folder, "profile.txt")), 0, 0, 0, 0, 0, new IntPtr(-3), IntPtr.Zero, kind.instance, IntPtr.Zero); Application.Run(); }
    note(); if (a.Contains("parent")) return 0; Thread.Sleep(Timeout.Infinite); return 0; } }`;

const settingsOf = (folder, more = {}) => ({ file: path.join(folder, 'open-app.json'), profile: path.join(folder, 'profile'), installed: true, env: {}, argv: ['app.exe'],
  startedAt: () => 1, ...more });
const until = async done => {
  for (let n = 0; n < 800; n++) { if (done()) return true; await new Promise(resolve => setTimeout(resolve, 25)); }
  return false;
};

// Run by its own name this file is the app: in the job, with programs of its own at work, and with the watcher the released app starts.
async function app({ folder, tools, guid }) {
  const { createProcessJob } = require('../electron/app/process-job.cjs'), program = path.join(folder, 'probe app.exe'), logs = [];
  const job = createProcessJob({ integrationDir: tools, shell: {}, log: line => logs.push(line) }), attached = job.attach();
  for (const [name, detached] of [['child', false], ['detached', true], ['parent', true]]) spawn(program, [name], { stdio: 'ignore', detached }).unref();
  const exit = createAbnormalExit(settingsOf(folder, { env, guid, processJob: job, attached, localAppData: folder, program, args: ['one two', '中文'],
    startedAt: () => Math.floor(performance.timeOrigin), report: error => logs.push(error.message) }));
  process.on('message', () => { exit.leave(); process.exit(0); });
  await exit.watch();
  process.send({ attached, logs });
}

if (process.argv[2] === 'app') void app(JSON.parse(process.argv[3]));
else {
  const folderOf = t => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-exit-'));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    return folder;
  };
  const read = folder => JSON.parse(fs.readFileSync(path.join(folder, 'open-app.json'), 'utf8'));

  test('only the installed app, or a test profile that asks for it, keeps a mark and has a watcher', async t => {
    for (const [installed, env, on] of [[true, {}, true], [false, {}, false], [true, { AGENTRIX_DATA_DIR: 'x' }, false], [false, { AGENTRIX_TEST_REOPEN: '1' }, false],
      [false, { AGENTRIX_DATA_DIR: 'x', AGENTRIX_TEST_REOPEN: '1' }, true]]) {
      const folder = folderOf(t), started = [], helper = path.join(folder, 'helper.exe');
      fs.writeFileSync(helper, 'program');
      const exit = createAbnormalExit(settingsOf(folder, { installed, env, attached: true, localAppData: folder, processJob: { helper, startOutside: async (...call) => { started.push(call); } } }));
      await exit.watch();
      assert.deepEqual([exit.enabled, started.length, fs.existsSync(path.join(folder, 'open-app.json'))], [on, on ? 1 : 0, on]);
    }
  });

  test('a clean quit leaves no mark, an end without one is known at the next start, and only once', t => {
    const folder = folderOf(t), first = createAbnormalExit(settingsOf(folder));
    assert.equal(first.ended, false);
    first.leave(); first.leave();
    assert.equal(fs.existsSync(path.join(folder, 'open-app.json')), false);
    assert.equal(createAbnormalExit(settingsOf(folder)).ended, false);
    const after = createAbnormalExit(settingsOf(folder));
    assert.deepEqual([after.ended, after.notice, after.openAs], [true, null, null]);
    after.leave();
    assert.equal(createAbnormalExit(settingsOf(folder)).ended, false);
    fs.writeFileSync(path.join(folder, 'open-app.json'), '{"run":');
    assert.equal(createAbnormalExit(settingsOf(folder, { report() {} })).ended, false, 'a damaged mark says nothing');
  });

  test('it opens by itself twice in 10 minutes at most, a quit in between included, and a start by hand after that says so', async t => {
    const folder = folderOf(t), helper = path.join(folder, 'helper.exe'), calls = [];
    fs.writeFileSync(helper, 'program');
    let time = 100 * MINUTE;
    const open = async (...flags) => {
      const exit = createAbnormalExit(settingsOf(folder, { attached: true, localAppData: folder, now: () => time, argv: ['app.exe', ...flags],
        processJob: { helper, startOutside: async (_file, args) => { calls.push(Number(args[7])); } } }));
      await exit.watch();
      return exit;
    };
    await open();
    const again = await open('--reopened');
    assert.deepEqual([again.ended, again.notice, again.openAs.front], [true, null, true]);
    again.leave();
    time += MINUTE; await open();
    time += MINUTE; await open('--reopened');
    assert.deepEqual(calls, [0, 0, 0, 110 * MINUTE], 'the third within 10 minutes of the first has to wait for them to be over');
    fs.writeFileSync(path.join(folder, 'open-app.json'), JSON.stringify({ ...read(folder), run: 'stayed' }));
    const byHand = await open();
    assert.match(byHand.notice, /意外关闭/);
    assert.equal(calls.at(-1), 110 * MINUTE, 'the owner\'s own start does not begin the count again');
    time += 9 * MINUTE;
    assert.equal((await open()).notice, null, 'said once');
    assert.equal(calls.at(-1), 0);
  });

  test('the next start knows when the app closed, and that Setup or an uninstaller closed it', t => {
    const folder = folderOf(t), file = path.join(folder, 'open-app.json'), timers = [];
    let time = 100 * MINUTE;
    const open = () => createAbnormalExit(settingsOf(folder, { now: () => time, setTimer: (run, ms) => { timers.push({ run, ms }); } }));
    const first = open();
    assert.equal(first.closedAt, null);
    time += 60 * MINUTE; timers[0].run();
    assert.ok(timers[0].ms <= 10 * MINUTE, 'it is known to within minutes');
    const { mtimeMs } = fs.statSync(file);
    time += MINUTE;
    const second = open();
    assert.deepEqual([mtimeMs, second.ended, second.closedAt], [160 * MINUTE, true, 160 * MINUTE]);
    fs.writeFileSync(file, JSON.stringify({ ...read(folder), run: 'setup' }));
    const third = open();
    assert.deepEqual([third.ended, third.closedAt, third.notice, third.openAs], [true, null, null, null], 'its messages come back, and nothing is said');
    third.leave();
    timers.at(-1).run();
    assert.equal(fs.existsSync(file), false, 'nothing of it after a quit');
  });

  test('older copies of the watcher go when a new one is made, but one still in use stays and holds nothing up', async t => {
    const folder = folderOf(t), helper = path.join(folder, 'helper.exe'), updater = path.join(folder, 'agentrix-updater'), started = [], reports = [];
    const old = 'watcher-0000000000000000.exe', used = 'watcher-1111111111111111.exe', { rm } = fs.promises;
    fs.mkdirSync(updater);
    for (const name of [old, used, 'installer.exe']) fs.writeFileSync(path.join(updater, name), 'old');
    fs.writeFileSync(helper, 'program');
    t.mock.method(fs.promises, 'rm', async (file, options) => { if (file.endsWith(used)) throw Object.assign(new Error('in use'), { code: 'EPERM' }); return rm(file, options); });
    const watch = () => createAbnormalExit(settingsOf(folder, { attached: true, localAppData: folder, report: error => reports.push(error),
      processJob: { helper, startOutside: async file => { started.push(path.basename(file)); } } })).watch();
    await watch();
    assert.deepEqual(fs.readdirSync(updater).sort(), ['installer.exe', used, started[0]].sort());
    fs.writeFileSync(path.join(updater, old), 'old');
    await watch();
    assert.deepEqual([fs.existsSync(path.join(updater, old)), started.length, reports], [true, 2, []], 'only then');
  });

  describe('the watcher', { skip: process.platform !== 'win32', concurrency: 4 }, () => {
    let root, tools, guard, tool;
    const run = (...args) => spawnSync(tool, args.map(String), { windowsHide: true, stdio: 'ignore' }).status === 0;
    before(() => {
      root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix reopen 重开-')));
      tools = path.join(root, 'tools'); guard = path.join(root, 'guard.exe'); tool = path.join(root, 'tool.exe');
      fs.mkdirSync(tools); fs.writeFileSync(path.join(root, 'probe.cs'), PROGRAM);
      execFileSync(process.execPath, [path.join(__dirname, '../scripts/build-ssh-askpass.cjs'), tools], { windowsHide: true });
      const compile = (out, ...sources) => execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
        ['/nologo', '/target:winexe', '/reference:System.Web.Extensions.dll', '/reference:System.Windows.Forms.dll', `/out:${out}`, ...sources], { windowsHide: true });
      compile(tool, path.join(root, 'probe.cs'));
      compile(guard, path.join(__dirname, '../integration/process-job.cs'), path.join(__dirname, 'helpers/watch-limits.cs'));
    });
    after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

    function place(t) {
      const folder = fs.mkdtempSync(path.join(root, 'scene ')), program = path.join(folder, 'probe app.exe');
      fs.copyFileSync(tool, program);
      fs.writeFileSync(path.join(folder, 'profile.txt'), path.join(folder, 'profile'));
      const log = () => (fs.existsSync(path.join(folder, 'log.txt')) ? fs.readFileSync(path.join(folder, 'log.txt'), 'utf8') : '').split('\n').filter(Boolean).map(line => {
        const [who, left, ...args] = line.split('|');
        return { who: who.split(' '), left, args };
      });
      t.after(() => { for (const { who } of log()) run('end', ...who); });
      return { folder, program, log, opened: () => log().filter(({ args }) => args.includes('--reopened')) };
    }

    for (const quits of [false, true]) test(quits ? 'a clean quit takes the watcher along and opens nothing' : 'an app that is killed is open again once all it had started is gone', async t => {
      const { folder, log, opened } = place(t), guid = randomUUID();
      const main = fork(__filename, ['app', JSON.stringify({ folder, tools, guid })], { env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }), gone = once(main, 'exit');
      t.after(() => main.kill('SIGKILL'));
      const [{ attached, logs }] = await once(main, 'message');
      if (logs.some(line => /outside the app|Explorer/.test(line))) return t.skip('A session without a desktop has no Explorer to start the watcher.');
      assert.deepEqual([attached, logs], [true, []]);
      await until(() => log().length === 4);
      const copy = path.join(folder, 'agentrix-updater', fs.readdirSync(path.join(folder, 'agentrix-updater'))[0]), before = log();
      assert.deepEqual(before.map(({ args }) => args[0]).sort(), ['child', 'detached', 'orphan', 'parent']);
      assert.throws(() => fs.rmSync(copy), 'the watcher runs');
      if (quits) main.send('quit'); else main.kill('SIGKILL');
      await gone;
      if (!quits) {
        assert.ok(await until(() => opened().length), 'it is open again');
        assert.deepEqual([opened()[0].left, opened()[0].args], ['', ['one two', '中文', '--reopened']], 'nothing of before runs any more, and its arguments are whole');
      }
      assert.ok(await until(() => { try { fs.rmSync(copy); return true; } catch { return false; } }), 'the watcher has ended');
      assert.equal(opened().length, quits ? 0 : 1);
      assert.deepEqual(before.filter(({ who }) => run('alive', ...who)), []);
    });

    // The app of these scenes is a program that is ended; the watcher is started directly, so its answer is known.
    async function scene(t, { mark, wait = 0, limits = {}, prepare = () => {} } = {}) {
      const at = place(t), { folder, program } = at, guid = randomUUID(), id = randomUUID(), file = path.join(folder, 'open-app.json'), copy = path.join(folder, 'watch.exe');
      const other = path.join(folder, 'other app.exe'), settings = { UpdateMutex: `Local\\agentrix-test-${guid}`, SettleMs: 300, ...limits };
      fs.copyFileSync(tool, other); fs.copyFileSync(guard, copy);
      fs.writeFileSync(`${copy}.limits`, Object.entries(settings).map(pair => pair.join('=')).join('\n'));
      fs.writeFileSync(file, JSON.stringify({ run: mark ?? id, reopened: [1, 2] }));
      const startedAt = Date.now(), main = spawn(other, ['main'], { env, stdio: 'ignore' }), helpers = [];
      t.after(() => { for (const child of [main, watcher, ...helpers]) child.kill('SIGKILL'); });
      const watcher = spawn(copy, ['guard', main.pid, startedAt, path.join(folder, 'profile'), guid, file, id, Date.now() + wait, program, '--reopened'], { env, stdio: 'ignore', cwd: folder });
      const ended = once(watcher, 'exit').then(([code]) => code);
      const start = async (command, ...args) => {
        const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        helpers.push(child);
        if (command === tool) await once(child.stdout, 'data');
      };
      await until(() => at.log().length);
      await prepare({ ...at, guid, settings, start });
      main.kill('SIGKILL');
      return { ...at, file, id, code: await ended };
    }

    test('it opens the app when nothing speaks against it', async t => {
      const { code, opened } = await scene(t);
      assert.deepEqual([code, opened().length], [0, 1]);
    });

    test('nothing is opened after a quit, in an update, its Setup, an uninstall, a shutdown, or beside an app that is open', async t => {
      const cases = {
        'a mark of another run': [{ mark: 'another' }, 0],
        'an update at work': [{ prepare: ({ settings, start }) => start(tool, 'hold', settings.UpdateMutex) }, 3],
        'Setup is open': [{ prepare: ({ guid, start }) => start(tool, 'hold', guid) }, 3],
        'an uninstall': [{ prepare: ({ folder, log, start }) => { void start(path.join(folder, 'other app.exe'), `_?=${folder}`); return until(() => log().length === 2); } }, 3],
        // The width of the screen stands in for the sign that Windows shuts down: it is never 0.
        'Windows shuts down': [{ limits: { ShuttingDownMetric: 0 } }, 6],
        'the owner has opened it': [{ prepare: ({ program, log, start }) => { void start(program, 'open'); return until(() => log().length === 2); } }, 0],
      };
      for (const [why, [options, expected]] of Object.entries(cases)) {
        const { code, opened, file, id } = await scene(t, options);
        assert.deepEqual([code, opened().length], [expected, 0], why);
        const said = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!options.mark) assert.deepEqual(said, { run: ['Setup is open', 'an uninstall'].includes(why) ? 'setup' : id, reopened: [1, 2] }, why);
      }
    });

    test('one that has opened itself too often stays closed and leaves word of it', async t => {
      const { code, opened, file } = await scene(t, { wait: MINUTE });
      assert.deepEqual([code, opened().length, JSON.parse(fs.readFileSync(file, 'utf8'))], [8, 0, { run: 'stayed', reopened: [1, 2] }]);
    });

    test('while it waits, the folder of the app can be replaced', async t => {
      const { code } = await scene(t, { mark: 'another', prepare: ({ program }) => { fs.renameSync(program, `${program}.old`); fs.writeFileSync(program, 'new'); fs.rmSync(`${program}.old`); } });
      assert.equal(code, 0);
    });
  });

  test('the guid the watcher looks for is the one Setup holds while it is open', () => {
    const { UUID } = require('builder-util-runtime'), { APP_GUID } = require('../electron/app/abnormal-exit.cjs');
    const { build: { appId, nsis } } = require('../package.json');
    assert.equal(APP_GUID, nsis?.guid ?? UUID.v5(appId, UUID.parse('50e065bc-3134-11e6-9bab-38c9862bdaf3')));
    assert.match(fs.readFileSync(require.resolve('app-builder-lib/templates/nsis/include/allowOnlyOneInstallerInstance.nsh'), 'utf8'), /CreateMutex\([^)]*t"\$\{APP_GUID\}"\)/);
  });
}
