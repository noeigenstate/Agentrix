const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const { TextDecoder, promisify } = require('node:util');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { gitEnvironment, inspectGitRepo, withGitSlot, resolveGitCommand, clearGitCommandCache } = require('./project-git.cjs');

const exec = promisify(execFile);
const fileLists = new Map();
const FILE_CACHE_MS = 20_000;
const WALK_LIMIT = 20_000;
const FIND_LIMIT = 50;
const skippedFolders = new Set(['.git', '.agentrix', 'node_modules', 'dist', 'build', 'out', '.next', 'target', '.venv', '__pycache__']);
// Agentrix's own folder (routing, memory) is never offered to "@", even when Git lists it.
const HIDDEN_PATH = /(?:^|\/)\.(?:git|agentrix)(?:\/|$)/;
const hidden = file => HIDDEN_PATH.test(file);
const pathCollator = new Intl.Collator();
const comparePath = (a, b) => pathCollator.compare(a.path, b.path);
const compareRanked = (a, b) => a.rank - b.rank || a.entry.path.length - b.entry.path.length || pathCollator.compare(a.entry.path, b.entry.path);

function insertTop(top, limit, item, compare) {
  if (top.length >= limit && compare(item, top[limit - 1]) >= 0) return;
  let lo = 0, hi = top.length < limit ? top.length : limit - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compare(item, top[mid]) < 0) hi = mid;
    else lo = mid + 1;
  }
  top.splice(lo, 0, item);
  if (top.length > limit) top.pop();
}

async function listGitFiles(root) {
  const repo = await inspectGitRepo(root);
  if (repo && !repo.repository) return [];
  const env = gitEnvironment();
  const args = ['--no-pager', '-c', 'core.fsmonitor=false', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'];
  const options = { cwd: root, windowsHide: true, timeout: 5000, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env };
  return withGitSlot(async () => {
    const command = await resolveGitCommand(env);
    try {
      const { stdout } = await exec(command, args, options);
      return stdout.split('\0').filter(Boolean);
    } catch (error) {
      if (error.code !== 'ENOENT' || command === 'git') throw error;
      clearGitCommandCache(command);
      const { stdout } = await exec('git', args, options);
      return stdout.split('\0').filter(Boolean);
    }
  });
}

async function projectFileList(root) {
  let files = [];
  try {
    files = await listGitFiles(root);
  } catch {
    // Git may be unavailable or fail for this folder; the directory walk can still find its files.
  }
  // A project inside an ignored repository subfolder also has an empty Git file list.
  if (!files.length) {
    let visited = 0;
    const walk = async relative => {
      // A subfolder that cannot be read (System Volume Information on a drive's root) or is gone by now hides only itself.
      const entries = await fs.readdir(path.join(root, relative), { withFileTypes: true }).catch(error => { if (!relative) throw error; return []; });
      entries.sort((a, b) => pathCollator.compare(a.name, b.name));
      for (const entry of entries) {
        if (visited >= WALK_LIMIT) return;
        visited++;
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { if (!skippedFolders.has(entry.name)) await walk(name); }
        else if (entry.isFile() || entry.isSymbolicLink()) files.push(name);
      }
    };
    await walk('');
  }
  const entries = new Map();
  for (const file of files) {
    if (hidden(file)) continue;
    // Git names a repository inside this one by its folder alone, with a slash at the end.
    if (!file.endsWith('/')) entries.set(file, { path: file, kind: 'file' });
    for (let index = file.lastIndexOf('/'); index > 0; index = file.lastIndexOf('/', index - 1)) {
      const directory = file.slice(0, index);
      if (entries.get(directory)?.kind === 'dir') break;
      entries.set(directory, { path: directory, kind: 'dir' });
    }
  }
  return { entries: [...entries.values()], top: null };
}

async function findFiles(project, query = '') {
  if (project.kind === 'ssh') return [];
  if (typeof query !== 'string') throw new Error('无效的文件搜索。');
  const root = path.resolve(project.path), key = project.id || root;
  let cached = fileLists.get(key);
  if (!cached || cached.root !== root || cached.expires <= Date.now()) {
    cached = { root, expires: Infinity, list: projectFileList(root) };
    fileLists.set(key, cached);
    const pending = cached;
    const forget = () => { if (fileLists.get(key) === pending) fileLists.delete(key); };
    void pending.list.then(() => {
      pending.expires = Date.now() + FILE_CACHE_MS;
      setTimeout(forget, FILE_CACHE_MS).unref();
    }, forget);
  }
  const data = await cached.list;
  const needle = query.toLowerCase();
  if (!needle) {
    if (!data.top) {
      const top = [];
      for (const entry of data.entries) insertTop(top, FIND_LIMIT, entry, comparePath);
      data.top = top;
    }
    return data.top.slice();
  }
  const top = [];
  for (const entry of data.entries) {
    const name = entry.path.toLowerCase(), basename = name.slice(name.lastIndexOf('/') + 1);
    let at = 0;
    for (let index = 0; index < name.length && at < needle.length; index++) { if (name[index] === needle[at]) at++; }
    if (at !== needle.length) continue;
    const rank = basename.startsWith(needle) ? 0 : basename.includes(needle) ? 1 : name.includes(needle) ? 2 : 3;
    insertTop(top, FIND_LIMIT, { entry, rank }, compareRanked);
  }
  return top.map(item => item.entry);
}

const PAGE_SIZE = 200;
const TEXT_PAGE_BYTES = 256 * 1024;
const IMAGE_TYPES = { '.png': 'image/png', '.apng': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.jpe': 'image/jpeg', '.jfif': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const VIDEO_TYPES = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.ogv': 'video/ogg', '.ogg': 'video/ogg', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo' };
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const fileRevision = stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

function imageTypeFromBytes(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 26 && bytes.toString('latin1', 0, 2) === 'BM') {
    const size = bytes.readUInt32LE(2), reserved = bytes.readUInt32LE(6), pixels = bytes.readUInt32LE(10), dib = bytes.readUInt32LE(14);
    if (!reserved && dib >= 12 && 14 + dib <= pixels && pixels < size) return 'image/bmp';
  }
  if (bytes.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0]))) return 'image/x-icon';
  if (bytes.toString('ascii', 4, 8) === 'ftyp' && /avif|avis/.test(bytes.toString('ascii', 8))) return 'image/avif';
  return null;
}

