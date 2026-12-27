// The real job with real programs: whatever ends the main process, Windows ends everything it started except what was
// started outside. Processes are told apart by pid and start time; every program here also ends by itself after a minute.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync, fork } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Run by its own name it notes its pid and start time beside itself and waits; `alive` and `end` act on one exact process,
// and `main <helper> <program>` joins a job, starts the program and quits.
const PROBE = `using System; using System.Diagnostics; using System.IO; using System.Threading; using System.Windows.Forms;
class Quiet : Form { protected override CreateParams CreateParams { get { var p = base.CreateParams; p.ExStyle |= 0x08000000; return p; } } }
class Probe { static long Started(Process p) { return p.StartTime.ToFileTimeUtc() / 10000 - 11644473600000; }
  static int Main(string[] a) {
    if (a.Length == 3 && (a[0] == "alive" || a[0] == "end")) try { var p = Process.GetProcessById(int.Parse(a[1]));
      if (Started(p) != long.Parse(a[2]) || p.HasExited) return 1; if (a[0] == "end") { p.Kill(); p.WaitForExit(5000); } return 0; } catch (Exception) { return 1; }
    if (a.Length == 3 && a[0] == "main") { var helper = Process.Start(new ProcessStartInfo(a[1], "attach") { UseShellExecute = false }); helper.WaitForExit();
      Process.Start(new ProcessStartInfo(a[2]) { UseShellExecute = false }); for (int n = 0; n < 1000 && !File.Exists(a[2] + ".pid"); n++) Thread.Sleep(10); return helper.ExitCode; }
    var self = Process.GetCurrentProcess(); string file = self.MainModule.FileName;
    new Thread(() => { Thread.Sleep(60000); Environment.Exit(0); }) { IsBackground = true }.Start();
    Action note = () => { File.WriteAllText(file + ".tmp", self.Id + " " + Started(self) + " " + String.Join("|", a)); File.Move(file + ".tmp", file + ".pid"); };
    if (Path.GetFileName(file) != "window.exe") { note(); Thread.Sleep(Timeout.Infinite); }
    var form = new Quiet { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, Left = -32000, Top = -32000, Width = 1, Height = 1 };
    form.Shown += (s, e) => note(); Application.Run(form); return 0; } }`;
const INSIDE = ['direct', 'grandchild', 'window'], OUTSIDE = ['started', 'opened'];
const INSTALL = ['npm', 'install', '-g', '@openai/codex'];
const installerArgs = ['/D=C:\\Program Files\\A', 'say "hi"\\', '', '中文'];

async function noted(folder, name) {
  const file = path.join(folder, `${name}.exe.pid`);
  for (let n = 0; n < 600 && !fs.existsSync(file); n++) await new Promise(resolve => setTimeout(resolve, 25));
  const [pid, startedAt, ...args] = fs.readFileSync(file, 'utf8').split(' ');
  return { pid: Number(pid), startedAt: Number(startedAt), args: args.join(' ').split('|') };
}

// The main process of one scene: joins the job, starts the programs, reports, then ends the way it is told.
async function scene(folder, tools) {
  const { createProcessJob } = require('../electron/app/process-job.cjs');
  const exe = name => path.join(folder, `${name}.exe`), logs = [];
  const job = createProcessJob({ integrationDir: tools, log: message => logs.push(message),
    shell: { openPath: async () => 'not opened outside', openExternal: async () => {} } });
  const attached = job.attach();
  const outcome = (file, args) => job.startOutside(file, args).then(() => 'started', error => error.code ?? error.message);
  const spawned = file => new Promise(resolve => {
    try { spawn(file, [], { stdio: 'ignore' }).once('spawn', () => resolve('started')).once('error', error => resolve(error.code)); } catch (error) { resolve(error.code); }
  });
  spawn(exe('direct'), INSTALL, { detached: true, stdio: 'ignore' }).unref();
  spawn(exe('window'), [], { stdio: 'ignore' }).unref();
  spawn(process.execPath, ['-e', `require('child_process').spawn(${JSON.stringify(exe('grandchild'))},[],{detached:true,stdio:'ignore'}).unref()`], { stdio: 'ignore' });
  const result = { attached, started: await outcome(exe('started'), installerArgs), opened: await job.openOutside(exe('opened')).then(() => 'opened', error => error.message) };
  await Promise.all(INSIDE.map(name => noted(folder, name)));
  result.refusals = [];
  for (const name of ['missing', 'broken', 'admin']) result.refusals.push([name, await outcome(exe(name), []), await spawned(exe(name))]);
  process.on('message', end => { if (end === 'quit') process.exit(0); if (end === 'abort') process.abort(); });
  process.send({ ...result, list: await job.list(), logs });
}

