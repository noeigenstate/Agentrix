const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { FileOperations, cleanName, selections, TRANSFER_LIMITS } = require('../electron/file-operations.cjs');
const { downloadRemoteFile, DOWNLOAD_CHUNK_BYTES } = require('../electron/features/files/remote-files.cjs');
const { registerFilesIpc } = require('../electron/features/files/ipc.cjs');
const { documentText } = require('../electron/features/files/file-cards.cjs');

async function fixture(t) {
  const prefix = path.join(await fs.realpath(os.tmpdir()), 'agentrix-file-ops-');
  const directory = await fs.mkdtemp(prefix);
  const project = { id: 'test-project', kind: 'local', path: path.join(directory, 'project') };
  await fs.mkdir(project.path); await fs.mkdir(path.join(directory, 'trash')); await fs.mkdir(path.join(directory, 'outside'));
  let clipboard = []; let confirm = true;
  const service = new FileOperations({ integrationDir: path.resolve(__dirname, '../integration'), cacheRoot: path.join(directory, 'cache'),
    clipboard: async (action, paths) => action === 'copy' ? (clipboard = paths) : clipboard,
    trash: filename => fs.rename(filename, path.join(directory, 'trash', path.basename(filename))), confirmDelete: async () => confirm,
  });
  t.after(async () => { assert.ok(path.resolve(directory).startsWith(prefix)); await fs.rm(directory, { recursive: true, force: true }); });
  return { directory, project, service, getClipboard: () => clipboard, setClipboard: paths => { clipboard = paths; }, confirm: value => { confirm = value; } };
}

test('file creation and rename preserve existing content and accept Chinese names', async t => {
  const { project, service } = await fixture(t);
  assert.deepEqual(await service.create(project, '', '素材', 'directory'), { path: '素材', kind: 'directory' });
  await service.create(project, '素材', '说明.txt', 'file');
  await fs.writeFile(path.join(project.path, '素材/说明.txt'), '保留内容');
  await assert.rejects(service.create(project, '素材', '说明.txt', 'file'));
  await service.rename(project, '素材/说明.txt', '说明 新版.txt');
  assert.equal(await fs.readFile(path.join(project.path, '素材/说明 新版.txt'), 'utf8'), '保留内容');
  await service.create(project, '素材', 'existing.txt', 'file');
  await assert.rejects(service.rename(project, '素材/说明 新版.txt', 'existing.txt'), /已存在/);
  assert.equal(await fs.readFile(path.join(project.path, '素材/说明 新版.txt'), 'utf8'), '保留内容');
  for (const name of ['..', '../outside', 'name.', 'name ', 'CON', 'bad?name', 'bad\0name']) assert.throws(() => cleanName(name));
});

test('file clipboard copy uses actual files; paste chooses a fresh name and keeps source data', async t => {
  const { project, service, getClipboard } = await fixture(t);
  await fs.writeFile(path.join(project.path, '报告.txt'), 'COPY CONTENT');
  await service.copy(project, ['报告.txt']);
  assert.deepEqual(getClipboard(), [await fs.realpath(path.join(project.path, '报告.txt'))]);
  const result = await service.paste(project, '');
  assert.deepEqual(result.pasted, ['报告 - 副本.txt']);
  assert.equal(await fs.readFile(path.join(project.path, '报告 - 副本.txt'), 'utf8'), 'COPY CONTENT');
  assert.equal(await fs.readFile(path.join(project.path, '报告.txt'), 'utf8'), 'COPY CONTENT');
  const next = await service.paste(project, '');
  assert.deepEqual(next.pasted, ['报告 - 副本 (2).txt']);
});

test('folder paste is recursive and cannot copy a folder into itself', async t => {
  const { directory, project, service, setClipboard } = await fixture(t);
  const source = path.join(directory, 'outside', '素材'); await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'image.bin'), Buffer.alloc(1024 * 1024 + 17, 7));
  setClipboard([source]); await service.paste(project, '');
  assert.deepEqual(await fs.readFile(path.join(project.path, '素材/image.bin')), await fs.readFile(path.join(source, 'image.bin')));
  setClipboard([path.join(project.path, '素材')]);
  await assert.rejects(service.paste(project, '素材'), /自身内部/);
  assert.deepEqual(selections(['folder', 'folder/a.txt', 'file.txt']), ['folder', 'file.txt']);
});

test('delete honors cancellation, uses the trash callback and protects the project root', async t => {
  const { project, service, directory, confirm } = await fixture(t);
  await fs.writeFile(path.join(project.path, 'delete.txt'), 'RECOVERABLE');
  confirm(false); assert.deepEqual(await service.remove(project, ['delete.txt']), { deleted: [] });
  assert.equal(await fs.readFile(path.join(project.path, 'delete.txt'), 'utf8'), 'RECOVERABLE');
  confirm(true); await service.remove(project, ['delete.txt']);
  assert.equal(await fs.readFile(path.join(directory, 'trash/delete.txt'), 'utf8'), 'RECOVERABLE');
  await assert.rejects(service.remove(project, ['']));
  await assert.rejects(service.remove(project, ['../outside']));
});