// UTF-32LE begins with UTF-16LE's mark and is no text this editor reads.
function textEncoding(head) {
  if (head.subarray(0, 4).equals(Buffer.from([0xff, 0xfe, 0, 0]))) return { encoding: 'utf-32le', bom: 4 };
  if (head[0] === 0xff && head[1] === 0xfe) return { encoding: 'utf-16le', bom: 2 };
  if (head[0] === 0xfe && head[1] === 0xff) return { encoding: 'utf-16be', bom: 2 };
  return { encoding: 'utf-8', bom: head.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0 };
}

function textKind(extension) {
  if (extension === '.html' || extension === '.htm') return 'html';
  return ['.md', '.markdown', '.mdown', '.mkd'].includes(extension) ? 'markdown' : 'text';
}

const OUTSIDE = '该链接指向项目目录之外，无法在此打开。';
function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

// On a Windows disk what follows a colon names a hidden stream of the file; anywhere else it is part of a name.
const namesStream = name => process.platform === 'win32' && name.includes(':');

function checkRelative(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length > 4096 || relativePath.includes('\0') || namesStream(relativePath)
    || path.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes('..')) {
    throw new Error('无效的项目文件路径。');
  }
}

async function resolveProjectPath(project, relativePath = '') {
  checkRelative(relativePath);
  const root = await fs.realpath(project.path);
  const candidate = await fs.realpath(path.resolve(root, relativePath));
  if (!isWithin(root, candidate)) throw new Error(OUTSIDE);
  return candidate;
}

async function listDirectory(project, relativePath = '', offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('无效的目录页码。');
  const resolved = await resolveProjectPath(project, relativePath);
  const files = await fs.readdir(resolved, { withFileTypes: true });
  files.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || collator.compare(a.name, b.name));
  const entries = files.slice(offset, offset + PAGE_SIZE).map(entry => ({
    name: entry.name,
    path: path.join(relativePath, entry.name).split(path.sep).join('/'),
    kind: entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'link' : 'file',
  }));
  return { path: relativePath, entries, total: files.length, nextOffset: offset + entries.length < files.length ? offset + entries.length : null };
}

function textPage(size, bom, encoding, byteStart, byteEnd, requestedEnd) {
  const startIndex = Math.max(0, Math.floor((byteStart - bom) / TEXT_PAGE_BYTES));
  const count = Math.max(startIndex + 1, Math.ceil((size - bom) / TEXT_PAGE_BYTES));
  const index = requestedEnd === size ? count - 1 : startIndex;
  return { index, count, byteStart, byteEnd, encoding, bom, pageBytes: TEXT_PAGE_BYTES };
}

