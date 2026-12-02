const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAgyInspector } = require('../electron/features/agy-acp/locator.cjs');
const { createInstall } = require('../electron/features/agy-acp/adapter.cjs');

test('agy version inspection caches by real path, size and mtime and re-runs only when the file changes', async () => {
  let realPath = '/opt/agy/1.5.17/agy';
  let stat = { size: 4096, mtimeMs: 1000 };
  let printed = '1.5.17\n';
  const probes = [];
  const inspect = createAgyInspector({
    locate: () => '/usr/local/bin/agy',
    files: {
      realpathSync: Object.assign(() => realPath, { native: () => realPath }),
      statSync: () => stat,
    },
    probe: async file => {
      probes.push(file);
      return { stdout: printed };
    },
  });
  const install = createInstall(inspect);

  // First inspection runs --version once.
  const first = await install.refresh({});
  assert.deepEqual(first, { installed: true, version: '1.5.17', file: '/usr/local/bin/agy', reason: 'too_old' });
  assert.equal(probes.length, 1);

  // Repeated refresh with unchanged file reuses cache without spawning --version.
  const cached = await install.refresh({});
  assert.deepEqual(cached, first);
  assert.equal(probes.length, 1);

  // Updating mtime invalidates the cache and reads the upgraded version.
  stat = { size: 4096, mtimeMs: 2000 };
  printed = '1.5.20\n';
  const upgradedMtime = await install.refresh({});
  assert.deepEqual(upgradedMtime, { installed: true, version: '1.5.20', file: '/usr/local/bin/agy', reason: null });
  assert.equal(probes.length, 2);

  // Unchanged upgraded file hits cache again.
  assert.deepEqual(await install.refresh({}), upgradedMtime);
  assert.equal(probes.length, 2);

  // Updating size invalidates the cache.
  stat = { size: 8192, mtimeMs: 2000 };
  printed = '1.6.0\n';
  const upgradedSize = await install.refresh({});
  assert.equal(upgradedSize.version, '1.6.0');
  assert.equal(probes.length, 3);

  // Updating symlink realpath target invalidates the cache.
  realPath = '/opt/agy/1.7.0/agy';
  printed = '1.7.0\n';
  const upgradedTarget = await install.refresh({});
  assert.equal(upgradedTarget.version, '1.7.0');
  assert.equal(probes.length, 4);
});

test('agy version inspection does not cache failed or unreadable version probes', async () => {
  let attempt = 0;
  const inspect = createAgyInspector({
    locate: () => '/usr/local/bin/agy',
    files: {
      realpathSync: Object.assign(file => file, { native: file => file }),
      statSync: () => ({ size: 4096, mtimeMs: 1000 }),
    },
    probe: async () => {
      attempt++;
      if (attempt === 1) throw new Error('temporary failure');
      if (attempt === 2) return { stdout: 'not a version' };
      return { stdout: '1.5.20\n' };
    },
  });

  assert.equal((await inspect({})).reason, 'unreadable');
  assert.equal((await inspect({})).reason, 'unreadable');
  assert.equal((await inspect({})).version, '1.5.20');
  assert.equal(attempt, 3);
  // Once a valid version is read, the unchanged file is cached.
  assert.equal((await inspect({})).version, '1.5.20');
  assert.equal(attempt, 3);
});
