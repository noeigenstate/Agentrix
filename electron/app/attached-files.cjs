// The files and folders that go with a message (src/features/native-session/attached-files.ts): the agent gets a path and opens it itself.
// One on this computer is named where it is. One pasted without a path is saved in the profile, and one for an SSH project is sent to the server.
// The path comes from the File the owner handed over, which preload reads it from: the page has no way to name one.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createAttachmentPruner } = require('./images.cjs');

// LIMIT: of what is copied; also in integration/remote-worker.py (ATTACHED_FILE_BYTES) and on the page, which must not read a larger one whole.
const LIMIT = 100 * 1024 * 1024, CHUNK = 256 * 1024, MONTH = 30 * 24 * 3600 * 1000;
// What a saved file's name begins with: enough to tell whether a text names it, however its path is quoted there.
const STAMP = /\d{4}-\d\d-\d\dT[\d-]{12}Z-[0-9a-f]{8}/;
// The head of the note a message ends with, one line of JSON under it for each file (src/shared/message-files.ts).
const NOTE = '[Attached files. Open each one at its path.]';
// How long a send waits to hear whether a file is there: a network folder that is offline may take a minute to answer.
const LOOK_MS = 2000;
const UNREADABLE = '无法读取这个文件。', CHANGED = '源文件已变化，请重试。';

function cutTo(text, bytes) {
  let cut = '';
  for (const char of text) { if (Buffer.byteLength(cut + char) > bytes) break; cut += char; }
  return cut;
}
// Of what the name shows, only what every file system and shell takes as part of one name.
function safeName(name) {
  const { name: stem, ext } = path.parse(name.normalize('NFC').replace(/[^\p{L}\p{M}\p{N}._ -]/gu, '_'));
  return `${cutTo(stem, 100)}${cutTo(ext, 20)}`.replace(/[. ]+$/, '') || 'file';
}
function assertSize(size) { if (size > LIMIT) throw new Error('文件太大（超过 100 MB），请压缩后再附加。'); }

// The files a message names, without the folders: one may be a drive that is away while the folder it shows in is there.
function filesNamed(text) {
  if (typeof text !== 'string') return [];
  const gap = text.lastIndexOf(`\n\n${NOTE}`), at = gap < 0 ? 0 : gap + 2;
  if (!text.startsWith(NOTE, at)) return [];
  const [rest, ...lines] = text.slice(at + NOTE.length).split('\n- ');
  if (rest) return [];
  try { return lines.map(line => JSON.parse(line)).filter(file => typeof file?.name === 'string' && typeof file.path === 'string' && !file.folder); }
  catch { return []; }
}
const isMissing = file => fs.promises.lstat(file).then(() => false, error => error.code === 'ENOENT');
// Missing from a folder that can be read. Looked for again after the folder was, which may have been offline the first time.
async function isGone(file) {
  if (!await isMissing(file)) return false;
  try { await (await fs.promises.opendir(path.dirname(file))).close(); } catch { return false; }
  return isMissing(file);
}
const goneInTime = file => Promise.race([isGone(file), new Promise(done => { setTimeout(done, LOOK_MS, false).unref(); })]);

// Which of the files of a message the owner brings back into the box are gone. Only of a file that a message of the owner's in the terminal's conversation has in its
// note is anything said: of any other path the answer names nothing, whether it is there or not. The note is looked for wherever it stands, as main's own words may
// follow it. A folder is none of them (filesNamed), nor is a file of an SSH project, whose paths are the server's.
const MOST_ASKED = 10, PAGE = 100, MOST_PAGES = 5;
function createGoneFiles(host) {
  const names = (text, file) => typeof text === 'string' && text.includes(NOTE) && text.includes(`"path":${JSON.stringify(file)}}`, text.indexOf(NOTE));
  const wordsIn = events => events.flatMap(({ type, payload }) => type === 'item.upsert' && payload.kind === 'user-message' && !payload.content?.internal ? [payload.content?.text] : []);
  async function inRoom(project, terminalId) {
    const { entries = [] } = await host.roomHost?.entries(project.id, terminalId) ?? {};
    return entries.flatMap(({ speaker, blocks }) => speaker.kind === 'owner' ? blocks.flatMap(({ kind, text }) => kind === 'text' ? [text] : []) : []);
  }
  // The conversation is read back from its newest page, as far as it takes to find each path.
  async function attachedOf(project, terminalId, paths) {
    const { nativeSessions } = host, found = new Set(), hear = texts => { for (const file of paths) if (texts.some(text => names(text, file))) found.add(file); };
    hear(await inRoom(project, terminalId).catch(() => []));
    let page = nativeSessions?.snapshot(terminalId);
    const session = page?.runtimeSessionId;
    for (let pages = 0; page; pages++) {
      hear(wordsIn(page.events));
      if (found.size === paths.length || !page.hasEarlier || pages === MOST_PAGES) break;
      page = await nativeSessions.historyPage(terminalId, session, { cursor: page.historyCursor, limit: PAGE }).catch(() => null);
    }
    return paths.filter(file => found.has(file));
  }
  return async (terminalId, paths) => {
    const project = host.findProject(terminalId);
    if (!Array.isArray(paths) || paths.length > MOST_ASKED || !paths.every(file => typeof file === 'string')) throw new Error(UNREADABLE);
    if (project.kind === 'ssh') return [];
    const attached = await attachedOf(project, terminalId, [...new Set(paths)]), gone = await Promise.all(attached.map(goneInTime));
    return attached.filter((_, at) => gone[at]);
  };
}