function checkPageNumber(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('无效的文件页码。');
}

// Numbers address fixed jumps. Adjacent reads use exactly one edge of the displayed range.
function checkPageRequest(request) {
  if (typeof request === 'number') return checkPageNumber(request);
  const keys = request && typeof request === 'object' ? Object.keys(request) : [];
  if (keys.length !== 1 || !['byteStart', 'byteEnd'].includes(keys[0])) throw new Error('无效的文件页码。');
  checkPageNumber(request[keys[0]]);
}

function pageBounds(request, size, bom, encoding) {
  const align = value => encoding === 'utf-8' ? value : value + value % 2;
  const start = typeof request === 'number' ? bom + request * TEXT_PAGE_BYTES : Math.max(bom, align(request.byteStart ?? bom));
  // A stale start beyond a shortened file also asks for the page ending at EOF.
  if (request.byteEnd > bom || start >= size) {
    const end = start >= size ? size : Math.min(size, align(request.byteEnd));
    return { start: Math.max(bom, end - TEXT_PAGE_BYTES), end };
  }
  return { start, end: Math.min(size, start + TEXT_PAGE_BYTES) };
}

function splitsText(data, offset, encoding, keepCRLF = false) {
  const width = encoding === 'utf-8' ? 1 : 2;
  if (offset + width > data.length) return false;
  const unit = i => width === 1 ? data[i] : encoding === 'utf-16le' ? data.readUInt16LE(i) : data.readUInt16BE(i);
  const right = unit(offset);
  if (width === 1 && (right & 0xc0) === 0x80) return true;
  if (offset < width) return false;
  const left = unit(offset - width);
  return (keepCRLF && left === 13 && right === 10) || (left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff);
}

// What the versions last read or written here hold, by their revision, to tell a file whose times alone changed. A longer one than a save takes is not kept.
const loaded = new Map(), LOADED_LIMIT = 500;
function remember(revision, digest) {
  if (!digest) return;
  loaded.delete(revision); loaded.set(revision, digest);
  if (loaded.size > LOADED_LIMIT) loaded.delete(loaded.keys().next().value);
}

async function digestOf(handle, size) {
  if (size > LOCKED_BYTES) return null;
  const bytes = Buffer.alloc(size);
  for (let at = 0; at < size;) {
    const { bytesRead } = await handle.read(bytes, at, size - at, at);
    if (!bytesRead) return null;
    at += bytesRead;
  }
  return createHash('sha256').update(bytes).digest('hex');
}

// The revision given, or the one the file has now where it still holds what that version held.
async function currentRevision(file, revision) {
  const [version] = revision.split('#'), held = loaded.get(version);
  if (!held) return revision;
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat(), now = fileRevision(stat);
    if (now === version || !stat.isFile() || stat.size !== Number(version.split(':')[2])) return revision;
    if (!loaded.has(now)) {
      const digest = await digestOf(handle, stat.size);
      if (fileRevision(await handle.stat()) !== now) return revision;
      remember(now, digest);
    }
    return loaded.get(now) === held ? now + revision.slice(version.length) : revision;
  } finally { await handle.close(); }
}

// Whether the file still is the one a read or save answered with this revision for: by its size and times, and by its content where only the times differ.
async function projectFileState(project, relativePath, revision) {
  const file = await resolveProjectPath(project, relativePath), stat = await fs.stat(file);
  if (!stat.isFile()) return 'missing';
  const version = fileRevision(stat);
  if (version === revision.split('#')[0]) return 'same';
  return (await currentRevision(file, revision)).split('#')[0] === version ? 'same' : 'changed';
}

// What a file is shown as, by its name and first bytes: a kind without text, or the encoding its text is in.
function shownAs(relativePath, head) {
  const extension = path.extname(relativePath).toLowerCase(), imageType = imageTypeFromBytes(head) || IMAGE_TYPES[extension];
  if (imageType) return { kind: 'image', mimeType: imageType };
  if (VIDEO_TYPES[extension]) return { kind: 'video', mimeType: VIDEO_TYPES[extension] };
  const text = textEncoding(head);
  return text.encoding === 'utf-32le' ? { kind: 'unsupported', reason: '暂不支持此文件的文本编码。' } : text;
}