test('mutations reject escaping links and deleting a link preserves its target', async t => {
  const { project, service, directory } = await fixture(t);
  const outside = path.join(directory, 'outside'); await fs.writeFile(path.join(outside, 'keep.txt'), 'KEEP');
  await fs.symlink(outside, path.join(project.path, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(service.create(project, 'external', 'new.txt', 'file'), /项目/);
  await assert.rejects(service.rename(project, 'external/keep.txt', 'renamed.txt'), /项目/);
  await service.remove(project, ['external']);
  assert.equal(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8'), 'KEEP');
});

function remoteFiles(service, entries, onRead = () => {}) {
  service.remote = () => ({ ready: Promise.resolve(), info: { root: '/srv/project' }, request: async (op, args) => {
    const entry = entries[args.path];
    if (!Object.hasOwn(entries, args.path)) throw new Error(`Missing fixture: ${args.path}`);
    if (op === 'stat') return { size: typeof entry === 'string' ? Buffer.byteLength(entry) : 0,
      file: typeof entry === 'string', directory: Array.isArray(entry), link: entry.link === true };
    if (op === 'read') {
      await onRead(args.path);
      return Buffer.from(entry).subarray(args.offset, args.offset + args.length).toString('base64');
    }
    if (op === 'directory') return { entries: entry.map(name => ({ name, path: `${args.path}/${name}`, kind: entries[`${args.path}/${name}`]?.link === true ? 'link' : 'file' })), nextOffset: null };
    throw new Error(`Unexpected request: ${op}`);
  } });
}

test('SSH copy isolates equal basenames, preserves folder contents and pastes both selections under their actual names', async t => {
  const { project, service, getClipboard } = await fixture(t);
  service.move = fs.rename;
  remoteFiles(service, { 'a/index.ts': 'A', 'b/index.ts': 'B',
    'left/assets': ['child.txt'], 'left/assets/child.txt': 'LEFT',
    'right/assets': ['child.txt'], 'right/assets/child.txt': 'RIGHT' });
  const result = await service.copy({ id: 'remote', kind: 'ssh' }, ['a/index.ts', 'b/index.ts', 'left/assets', 'right/assets', 'left/assets/child.txt']);
  assert.deepEqual(result, { count: 4 });
  const files = getClipboard();
  assert.deepEqual(files.map(file => path.basename(file)), ['index.ts', 'index.ts', 'assets', 'assets']);
  assert.equal(new Set(files.map(file => path.dirname(file))).size, 4);
  assert.equal(await fs.readFile(files[0], 'utf8'), 'A'); assert.equal(await fs.readFile(files[1], 'utf8'), 'B');
  assert.equal(await fs.readFile(path.join(files[2], 'child.txt'), 'utf8'), 'LEFT');
  assert.equal(await fs.readFile(path.join(files[3], 'child.txt'), 'utf8'), 'RIGHT');
  const pasted = await service.paste(project, '');
  assert.deepEqual(pasted.pasted, ['index.ts', 'index - 副本.ts', 'assets', 'assets - 副本']);
  assert.equal(await fs.readFile(path.join(project.path, 'index.ts'), 'utf8'), 'A');
  assert.equal(await fs.readFile(path.join(project.path, 'index - 副本.ts'), 'utf8'), 'B');
  assert.equal(await fs.readFile(path.join(project.path, 'assets/child.txt'), 'utf8'), 'LEFT');
  assert.equal(await fs.readFile(path.join(project.path, 'assets - 副本/child.txt'), 'utf8'), 'RIGHT');
});

test('SSH copy keeps the previous committed download until the next commit; nothing else is touched', async t => {
  const { service, getClipboard } = await fixture(t);
  const cache = service.cacheRoot, ssh = { id: 'remote', kind: 'ssh' }, batch = () => path.basename(path.dirname(path.dirname(getClipboard()[0])));
  for (const name of ['clipboard-old', 'other']) await fs.mkdir(path.join(cache, name), { recursive: true });
  await fs.writeFile(path.join(cache, 'clipboard-file'), 'KEEP');
  remoteFiles(service, { 'a.txt': 'A', 'b.txt': 'B', 'c.txt': 'C' });
  await service.copy(ssh, ['a.txt']);
  const first = batch(), firstFile = getClipboard()[0];
  assert.deepEqual((await fs.readdir(cache)).sort(), ['clipboard-file', first, 'other'].sort());
  await service.copy(ssh, ['b.txt']);
  const second = batch();
  assert.equal(await fs.readFile(firstFile, 'utf8'), 'A', 'another program may still be pasting the previous copy');
  await service.copy(ssh, ['c.txt']);
  assert.deepEqual((await fs.readdir(cache)).sort(), ['clipboard-file', second, batch(), 'other'].sort());
  assert.equal(await fs.readFile(getClipboard()[0], 'utf8'), 'C');
});

// A committed download from an earlier run that the clipboard still holds; older than anything a new run writes.
async function heldDownload(directory) {
  const cache = path.join(directory, 'restart-cache'), held = path.join(cache, 'clipboard-held');
  await fs.mkdir(path.join(held, '0'), { recursive: true });
  await fs.writeFile(path.join(held, '0', 'a.txt'), 'A');
  await fs.writeFile(path.join(held, '.agentrix-committed'), '');
  await fs.utimes(held, new Date(0), new Date(0));
  return { cache, held };
}

test('after a restart a download in progress neither displaces nor removes the clipboard\'s committed download', async t => {
  const { cache, held } = await heldDownload((await fixture(t)).directory);
  const service = new FileOperations({ cacheRoot: cache, clipboard: async () => assert.fail('cancelled before commit') });
  remoteFiles(service, { 'b.txt': 'B' }, async () => { await service.cleanupCache(); service.cancel(); });
  await assert.rejects(service.copy({ id: 'remote', kind: 'ssh' }, ['b.txt']), /取消/);
  assert.deepEqual(await fs.readdir(cache), ['clipboard-held']);
  assert.equal(await fs.readFile(path.join(held, '0', 'a.txt'), 'utf8'), 'A');
});

test('startup keeps the newest committed download, not a newer one a crash left half done', async t => {
  const { cache } = await heldDownload((await fixture(t)).directory);
  await fs.mkdir(path.join(cache, 'clipboard-crashed', '0'), { recursive: true });
  await fs.writeFile(path.join(cache, 'clipboard-crashed', '0', 'part.bin'), 'PART');
  const service = new FileOperations({ cacheRoot: cache });
  await Promise.all([service.cleanupCache(), service.cleanupCache()]);
  assert.deepEqual(await fs.readdir(cache), ['clipboard-held']);
});

test('SSH copy removes the full staging batch on failure, cancellation, supersession and clipboard failure', async t => {
  for (const failure of ['read', 'cancel', 'superseded', 'clipboard', 'link', 'nested-link']) {
    const { service } = await fixture(t);
    let clipboardCalls = 0;
    service.clipboard = async () => { clipboardCalls++; if (failure === 'clipboard') throw new Error('clipboard unavailable'); };
    remoteFiles(service, { 'a/index.ts': 'A', 'b/index.ts': failure === 'link' ? { link: true } : 'B',
      folder: ['link'], 'folder/link': { link: true } }, async relative => {
      if (relative !== 'b/index.ts') return;
      if (failure === 'read') throw new Error('transfer failed');
      if (failure === 'cancel') service.cancel(); // even after the last chunk, before clipboard commit
      if (failure === 'superseded') service.clipboardWrites.reserve(); // newer text/image copy intent
    });
    const copying = service.copy({ id: 'remote', kind: 'ssh' }, ['a/index.ts', failure === 'nested-link' ? 'folder' : 'b/index.ts']);
    if (failure === 'superseded') assert.deepEqual(await copying, { count: 0, superseded: true });
    else await assert.rejects(copying, /transfer failed|取消|clipboard unavailable|链接/);
    assert.equal(clipboardCalls, failure === 'clipboard' ? 1 : 0, failure);
    assert.deepEqual(await fs.readdir(service.cacheRoot), [], failure);
    assert.equal(service.busy, null);
  }
});

const ssh = { id: 'remote', kind: 'ssh' };

test('single and batch downloads pin each read and recheck even empty files before replacing the target', async t => {
  const { project, service } = await fixture(t), filePath = path.join(project.path, 'note');
  await fs.writeFile(filePath, 'keep');
  const dialog = { showSaveDialog: async () => ({ filePath }) };
  const single = () => downloadRemoteFile({ project: ssh, relativePath: 'note', remote: service.remote(), dialog });
  const batch = () => service.downloadEntries(ssh.id, ['note'], project.path, { conflict: 'overwrite' });
  for (const download of [single, batch]) for (const size of [0, DOWNLOAD_CHUNK_BYTES + 1]) {
    let stats = 0;
    service.remote = () => ({ request: async (op, args) => {
      if (op === 'stat') return { file: true, size, revision: stats++ ? 'next' : 'first' };
      assert.equal(args.revision, 'first');
      return Buffer.alloc(args.length).toString('base64');
    } });
    await assert.rejects(download(), /已变化，请重试/);
    assert.deepEqual([await fs.readdir(project.path), await fs.readFile(filePath, 'utf8')], [['note'], 'keep']);
  }
});

test('SSH saves restore the submitted UTF-8 and line endings only for a confirmed written range', async () => {
  const handles = new Map();
  const remote = { info: { saveMetadata: true }, request: async (op, args) => {
    assert.deepEqual([op, args.metadataOnly], ['save-file', true]);
    if (args.revision === 'replaced') return { content: 'external' };
    return { kind: 'text', revision: 'next', crlf: args.revision === 'first' };
  } };
  registerFilesIpc({ handle: (name, fn) => handles.set(name, fn), listen() {}, findProject: () => ssh, remoteFor: () => remote });
  const save = (revision, text) => handles.get('project:save-file')(ssh.id, 'note.txt', 0, revision, text);
  const draft = '😀'.repeat(180000), result = await save('first', draft + '\n\r\n');
  assert.deepEqual(result, { kind: 'text', revision: 'next', content: draft + '\r\n\r\n' });
  assert.equal((await save(result.revision, 'a\n')).content, 'a\n');
  assert.deepEqual(await save('replaced', 'edit'), { content: 'external' });
});

test('remote outside Markdown joins byte chunks across UTF-8 boundaries and caps the popup at two MiB', async () => {
  const limit = 2 * 1024 * 1024, chunk = 256 * 1024;
  const text = 'a'.repeat(chunk - 1) + '😀' + 'b'.repeat(limit - chunk - 3);
  const data = Buffer.from(text + 'more');
  let size = limit, changed = false;
  const previews = { remote: () => ({ request: async (op, { path, offset, length }) => {
    assert.deepEqual([op, path], ['document', '/notes.md']);
    const bytes = data.subarray(offset, Math.min(offset + length, offset + chunk, size));
    return { size, revision: changed && offset ? 'new' : 'initial', data: bytes.toString('base64') };
  } }) };
  const read = () => documentText(previews, ssh, '/notes.md');
  assert.deepEqual(await read(), { content: text, truncated: false });
  size = data.length;
  assert.deepEqual(await read(), { content: text, truncated: true });
  changed = true;
  await assert.rejects(read(), /已变化，请重试/);
});

function uploadWorker(service, existing = {}, respond = () => {}) {
  const calls = [];
  service.remote = id => ({ request: async (op, args, options) => {
    calls.push({ op, args, id });
    if (op !== 'upload-cancel' && op !== 'copy-cancel') assert.ok(options.signal instanceof AbortSignal);
    const result = await respond(op, args, options);
    if (result !== undefined) return result;
    const target = name => path.posix.join(args.path || args.directory || '', name);
    if (op === 'exists') return args.names.filter(name => existing[target(name)]).map(name => ({ name, kind: existing[target(name)] }));
    if (op === 'create') return { path: target(args.name) };
    if (op === 'upload-start') return { id: target(args.name) };
    if (op === 'upload-chunk') return true;
    if (op === 'upload-finish') return { path: args.transfer };
    throw new Error(`Unexpected request: ${op}`);
  } });
  return calls;
}

test('upload scans the whole selection before one conflict query and merges only matching directories on overwrite', async t => {
  const { project, directory, service } = await fixture(t);
  const file = path.join(directory, 'report.txt');
  await fs.writeFile(file, '123');
  await fs.writeFile(path.join(project.path, 'child.txt'), 'abcde');
  const sources = [file, project.path];
  const existing = { 'dest/report.txt': 'link', 'dest/project': 'directory', 'dest/project/child.txt': 'file' };
  const calls = uploadWorker(service, existing);
  assert.deepEqual(await service.uploadLocal(ssh.id, 'dest', sources), {
    status: 'conflict', totalFiles: 2, totalBytes: 8, conflicts: [
      { name: 'report.txt', existingKind: 'link', incomingKind: 'file' }, { name: 'project', existingKind: 'directory', incomingKind: 'directory' },
    ],
  });
  assert.deepEqual(calls, [{ op: 'exists', args: { path: 'dest', names: ['report.txt', 'project'] }, id: ssh.id }]);
  const overwrite = () => service.uploadLocal(ssh.id, 'dest', sources, { conflict: 'overwrite' });
  await assert.rejects(overwrite(), /不能覆盖远程符号链接/);
  existing['dest/report.txt'] = 'directory';
  await assert.rejects(overwrite(), /目标位置存在同名文件夹/);
  existing['dest/report.txt'] = 'file';
  assert.deepEqual(await service.uploadLocal(ssh.id, 'dest', sources, { conflict: 'skip' }),
    { status: 'done', uploaded: [], skipped: ['dest/report.txt', 'dest/project'], overwritten: [], bytes: 0 });
  const uploaded = ['dest/report.txt', 'dest/project'];
  assert.deepEqual(await overwrite(), { status: 'done', uploaded, skipped: [], overwritten: uploaded, bytes: 8 });
  assert.deepEqual(calls.filter(c => c.op === 'upload-start').map(c => c.args), [
    { directory: 'dest', name: 'report.txt', size: 3, overwrite: true }, { directory: 'dest/project', name: 'child.txt', size: 5, overwrite: true },
  ]);
  existing['dest/project'] = 'file';
  await assert.rejects(service.uploadLocal(ssh.id, 'dest', [project.path], { conflict: 'overwrite' }), /目标位置存在同名文件，无法用文件夹覆盖/);
});

test('upload uses the actual new directory and reports chunk progress at most once per 100 ms', async t => {
  const { service, project } = await fixture(t);
  const data = Buffer.alloc(512 * 1024 + 5, 31);
  await fs.writeFile(path.join(project.path, 'sample'), data);
  const progress = [], chunks = [];
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  service.progress = event => progress.push(event);
  const calls = uploadWorker(service, {}, (op, args) => {
    if (op === 'create') return { path: 'project - 副本' };
    if (op === 'upload-chunk') { chunks.push(Buffer.from(args.data, 'base64')); time += 50; }
  });
  const result = await service.uploadLocal(ssh.id, '', [project.path], { conflict: 'rename' });
  assert.deepEqual(result.uploaded, ['project - 副本']);
  assert.equal(calls.find(c => c.op === 'upload-start').args.directory, 'project - 副本');
  assert.deepEqual(Buffer.concat(chunks), data);
  assert.deepEqual(progress[1], { projectId: ssh.id, operation: 'upload', text: '正在上传：sample', doneFiles: 0,
    totalFiles: 1, currentName: 'sample', transferredBytes: 512 * 1024, totalBytes: data.length });
  assert.equal(progress.length, 3);
  assert.equal(progress.at(-1), null);
});

test('transfers through linked ancestors preserve empty files and directories without issuing a data request', async t => {
  const { service, directory, project } = await fixture(t);
  const alias = path.join(directory, 'alias'), targetDir = path.join(alias, 'target');
  await fs.symlink(project.path, alias, 'junction');
  await fs.mkdir(targetDir);
  remoteFiles(service, { folder: ['file', 'empty'], 'folder/file': '', 'folder/empty': [] }, () => assert.fail('empty file'));
  const saved = path.join(targetDir, 'folder');
  assert.deepEqual(await service.downloadEntries(ssh.id, ['folder'], targetDir), {
    status: 'done', targetDir, saved: [saved], skipped: [], overwritten: [], bytes: 0,
  });
  const calls = uploadWorker(service);
  assert.deepEqual(await service.uploadLocal(ssh.id, '', [saved, path.join(directory, 'outside')]), {
    status: 'done', uploaded: ['folder', 'outside'], skipped: [], overwritten: [], bytes: 0,
  });
  assert.equal(calls.filter(c => c.op === 'exists').length, 1);
  assert.ok(!calls.some(c => c.op === 'upload-chunk'));
  assert.ok(calls.some(c => c.op === 'create' && c.args.name === 'empty'));
});

test('transfer validation refuses traversal, devices, unsafe names, nested junctions and excess selections without a request', async t => {
  const { service, directory, project } = await fixture(t);
  const calls = uploadWorker(service);
  for (const bad of ['../outside', '/etc', 'a\\b', 'C:/x', 'bad\0name', 'a//b', 'a/./b', 'a/', '长'.repeat(1400)]) {
    await assert.rejects(service.uploadLocal(ssh.id, bad, [project.path]), /路径/);
    await assert.rejects(service.downloadEntries(ssh.id, [bad], directory), /路径/);
  }
  for (const bad of ['relative', directory + '\0', '\\\\.\\pipe\\x', directory + path.sep + '../other']) {
    await assert.rejects(service.uploadLocal(ssh.id, '', [bad]), /路径/);
  }
  const link = path.join(project.path, 'external');
  await fs.symlink(path.join(directory, 'outside'), link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const source of [link, project.path]) await assert.rejects(service.uploadLocal(ssh.id, '', [source]), /无法传输符号链接或非常规文件/);
  await assert.rejects(service.downloadEntries(ssh.id, ['test'], link), /符号链接/);
  await assert.rejects(service.uploadLocal(ssh.id, '', Array(2001).fill(project.path)), /数量超过上限/);
  await assert.rejects(service.downloadEntries(ssh.id, ['test'], directory, { conflict: 'bad' }), /无效/);
  assert.deepEqual(calls, []);
});

test('transfer limits reject oversized local and remote batches before any data, including clipboard and depth limits', async t => {
  const { service, project, directory } = await fixture(t);
  const max = 512 * 1024 * 1024;
  assert.deepEqual(TRANSFER_LIMITS, { maxSelections: 2000, maxFiles: 5000, maxDepth: 64, maxSingleFileBytes: max, maxTotalBytes: 4 * max, maxClipboardBytes: max });
  const file = path.join(project.path, 'large');
  await fs.writeFile(file, '');
  const stat = await fs.lstat(file), lstat = fs.lstat;
  t.mock.method(fs, 'lstat', (value, ...args) => value === file ? Object.assign(stat, { size: max + 1 }) : lstat(value, ...args));
  await assert.rejects(service.uploadLocal(ssh.id, '', [file]), /待传输的文件体积超过上限/);
  service.remote = () => ({ request: async (op, args) => {
    assert.equal(op, 'stat');
    return { file: true, size: args.path === 'large' ? max + 1 : max };
  } });
  await assert.rejects(service.downloadEntries(ssh.id, ['large'], directory), /待传输的文件体积超过上限/);
  await assert.rejects(service.downloadEntries(ssh.id, ['a', 'b', 'c', 'd', 'e'], directory), /待传输的文件体积超过上限/);
  await assert.rejects(service.copy(ssh, ['a', 'b']), /复制的文件体积超过剪贴板上限/);
  assert.deepEqual(await fs.readdir(service.cacheRoot), []);
  service.remote = () => ({ request: async (op, args) => op === 'stat' ? { directory: true }
    : { entries: [{ name: 'd', path: args.path + '/d' }], nextOffset: null } });
  await assert.rejects(service.downloadEntries(ssh.id, ['d'], directory), /数量超过上限/);
  const names = Array.from({ length: 5001 }, (_, i) => String(i));
  service.remote = () => ({ request: async (op, args) => op === 'directory' ? { entries: names.map(name => ({ name, path: 'd/' + name })), nextOffset: null }
    : args.path === 'd' ? { directory: true } : { file: true, size: 0 } });
  await assert.rejects(service.downloadEntries(ssh.id, ['d'], directory), /数量超过上限/);
});

test('failed or cancelled upload closes its handle and cancels the started transfer without the aborted signal', async t => {
  const { service, directory } = await fixture(t);
  for (const cancel of [false, true]) {
    const file = path.join(directory, 'source');
    await fs.writeFile(file, 'source');
    const calls = uploadWorker(service, {}, (op, args, options) => {
      if (op !== 'upload-chunk') return;
      if (!cancel) throw new Error('disconnected');
      return new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('Remote request cancelled')), { once: true });
        service.cancel();
      });
    });
    await assert.rejects(service.uploadLocal(ssh.id, '', [file]), cancel ? /^Error: 已取消文件操作。$/ : /disconnected/);
    assert.deepEqual(calls.at(-1), { op: 'upload-cancel', args: { transfer: 'source' }, id: ssh.id });
    assert.equal(service.busy, null);
    await fs.unlink(file);
  }
});

