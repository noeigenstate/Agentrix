// `update` and `watch` of integration/process-job.cs with real programs: stand-ins for the app and its installer in a temporary
// folder, a random profile folder, mutex and registry key, and short limits (tests/helpers/watch-limits.cs). No real installer runs.
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync, fork, spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const VERSION = '9.9.9-beta.1', OPTIONS = ['--updated', '/S', '--force-run'];
const LIMITS = { AppEndMs: 30000, InstallMs: 30000, InstallAllMs: 40000, UpMs: 700, LivingMs: 15000, PauseMs: 200, SettleMs: 600 };
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('AGENTRIX_')));

// Run by its own name with `app` this file is the app: it starts the update as the released one does and then does what `how` says.
async function app({ folder, tools, guid, how }) {
  const { createProcessJob } = require('../electron/app/process-job.cjs');
  const job = createProcessJob({ integrationDir: tools, log() {}, shell: {}, localAppData: folder, program: path.join(folder, 'old', 'Agentrix.exe'),
    startedAt: () => Math.floor(performance.timeOrigin),
    // Never the guid of the real app: its registry key names the copy installed on this computer.
    runHelper: (file, args, settings, done) => execFile(file, args.with(5, guid), how === 'time out' ? { ...settings, timeout: 5000 } : settings, done) });
  process.on('message', () => {});
  if (!job.attach()) return process.send({ error: 'not attached' });
  try {
    const pid = await job.startUpdate({ installer: path.join(folder, 'installer.exe'), version: VERSION, profile: path.join(folder, 'profile') });
    if (how === 'quit') process.exit(0);
    if (how === 'call off') job.endUpdate(pid);
    process.send({ pid });
  } catch (error) { process.send({ error: error.stderr || error.message, killed: error.killed }); }
}