// The part of a text that request names. bytes: the file's from readStart on, a character past both ends of the part where there is one.
function textPart(base, { encoding, bom }, bytes, readStart, request) {
  const { start, end } = pageBounds(request, base.size, bom, encoding);
  const boundary = (position, anchor) => {
    const offset = Math.min(bytes.length, position - readStart), width = encoding === 'utf-8' ? 1 : 2;
    // Keep an exact edge even inside CRLF. A fixed jump or stale offset can fall inside a character.
    if (position === anchor && !splitsText(bytes, offset, encoding)) return offset;
    const split = i => splitsText(bytes, i, encoding, true);
    let aligned = offset;
    while (split(aligned)) aligned += width;
    // Keep the last character on the last numbered page if moving past it would empty that page.
    if (aligned > offset && readStart + aligned === base.size && position !== request.byteEnd) {
      aligned = offset;
      while (aligned > 0 && split(aligned)) aligned -= width;
    }
    return aligned;
  };
  const byteStart = boundary(start, request.byteStart), byteEnd = boundary(end, request.byteEnd), data = bytes.subarray(byteStart, byteEnd);
  if (encoding === 'utf-8' && data.includes(0)) return { ...base, kind: 'unsupported', reason: '二进制文件不支持文本预览。' };
  try {
    const content = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(data);
    if (content.includes('\0')) return { ...base, kind: 'unsupported', reason: '二进制文件不支持文本预览。' };
    const page = textPage(base.size, bom, encoding, readStart + byteStart, readStart + byteEnd, request.byteEnd);
    const revision = rangeRevision(base.revision, page.byteStart, page.byteEnd, content.includes('\r\n'));
    return { ...base, revision, kind: textKind(path.extname(base.path).toLowerCase()), content, page };
  } catch {
    return { ...base, kind: 'unsupported', reason: '暂不支持此文件的文本编码。' };
  }
}

async function readProjectFile(project, relativePath, request = 0) {
  if (!relativePath) throw new Error('请选择一个文件。');
  checkPageRequest(request);
  const resolved = await resolveProjectPath(project, relativePath);
  const handle = await fs.open(resolved, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('只能预览普通文件。');
    const base = { path: relativePath, name: path.basename(relativePath), size: stat.size, modifiedAt: stat.mtimeMs, revision: fileRevision(stat) };
    const signature = Buffer.alloc(Math.min(stat.size, 64));
    await handle.read(signature, 0, signature.length, 0);
    const shown = shownAs(relativePath, signature);
    if (shown.kind) return { ...base, ...shown };
    const { encoding, bom } = shown, { start, end } = pageBounds(request, stat.size, bom, encoding);
    const readStart = Math.max(bom, start - 4);
    // Reads stay bounded even for multi-gigabyte files or files growing live.
    const buffer = Buffer.alloc(Math.max(0, Math.min(stat.size, end + 4) - readStart));
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, readStart + bytesRead);
      if (!chunk.bytesRead) break;
      bytesRead += chunk.bytesRead;
    }
    const digest = await digestOf(handle, stat.size);
    if (fileRevision(await handle.stat()) !== base.revision) throw new Error(CHANGED);
    remember(base.revision, digest);
    const part = textPart(base, shown, buffer.subarray(0, bytesRead), readStart, request);
    return part.page && !await canWrite(resolved) ? { ...part, readOnly: true } : part;
  } finally { await handle.close(); }
}

