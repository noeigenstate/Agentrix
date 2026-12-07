const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function watcherFs(realpath = directory => directory, existsSync = () => true) {
  const watchers = [], resolved = [];
  return { watchers, resolved, fs: {
    existsSync,
    realpathSync: { native(directory) { resolved.push(directory); return realpath(directory); } },
    watch(directory, options, callback) {
      const watcher = {
        directory, options, callback, closed: false, unreffed: false,
        close() { this.closed = true; },
        unref() { this.unreffed = true; },
        on(_event, listener) { this.error = listener; return this; },
      };
      watchers.push(watcher); return watcher;
    },
  } };
}

function sessionFiles(watched) {
  return loadWithStubs(require.resolve('../electron/session-files.cjs'), (name, load) => name === 'node:fs' ? watched : load(name));
}

test('session watchers resolve the OS directory once and keep event paths under the original directory', () => {
  const directory = path.join(os.tmpdir(), 'SESSIO~1'), canonical = path.join(os.tmpdir(), 'Session folder');
  const watched = watcherFs(() => canonical), { SessionFiles } = sessionFiles(watched.fs);
  const listing = new SessionFiles(directory);
  listing.watch(); listing.watch();
  assert.deepEqual(watched.resolved, [directory]);
  assert.equal(watched.watchers.length, 1, 'repeated listings retain their watcher');
  const [watcher] = watched.watchers;
  assert.equal(watcher.directory, canonical);
  assert.equal(watcher.options.recursive, true); assert.equal(watcher.options.persistent, false);
  const relative = path.join('2026', '10', '30', 'rollout-first.jsonl');
  watcher.callback('change', Buffer.from(relative));
  watcher.callback('rename', path.basename(canonical));
  assert.deepEqual([...listing.changed], [path.join(directory, relative), path.join(directory, path.basename(canonical))]);
  assert.equal(listing.directory, directory);
  assert.equal(listing.watcher, watcher, 'a child named after the watched folder is not its deletion');
  listing.unwatch(); assert.equal(watcher.closed, true);
});

test('session watchers fall back after native resolution fails and retry after watcher errors', () => {
  let exists = false;
  const directory = path.join(os.tmpdir(), 'SESSIO~1');
  const watched = watcherFs(() => { throw new Error('native realpath failed'); }, () => exists);
  const { SessionFiles } = sessionFiles(watched.fs), listing = new SessionFiles(directory);
  listing.watch(); assert.equal(watched.resolved.length, 0, 'a missing directory is not watched');
  exists = true; listing.watch();
  assert.equal(watched.watchers[0].directory, directory);
  watched.watchers[0].callback('change', 'rollout-first.jsonl');
  assert.deepEqual([...listing.changed], [path.join(directory, 'rollout-first.jsonl')]);
  watched.watchers[0].error(new Error('watch failed'));
  assert.equal(watched.watchers[0].closed, true); assert.equal(listing.watcher, null);
  listing.watch(); assert.equal(watched.watchers.length, 2);
  assert.equal(watched.watchers[1].directory, directory);
  listing.unwatch();
});

test('session self-deletion handles original, canonical, absolute and empty event names', () => {
  const directory = path.join(os.tmpdir(), 'SESSIO~1'), canonical = path.join(os.tmpdir(), 'Session folder');
  for (const name of [path.basename(directory), path.basename(canonical), directory, canonical, null]) {
    let exists = true;
    const watched = watcherFs(() => canonical, () => exists), { SessionFiles } = sessionFiles(watched.fs);
    const listing = new SessionFiles(directory);
    listing.watch(); listing.missed = false; exists = false;
    watched.watchers[0].callback('rename', name);
    assert.equal(listing.watcher, null, `self-deletion event: ${name}`);
    assert.equal(watched.watchers[0].closed, true); assert.equal(listing.missed, true);
    exists = true; listing.watch(); assert.equal(watched.watchers.length, 2, 'a recreated folder gets a new watcher');
    listing.unwatch();
  }
});

