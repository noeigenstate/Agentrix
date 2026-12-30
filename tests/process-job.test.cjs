const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProcessJob, installsCli } = require('../electron/app/process-job.cjs');

const INSTALLER = 'C:\\Users\\<user>\\AppData\\up date\\setup.exe';
const helperError = (code, stderr) => Object.assign(new Error('Command failed'), { code, sent: stderr });

// The helper answers each command from `answers`: text, or an error with its exit code and stderr.
function fixture({ answers = {}, attach = () => '412', openPath = () => '', openExternal = async () => {}, child, ...options } = {}) {
  const calls = [], logs = [], settings = [];
  const job = createProcessJob({
    integrationDir: 'integration', platform: 'win32', log: message => logs.push(message), exists: () => true,
    shell: { openPath: async file => { calls.push(['openPath', file]); return openPath(file); },
      openExternal: async url => { calls.push(['openExternal', url]); return openExternal(url); } },
    runSync: (file, args) => { calls.push(args); return attach(); },
    runHelper: (file, args, given, done) => {
      calls.push(args); settings.push(given);
      const answer = answers[args[0]] ?? '';
      if (answer instanceof Error) done(answer, '', answer.sent); else done(null, answer, '');
    },
    start: (file, args, settings) => { calls.push(['spawn', file, args, settings]); return child; }, ...options,
  });
  return { job, calls, logs, settings };
}
const childOf = pid => Object.assign(new EventEmitter(), { pid, unref() {} });

test('attach joins one job however often it is asked', () => {
  const { job, calls, logs } = fixture();
  assert.deepEqual([job.attach(), job.attach()], [true, true]);
  assert.deepEqual([calls, logs], [[['attach']], []]);
});

test('a failed attach is logged, never thrown, and everything opens as before', async () => {
  const failures = [() => { throw helperError(1, 'Access is denied.'); }, () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }, () => '', () => '0'];
  for (const attach of failures) {
    const { job, calls, logs } = fixture({ attach, child: childOf(7) });
    assert.equal(job.attach(), false);
    assert.equal(logs.length, 1);
    calls.length = 0;
    await job.openOutside('https://example.com/');
    await job.openOutside('C:\\work\\a.mp4');
    assert.equal(await job.startOutside(INSTALLER, ['--updated', '/S']), true);
    assert.deepEqual(await job.list(), []);
    assert.deepEqual(calls, [['openExternal', 'https://example.com/'], ['openPath', 'C:\\work\\a.mp4'],
      ['spawn', INSTALLER, ['--updated', '/S'], { stdio: 'ignore', env: undefined, detached: true }]]);
  }
});

test('other systems never run the helper', async () => {
  const { job, calls } = fixture({ platform: 'linux', child: childOf(7) });
  assert.equal(job.attach(), false);
  await job.openOutside('/home/<user>/a.mp4');
  assert.equal(await job.startOutside('/tmp/setup'), true);
  assert.deepEqual(await job.list(), []);
  assert.deepEqual(calls.map(([name]) => name), ['openPath', 'spawn']);
});

test('in the job, files and addresses open through Explorer, and by the shell when that fails', async () => {
  const through = fixture();
  through.job.attach();
  await through.job.openOutside('C:\\work\\a b.mp4');
  await through.job.openOutside('https://example.com/?a=1&b=2');
  assert.deepEqual(through.calls.slice(1), [['open', 'C:\\work\\a b.mp4'], ['open', 'https://example.com/?a=1&b=2']]);

  const failing = fixture({ answers: { open: helperError(1, 'Explorer is not running.') } });
  failing.job.attach();
  await failing.job.openOutside('https://example.com/');
  assert.deepEqual(failing.calls.slice(1), [['open', 'https://example.com/'], ['openExternal', 'https://example.com/']]);
  assert.match(failing.logs[0], /Explorer is not running/);
});

test('a missing file is reported by the shell, and only addresses and full paths are opened', async () => {
  const { job, calls } = fixture({ exists: () => false, openPath: () => 'Failed to open path' });
  job.attach();
  await assert.rejects(job.openOutside('C:\\work\\gone.mp4'), /Failed to open path/);
  for (const target of ['a.mp4', 'file:///C:/a.exe', 'ms-settings:about', '']) await assert.rejects(job.openOutside(target), TypeError, target);
  assert.deepEqual(calls.slice(1), [['openPath', 'C:\\work\\gone.mp4']]);
});

