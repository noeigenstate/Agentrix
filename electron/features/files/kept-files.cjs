// The versions of a file that were given up: replaced on disk by the owner's text, or the owner's text given up for the one on disk. Each is a file of its own
// in the app's folder, named after the file it is of, when it was kept, whose text it is and what it holds, so there is no list that can fall out of step.
// Keeping one only ever adds. A version goes when it is 30 days old and for no other reason: a write that failed, was cut off or is in doubt leaves them all.
const fs = require('node:fs/promises');
const { createReadStream, renameSync } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { retryFileOperation } = require('../../file-retry.cjs');
const { replaceProjectFile, createProjectFile, resolveProjectPath, fileRevision, changed, LOCKED_BYTES } = require('../../project-files.cjs');

const KEPT_MS = 30 * 24 * 60 * 60_000;
const REMOTE_BYTES = 4 * 1024 * 1024, REMOTE_CHUNK = 256 * 1024;
const TEXT_TOO_LARGE = '你的内容超过 4 MB，放不进保留的版本，所以什么都没有改，内容还在编辑器里。请删减一些再选。';
const TOO_LARGE = '服务器上现在的这份文件超过 4 MB，放不进保留的版本，所以没有替换。';
const UNSURE = '连接中断，不能确定有没有写进去。两份内容都还在，重新连接后会再核对。';
const REMOTE_MISSING = /^\[Errno (2|20)\]/;
// <file>-<when>-<whose>-<what it holds>.bin; a copy still being written ends in .tmp and carries its time as well, as a copied file keeps an old one on Windows.
const VERSION = /^([0-9a-f]{32})-(\d+)-(mine|disk)-([0-9a-f]{64})\.bin$/, STORED = /^[0-9a-f]{32}-(\d+)-[\w-]+\.(?:bin|tmp)$/;

// The owner's whole text as the file's bytes, at most what the editor can save again and a server takes.
function textBytes(text) {
  const { content, encoding, bom, crlf } = text ?? {};
  if (typeof content !== 'string' || content.includes('\0') || !['utf-8', 'utf-16le', 'utf-16be'].includes(encoding)) throw new Error('此文件不支持文本编辑。');
  const full = (bom ? '\ufeff' : '') + (crlf ? content.replace(/\r?\n/g, '\r\n') : content);
  const bytes = Buffer.from(full, encoding === 'utf-8' ? 'utf8' : 'utf16le');
  if (bytes.length > LOCKED_BYTES) throw new Error(TEXT_TOO_LARGE);
  return encoding === 'utf-16be' ? bytes.swap16() : bytes;
}

// from: bytes, or the path of a file that holds them.
async function digest(from) {
  const hash = createHash('sha256');
  if (typeof from !== 'string') return hash.update(from).digest('hex');
  for await (const chunk of createReadStream(from)) hash.update(chunk);
  return hash.digest('hex');
}

// A file as the versions need it. look: the version there now, null for none, an error when that cannot be told. copy: the bytes of exactly this version.
// mode: the permissions the file had, for one that is made again.
const localDisk = (project, relative, { mode, keepAccess } = {}) => {
  const look = async () => {
    try { const stat = await fs.stat(await resolveProjectPath(project, relative)); return { revision: fileRevision(stat), size: stat.size }; }
    catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null; throw error; }
  };
  return {
    look,
    digest: async () => digest(await resolveProjectPath(project, relative)),
    async copy(expected, target) {
      const same = async () => { if ((await look())?.revision !== expected) throw changed(); };
      await same(); await fs.copyFile(await resolveProjectPath(project, relative), target, fs.constants.COPYFILE_EXCL); await same();
      await fs.chmod(target, 0o600);
    },
    replace: (expected, from) => replaceProjectFile(project, relative, expected, from, keepAccess),
    create: from => createProjectFile(project, relative, from, mode),
  };
};