test('downloads ask before reading, skip, rename, merge folders and replace individual files atomically', async t => {
  const { service, project } = await fixture(t);
  const target = project.path, folder = path.join(target, 'docs'), file = path.join(target, 'note');
  await fs.mkdir(folder);
  await fs.writeFile(file, 'old');
  await fs.writeFile(path.join(folder, 'keep'), 'keep');
  const reads = [], paths = ['note', 'docs', 'docs/readme'];
  remoteFiles(service, { note: 'new', docs: ['readme'], 'docs/readme': 'text' }, source => reads.push(source));
  const download = conflict => service.downloadEntries(ssh.id, paths, target, { conflict });
  assert.deepEqual((await download()).conflicts, [{ name: 'note', existingKind: 'file', incomingKind: 'file' },
    { name: 'docs', existingKind: 'directory', incomingKind: 'directory' }]);
  assert.deepEqual((await download('skip')).skipped, [file, folder]);
  assert.deepEqual(reads, []);
  assert.deepEqual((await download('rename')).saved, [file + ' - 副本', folder + ' - 副本']);
  assert.equal(await fs.readFile(file, 'utf8'), 'old');
  assert.deepEqual(await download('overwrite'), { status: 'done', targetDir: target, saved: [file, folder], skipped: [], overwritten: [file, folder], bytes: 7 });
  assert.equal(await fs.readFile(file, 'utf8'), 'new');
  assert.deepEqual((await fs.readdir(folder)).sort(), ['keep', 'readme']);
});

