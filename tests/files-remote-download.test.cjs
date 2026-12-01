const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  cleanRemoteFilePath,
  enrichRemoteDirectory,
  downloadRemoteFile,
  DOWNLOAD_CHUNK_BYTES,
} = require('../electron/features/files/remote-files.cjs');

async function tempFolder(t) {
  const prefix = path.join(os.tmpdir(), 'agentrix-remote-download-');
  const directory = await fs.mkdtemp(prefix);
  t.after(async () => {
    assert.ok(path.resolve(directory).startsWith(prefix));
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return directory;
}

test('cleanRemoteFilePath rejects traversal, absolute, control and empty paths', () => {
  assert.equal(cleanRemoteFilePath('README.md'), 'README.md');
  assert.equal(cleanRemoteFilePath('src/sub/file name.log'), 'src/sub/file name.log');
  assert.equal(cleanRemoteFilePath('.env'), '.env');
  for (const invalid of [
    '', '.', '..', '../secret', 'a/../b', 'a/../../b', '/etc/passwd',
    'a\\b', 'dir/', 'a//b', 'bad\0path', 'bad\npath', null, undefined, 42, 'x'.repeat(4097),
  ]) {
    assert.throws(() => cleanRemoteFilePath(invalid), /无效的远程文件路径/);
  }
});

test('downloadRemoteFile rejects non-SSH projects, directories, non-regular files and symlink escapes before dialog', async () => {
  let dialogCalls = 0;
  const dialog = { showSaveDialog: async () => { dialogCalls++; return { canceled: true }; } };
  await assert.rejects(
    downloadRemoteFile({ project: { id: 'p', kind: 'local', path: '/tmp' }, relativePath: 'a.txt', remote: null, dialog }),
    /仅支持从 SSH 远程项目下载文件/,
  );

  const sshProject = { id: 'p', kind: 'ssh', path: '/srv/app' };
  const remote = meta => ({
    ready: Promise.resolve(),
    info: { root: '/srv/app' },
    request: async op => {
      assert.equal(op, 'stat');
      return meta;
    },
  });

  await assert.rejects(
    downloadRemoteFile({ project: sshProject, relativePath: '../etc/passwd', remote: remote({}), dialog }),
    /无效的远程文件路径/,
  );
  await assert.rejects(
    downloadRemoteFile({
      project: sshProject, relativePath: 'escape.txt',
      remote: remote({ file: true, directory: false, link: true, size: 10, realPath: '../secret.txt' }), dialog,
    }),
    /远程项目目录之外/,
  );
  await assert.rejects(
    downloadRemoteFile({
      project: sshProject, relativePath: 'docs',
      remote: remote({ file: false, directory: true, size: 4096, realPath: 'docs' }), dialog,
    }),
    /暂不支持下载文件夹/,
  );
  await assert.rejects(
    downloadRemoteFile({
      project: sshProject, relativePath: 'pipe.sock',
      remote: remote({ file: false, directory: false, size: 0, realPath: 'pipe.sock' }), dialog,
    }),
    /只能下载普通文件/,
  );
  assert.equal(dialogCalls, 0);
});

test('downloadRemoteFile returns cancelled when user dismisses save dialog without reading chunks', async () => {
  const requests = [];
  const dialogOptions = [];
  const result = await downloadRemoteFile({
    project: { id: 'p', kind: 'ssh', path: '/srv/app' },
    relativePath: 'logs/output.txt',
    remote: {
      ready: Promise.resolve(),
      info: { root: '/srv/app' },
      request: async (op, args) => {
        requests.push([op, args]);
        return { file: true, directory: false, size: 128, realPath: 'logs/output.txt' };
      },
    },
    dialog: {
      showSaveDialog: async (_win, options) => {
        dialogOptions.push(options);
        return { canceled: true, filePath: '' };
      },
    },
    getWindow: () => ({ id: 'win' }),
    app: { getPath: name => name === 'downloads' ? path.join(os.tmpdir(), 'downloads') : '' },
  });
  assert.deepEqual(result, { cancelled: true });
  assert.deepEqual(requests, [['stat', { path: 'logs/output.txt' }]]);
  assert.equal(path.basename(dialogOptions[0].defaultPath), 'output.txt');
});

test('downloadRemoteFile streams chunked remote file through a temp file and cleans up on failure', async t => {
  const folder = await tempFolder(t);
  const payload = Buffer.alloc(DOWNLOAD_CHUNK_BYTES * 2 + 17, 0);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  const savedTo = path.join(folder, 'archive.bin');
  const readCalls = [];

  const remote = {
    ready: Promise.resolve(),
    info: { root: '/srv/app' },
    request: async (op, args) => {
      if (op === 'stat') return { file: true, directory: false, size: payload.length, realPath: 'dist/archive.bin' };
      if (op === 'read') {
        readCalls.push(args);
        assert.ok(args.length <= DOWNLOAD_CHUNK_BYTES);
        return payload.subarray(args.offset, args.offset + args.length).toString('base64');
      }
      throw new Error(`Unexpected op ${op}`);
    },
  };

  const result = await downloadRemoteFile({
    project: { id: 'p', kind: 'ssh', path: '/srv/app' },
    relativePath: 'dist/archive.bin',
    remote,
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: savedTo }) },
  });

  assert.deepEqual(result, { savedTo, bytes: payload.length });
  assert.equal(readCalls.length, 3);
  assert.deepEqual(await fs.readFile(savedTo), payload);
  assert.deepEqual(await fs.readdir(folder), ['archive.bin']);

  // Zero-byte file succeeds cleanly.
  const emptyTarget = path.join(folder, 'empty.txt');
  const emptyResult = await downloadRemoteFile({
    project: { id: 'p', kind: 'ssh', path: '/srv/app' },
    relativePath: 'empty.txt',
    remote: {
      ready: Promise.resolve(),
      info: { root: '/srv/app' },
      request: async op => op === 'stat' ? { file: true, directory: false, size: 0, realPath: 'empty.txt' } : assert.fail('no read'),
    },
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: emptyTarget }) },
  });
  assert.deepEqual(emptyResult, { savedTo: emptyTarget, bytes: 0 });
  assert.equal((await fs.readFile(emptyTarget)).length, 0);

  // Mid-transfer failure leaves no temp file and preserves untouched target.
  const failedTarget = path.join(folder, 'failed.bin');
  await assert.rejects(
    downloadRemoteFile({
      project: { id: 'p', kind: 'ssh', path: '/srv/app' },
      relativePath: 'dist/broken.bin',
      chunkBytes: 8,
      remote: {
        ready: Promise.resolve(),
        info: { root: '/srv/app' },
        request: async (op, args) => {
          if (op === 'stat') return { file: true, directory: false, size: 16, realPath: 'dist/broken.bin' };
          if (args.offset === 0) return Buffer.from('12345678').toString('base64');
          throw new Error('connection dropped');
        },
      },
      dialog: { showSaveDialog: async () => ({ canceled: false, filePath: failedTarget }) },
    }),
    /connection dropped/,
  );
  const remaining = await fs.readdir(folder);
  assert.deepEqual(remaining.sort(), ['archive.bin', 'empty.txt']);
});

