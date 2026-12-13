// Verified, resumable downloads and safe extraction of the voice engines' archives (npm .tgz, llama.cpp .zip and
// .tar.gz). Only Node built-ins: an archive never writes outside its folder, and nothing unverified is installed.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { gunzip, inflateRawSync } = require('node:zlib');
const { promisify } = require('node:util');

const unzip = promisify(gunzip);
const INVALID_FORMAT = '语音引擎压缩包格式无效。';
const UNSAFE_PATH = '语音引擎压缩包包含不安全路径。';
// llama.cpp archives: only the server and the shared libraries it loads; other tools' own libraries are left out.
const LLAMA_FILE = /^(?:llama-server(?:\.exe)?|[\w.+-]+\.(?:dll|dylib|so(?:\.\d+)*))$/;
const OTHER_TOOL = /^(?:lib)?llama-(?!server-impl)[\w-]+-impl\./;
const keepLlamaFile = name => LLAMA_FILE.test(name) && !OTHER_TOOL.test(name);

async function digest(filename, algorithm = 'sha256') {
  const hash = createHash(algorithm);
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  return hash.digest(algorithm === 'sha512' ? 'base64' : 'hex');
}
async function verified(asset, filename) { return asset.integrity ? `sha512-${await digest(filename, 'sha512')}` === asset.integrity : await digest(filename) === asset.sha256; }

async function downloadFrom(url, asset, filename, fetcher, signal, progress) {
  const partial = filename + '.partial';
  let offset = 0;
  try { offset = (await fsp.stat(partial)).size; } catch { }
  if (offset > asset.size) { await fsp.unlink(partial); offset = 0; }
  if (offset < asset.size) {
    const response = await fetcher(url, { headers: offset ? { Range: `bytes=${offset}-` } : {}, signal });
    if (!response.ok || !response.body) throw new Error(`下载失败（HTTP ${response.status}），请检查网络后重试。`);
    if (response.status === 206) { if (!response.headers.get('content-range')?.startsWith(`bytes ${offset}-`)) throw new Error('下载续传响应无效，请重试。'); }
    else offset = 0;
    const file = await fsp.open(partial, offset ? 'a' : 'w');
    try {
      for await (const value of response.body) {
        if (signal.aborted) throw new Error('下载已暂停。');
        if (offset + value.length > asset.size) throw new Error('下载文件大小不正确。');
        await file.writeFile(value); offset += value.length; progress(offset);
      }
    } finally { await file.close(); }
  }
  if (offset !== asset.size) throw new Error('下载中断，稍后会自动继续。');
  if (!await verified(asset, partial)) { await fsp.unlink(partial); throw new Error('下载文件校验失败，请重试。'); }
  await fsp.rename(partial, filename);
}

// Tries each mirror in turn. A partial file is shared between mirrors because every mirror
// serves identical bytes, and the pinned checksum rejects anything that is not.
async function downloadAsset(asset, filename, fetcher, signal, progress) {
  await fsp.mkdir(path.dirname(filename), { recursive: true });
  try { if ((await fsp.stat(filename)).size === asset.size && await verified(asset, filename)) { progress(asset.size); return; } } catch { }
  let failure;
  for (const url of asset.urls || [asset.url]) {
    if (signal.aborted) break;
    try { return await downloadFrom(url, asset, filename, fetcher, signal, progress); }
    catch (error) { failure = error; }
  }
  throw failure || new Error('下载已暂停。');
}

const unsafeName = name => !name || name.startsWith('/') || /[\\:]/.test(name) || name.split('/').includes('..');

// The entries of an uncompressed POSIX (ustar) or GNU tar, each checked for format and path safety.
function* tarEntries(tar, signal) {
  for (let offset = 0; offset < tar.length;) {
    signal?.throwIfAborted();
    if (offset + 512 > tar.length) throw new Error('语音引擎压缩包不完整。');
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) return;
    const field = (start, length) => header.subarray(start, start + length).toString('utf8').split('\0', 1)[0];
    const number = (start, length) => {
      const value = field(start, length).trim();
      if (!/^[0-7]+$/.test(value)) throw new Error(INVALID_FORMAT);
      const parsed = parseInt(value, 8);
      if (!Number.isSafeInteger(parsed)) throw new Error(INVALID_FORMAT);
      return parsed;
    };
    const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    const magic = field(257, 6);
    if (!/^ustar ?$/.test(magic) || checksum !== number(148, 8)) throw new Error(INVALID_FORMAT);
    // Only POSIX ustar has a name prefix; the old GNU header keeps other fields there.
    const name = [magic === 'ustar' ? field(345, 155) : '', field(0, 100)].filter(Boolean).join('/');
    if (unsafeName(name)) throw new Error(UNSAFE_PATH);
    const size = number(124, 12), type = field(156, 1), next = offset + 512 + Math.ceil(size / 512) * 512;
    if (next > tar.length || !['', '0', '2', '5'].includes(type)) throw new Error(INVALID_FORMAT);
    const link = type === '2' ? field(157, 100) : null;
    if (type === '2' && unsafeName(link)) throw new Error(UNSAFE_PATH);
    yield { name, type, mode: number(100, 8) & 0o777, data: tar.subarray(offset + 512, offset + 512 + size), link };
    offset = next;
  }
}