async function upload(remote, { name, size, read }, { signal, progress }) {
  const ask = (op, data, limits) => remote.request(op, data, { timeoutMessage: '文件上传超时，请重试。', ...limits });
  // A cancel does not cut this one short: its answer holds the id the half file is cleared away by.
  const { id: transfer } = await ask('file-start', { name: safeName(name), size });
  try {
    for (let offset = 0; offset < size;) {
      const part = await read(offset, Math.min(CHUNK, size - offset));
      if (!part.length) throw new Error(CHANGED);
      await ask('upload-chunk', { transfer, offset, data: part.toString('base64') }, { signal });
      offset += part.length;
      progress(offset / size);
    }
    // An empty one has no part whose read would tell that it was written to since.
    if (!size) await read(0, 0);
    signal.throwIfAborted();
    return (await ask('upload-finish', { transfer })).path;
  } catch (error) { ask('upload-cancel', { transfer }).catch(() => {}); throw error; }
}

async function uploadLocal(remote, file, name, run) {
  const source = await fs.promises.open(file, 'r');
  try {
    const { size, mtimeMs } = await source.stat();
    assertSize(size);
    const read = async (offset, length) => {
      const { buffer, bytesRead } = await source.read(Buffer.alloc(length), 0, length, offset), now = await source.stat();
      if (now.size !== size || now.mtimeMs !== mtimeMs) throw new Error(CHANGED);
      return buffer.subarray(0, bytesRead);
    };
    return { name, size, path: await upload(remote, { name, size, read }, run) };
  } finally { await source.close(); }
}