if (process.argv[2] === 'app') void app(JSON.parse(process.argv[3]));
else describe('the watcher of an update', { skip: process.platform !== 'win32', concurrency: 4 }, () => {
  let root, watcher, program;
  // hear: gets the program and its first line, once that is whole: a line can come in pieces.
  const run = (file, args, hear = () => {}) => new Promise(resolve => {
    const child = execFile(file, args.map(String), { env, windowsHide: true, timeout: 60_000 }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
    let said = '';
    child.stdout.on('data', text => {
      const whole = said.includes('\n');
      said += text;
      if (!whole && said.includes('\n')) hear(child, said);
    });
  });
  const until = async done => { for (let n = 0; n < 800 && !done(); n++) await new Promise(resolve => setTimeout(resolve, 25)); };

  before(() => {
    // Windows gives a program its long folder name; the temp folder may be named by the short one.
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix watch 更新-')));
    watcher = path.join(root, 'process-job.exe'); program = path.join(root, 'tool.exe');
    const compile = (out, ...sources) => execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
      ['/nologo', '/target:winexe', '/reference:System.Web.Extensions.dll', '/reference:System.Windows.Forms.dll', `/out:${out}`,
        ...sources.map(file => path.join(__dirname, file))], { windowsHide: true });
    compile(watcher, '../integration/process-job.cs', 'helpers/watch-limits.cs');
    compile(program, 'fixtures/watch-program.cs');
  });
  after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

  // An open app in `old`, and what the installer does in each of its runs. how: this file is the app, and does that; the watcher is held.
  async function scene(t, plan, limits = {}, how = null) {
    const folder = fs.mkdtempSync(path.join(root, 'scene ')), file = (...names) => path.join(folder, ...names);
    const guid = randomUUID(), profile = file('profile');
    const watch = file('agentrix-updater', `watcher-${createHash('sha256').update(fs.readFileSync(watcher)).digest('hex').slice(0, 16)}.exe`);
    fs.mkdirSync(file('old')); fs.mkdirSync(path.dirname(watch));
    for (const copy of [file('old', 'Agentrix.exe'), file('old', 'Uninstall Agentrix.exe'), file('installer.exe')]) fs.copyFileSync(program, copy);
    fs.copyFileSync(watcher, watch);
    const settings = { ...LIMITS, ...limits, UpdateMutex: `Local\\agentrix-test-${guid}` };
    fs.writeFileSync(`${watch}.limits`, Object.entries(settings).map(pair => pair.join('=')).join('\n'));
    fs.writeFileSync(file('scene.txt'), [profile, guid, VERSION].join('\n'));
    fs.writeFileSync(file('plan.txt'), plan.join('\n'));
    fs.writeFileSync(file('log.txt'), '');
    if (how) fs.writeFileSync(`${watch}.hold`, '');
    const log = () => fs.readFileSync(file('log.txt'), 'utf8').split('\n').filter(Boolean).map(line => {
      const [pid, startedAt, kind, copy, ignoresCtrlC, cwd, ...command] = line.split('|');
      return { pid, startedAt, kind, copy, ignoresCtrlC, cwd, command: command.join('|') };
    });
    const startedAt = Date.now(), app = how ? fork(__filename, ['app', JSON.stringify({ folder, tools: root, guid, how })], { env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
      : spawn(file('old', 'Agentrix.exe'), [], { env, stdio: 'ignore' }), closed = once(app, 'exit');
    const watchers = [], told = how && once(app, 'message').then(([answer]) => answer);
    t.after(async () => {
      app.kill('SIGKILL');
      for (const pid of watchers) try { process.kill(pid); } catch { /* It has ended by itself. */ }
      for (const { pid, startedAt: started } of log()) await run(program, ['end', pid, started]);
      await run(program, ['forget', guid]);
    });
    if (!how) {
      await until(() => log().length);
      assert.equal(log().length, 1, 'the app is open');
    }
    // `ended` gives the exit code of the watcher.
    const hold = async pid => {
      assert.ok(pid > 0, 'ending the process 0 would end this one');
      const holder = spawn(program, ['code', pid], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      watchers.push(pid);
      let text = '';
      holder.stdout.on('data', chunk => { text += chunk; });
      const ended = once(holder, 'close').then(() => Number(text.split(' ')[1]));
      // For a watcher that has already ended there is nothing to hold.
      await Promise.race([once(holder.stdout, 'data'), ended]);
      return { pid, ended };
    };
    const noDesktop = () => t.skip('A session without a desktop has no Explorer to start the watcher.');
    const update = async (hear = child => child.stdin.write('go\n')) => {
      const result = await run(watch, ['update', app.pid, startedAt, profile, file('old', 'Agentrix.exe'), guid, VERSION, file('installer.exe'), ...OPTIONS], hear);
      if (result.stderr === 'Explorer is not running.') return noDesktop();
      return result.code === 0 ? { ...result, ...await hold(Number(result.stdout)) } : result;
    };
    // The watcher the app has started, still held.
    const held = async () => {
      let answer, pid = '';
      told.then(given => { answer = given; });
      await until(() => { try { pid = fs.readFileSync(`${watch}.pid`, 'utf8'); } catch { /* Not yet. */ } return answer || pid.endsWith('\n'); });
      if (answer?.error === 'Explorer is not running.') return noDesktop();
      assert.match(pid, /^\d+\n$/, `the watcher is at work: ${JSON.stringify(answer)}`);
      return hold(Number(pid));
    };
    const release = () => fs.rmSync(`${watch}.hold`);
    // An installer that waits, suspended, cannot be removed.
    const nothingLeft = async () => { await fs.promises.rm(file('installer.exe'), { maxRetries: 12, retryDelay: 50 }); assert.deepEqual(story(), []); };
    const quit = () => { app.kill('SIGKILL'); return closed; };
    // What ran after the first app: the installer's options as it got them, an app's folder and options.
    const story = () => log().slice(how ? 0 : 1).map(({ kind, copy, command }) => kind === 'installer' ? `installer${command.split('installer.exe"')[1]}`
      : `${kind} ${copy}${command.split('Agentrix.exe"')[1]}`);
    return { file, app, closed, quit, update, hold, held, release, told, watch, nothingLeft, log, story };
  }

  const finish = async (s, result) => { await s.quit(); return result.ended; };
  const SILENT = 'installer --updated /S --force-run';

  test('it is ready before the app quits, installs after that, and leaves the app the installer opened alone', async t => {
    const s = await scene(t, ['install:new open:new']), result = await s.update();
    if (!result) return;
    assert.match(result.stdout, /^[1-9]\d*\r\n$/);
    assert.deepEqual(s.story(), [], 'nothing is installed while the app is open');
    assert.equal(await finish(s, result), 0);
    assert.deepEqual(s.story(), [SILENT, 'open new --updated by-installer']);
  });

  test('it opens the new copy itself when the installer did not, whatever the installer returned', async t => {
    const s = await scene(t, ['install:new exit:3']), result = await s.update();
    if (!result) return;
    assert.equal(await finish(s, result), 0);
    assert.deepEqual(s.story(), [SILENT, 'open new --updated']);
    const opened = s.log().at(-1);
    assert.deepEqual([opened.ignoresCtrlC, opened.cwd], ['False', path.dirname(s.watch)], 'terminals keep Ctrl+C, and no copy\'s folder is held');
  });

  test('a refused installer and an app it cannot open are told while the app stays open', async t => {
    const s = await scene(t, ['']);
    fs.writeFileSync(s.file('installer.exe'), fs.readFileSync(program).subarray(0, 1000));
    const broken = await s.update();
    if (!broken) return;
    assert.deepEqual([broken.code, broken.stderr, broken.stdout], [2, '193', '']);
    fs.rmSync(s.file('installer.exe'));
    const missing = await s.update();
    assert.deepEqual([missing.code, missing.stderr], [2, '2']);
    assert.equal(s.app.exitCode, null);
    await s.quit();
    const gone = await s.update();
    assert.equal(gone.code, 1);
    assert.notEqual(gone.stderr, '');
    assert.deepEqual(s.story(), []);
  });

  test('an app that does not end is ended, then replaced', async t => {
    const s = await scene(t, ['install:new'], { AppEndMs: 1500 }), result = await s.update();
    if (!result) return;
    await s.closed;
    assert.equal(await result.ended, 0);
    assert.deepEqual(s.story(), [SILENT, 'open new --updated']);
  });

  test('a hanging installer is ended and the old copy opened', async t => {
    const s = await scene(t, ['hang'], { InstallMs: 1500 }), result = await s.update();
    if (!result) return;
    assert.equal(await finish(s, result), 0);
    assert.deepEqual(s.story(), [SILENT, 'open old --updated --update-failed=timeout']);
    fs.rmSync(s.file('installer.exe'));
  });

  test('a crashing installer brings the old copy back with its exit code', async t => {
    const s = await scene(t, ['exit:-1073741819']), result = await s.update();
    if (!result) return;
    assert.equal(await finish(s, result), 0);
    assert.deepEqual(s.story(), [SILENT, 'open old --updated --update-failed=installer-3221225477']);
  });

  test('a half-installed folder is repaired by one more run into the same folder', async t => {
    const s = await scene(t, ['remove:old half:old exit:2', 'install:old']), result = await s.update();
    if (!result) return;
    assert.equal(await finish(s, result), 0);
    assert.deepEqual(s.story(), [SILENT, `${SILENT} /currentuser /D=${s.file('old')}`, 'open old --updated']);
  });

  test('a repeat that fails too is followed by one run the owner can see, and no more', async t => {
    const s = await scene(t, ['remove:old exit:2', 'half:old exit:2', 'exit:2']), result = await s.update();
    if (!result) return;
    assert.equal(await finish(s, result), 5);
    const folder = ` /currentuser /D=${s.file('old')}`;
    assert.deepEqual(s.story(), [SILENT, SILENT + folder, `installer --updated --force-run${folder}`]);
  });

  test('a new copy that does not start gives way to the old one after three starts', async t => {
    const s = await scene(t, ['install:new crash:new']), result = await s.update();
    if (!result) return;
    assert.equal(await finish(s, result), 0);
    assert.deepEqual(s.story(), [SILENT, ...Array(3).fill('crash new --updated'), 'open old --updated --update-failed=new-copy']);
  });

  test('a second watcher is refused; one that is ended early installs nothing and makes room for the next', async t => {
    const s = await scene(t, ['install:new']), first = await s.update();
    if (!first) return;
    const second = await s.update();
    assert.deepEqual([second.code, second.stdout], [3, '']);
    assert.throws(() => fs.rmSync(s.file('installer.exe')), 'the installer waits, suspended');
    process.kill(first.pid);
    await first.ended;
    const next = await s.update();
    assert.equal(next.code, 0);
    process.kill(next.pid);
    await next.ended;
    await s.nothingLeft();
    assert.equal(s.app.exitCode, null);
  });

  test('an instance that is still quitting is not taken for an open app', async t => {
    const s = await scene(t, ['install:new hold:1500'], { SettleMs: 3000 }), result = await s.update();
    if (!result) return;
    assert.equal(await finish(s, result), 0);
    assert.deepEqual(s.story(), [SILENT, 'open old hold 1500', 'open new --updated']);
  });

  test('nothing is installed while Windows shuts down', async t => {
    // The width of the screen stands in for the sign that Windows shuts down: it is never 0.
    const s = await scene(t, ['install:new'], { ShuttingDownMetric: 0 }), result = await s.update();
    if (!result) return;
    assert.equal(await finish(s, result), 6);
    assert.deepEqual(s.story(), []);
  });

  test('the app itself starts the update and quits in the step that has the answer: it is installed', async t => {
    const s = await scene(t, ['install:new open:new'], {}, 'quit'), result = await s.held();
    if (!result) return;
    s.release();
    await s.closed;
    assert.equal(await result.ended, 0);
    assert.deepEqual(s.story(), [SILENT, 'open new --updated by-installer']);
  });

  test('an app that is killed before the watcher is ready ends it', async t => {
    const s = await scene(t, ['install:new'], {}, 'be killed'), result = await s.held();
    if (!result) return;
    await s.quit();
    assert.equal(await result.ended, 7);
    await s.nothingLeft();
  });

  test('an app that no longer waits for the watcher stays open and as it is', async t => {
    const s = await scene(t, ['install:new'], { AppEndMs: 500 }, 'time out'), result = await s.held();
    if (!result) return;
    assert.equal((await s.told).killed, true);
    s.release();
    assert.equal(await result.ended, 7);
    await s.nothingLeft();
    assert.equal(s.app.exitCode, null);
  });

  test('an update called off right after the answer is not installed', async t => {
    const s = await scene(t, ['install:new'], { AppEndMs: 500 }, 'call off'), result = await s.held();
    if (!result) return;
    s.release();
    assert.deepEqual(await s.told, { pid: result.pid });
    assert.equal(await result.ended, 1);
    await s.nothingLeft();
    assert.equal(s.app.exitCode, null);
  });

  test('a watcher that is ready installs nothing until the app has said that it knows, and ends with an app that never does', async t => {
    const s = await scene(t, ['install:new'], { AppEndMs: 500 });
    let result;
    const answer = await s.update(async (child, pid) => {
      result = await s.hold(Number(pid));
      await s.quit();
      child.stdin.destroy();
    });
    if (!answer) return;
    assert.equal(await result.ended, 7);
    await s.nothingLeft();
  });

  test('the released program has nothing that takes other limits', () => {
    const tools = path.join(root, 'tools'), names = file => fs.readFileSync(file).includes(Buffer.from('.limits', 'utf16le'));
    fs.mkdirSync(tools);
    execFileSync(process.execPath, [path.join(__dirname, '../scripts/build-ssh-askpass.cjs'), tools], { windowsHide: true });
    assert.deepEqual([names(watcher), names(path.join(tools, 'process-job.exe'))], [true, false]);
  });
});