// The same over SSH. The new file goes over in parts beside the old one, and the server puts it in place at the end, only over the version it was started for.
const remoteDisk = (remote, relative, mode = null) => {
  const look = async () => {
    try { const { revision, size } = await remote.request('stat', { path: relative }); return { revision, size }; }
    catch (error) { if (REMOTE_MISSING.test(error.message)) return null; throw error; }
  };
  const read = async expected => {
    const there = await look(), parts = [];
    if (there?.revision !== expected) throw changed();
    if (there.size > REMOTE_BYTES) throw new Error(TOO_LARGE);
    for (let offset = 0; offset < there.size;) {
      const part = Buffer.from(await remote.request('read', { path: relative, offset, length: Math.min(REMOTE_CHUNK, there.size - offset), revision: expected }), 'base64');
      if (!part.length) throw changed();
      parts.push(part); offset += part.length;
    }
    return Buffer.concat(parts);
  };
  const write = async (revision, from) => {
    const bytes = typeof from === 'string' ? await fs.readFile(from) : from;
    const { id: transfer } = await remote.request('replace-start', { path: relative, size: bytes.length, revision, mode });
    try {
      for (let offset = 0; offset < bytes.length; offset += REMOTE_CHUNK) {
        await remote.request('upload-chunk', { transfer, offset, data: bytes.subarray(offset, offset + REMOTE_CHUNK).toString('base64') });
      }
    } catch (error) { remote.request('upload-cancel', { transfer }).catch(() => {}); throw error; }
    // Until here nothing has touched the file. An error that is no answer of the server's leaves open whether it did after this.
    await remote.request('upload-finish', { transfer }).catch(error => { throw error.remoteError ? error : Object.assign(error, { unsure: true }); });
  };
  return {
    look,
    digest: async () => { const there = await look(); return there && digest(await read(there.revision)); },
    copy: async (expected, target) => fs.writeFile(target, await read(expected), { mode: 0o600, flag: 'wx' }),
    replace: write,
    create: from => write(null, from),
  };
};