test('downloads fall back only for unsupported hard links and hide paths on either exclusive install collision', async t => {
  const { service, project, directory } = await fixture(t);
  const unsupported = ['EISDIR', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'EXDEV', 'ENOSYS'];
  t.mock.method(fs, 'link', async (_, file) => { throw Object.assign(new Error(file), { code: path.basename(file) }); });
  const copy = t.mock.method(fs, 'copyFile');
  remoteFiles(service, Object.fromEntries([...unsupported, 'EIO'].map(code => [code, 'data'])));
  await service.downloadEntries(ssh.id, unsupported, project.path);
  for (const code of unsupported) assert.equal(await fs.readFile(path.join(project.path, code), 'utf8'), 'data');
  await assert.rejects(service.downloadEntries(ssh.id, ['EIO'], project.path), { code: 'EIO' });
  assert.deepEqual(copy.mock.calls.map(call => call.arguments[2]), unsupported.map(() => fs.constants.COPYFILE_EXCL));
  const target = path.join(directory, 'outside');
  remoteFiles(service, { EEXIST: 'new', EPERM: 'new' }, name => fs.writeFile(path.join(target, name), 'other'));
  for (const code of ['EEXIST', 'EPERM']) {
    await assert.rejects(service.downloadEntries(ssh.id, [code], target), { message: '目标文件已存在，请重试。' });
    assert.equal(await fs.readFile(path.join(target, code), 'utf8'), 'other');
  }
  assert.deepEqual((await fs.readdir(target)).sort(), ['EEXIST', 'EPERM']);
});