// An npm package tarball: everything under package/, links created last so no file entry writes through one.
async function extractTarball(filename, directory, signal, keep = () => true) {
  const links = [];
  for (const { name, type, mode, data, link } of tarEntries(await unzip(await fsp.readFile(filename)), signal)) {
    if (!/^package(?:\/|$)/.test(name)) throw new Error(UNSAFE_PATH);
    const relative = name.replace(/^package\/?/, ''), target = path.join(directory, relative);
    if (type === '2') { if (relative && keep(relative)) links.push({ target, link }); }
    else if (type === '5') await fsp.mkdir(target, { recursive: true, mode });
    else if (relative && keep(relative)) {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, data, { flag: 'wx', mode });
      await fsp.chmod(target, mode);
    }
  }
  for (const { target, link } of links) {
    signal?.throwIfAborted();
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.symlink(link, target);
  }
}

// The entries of a ZIP archive (stored or deflated, no ZIP64, no encryption); symbolic links are refused.
function zipEntries(zip) {
  let end = -1;
  for (let index = zip.length - 22; index >= Math.max(0, zip.length - 65557); index--) if (zip.readUInt32LE(index) === 0x06054b50) { end = index; break; }
  if (end < 0) throw new Error(INVALID_FORMAT);
  const count = zip.readUInt16LE(end + 10), entries = [];
  let offset = zip.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff) throw new Error(INVALID_FORMAT);
  for (let index = 0; index < count; index++) {
    if (offset + 46 > zip.length || zip.readUInt32LE(offset) !== 0x02014b50) throw new Error(INVALID_FORMAT);
    const flags = zip.readUInt16LE(offset + 8), method = zip.readUInt16LE(offset + 10), packed = zip.readUInt32LE(offset + 20), size = zip.readUInt32LE(offset + 24);
    const nameLength = zip.readUInt16LE(offset + 28), skip = nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
    const attributes = zip.readUInt32LE(offset + 38) >>> 16, local = zip.readUInt32LE(offset + 42), unix = zip[offset + 5] === 3;
    const name = zip.toString('utf8', offset + 46, offset + 46 + nameLength);
    if (flags & 1 || ![0, 8].includes(method) || packed === 0xffffffff || size === 0xffffffff) throw new Error(INVALID_FORMAT);
    if (unsafeName(name) || (unix && (attributes & 0o170000) === 0o120000)) throw new Error(UNSAFE_PATH);
    entries.push({ name, method, packed, size, local, mode: unix && attributes & 0o777 ? attributes & 0o777 : 0o755 });
    offset += 46 + skip;
  }
  return entries;
}

function zipData(zip, { method, packed, size, local }) {
  if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) throw new Error(INVALID_FORMAT);
  const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
  if (start + packed > zip.length) throw new Error(INVALID_FORMAT);
  const data = method === 0 ? zip.subarray(start, start + packed) : inflateRawSync(zip.subarray(start, start + packed), { maxOutputLength: Math.max(1, size) });
  if (data.length !== size) throw new Error(INVALID_FORMAT);
  return data;
}

async function writeFlat(directory, name, data, mode) {
  await fsp.writeFile(path.join(directory, name), data, { flag: 'wx', mode });
  await fsp.chmod(path.join(directory, name), mode);
}

// A llama.cpp release archive: the server and its libraries, flattened into directory. A link may only name a kept
// file beside it, so nothing points outside the folder.
async function extractLlamaArchive(filename, directory, signal) {
  await fsp.mkdir(directory, { recursive: true });
  const bytes = await fsp.readFile(filename);
  if (filename.endsWith('.zip')) {
    for (const entry of zipEntries(bytes)) {
      signal?.throwIfAborted();
      const base = path.posix.basename(entry.name);
      if (!entry.name.endsWith('/') && keepLlamaFile(base)) await writeFlat(directory, base, zipData(bytes, entry), entry.mode);
    }
    return;
  }
  const links = [];
  for (const { name, type, mode, data, link } of tarEntries(await unzip(bytes), signal)) {
    const base = path.posix.basename(name);
    if (type === '5' || !keepLlamaFile(base)) continue;
    if (type !== '2') { await writeFlat(directory, base, data, mode); continue; }
    if (link.includes('/') || !keepLlamaFile(link)) throw new Error(UNSAFE_PATH);
    links.push({ target: path.join(directory, base), link });
  }
  for (const { target, link } of links) { signal?.throwIfAborted(); await fsp.symlink(link, target); }
}

module.exports = { digest, verified, downloadAsset, extractTarball, extractLlamaArchive, keepLlamaFile, zipEntries };