// The version a write made, for when the file cannot be looked at after it: named by its bytes and their number, so that no other one is ever taken for it.
// As with any revision, the part of the file that is shown follows it.
const WRITTEN = /^sha256:([0-9a-f]{64}):(\d+)(#\d+-\d+-[01])?$/;
const isWritten = revision => WRITTEN.test(revision);
async function writtenAs(text) {
  const bytes = textBytes(text);
  return { bytes, revision: `sha256:${await digest(bytes)}:${bytes.length}` };
}

// The revision on disk of a version named by its bytes, once the file can be looked at and holds them; until then, and for any other revision, the one given.
// The bytes of one version there are compared once.
function createWrittenVersions() {
  const compared = new Map();
  return async (place, diskOf, revision) => {
    const [, id, size, range = ''] = WRITTEN.exec(revision) ?? [];
    if (!id) return revision;
    const disk = await diskOf(), there = await disk.look();
    if (there?.size !== Number(size)) return revision;
    const last = compared.get(place);
    if (last?.revision === revision && last.there === there.revision) return last.found;
    const same = await disk.digest() === id;
    if ((await disk.look())?.revision !== there.revision) return revision;
    const found = same ? there.revision + range : revision;
    compared.set(place, { revision, there: there.revision, found });
    return found;
  };
}

function createKeptFiles({ folder, now = Date.now }) {
  // The version of each file that the owner wrote last, to tell whose text the next one to be replaced is.
  const written = new Map();
  // The owner's texts that answers were to put into each file, known by their bytes: a write can land although its answer is lost.
  const texts = new Set(), textOf = (key, id) => `${key}\0${id}`;
  const nameOf = key => createHash('sha256').update(key).digest('hex').slice(0, 32);
  const names = () => fs.readdir(folder()).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const expired = at => now() - at > KEPT_MS;
  // The newest first. id is what a version holds, so it names the same text for as long as that is kept.
  async function list(key) {
    const own = nameOf(key), found = (await names()).map(name => VERSION.exec(name)).filter(match => match?.[1] === own && !expired(match[2]));
    return found.map(([name, , at, whose, id]) => ({ id, mine: whose === 'mine', at: Number(at), file: path.join(folder(), name) })).sort((a, b) => b.at - a.at);
  }
  async function clean() {
    for (const name of await names()) if (expired(STORED.exec(name)?.[1])) await fs.rm(path.join(folder(), name), { force: true }).catch(() => {});
  }
  // fill writes the bytes to the path it is given; they are on this disk before anything replaces them. isMine(id, versions): whose text they are.
  async function put(key, fill, isMine) {
    await fs.mkdir(folder(), { recursive: true, mode: 0o700 });
    await clean();
    const versions = await list(key), [newest] = versions, stem = path.join(folder(), `${nameOf(key)}-${Math.max(now(), (newest?.at ?? 0) + 1)}`), temporary = `${stem}-${randomUUID()}.tmp`;
    try {
      await fill(temporary);
      const handle = await fs.open(temporary, 'r+');
      try { await handle.sync(); } finally { await handle.close(); }
      const id = await digest(temporary), file = `${stem}-${isMine(id, versions) ? 'mine' : 'disk'}-${id}.bin`;
      // The same bytes as the newest version: that one is kept on, from now.
      retryFileOperation(() => renameSync(newest?.id === id ? newest.file : temporary, file));
    } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
  }
  // What a write that ended in an error came to: the file is looked at, as it may have landed all the same and only the server's answer been lost.
  async function outcome(error, disk, revision, from) {
    const there = await disk.look().catch(() => undefined);
    if (from && there && await disk.digest().catch(() => null) === await digest(from)) return {};
    if (error.code === 'CHANGED' || there !== undefined && (there?.revision ?? null) !== revision) return { changed: true, ...(error.unsure && { unsure: true }) };
    throw error.unsure ? new Error(UNSURE) : error;
  }
  // What source answers takes the place of the version with this revision, which is kept first; null: the file is gone, and nothing is replaced.
  // Answers { changed: true } when another version stands there by now; unsure: it cannot be told whether this one stood there in between.
  async function write(key, disk, revision, source) {
    if (revision !== null && typeof revision !== 'string') throw new Error('请重新读取文件后编辑。');
    const expected = revision && revision.split('#')[0];
    let from;
    try {
      const isMine = (id, versions) => written.get(key) === expected || texts.has(textOf(key, id)) || !!versions.find(version => version.id === id)?.mine;
      if (expected !== null) await put(key, target => disk.copy(expected, target), isMine);
      from = await source();
      await (expected === null ? disk.create(from) : disk.replace(expected, from));
    } catch (error) { return outcome(error, disk, expected, from); }
    return {};
  }
  return {
    clean,
    // The owner's text went into the file, which is this version now.
    owned: (key, revision) => { written.set(key, revision.split('#')[0]); },
    // The versions that differ from the file as it is now, each text once; all of them when that cannot be looked at.
    async offered(key, disk) {
      const versions = (await list(key)).filter(({ id }, at, all) => all.findIndex(version => version.id === id) === at);
      if (!versions.length) return [];
      const there = await disk.look().catch(() => null), sizes = there ? await Promise.all(versions.map(async ({ file }) => (await fs.stat(file)).size)) : [];
      const held = there && sizes.includes(there.size) ? await disk.digest().catch(() => null) : null;
      return versions.filter(({ id }) => id !== held).map(({ id, mine, at }) => ({ id, mine, at }));
    },
    keepText: async (key, text) => { const bytes = textBytes(text); await put(key, target => fs.writeFile(target, bytes, { mode: 0o600, flag: 'wx' }), () => true); },
    async overwrite(key, disk, revision, text) {
      const bytes = textBytes(text);
      texts.add(textOf(key, await digest(bytes)));
      return write(key, disk, revision, () => bytes);
    },
    async restore(key, disk, revision, id) {
      // Looked up again once what it replaces is kept: keeping the same bytes gives the version another name.
      const file = async () => { const version = (await list(key)).find(item => item.id === id); if (!version) throw new Error('没有可以恢复的版本。'); return version.file; };
      await file();
      return write(key, disk, revision, file);
    },
  };
}

module.exports = { createKeptFiles, createWrittenVersions, isWritten, writtenAs, localDisk, remoteDisk };