const CHANGED = '文件已被其他程序修改，请选择保留哪一份。';
// Reads and saves bind the next edit to these exact bytes, independently of the displayed page number.
const LOCKED = /^([^#]+)#(\d+)-(\d+)-([01])$/;
// The most a range can hold and still be saved again; a server's worker has the same limit, for a whole file it replaces too.
const LOCKED_BYTES = 4 * 1024 * 1024;
// crlf: each \n of the text sent back stands for \r\n. A caller whose text has the file's own breaks, where they are mixed, sends 0: it is written as sent.
const rangeRevision = (revision, start, end, crlf) => `${revision}#${start}-${end}-${crlf ? 1 : 0}`;

// A file just written with these bytes, as reading its beginning answers it.
function writtenPreview(relativePath, bytes, revision) {
  const base = { path: relativePath, name: path.basename(relativePath), size: bytes.length, modifiedAt: Date.now(), revision }, shown = shownAs(relativePath, bytes.subarray(0, 64));
  return shown.kind ? { ...base, ...shown } : textPart(base, shown, bytes.subarray(shown.bom), shown.bom, 0);
}

async function lockedRange(project, relativePath, revision) {
  const match = LOCKED.exec(revision);
  if (!match) return null;
  const byteStart = Number(match[2]), byteEnd = Number(match[3]);
  const handle = await fs.open(await resolveProjectPath(project, relativePath), 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || fileRevision(stat) !== match[1]) throw new Error(CHANGED);
    const head = Buffer.alloc(Math.min(stat.size, 64));
    await handle.read(head, 0, head.length, 0);
    const extension = path.extname(relativePath).toLowerCase();
    if (imageTypeFromBytes(head) || IMAGE_TYPES[extension] || VIDEO_TYPES[extension]) throw new Error('此文件不支持文本编辑。');
    const { encoding, bom } = textEncoding(head);
    if (encoding === 'utf-32le') throw new Error('此文件不支持文本编辑。');
    const unit = encoding === 'utf-8' ? 1 : 2;
    // A first page saved with U+FEFF typed at its start now begins with a UTF-8 BOM that is part of the written range.
    const first = encoding === 'utf-8' && byteStart === 0 ? 0 : bom;
    if (!Number.isSafeInteger(byteEnd) || byteStart < first || byteEnd < byteStart || byteEnd > stat.size || byteEnd - byteStart > LOCKED_BYTES
      || (byteStart - bom) % unit || (byteEnd - byteStart) % unit) throw new Error('请重新读取文件后编辑。');
    // Inspect the units on both sides even for an empty insertion, which always decodes on its own.
    const from = Math.max(0, byteStart - unit), start = byteStart - from, end = byteEnd - from;
    const buffer = Buffer.alloc(Math.min(stat.size, byteEnd + unit) - from);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
    if (bytesRead !== buffer.length || splitsText(buffer, start, encoding) || splitsText(buffer, end, encoding)) throw new Error('请重新读取文件后编辑。');
    const data = buffer.subarray(start, end);
    try {
      if (new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(data).includes('\0')) throw new Error('not text');
    } catch { throw new Error('请重新读取文件后编辑。'); }
    return { kind: textKind(extension), revision: match[1], crlf: match[4] === '1', page: { byteStart, byteEnd, encoding } };
  } finally { await handle.close(); }
}

// The most text one save takes, counted as sent and as the file gets it: a longer part could not be saved a second time.
function checkEditSize(bytes) {
  if (bytes > LOCKED_BYTES) throw new Error('这次保存的内容超过 4 MB，没有保存，文件没有改动，你的内容还在编辑器里。请删减一些，或分几次保存。');
}

const SERVER_CODES = { 1: 'EPERM', 2: 'ENOENT', 13: 'EACCES', 16: 'EBUSY', 17: 'EEXIST', 20: 'ENOTDIR', 28: 'ENOSPC', 30: 'EROFS', 36: 'ENAMETOOLONG' };
const NOT_FOUND = '未找到此路径。', DENIED = '文件或文件夹正被其他程序占用，或没有权限，没有完成。请关闭正在使用它的程序后再试。';
const REFUSALS = { EEXIST: '已存在同名文件。', ENOENT: NOT_FOUND, ENOTDIR: NOT_FOUND, EPERM: DENIED, EACCES: DENIED, EBUSY: DENIED, ENOSPC: '磁盘已满，没有完成。',
  EROFS: '所在的磁盘是只读的，没有完成。', ENAMETOOLONG: '文件名或路径太长，请换短一些的。' };
// What this computer or a server refused on a file or folder, in words, with its code and without the full path. A server's worker tells the number: [Errno 17].
function fileRefusal(error) {
  const number = /^\[Errno (\d+)\]/.exec(error?.message)?.[1], code = number ? SERVER_CODES[number] : error?.code;
  // A helper program that is missing says nothing of the file.
  if (!Object.hasOwn(REFUSALS, code) || error.syscall?.startsWith('spawn')) return error;
  const words = number && REFUSALS[code] === DENIED ? '你在服务器上没有权限操作这个文件或文件夹，或它正被占用，没有完成。' : REFUSALS[code];
  return Object.assign(new Error(words), { code, ...(error.remoteError && { remoteError: true }) });
}
const inWords = promise => promise.catch(error => { throw fileRefusal(error); });

const canWrite = file => fs.access(file, fs.constants.W_OK).then(() => true, () => false);

// What a write the system refused means, in words. Nothing was written: the text is still in the editor.
async function plainRefusal(error, project, relativePath) {
  if (error.code === 'ENOENT') return Object.assign(new Error('文件已被删除或改名，没有保存。'), { code: error.code });
  if (error.code === 'ENOSPC') return new Error('磁盘已满，没有保存。');
  if (!['EPERM', 'EACCES', 'EROFS', 'EBUSY'].includes(error.code)) return error;
  const file = await resolveProjectPath(project, relativePath).catch(() => null);
  return new Error(error.code === 'EROFS' || file && !await canWrite(file) ? '这个文件是只读的，没有保存。请先在系统里取消只读，再保存一次。'
    : '文件正被其他程序占用，或没有写入权限，没有保存。请稍后再试。');
}

// The hidden file a save fills beside the one it is for. Its name tells which that is and how long the finished text is, for one a crash leaves behind.
const nameId = file => createHash('sha256').update(path.basename(file)).digest('hex').slice(0, 16);
const temporaryBeside = (file, size) => path.join(path.dirname(file), `.agentrix-edit-${nameId(file)}-${size}-${randomUUID()}.tmp`);
// Such a name, a server's too, or one of an earlier version, which tells neither.
const LEFTOVER = /^\.agentrix-edit-(?:([0-9a-f]{16})-(\d+)-[0-9a-z_-]{8,36}\.tmp|[0-9a-f-]{36}\.tmp|[0-9a-f]{16}|[0-9a-z_]{8})$/;
// No save runs for a day.
const LEFTOVER_MS = 24 * 60 * 60_000;
const isOurs = stat => stat.isFile() && (!process.getuid || stat.uid === process.getuid());

// Whether the file begins with all that the left one holds, so that nothing is lost with it.
async function isStartOf(left, size, file) {
  if (!size) return true;
  if ((await fs.stat(file)).size < size) return false;
  const [one, other] = [left, file].map(name => createReadStream(name, { end: size - 1 })), rest = other[Symbol.asyncIterator]();
  try {
    let held = Buffer.alloc(0), read = 0;
    for await (const part of one) {
      while (held.length < part.length) { const { value, done } = await rest.next(); if (done) return false; held = Buffer.concat([held, value]); }
      if (!held.subarray(0, part.length).equals(part)) return false;
      held = held.subarray(part.length); read += part.length;
    }
    return read === size;
  } finally { one.destroy(); other.destroy(); }
}

async function dropLeftover(project, { path: relativePath, revision }) {
  const file = await resolveProjectPath(project, relativePath);
  if (LEFTOVER.exec(path.basename(file))?.[1] && fileRevision(await fs.lstat(file)) === revision) await removeTemporary(file);
}

// What saves of this file that a crash cut off left beside it a day ago or earlier. One whose text the file holds goes; those with a finished text it does not
// hold are answered, to be kept elsewhere before they go (dropLeftover). One cut off in the middle, or of an earlier version, stays: whose text it is cannot be
// told. Looking at such a hidden file itself takes nothing away.
async function editLeftovers(project, relativePath) {
  const root = await fs.realpath(project.path), file = await resolveProjectPath(project, relativePath), finished = [];
  if (LEFTOVER.test(path.basename(file))) return finished;
  for (const name of await fs.readdir(path.dirname(file))) {
    const match = LEFTOVER.exec(name);
    if (match?.[1] !== nameId(file)) continue;
    const left = path.join(path.dirname(file), name), stat = await fs.lstat(left).catch(() => null);
    if (!stat || !isOurs(stat) || Date.now() - Math.max(stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs) <= LEFTOVER_MS) continue;
    const found = { path: path.relative(root, left).split(path.sep).join('/'), revision: fileRevision(stat) };
    if (await isStartOf(left, stat.size, file).catch(() => false)) await dropLeftover(project, found).catch(() => {});
    else if (Number(match[2]) === stat.size) finished.push(found);
  }
  return finished;
}

// An empty file beside the one it will replace, with the same attributes and mode. size: how long it gets.
async function openBeside(resolved, stat, size) {
  const temporary = temporaryBeside(resolved, size);
  if (process.platform !== 'win32') return { temporary, destination: await fs.open(temporary, 'wx', stat.mode) };
  // Windows' own copy brings the attributes (hidden, system) that a new file lacks; emptied, it takes the text as a new one does.
  try {
    await fs.copyFile(resolved, temporary, fs.constants.COPYFILE_EXCL);
    const destination = await fs.open(temporary, 'r+');
    try { await destination.truncate(); } catch (error) { await destination.close(); throw error; }
    return { temporary, destination };
  } catch (error) { await removeTemporary(temporary); throw error; }
}
const removeTemporary = file => fs.unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });

// The finished file takes the place of the one with this revision, and of no other.
async function putInPlace(temporary, resolved, expected, keepAccess) {
  // A disk or share that takes no permissions still takes the text.
  await keepAccess(resolved, temporary).catch(() => {});
  // On Windows a scanner or indexer can hold the file for a moment and refuse the replacement (EPERM/EACCES/EBUSY).
  // Try again a few times within about 2.6 s, checking each time that nobody else has changed the file meanwhile.
  for (let attempt = 0; ; attempt++) {
    if (fileRevision(await fs.stat(resolved)) !== expected) throw changed('文件已被其他程序修改，本次保存已取消。');
    try { await fs.rename(temporary, resolved); break; }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 8) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min((attempt + 1) * 100, 400)));
    }
  }
}

const changed = (message = CHANGED) => Object.assign(new Error(message), { code: 'CHANGED' });
const contents = from => typeof from === 'string' ? createReadStream(from) : from;
const lengthOf = async from => typeof from === 'string' ? (await fs.stat(from)).size : from.length;

// The whole file with this revision replaced by from: bytes, or the path of a file that holds them. Any other version there is left alone (code CHANGED).
async function replaceProjectFile(project, relativePath, expected, from, keepAccess = async () => {}) {
  try {
    const resolved = await resolveProjectPath(project, relativePath), stat = await fs.stat(resolved);
    if (!stat.isFile() || fileRevision(stat) !== expected) throw changed();
    await fs.access(resolved, fs.constants.W_OK);
    const { temporary, destination } = await openBeside(resolved, stat, await lengthOf(from));
    try {
      try { await destination.writeFile(contents(from)); await keepAccessRights(destination, stat); await destination.sync(); } finally { await destination.close(); }
      await putInPlace(temporary, resolved, expected, keepAccess);
    } finally { await removeTemporary(temporary); }
  } catch (error) { throw error.code === 'ENOENT' ? changed() : await plainRefusal(error, project, relativePath); }
}

