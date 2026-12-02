const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStoredPathReader } = require('../electron/features/claude-runtime/path-env.cjs');
const { createLocator, REQUIRED } = require('../electron/features/claude-runtime/locator.cjs');
const { createCodexLocator } = require('../electron/features/codex-runtime/locator.cjs');
const { fakeFiles } = require('./helpers/claude-files.cjs');

const encodePaths = paths => Buffer.from(paths.join('\0'), 'utf8').toString('base64');

test('Claude Code and Codex share one stored-PATH process per check round and still see upgrades after 60 seconds', async () => {
  const pendingRuns = [];
  const run = (file, args, options, callback) => {
    pendingRuns.push({ file, args, options, finish: paths => callback(null, encodePaths(paths)) });
  };
  let clock = 0;
  const storedPath = createStoredPathReader({ run });

  const claudeExe = 'C:\\Stored\\claude.exe';
  const codexExe = 'C:\\Stored\\codex.exe';
  const entries = {
    [claudeExe]: { size: 10000, mtimeMs: 100 },
    [codexExe]: { size: 10000, mtimeMs: 100 },
  };
  const files = fakeFiles(entries);
  let claudeVersion = REQUIRED;
  let codexVersion = '0.169.0';
  const claudeProbes = [];
  const codexProbes = [];
  const claudeLocator = createLocator({
    files,
    storedPath,
    now: () => clock,
    probe: (file, _args, _opts, cb) => { claudeProbes.push(file); cb(null, `${claudeVersion} (Claude Code)\n`); },
  });
  const codexLocator = createCodexLocator({
    files,
    storedPath,
    now: () => clock,
    probe: (file, _args, _opts, cb) => { codexProbes.push(file); cb(null, `codex-cli ${codexVersion}\n`); },
  });

  const env = { SystemRoot: 'C:\\Windows', PATH: 'C:\\Inherited' };
  const options = { env, platform: 'win32', arch: 'x64', home: 'C:\\Users\\demo' };

  // Round 1 (startup refresh): both locators ask concurrently, only one PowerShell read spawns.
  const first = Promise.all([claudeLocator.refresh(options), codexLocator.refresh(options)]);
  assert.equal(pendingRuns.length, 1);
  pendingRuns[0].finish(['', 'C:\\Stored']);
  const [firstClaude, firstCodex] = await first;
  assert.equal(firstClaude.native.version, REQUIRED);
  assert.equal(firstCodex.version, '0.169.0');

  // Within 60 seconds, window focus triggers no stored-PATH read at all.
  clock = 59999;
  const [earlyClaude, earlyCodex] = await Promise.all([
    claudeLocator.refresh(options, { throttled: true }),
    codexLocator.refresh(options, { throttled: true }),
  ]);
  assert.equal(pendingRuns.length, 1);
  assert.equal(earlyClaude.native.version, REQUIRED);
  assert.equal(earlyCodex.version, '0.169.0');

  // External CLI upgrade + moved install directory in stored PATH.
  const claudeV2 = 'C:\\StoredV2\\claude.exe';
  const codexV2 = 'C:\\StoredV2\\codex.exe';
  files.put(claudeV2, { size: 12000, mtimeMs: 200 });
  files.put(codexV2, { size: 12000, mtimeMs: 200 });
  claudeVersion = '9.9.9';
  codexVersion = '0.180.0';

  // At 60 seconds, focus runs one shared stored-PATH read and discovers both upgraded CLIs.
  clock = 60000;
  const second = Promise.all([
    claudeLocator.refresh(options, { throttled: true }),
    codexLocator.refresh(options, { throttled: true }),
  ]);
  assert.equal(pendingRuns.length, 2);
  pendingRuns[1].finish(['C:\\StoredV2', '']);
  const [nextClaude, nextCodex] = await second;
  assert.equal(nextClaude.native.version, '9.9.9');
  assert.equal(nextCodex.version, '0.180.0');
  assert.equal(claudeProbes.length, 2);
  assert.equal(codexProbes.length, 2);
});

test('createStoredPathReader shares case-insensitive SystemRoot in flight and reads again after settlement', async () => {
  const calls = [];
  const run = (_file, _args, _opts, callback) => {
    calls.push(paths => callback(null, encodePaths(paths)));
  };
  const read = createStoredPathReader({ run });

  const sameA = read({ SystemRoot: 'C:\\Windows' });
  const sameB = read({ systemroot: 'c:\\windows\\' });
  const other = read({ SystemRoot: 'D:\\Windows' });
  assert.equal(calls.length, 2);
  calls[0](['C:\\One', 'C:\\Two']);
  calls[1](['D:\\One', '']);
  assert.deepEqual(await sameA, ['C:\\One', 'C:\\Two']);
  assert.deepEqual(await sameB, ['C:\\One', 'C:\\Two']);
  assert.deepEqual(await other, ['D:\\One', '']);

  // Once settled, an explicit follow-up read spawns a new process and sees updated values.
  const fresh = read({ SystemRoot: 'C:\\Windows' });
  assert.equal(calls.length, 3);
  calls[2](['C:\\Fresh', '']);
  assert.deepEqual(await fresh, ['C:\\Fresh', '']);
});

test('darwin and linux locators never spawn Windows stored-PATH reads', async () => {
  let storedCalls = 0;
  const storedPath = () => { storedCalls++; return Promise.resolve(null); };
  for (const platform of ['darwin', 'linux']) {
    const files = fakeFiles({
      '/usr/local/bin/claude': { size: 10000, mtimeMs: 100 },
      '/usr/local/bin/codex': { size: 10000, mtimeMs: 100 },
    });
    const claudeLocator = createLocator({
      files, storedPath,
      probe: (_file, _args, _opts, cb) => cb(null, `${REQUIRED} (Claude Code)\n`),
    });
    const codexLocator = createCodexLocator({
      files, storedPath,
      probe: (_file, _args, _opts, cb) => cb(null, 'codex-cli 0.169.0\n'),
    });
    const options = { env: { PATH: '/usr/local/bin' }, platform, arch: 'arm64', home: '/Users/demo' };
    const [claude, codex] = await Promise.all([claudeLocator.refresh(options), codexLocator.refresh(options)]);
    assert.equal(claude.native.version, REQUIRED, platform);
    assert.equal(codex.version, '0.169.0', platform);
  }
  assert.equal(storedCalls, 0);
});