test('overwrite syncs before renaming over a late arrival and retries transient Windows locks', async t => {
  const { service, project } = await fixture(t);
  const file = path.join(project.path, 'note'), { open, rename } = fs;
  remoteFiles(service, { note: 'new' }, () => fs.writeFile(file, 'other'));
  const locks = path.sep === '\\' ? ['EPERM', 'EACCES', 'EBUSY'] : [];
  let sync;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    sync = t.mock.method(handle, 'sync');
    return handle;
  });
  t.mock.method(fs, 'rename', async (...args) => {
    assert.equal(sync.mock.callCount(), 1);
    const code = locks.shift();
    if (code) throw Object.assign(new Error(code), { code });
    return rename(...args);
  });
  const result = await service.downloadEntries(ssh.id, ['note'], project.path, { conflict: 'overwrite' });
  assert.deepEqual(result.overwritten, [file]);
  assert.equal(await fs.readFile(file, 'utf8'), 'new');
});

test('download refuses symlinks and forged child paths and leaves the original file intact on cancellation', async t => {
  const { service, project, directory } = await fixture(t);
  const download = () => service.downloadEntries(ssh.id, ['item'], project.path, { conflict: 'overwrite' });
  for (const meta of [{ link: true, file: true, size: 1 }, { file: false }, { file: true, realPath: '../outside' }]) {
    service.remote = () => ({ request: async () => meta });
    await assert.rejects(download(), /符号链接或非常规文件/);
  }
  for (const listing of [{ entries: [{ name: 'x', path: '../x' }], nextOffset: null }, { entries: [], nextOffset: 0 }]) {
    service.remote = () => ({ request: async op => op === 'stat' ? { directory: true } : listing });
    await assert.rejects(download(), /目录列表异常/);
  }
  const item = path.join(project.path, 'item');
  await fs.symlink(path.join(directory, 'outside'), item, process.platform === 'win32' ? 'junction' : 'dir');
  remoteFiles(service, { item: 'data' });
  await assert.rejects(download(), /符号链接/);
  remoteFiles(service, { project: ['item'], 'project/item': 'data' });
  await assert.rejects(service.downloadEntries(ssh.id, ['project'], directory, { conflict: 'overwrite' }), /符号链接/);
  await fs.unlink(item);
  await fs.writeFile(item, 'original');
  service.remote = () => ({ request: async (op, args, { signal }) => {
    if (op === 'stat') return { file: true, size: 4 };
    assert.ok((await fs.readdir(project.path)).some(name => /^\.agentrix-download-.*\.tmp$/.test(name)));
    service.cancel();
    signal.throwIfAborted();
  } });
  await assert.rejects(download(), /已取消文件操作。/);
  assert.deepEqual(await fs.readdir(project.path), ['item']);
  assert.equal(await fs.readFile(item, 'utf8'), 'original');
});