// EISDIR: how Node reports Windows' refusal on FAT32 and exFAT.
const NO_LINKS = new Set(['EISDIR', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'EXDEV', 'ENOSYS']);
// The file put back at a name nothing stands at now, in its folder, which is made again too. A file there by now is left alone (code CHANGED).
// It is written beside its place and appears there whole. mode: the permissions it had; on Windows it takes its folder's.
async function createProjectFile(project, relativePath, from, mode) {
  checkRelative(relativePath);
  const root = await fs.realpath(project.path), target = path.resolve(root, relativePath);
  if (target === root) throw new Error('无效的项目文件路径。');
  const nearest = async folder => fs.realpath(folder).catch(error => { if (error.code !== 'ENOENT') throw error; return nearest(path.dirname(folder)); });
  try {
    if (!isWithin(root, await nearest(path.dirname(target)))) throw new Error(OUTSIDE);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const temporary = temporaryBeside(target, await lengthOf(from)), handle = await fs.open(temporary, 'wx');
    try {
      try {
        await handle.writeFile(contents(from));
        if (mode !== undefined && process.platform !== 'win32') await handle.chmod(mode);
        await handle.sync();
      } finally { await handle.close(); }
      // A link never takes the place of a file made there meanwhile; a disk without links gets a copy that does not either.
      await fs.link(temporary, target).catch(error => { if (!NO_LINKS.has(error.code)) throw error; return fs.copyFile(temporary, target, fs.constants.COPYFILE_EXCL); });
    } finally { await removeTemporary(temporary); }
  } catch (error) { throw error.code === 'EEXIST' ? changed() : await plainRefusal(error, project, relativePath); }
}

// keepAccess(from, to) gives the new file the permissions of the one it replaces, where creating it with the same mode does not.
// A save puts a new file in the old one's place: it stays with the same user and group as far as the account may, with the same permissions.
async function keepAccessRights(handle, stat) {
  await handle.chown(stat.uid, stat.gid).catch(() => handle.chown(-1, stat.gid)).catch(() => {});
  await handle.chmod(stat.mode);
}

async function saveProjectFile(project, relativePath, ...rest) {
  try { return await saveRange(project, relativePath, ...rest); }
  catch (error) { throw await plainRefusal(error, project, relativePath); }
}