if (process.argv[2] === 'scene') scene(...process.argv.slice(3)).catch(error => { console.error(error); process.exit(1); });
else if (process.platform === 'win32') {
  let root, tools, probe;
  // No pipes: a program left behind would hold them, and this call with them, until it ends by itself.
  const run = (...args) => spawnSync(probe, args.map(String), { windowsHide: true, stdio: 'ignore' }).status === 0;
  const endAll = folder => {
    for (const file of fs.readdirSync(folder).filter(name => name.endsWith('.pid'))) run('end', ...fs.readFileSync(path.join(folder, file), 'utf8').split(' ').slice(0, 2));
  };
  const stillAlive = async programs => {
    const alive = () => programs.filter(({ pid, startedAt }) => run('alive', pid, startedAt));
    for (let n = 0; n < 200 && alive().length; n++) await new Promise(resolve => setTimeout(resolve, 25));
    return alive();
  };
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix job 作业-'));
    tools = path.join(root, 'tools'); fs.mkdirSync(tools);
    execFileSync(process.execPath, [path.join(__dirname, '../scripts/build-ssh-askpass.cjs'), tools], { windowsHide: true });
    probe = path.join(tools, 'probe.exe');
    fs.writeFileSync(path.join(tools, 'probe.cs'), PROBE);
    const manifest = path.join(tools, 'admin.manifest');
    fs.writeFileSync(manifest, '<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><trustInfo xmlns="urn:schemas-microsoft-com:asm.v3"><security>'
      + '<requestedPrivileges><requestedExecutionLevel level="requireAdministrator" uiAccess="false"/></requestedPrivileges></security></trustInfo></assembly>');
    const compile = (out, ...more) => execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
      ['/nologo', '/target:winexe', '/reference:System.Windows.Forms.dll', `/out:${out}`, ...more, path.join(tools, 'probe.cs')], { windowsHide: true });
    compile(probe); compile(path.join(tools, 'admin.exe'), `/win32manifest:${manifest}`);
  });
  after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

  for (const [end, title] of [['quit', 'a normal quit'], ['kill', 'a forced end'], ['abort', 'a crash']]) {
    test(`${title} of the main process ends all it started, except what was started outside`, async t => {
      const folder = path.join(root, end), programs = {};
      fs.mkdirSync(folder);
      for (const name of [...INSIDE, ...OUTSIDE]) fs.copyFileSync(probe, path.join(folder, `${name}.exe`));
      fs.copyFileSync(path.join(tools, 'admin.exe'), path.join(folder, 'admin.exe'));
      fs.writeFileSync(path.join(folder, 'broken.exe'), fs.readFileSync(probe).subarray(0, 1000));
      const main = fork(__filename, ['scene', folder, tools], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }), gone = once(main, 'exit');
      t.after(() => { main.kill('SIGKILL'); endAll(folder); });
      const [report] = await Promise.race([once(main, 'message'), gone.then(([code]) => { throw new Error(`The main process ended early (${code}).`); })]);
      assert.equal(report.attached, true);
      // A session without a desktop has no Explorer to start anything outside.
      const outside = report.logs.some(line => /Explorer is not running/.test(line)) ? [] : OUTSIDE;
      if (outside.length) assert.deepEqual([report.started, report.opened, report.logs], ['started', 'opened', []]);
      for (const name of [...INSIDE, ...outside]) programs[name] = await noted(folder, name);
      if (outside.length) {
        assert.deepEqual(programs.started.args, installerArgs, 'the installer gets its arguments unchanged');
        for (const [name, code, original] of report.refusals) assert.equal(code, original, `${name}: the code spawn gives`);
      }
      const listed = name => report.list.find(item => item.pid === programs[name].pid && item.startedAt === programs[name].startedAt);
      for (const name of INSIDE) {
        assert.deepEqual(listed(name), { pid: programs[name].pid, startedAt: programs[name].startedAt, name: `${name}.exe`,
          hasWindow: name === 'window', installing: name === 'direct' });
      }
      assert.ok(!outside.some(listed) && !report.list.some(item => item.pid === main.pid || item.name === 'process-job.exe'));

      if (end === 'kill') main.kill('SIGKILL'); else main.send(end);
      await gone;
      assert.deepEqual(await stillAlive(INSIDE.map(name => programs[name])), []);
      assert.deepEqual(outside.filter(name => !run('alive', programs[name].pid, programs[name].startedAt)), []);
    });
  }

  // Node ends its children through a job of its own, which hides what this job does by itself.
  test('the job alone ends a program whose main process is not Node', async t => {
    const folder = path.join(root, 'plain'), program = path.join(folder, 'plain.exe');
    fs.mkdirSync(folder); fs.copyFileSync(probe, program);
    t.after(() => endAll(folder));
    assert.ok(run('main', path.join(tools, 'process-job.exe'), program));
    assert.deepEqual(await stillAlive([await noted(folder, 'plain')]), []);
  });
}