test('enrichRemoteDirectory adds size and mtimeMs for SSH entries while keeping base fields and tolerating link errors', async () => {
  const listing = {
    path: 'src',
    total: 4,
    nextOffset: null,
    entries: [
      { name: 'docs', path: 'src/docs', kind: 'directory' },
      { name: 'index.ts', path: 'src/index.ts', kind: 'file' },
      { name: 'escape', path: 'src/escape', kind: 'link' },
      { name: 'preset.txt', path: 'src/preset.txt', kind: 'file', size: 7, mtimeMs: 1000 },
    ],
  };
  const stated = [];
  const remote = {
    request: async (op, args) => {
      assert.equal(op, 'stat');
      stated.push(args.path);
      if (args.path === 'src/docs') return { file: false, directory: true, size: 4096, modifiedAt: 1700000001000, realPath: 'src/docs' };
      if (args.path === 'src/index.ts') return { file: true, directory: false, size: 512, modifiedAt: 1700000002000, realPath: 'src/index.ts' };
      if (args.path === 'src/escape') throw new Error('该链接指向远程项目目录之外。');
      throw new Error(`Unexpected stat ${args.path}`);
    },
  };

  const enriched = await enrichRemoteDirectory(remote, listing);
  assert.deepEqual(stated.sort(), ['src/docs', 'src/escape', 'src/index.ts']);
  assert.deepEqual(enriched, {
    path: 'src',
    total: 4,
    nextOffset: null,
    entries: [
      { name: 'docs', path: 'src/docs', kind: 'directory', mtimeMs: 1700000001000 },
      { name: 'index.ts', path: 'src/index.ts', kind: 'file', size: 512, mtimeMs: 1700000002000 },
      { name: 'escape', path: 'src/escape', kind: 'link' },
      { name: 'preset.txt', path: 'src/preset.txt', kind: 'file', size: 7, mtimeMs: 1000 },
    ],
  });
});