test('same-project paste requires the exact ordered clipboard paths and falls back only for missing remote sources', async t => {
  const { service, getClipboard, setClipboard } = await fixture(t);
  const paths = ['src/a', 'src/b'];
  remoteFiles(service, { 'src/a': 'A', 'src/b': 'B' });
  await service.copy(ssh, paths);
  const staged = getClipboard();
  assert.deepEqual(service.lastRemoteCopy, { projectId: ssh.id, paths, stagedPaths: staged, revision: service.clipboardWrites.revision });
  const copied = ['dest/a', 'dest/b'];
  let failure;
  const calls = uploadWorker(service, { 'dest/a': 'file' }, op => {
    if (op !== 'copy') return;
    if (failure) throw failure;
    return { copied, skipped: [], overwritten: [] };
  });
  assert.deepEqual(await service.paste(ssh, 'dest'), { pasted: copied });
  const { copyId, ...args } = calls[0].args;
  assert.match(copyId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(args, { sources: paths, directory: 'dest', conflict: 'rename' });
  const conflict = await service.paste(ssh.id, 'dest', { conflict: 'ask' });
  assert.deepEqual(conflict, { pasted: [], status: 'conflict', conflicts: [{ name: 'a', existingKind: 'file', incomingKind: 'file' }], totalFiles: 2, totalBytes: 2 });
  failure = new Error('不能将文件夹复制到其自身目录中。');
  await assert.rejects(service.paste(ssh.id, 'dest'), /自身目录/);
  failure = new Error('[Errno 2] No such file or directory');
  assert.deepEqual(await service.paste(ssh.id, 'dest', { conflict: 'skip' }), { status: 'done', pasted: ['dest/b'], skipped: ['dest/a'], overwritten: [] });
  assert.equal(calls.at(-2).args.data, Buffer.from('B').toString('base64'));
  calls.length = 0;
  assert.deepEqual(await service.paste('other', 'dest'), { pasted: copied });
  setClipboard([...staged].reverse());
  assert.deepEqual(await service.paste(ssh.id, 'dest'), { pasted: ['dest/b', 'dest/a'] });
  assert.ok(!calls.some(c => c.op === 'copy'));
});

test('same-project paste cancels only its own remote copy on abort or timeout and removes the listener', async t => {
  const { service } = await fixture(t);
  remoteFiles(service, { note: 'data' });
  await service.copy(ssh, ['note']);
  const ids = new Set();
  for (const abort of [true, false]) {
    const calls = [];
    service.remote = () => ({ request: async (op, args, options) => {
      calls.push({ op, args, options });
      if (op === 'copy-cancel') throw new Error('offline');
      if (abort) { service.cancel(); options.signal.throwIfAborted(); }
      throw new Error('读取远程文件超时，请重试。');
    } });
    await assert.rejects(service.paste(ssh, 'dest'), abort ? /已取消文件操作/ : /远程文件超时/);
    const { args: { copyId }, options: { signal, timeout } } = calls[0];
    ids.add(copyId);
    assert.equal(timeout, 600000);
    assert.deepEqual(calls.slice(1), [{ op: 'copy-cancel', args: { copyId }, options: undefined }]);
    assert.deepEqual(getEventListeners(signal, 'abort'), []);
  }
  assert.equal(ids.size, 2);
});

test('startup discards even the latest clipboard download once its commit marker is older than seven days', async t => {
  const { cache, held } = await heldDownload((await fixture(t)).directory);
  const old = new Date(Date.now() - 8 * 86400000);
  await fs.utimes(path.join(held, '.agentrix-committed'), old, old);
  await new FileOperations({ cacheRoot: cache }).startup;
  assert.deepEqual(await fs.readdir(cache), []);
});

test('delete asks confirmation before closing a dirty editor, protects edits made during confirmation, and rejects ./ root', async t => {
  const { project, service, confirm } = await fixture(t);
  const file = path.join(project.path, 'draft.txt');
  await fs.writeFile(file, 'saved');
  const handles = new Map();
  let dirty = true, editorPrompts = 0, allowClose = true;
  const order = [];
  service.confirmDelete = async () => { order.push('confirm'); return confirmResult; };
  let confirmResult = false;
  registerFilesIpc({
    handle: (name, fn) => handles.set(name, fn), listen() {}, send() {},
    findProject: () => project, fileOperations: service,
    affectsEditor: (id, paths) => dirty && id === project.id && paths.includes('draft.txt'),
    allowEditorClose: async () => { order.push('editor'); editorPrompts++; return allowClose; },
  });
  const del = paths => handles.get('project:delete-entries')('split-pane-id', paths);

  // Cancelling delete confirmation must never prompt or discard the dirty editor.
  assert.deepEqual(await del(['draft.txt']), { deleted: [] });
  assert.equal(editorPrompts, 0);
  assert.equal(await fs.readFile(file, 'utf8'), 'saved');

  // Edits typed while delete confirmation is open are still caught before deletion.
  dirty = false;
  confirmResult = true;
  allowClose = false;
  service.confirmDelete = async () => { order.push('confirm'); dirty = true; return true; };
  assert.deepEqual(await del(['draft.txt']), { deleted: [] });
  assert.deepEqual(order, ['confirm', 'confirm', 'editor']);
  assert.equal(await fs.readFile(file, 'utf8'), 'saved');

  // Invalid ./ root path is rejected before touching the editor.
  await assert.rejects(del(['./']), /路径/);
  assert.equal(editorPrompts, 1);

  // Confirming both delete and editor close removes the file.
  allowClose = true;
  assert.deepEqual(await del(['draft.txt']), { deleted: ['draft.txt'] });
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  confirm(true);
});

test('rename allows case-only rename on case-insensitive macOS/Windows, rejects hard-link collisions, and normalizes backslash paths', async t => {
  const { project, service } = await fixture(t);
  service.move = fs.rename;
  await fs.mkdir(path.join(project.path, 'sub'));
  const file = path.join(project.path, 'sub', 'note.txt');
  await fs.writeFile(file, 'KEEP');

  // Backslash relative path returns a normalized POSIX relative path.
  assert.deepEqual(await service.rename(project, 'sub\\note.txt', 'renamed.txt'), { path: 'sub/renamed.txt' });
  assert.equal(await fs.readFile(path.join(project.path, 'sub', 'renamed.txt'), 'utf8'), 'KEEP');

  // Simulate case-insensitive macOS APFS: lstat(target) returns same inode, readdir lists only old case.
  t.mock.property(process, 'platform', 'darwin');
  const origLstat = fs.lstat;
  const upperPath = path.join(project.path, 'sub', 'Renamed.txt');
  const lowerPath = path.join(project.path, 'sub', 'renamed.txt');
  const moved = [];
  t.mock.method(fs, 'rename', async (src, dst) => { moved.push([path.basename(src), path.basename(dst)]); });
  t.mock.method(fs, 'lstat', async (target, opts) => origLstat(target === upperPath ? lowerPath : target, opts));
  const listing = t.mock.method(fs, 'readdir', async () => ['renamed.txt']);
  assert.deepEqual(await service.rename(project, 'sub/renamed.txt', 'Renamed.txt'), { path: 'sub/Renamed.txt' });
  assert.deepEqual(moved, [['renamed.txt', 'Renamed.txt']]);

  // If the target casing actually exists as a separate entry (e.g. hard link on case-sensitive FS), refuse overwrite.
  listing.mock.mockImplementation(async () => ['renamed.txt', 'Renamed.txt']);
  await assert.rejects(service.rename(project, 'sub/renamed.txt', 'Renamed.txt'), /已存在/);
  assert.equal(moved.length, 1);
  assert.equal(await fs.readFile(lowerPath, 'utf8'), 'KEEP');
});

test('Windows renames a folder only in letter case and still never overwrites another entry', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
  const { project, service } = await fixture(t);
  await fs.mkdir(path.join(project.path, 'docs')); await fs.mkdir(path.join(project.path, 'other'));
  await fs.writeFile(path.join(project.path, 'docs', 'note.txt'), 'KEEP');
  assert.deepEqual(await service.rename(project, 'docs', 'Docs'), { path: 'Docs' });
  assert.deepEqual((await fs.readdir(project.path)).sort(), ['Docs', 'other']);
  assert.equal(await fs.readFile(path.join(project.path, 'Docs', 'note.txt'), 'utf8'), 'KEEP');
  await assert.rejects(service.rename(project, 'other', 'DOCS'), /已存在同名文件/);
  assert.deepEqual((await fs.readdir(project.path)).sort(), ['Docs', 'other']);
});