async function saveRange(project, relativePath, pageIndex, revision, content, keepAccess = async () => {}) {
  if (typeof content !== 'string') throw new Error('此文件不支持文本编辑。');
  checkEditSize(Buffer.byteLength(content, 'utf8'));
  if (typeof revision !== 'string') throw new Error('请重新读取文件后编辑。');
  checkPageNumber(pageIndex);
  revision = await currentRevision(await resolveProjectPath(project, relativePath), revision);
  const locked = await lockedRange(project, relativePath, revision);
  // Older callers sent only a file revision for a fixed page.
  const preview = locked || await readProjectFile(project, relativePath, pageIndex);
  if (!['text', 'html', 'markdown'].includes(preview.kind) || content.includes('\0')) throw new Error('此文件不支持文本编辑。');
  const expected = locked ? locked.revision : revision;
  if (!locked && preview.revision.split('#')[0] !== expected) throw new Error(CHANGED);
  const resolved = await resolveProjectPath(project, relativePath);
  // The editor holds each line break as \n: a file with one kind of them gets that kind back here.
  const crlf = locked ? locked.crlf : preview.content.includes('\r\n');
  const normalized = crlf ? content.replace(/\r?\n/g, '\r\n') : content;
  const { byteStart, byteEnd, encoding } = preview.page;
  let source = await fs.open(resolved, 'r+');
  let temporary, destination, written, bom;
  try {
    const stat = await source.stat();
    if (fileRevision(stat) !== expected) throw changed();
    const head = Buffer.alloc(Math.min(stat.size, 3)), tail = Buffer.alloc(Math.max(0, Math.min(stat.size - byteEnd, 3)));
    await source.read(head, 0, head.length, 0);
    await source.read(tail, 0, tail.length, byteEnd);
    const bytes = Buffer.from(normalized, encoding === 'utf-8' ? 'utf8' : 'utf16le');
    checkEditSize(bytes.length);
    if (encoding === 'utf-16be') bytes.swap16();
    // The BOM of the file as written: text saved at the start of the file can add or remove one.
    bom = textEncoding(Buffer.concat([head.subarray(0, byteStart), bytes, tail]).subarray(0, 3)).bom;
    ({ temporary, destination } = await openBeside(resolved, stat, stat.size - (byteEnd - byteStart) + bytes.length));
    const digest = createHash('sha256'), write = async part => { await destination.writeFile(part); digest.update(part); };
    const copyRange = async (start, end) => {
      const buffer = Buffer.alloc(65536);
      for (let offset = start; offset < end;) {
        const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, end - offset), offset);
        if (!bytesRead) throw changed();
        await write(buffer.subarray(0, bytesRead)); offset += bytesRead;
      }
    };
    await copyRange(0, byteStart);
    await write(bytes);
    await copyRange(byteEnd, stat.size);
    await keepAccessRights(destination, stat); await destination.sync();
    written = { stat: await destination.stat(), byteEnd: byteStart + bytes.length, digest: digest.digest('hex') };
    await destination.close(); destination = null;
    await source.close(); source = null;
    await putInPlace(temporary, resolved, expected, keepAccess);
  } finally {
    await source?.close(); await destination?.close();
    if (temporary) await removeTemporary(temporary);
  }
  const after = await fs.stat(resolved);
  // Another program replaced the file right after this save: it is read again, without a written range to keep.
  if (after.ino !== written.stat.ino || after.size !== written.stat.size || after.mtimeMs !== written.stat.mtimeMs) return readProjectFile(project, relativePath, { byteStart });
  const current = fileRevision(after);
  if (after.size <= LOCKED_BYTES) remember(current, written.digest);
  return { path: relativePath, name: path.basename(relativePath), size: after.size, modifiedAt: after.mtimeMs,
    revision: rangeRevision(current, byteStart, written.byteEnd, crlf), kind: preview.kind, content: normalized,
    page: textPage(after.size, bom, encoding, byteStart, written.byteEnd) };
}

module.exports = { findFiles, listDirectory, readProjectFile, projectFileState, saveProjectFile, writtenPreview, plainRefusal, inWords, checkEditSize, namesStream, NOT_FOUND,
  replaceProjectFile, createProjectFile, editLeftovers, dropLeftover, resolveProjectPath,
  fileRevision, changed, textEncoding, splitsText, IMAGE_TYPES, VIDEO_TYPES, TEXT_PAGE_BYTES, LOCKED_BYTES };