test('an installer Windows refuses keeps the code spawn gives it', async () => {
  for (const [windowsError, code] of [[2, 'ENOENT'], [5, 'EPERM'], [740, 'EACCES'], [1455, 'UNKNOWN'], [225, 'EPERM'], [226, 'EPERM'], [1260, 'EPERM']]) {
    const { job, calls } = fixture({ answers: { start: helperError(2, String(windowsError)) } });
    job.attach();
    await assert.rejects(job.startOutside(INSTALLER, ['/S']), { code, path: INSTALLER, windowsError });
    assert.deepEqual(calls.slice(1), [['start', INSTALLER, '/S']]);
  }
  const refused = childOf(undefined), { job } = fixture({ child: refused });
  const started = job.startOutside(INSTALLER);
  refused.emit('error', Object.assign(new Error('refused'), { code: 'EACCES' }));
  await assert.rejects(started, { code: 'EACCES' });
  // Without the job Node starts it, and calls every one of these refusals UNKNOWN.
  const unknown = () => { throw Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' }); };
  await assert.rejects(fixture({ start: unknown }).job.startOutside(INSTALLER), { code: 'EPERM' });
});

test('an installer that cannot start outside the job is refused without a code, never started inside it', async () => {
  const { job, calls, logs } = fixture({ answers: { start: helperError(1, 'Explorer is not running.') } });
  job.attach();
  await assert.rejects(job.startOutside(INSTALLER), error => error.code === undefined && /setup\.exe/.test(error.message));
  assert.ok(!calls.some(([name]) => name === 'spawn'));
  assert.equal(logs.length, 1);
});

test('the list marks CLI installs, keeps command lines to itself and is empty when it cannot be read', async () => {
  const row = { pid: 5, startedAt: 1700000000000, name: 'node.exe', hasWindow: false };
  const listed = fixture({ answers: { list: JSON.stringify([{ ...row, commandLine: 'node npm-cli.js install -g @openai/codex' }]) } });
  listed.job.attach();
  assert.deepEqual(await listed.job.list(), [{ ...row, installing: true }]);
  assert.deepEqual(listed.calls.at(-1), ['list', '412']);
  assert.ok(listed.settings.at(-1).signal instanceof AbortSignal, 'the list has a deadline of its own');
  for (const list of [helperError(1, 'The handle is invalid.'), 'not JSON']) {
    const { job, logs } = fixture({ answers: { list } });
    job.attach();
    assert.deepEqual(await job.list(), []);
    assert.equal(logs.length, 1);
  }
});

test('npm and the CLIs\' own updaters count as installing, other npm and CLI commands do not', () => {
  const installs = [{ command: 'claude', npm: '@anthropic-ai/claude-code', selfArgs: ['update'] }, { command: 'agy' }];
  const installing = line => installsCli(line, installs);
  for (const line of ['cmd.exe /d /s /c "npm install -g @anthropic-ai/claude-code"', 'C:\\bin\\claude.exe update', '"C:\\b in\\claude.exe" update',
    '"C:\\nodejs\\node.exe" "C:\\nodejs\\node_modules\\npm\\bin\\npm-cli.js" install -g @anthropic-ai/claude-code@latest']) assert.ok(installing(line), line);
  for (const line of ['', 'npm install left-pad', 'npm ls -g @anthropic-ai/claude-code', 'claude.exe --print updates', 'agy.exe update']) assert.ok(!installing(line), line);
});

// The helper is a file of the test, and what it answers as the watcher is `update`: its stdout, in pieces, or an error. It stays until it is told to go on.
// free: bytes left on the disk.
function updateFixture(t, update, { free = 1e12, attached = true, ...options } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-watcher-')), folder = path.join(root, 'agentrix-updater'), installer = path.join(root, 'setup.exe');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'process-job.exe'), 'helper'); fs.writeFileSync(installer, 'x'.repeat(1000));
  const runs = [], ended = [], told = [];
  const { job } = fixture({ integrationDir: root, localAppData: root, temp: root, program: path.join(root, 'Agentrix.exe'), startedAt: () => 1700000000000,
    statfs: async () => ({ bavail: free, bsize: 1 }), kill: pid => ended.push(pid),
    runHelper: (file, args, settings, done) => {
      runs.push([file, args, settings]);
      const child = { stdin: Object.assign(new EventEmitter(), { write: text => told.push(text) }), stdout: new EventEmitter() };
      queueMicrotask(() => {
        if (update instanceof Error) return done(update, '', update.sent);
        for (const piece of [update].flat()) child.stdout.emit('data', piece);
        if (!told.length) done(null, [update].flat().join(''), '');
      });
      return child;
    }, ...options });
  if (attached) job.attach();
  const name = `watcher-${createHash('sha256').update('helper').digest('hex').slice(0, 16)}.exe`;
  return { job, root, folder, installer, runs, ended, told, copy: path.join(folder, name), start: () => job.startUpdate({ installer, version: '1.1.0', profile: 'C:\\pro file' }) };
}

test('an update starts through a copy of the helper named by its content, and answers with the watcher\'s pid', async t => {
  const f = updateFixture(t, ['42', '42\r\n']);
  fs.mkdirSync(path.join(f.folder, 'watcher-inuse.exe', 'x'), { recursive: true });
  for (const name of ['watcher-0123456789abcdef.exe', 'other.exe']) fs.writeFileSync(path.join(f.folder, name), 'old');
  fs.writeFileSync(f.copy, 'half');
  assert.equal(await f.start(), 4242);
  assert.deepEqual(f.told, ['go\n'], 'told once, when the whole pid is there');
  assert.deepEqual(fs.readdirSync(f.folder).sort(), ['other.exe', path.basename(f.copy), 'watcher-inuse.exe'].sort(), 'one that cannot be removed stays');
  assert.equal(fs.readFileSync(f.copy, 'utf8'), 'helper');
  const [[file, args, settings]] = f.runs;
  assert.deepEqual([file, args], [f.copy, ['update', String(process.pid), '1700000000000', 'C:\\pro file', path.join(f.root, 'Agentrix.exe'), '4c36fd9b-6339-55d3-a15f-1fe727e80e08',
    '1.1.0', f.installer, '--updated', '/S', '--force-run']]);
  assert.ok(settings.timeout > 50_000 && settings.timeout < 60_000 && settings.cwd === f.folder);
  f.job.endUpdate(4242);
  assert.deepEqual(f.ended, [4242]);
});

test('an update whose watcher is not ready says why; whatever Windows refuses is refused', async t => {
  const refused = windowsError => [helperError(2, String(windowsError)), { code: 'EPERM', windowsError }];
  for (const [answer, expected] of [...[2, 5, 193, 225, 740, 1260, 4551].map(refused), [helperError(3, ''), { code: 'UPDATE_RUNNING' }], [helperError(1, 'no access'), { code: 1 }],
    [Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN', syscall: 'spawn' }), { code: 'EPERM' }], [helperError(null, ''), { code: null }], ['', /no pid/], ['42', /no pid/]]) {
    const f = updateFixture(t, answer);
    await assert.rejects(f.start(), expected);
    assert.deepEqual([f.runs.length, f.told], [1, []], 'a watcher that is not told to go on ends by itself');
  }
});

test('without a job, a copy or enough room nothing is started', async t => {
  const outside = updateFixture(t, '1', { attached: false }), blocked = updateFixture(t, '1');
  await assert.rejects(outside.start(), /process job/);
  fs.writeFileSync(blocked.folder, 'a file');
  await assert.rejects(blocked.start(), { code: 'EEXIST' });
  // One disk for both folders: nine times the installer and the reserve.
  const needed = 9 * 1000 + 256 * 1024 * 1024, full = updateFixture(t, '1', { free: needed - 1 }), enough = updateFixture(t, '1\n', { free: needed });
  await assert.rejects(full.start(), { code: 'ENOSPC' });
  assert.deepEqual([await enough.start(), outside.runs, blocked.runs, full.runs], [1, [], [], []]);
});