test('cleanRelative normalizes dot segments and extra slashes for rename and remove deduplication', async t => {
  const { project, service, directory } = await fixture(t);
  service.move = fs.rename;
  service.trash = target => fs.rm(target, { recursive: true, force: false });

  // rename with trailing /. or extra slashes returns the real destination path.
  await fs.mkdir(path.join(project.path, 'alpha'));
  await fs.writeFile(path.join(project.path, 'alpha', 'inside.txt'), 'hi');
  assert.deepEqual(await service.rename(project, 'alpha/.', 'beta'), { path: 'beta' });
  assert.equal(await fs.readFile(path.join(project.path, 'beta', 'inside.txt'), 'utf8'), 'hi');
  await fs.mkdir(path.join(project.path, 'sub', 'item'), { recursive: true });
  assert.deepEqual(await service.rename(project, 'sub//item/.', 'item2'), { path: 'sub/item2' });
  assert.ok((await fs.stat(path.join(project.path, 'sub', 'item2'))).isDirectory());

  // remove deduplicates parent/child pairs across ./, /., and // without failing partway with ENOENT.
  assert.deepEqual(selections(['./dir', 'dir/file.txt'], false), ['dir']);
  assert.deepEqual(selections(['dir/.', 'dir/file.txt'], false), ['dir']);
  assert.deepEqual(selections(['dir//', 'dir/file.txt'], false), ['dir']);
  assert.deepEqual(selections(['.', 'a.txt'], true), ['']);
  for (const pair of [['./dir', 'dir/file.txt'], ['dir/.', 'dir/file.txt'], ['dir//', 'dir/file.txt']]) {
    await fs.mkdir(path.join(project.path, 'dir'), { recursive: true });
    await fs.writeFile(path.join(project.path, 'dir', 'file.txt'), 'x');
    assert.deepEqual(await service.remove(project, pair), { deleted: ['dir'] });
    await assert.rejects(fs.stat(path.join(project.path, 'dir')), { code: 'ENOENT' });
  }

  // Escaping junctions remain blocked even with /./ or //, while deleting the junction itself preserves its target.
  const outside = path.join(directory, 'outside');
  await fs.writeFile(path.join(outside, 'secret.txt'), 'keep');
  await fs.symlink(outside, path.join(project.path, 'linkout'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const bad of ['.', './', './.', '.\\.', 'linkout/./secret.txt', 'linkout//secret.txt']) {
    await assert.rejects(service.remove(project, [bad]), /路径|项目/);
  }
  assert.deepEqual(await service.remove(project, ['linkout/.']), { deleted: ['linkout'] });
  assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'keep');
});

