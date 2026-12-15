const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { on, once } = require('node:events');
const { spawnSync } = require('node:child_process');
const { shortPath } = require('./fixtures/short-path.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { rolloutFiles, disposeAll } = require('../electron/session-files.cjs');

async function liveAliasWatchers(root) {
  const directory = path.join(root, 'sessions');
  const first = path.join(directory, 'rollout-first.jsonl'), second = path.join(directory, 'rollout-second.jsonl');
  const watch = mock.method(fs, 'watch');
  try {
    fs.mkdirSync(directory);
    fs.writeFileSync(first, '{}\n');
    const pending = rolloutFiles(directory);
    assert.equal(rolloutFiles(directory), pending);
    assert.equal((await pending)[0].filename, first, 'the listing retains its 8.3 input prefix');
    assert.equal(watch.mock.callCount(), 1);
    const [call] = watch.mock.calls;
    assert.equal(call.arguments[0], fs.realpathSync.native(directory));
    const watcher = call.result;
    watcher.ref();
    async function afterChange(file, change) {
      const events = on(watcher, 'change');
      change();
      for await (const [, name] of events) {
        if (String(name) === path.basename(file)) return rolloutFiles(directory);
      }
    }
    const added = await afterChange(second, () => fs.writeFileSync(second, '{}\n'));
    assert.ok(added.some(file => file.filename === second));
    const later = new Date(Date.now() + 60000);
    const changed = await afterChange(first, () => fs.utimesSync(first, later, later));
    assert.equal(changed.find(file => file.filename === first).modified, fs.statSync(first).mtimeMs);
    const remaining = await afterChange(second, () => fs.unlinkSync(second));
    assert.deepEqual(remaining.map(file => file.filename), [first]);

    const closed = once(watcher, 'close');
    fs.rmSync(directory, { recursive: true });
    await closed;
    assert.deepEqual(await rolloutFiles(directory), []);
    fs.mkdirSync(directory);
    fs.writeFileSync(second, '{}\n');
    assert.equal((await rolloutFiles(directory))[0].filename, second);
    assert.equal(watch.mock.callCount(), 2, 'a recreated folder gets a fresh native watcher');
  } finally {
    disposeAll();
    watch.mock.restore();
  }
}

// A libuv assertion can abort the process. Only the child opens a watcher on the real alias.
if (process.argv[2] === '--watch-alias') {
  process.exitCode = 1;
  liveAliasWatchers(process.argv[3]).then(() => { process.exitCode = 0; }, console.error);
} else {
  test('rolloutFiles watches a real Windows 8.3 alias without changing caller-visible paths', { skip: process.platform !== 'win32' }, t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix long watcher directory '));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const alias = shortPath(root);
    assert.equal(fs.realpathSync.native(alias).toLowerCase(), fs.realpathSync.native(root).toLowerCase());
    if (path.basename(alias).toLowerCase() === path.basename(root).toLowerCase()) return t.skip('8.3 names disabled on the temporary volume');
    assert.match(path.basename(alias), /~\d/);
    const child = spawnSync(process.execPath, [__filename, '--watch-alias', alias], {
      encoding: 'utf8', windowsHide: true, timeout: 15000 * timeoutScale,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, `alias watcher child failed (${child.signal || child.status}):\n${child.stderr}`);
  });
}