// profile: the app's data folder. waiting: the words of the messages no CLI has taken yet.
function createAttachedFiles({ profile, findProject, remoteFor, waiting = () => '', send, translate = text => text }) {
  const folder = path.join(profile, 'attachments', 'files'), running = new Map(), looks = new Map();
  let swept = Promise.resolve();
  // The text of the records in a folder. One that is damaged, or gone since the folder was listed (a message being written again), ends the look: nothing is deleted then.
  async function recordsIn(directory, isRecord) {
    const names = await fs.promises.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    return Promise.all(names.filter(name => isRecord.test(name)).map(async name => {
      const text = await fs.promises.readFile(path.join(directory, name), 'utf8');
      JSON.parse(text);
      return text;
    }));
  }
  // Unsent words and messages kept for the next start (typed-drafts.cjs), and messages waiting for a member (room-pending.cjs), with those set aside as damaged.
  const prune = createAttachmentPruner({ maxAge: MONTH, namedIn: async names => {
    const words = [waiting(), ...await recordsIn(profile, /^(typed-drafts|held-messages)\.json(\..+\.corrupt)?$/), ...await recordsIn(path.join(profile, 'room-pending'), /\.json(\.|$)/)];
    return names.filter(name => words.some(text => text.includes(STAMP.exec(name)?.[0] ?? name)));
  } });

  async function save(name, data) {
    await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
    const saved = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}-${safeName(name)}`, file = path.join(folder, saved);
    try { await fs.promises.writeFile(file, data, { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      // Such as a full disk: the part that was written is of no use. One that was there before is not ours.
      if (error.code !== 'EEXIST') await fs.promises.rm(file, { force: true }).catch(() => {});
      throw error;
    }
    swept = prune(folder, saved) ?? swept;
    return file;
  }
  async function attachPasted(terminalId, ssh, { name, bytes } = {}, run) {
    if (typeof name !== 'string' || !(bytes instanceof ArrayBuffer || bytes instanceof Uint8Array)) throw new Error(UNREADABLE);
    const data = Buffer.from(bytes), size = data.length;
    assertSize(size);
    const read = async (offset, length) => data.subarray(offset, offset + length);
    return { name, size, path: ssh ? await upload(remoteFor(terminalId), { name, size, read }, run) : await save(name, data) };
  }
  async function attach(terminalId, file, pasted, run) {
    const ssh = findProject(terminalId).kind === 'ssh';
    if (!file) return attachPasted(terminalId, ssh, pasted, run);
    const info = await fs.promises.stat(file).catch(error => { throw error.code === 'ENOENT' ? new Error('找不到这个文件。') : error; });
    const name = path.basename(file) || file;
    if (info.isDirectory()) {
      if (ssh) throw new Error('SSH 项目不能附加文件夹，请压缩成一个文件再附加。');
      return { name, size: null, path: file, folder: true };
    }
    if (!info.isFile()) throw new Error('只能附加普通文件或文件夹。');
    return ssh ? uploadLocal(remoteFor(terminalId), file, name, run) : { name, size: info.size, path: file };
  }

  // A sent message starts the month of the saved files it names again, before it goes out.
  function touchNamed(text) {
    const stamps = new Set(typeof text === 'string' ? text.match(new RegExp(STAMP, 'g')) : []);
    if (!stamps.size) return;
    const now = new Date();
    try { for (const name of fs.readdirSync(folder)) if (stamps.has(STAMP.exec(name)?.[0])) fs.utimesSync(path.join(folder, name), now, now); }
    catch (error) { if (error.code !== 'ENOENT') console.error('Attached files:', error); }
  }
  async function refuseGone(files) {
    const gone = await Promise.all(files.map(file => goneInTime(file.path))), names = files.filter((_, at) => gone[at]).map(file => file.name);
    if (names.length) throw new Error(translate('找不到附加的文件：{names}。消息没有发出，请移除或重新附加后再发。', { names: names.join(translate('、')) }));
  }
  // Sends a message once its files are found there. The next one of the terminal waits for that look, so it never overtakes this one; without any, it goes at once.
  function sendLooked(terminalId, text, go) {
    const named = filesNamed(text), files = named.length && findProject(terminalId).kind !== 'ssh' ? named : [], before = looks.get(terminalId);
    if (!files.length && !before) return go();
    const look = Promise.resolve(before).then(() => refuseGone(files)), answer = look.then(go);
    const done = look.catch(() => {}).then(() => { if (looks.get(terminalId) === done) looks.delete(terminalId); });
    looks.set(terminalId, done);
    return answer;
  }
  return {
    // Settles once the look through the older files, if one runs, has ended.
    swept: () => swept,
    // Wraps host.rememberNativeInput, which hears every message on its way to a session.
    hearInput: remember => (spec, message, source) => {
      touchNamed(message.text);
      return remember(spec, message, source);
    },
    // Wraps the native sessions: a message is looked at once, as the owner sends it. One that is held or queued then goes out by another way.
    hearSends(sessions) {
      const { register } = sessions, looked = send => (terminalId, session, id, text, ...rest) =>
        sendLooked(terminalId, text, () => send(terminalId, session, id, text, ...rest));
      return Object.assign(sessions, {
        register: (handle, listen) => register.call(sessions, (channel, fn) => handle(channel, channel === 'native:send' ? looked(fn) : fn), listen),
      });
    },
    // Wraps roomHost.send: a message to members goes past the sessions.
    hearRoom: sendToRoom => (projectId, terminalId, payload) => sendLooked(terminalId, payload?.text, () => {
      touchNamed(payload?.text);
      return sendToRoom(projectId, terminalId, payload);
    }),
    register(handle) {
      // id: the page's own word for this one, for its progress and its cancel.
      handle('agent:attachFile', async (terminalId, id, file, pasted) => {
        if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id) || running.has(id) || typeof file !== 'string') throw new Error(UNREADABLE);
        const stop = new AbortController();
        running.set(id, stop);
        try { return await attach(terminalId, file, pasted, { signal: stop.signal, progress: share => send('attached-file:progress', { id, share }) }); }
        finally { running.delete(id); }
      });
      handle('agent:cancelAttach', id => { running.get(id)?.abort(); });
    },
  };
}

module.exports = { createAttachedFiles, createGoneFiles, safeName };