test('delete rejects immediately when busy without showing delete confirmation or dirty-editor prompts', async t => {
  const { project, service } = await fixture(t);
  await fs.writeFile(path.join(project.path, 'a.txt'), 'hi');
  let confirmCalls = 0, editorCalls = 0;
  service.confirmDelete = async () => { confirmCalls++; return true; };
  const handles = new Map();
  registerFilesIpc({
    handle: (name, fn) => handles.set(name, fn), listen() {}, send() {},
    findProject: () => project, fileOperations: service,
    affectsEditor: () => true, allowEditorClose: async () => { editorCalls++; return true; },
  });
  const del = () => handles.get('project:delete-entries')(project.id, ['a.txt']);

  // Already busy before delete is clicked: fail immediately with zero prompts.
  service.busy = { projectId: 'other', controller: new AbortController() };
  await assert.rejects(del(), /正在处理文件/);
  assert.deepEqual([confirmCalls, editorCalls], [0, 0]);
  service.busy = null;

  // Another operation starts while delete confirmation is open: fail before prompting the dirty editor.
  service.confirmDelete = async () => {
    confirmCalls++;
    service.busy = { projectId: 'other', controller: new AbortController() };
    return true;
  };
  await assert.rejects(del(), /正在处理文件/);
  assert.deepEqual([confirmCalls, editorCalls], [1, 0]);
  service.busy = null;

  // A second delete while confirmation is still open is rejected without a second prompt.
  let resolveConfirm;
  service.confirmDelete = () => { confirmCalls++; return new Promise(resolve => { resolveConfirm = resolve; }); };
  const first = del();
  await assert.rejects(del(), /正在处理文件/);
  assert.deepEqual([confirmCalls, editorCalls], [2, 0]);
  resolveConfirm(false);
  assert.deepEqual(await first, { deleted: [] });
});
