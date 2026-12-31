const fs = require('node:fs');
const path = require('node:path');
const { readEnvelope, WIRE_FIELDS } = require('../agents/dispatch-events.cjs');

const MAX_INBOX = 4 * 1024 * 1024;
const MAX_ROOM_IMAGE_FILES = 4;
const ROOM_IMAGE_FILE = /\.(?:png|jpe?g|webp)$/i;
const BOARD_FORMAT = 'agentrix.board';
const boardFields = WIRE_FIELDS.files[BOARD_FORMAT];
const runId = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const validText = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 4000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
const validRoomImageFile = file => typeof file === 'string' && file.length > 0 && file.length <= 4096
  && path.isAbsolute(file) && !/[\x00-\x1f\x7f]/.test(file) && !file.split(/[\\/]/).includes('..') && ROOM_IMAGE_FILE.test(file);
const withdrawalOf = control => ({ id: control.id, type: 'withdrawn', at: control.at });
const inboxLine = control => JSON.stringify({ v: 1, ...control }) + '\n';
const inside = (root, file) => { const relative = path.relative(root, file); return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative); };
const timestamp = value => Number.isSafeInteger(value) && value >= 0;

function readRows(rows, channel, validate = () => true) {
  const entries = [];
  let skipped = 0;
  for (const row of rows) {
    if (typeof row === 'string' && !row.trim()) continue;
    try {
      const { value } = readEnvelope(row, { channel, legacy: channel !== 'memory.jsonl' });
      if (validate(value)) { entries.push(value); continue; }
    } catch (error) {
      if (!(error instanceof SyntaxError) && !['wire.invalid', 'wire.unsupported_version'].includes(error.code)) throw error;
    }
    skipped++;
  }
  return { entries, skipped };
}

function controlOf(input, { withdrawal = false } = {}) {
  const { value, legacy } = readEnvelope(input, { channel: 'inbox.jsonl' });
  if (!runId(value.id) || !(timestamp(value.at) || legacy && withdrawal && value.type === 'withdrawn')) throw new Error('无效的工作者消息。');
  if (withdrawal && value.type === 'withdrawn') return withdrawalOf(value);
  if (value.type === 'stop') {
    if (value.reason !== undefined && !validText(value.reason) || value.noResume !== undefined && typeof value.noResume !== 'boolean') throw new Error('无效的停止请求。');
    return { id: value.id, type: 'stop', at: value.at, ...(value.reason ? { reason: value.reason } : {}), ...(value.noResume ? { noResume: true } : {}) };
  }
  if (value.type !== undefined && !(value.type === 'intervention' && !legacy) || !validText(value.text)) throw new Error('插话须为 1 至 4000 个字符。');
  const { room } = value;
  if (runId(room?.ownerMessageId)) {
    const { ownerMessageId, images, imageFiles, brokerImageRef } = room;
    if (images !== undefined && (!Array.isArray(images) || images.length > 8
      || images.some(image => typeof image !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(image))
      || images.reduce((sum, image) => sum + image.length, 0) > MAX_INBOX / 2)) throw new Error('invalid_room_images');
    if (imageFiles !== undefined && (!Array.isArray(imageFiles) || imageFiles.length > MAX_ROOM_IMAGE_FILES
      || imageFiles.some(file => !validRoomImageFile(file)))) throw new Error('invalid_room_images');
    if (brokerImageRef !== undefined && !runId(brokerImageRef)) throw new Error('invalid_room_images');
    const attachmentKinds = [Boolean(images?.length), Boolean(imageFiles?.length), Boolean(brokerImageRef)].filter(Boolean).length;
    if (attachmentKinds > 1) throw new Error('invalid_room_images');
    return { id: value.id, text: value.text, at: value.at, room: {
      ownerMessageId,
      ...(images?.length && { images }),
      ...(imageFiles?.length && { imageFiles }),
      ...(brokerImageRef && { brokerImageRef }),
    } };
  }
  if (room !== undefined) throw new Error('invalid_room_control');
  return { id: value.id, text: value.text, at: value.at };
}

const boardEntry = entry => ({ ...entry, format: BOARD_FORMAT, version: boardFields.version });

function readBoard(input) {
  const entry = JSON.parse(input);
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const { value, legacy } = readEnvelope(entry, {
    format: BOARD_FORMAT, versions: [boardFields.version], legacy: !Object.hasOwn(entry, 'format'),
  });
  const validProcess = Number.isSafeInteger(value.pid) && value.pid > 0 && Array.isArray(value.allow) && value.allow.every(glob => typeof glob === 'string');
  if (legacy) return validProcess ? value : null;
  if (!validProcess || !timestamp(value.startedAt) || !boardFields.required.every(key => Object.hasOwn(value, key))
      || !['id', 'title', 'role', 'agent', 'model', 'cwd'].every(key => typeof value[key] === 'string')
      || !['controls', 'closing', 'readOnly'].every(key => value[key] === undefined || typeof value[key] === 'boolean')) {
    throw Object.assign(new Error(`${BOARD_FORMAT}: invalid board entry`), { code: 'wire.invalid' });
  }
  return value;
}

function inboxFile(team, id, create = false) {
  if (!runId(id)) throw new Error('无效的工作者标识。');
  const root = fs.realpathSync(team.directory), folder = path.join(root, 'inbox');
  if (create) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!inside(root, fs.realpathSync(folder)) || fs.lstatSync(folder).isSymbolicLink()) throw new Error('工作者收件箱不可用。');
  const file = path.join(folder, id + '.jsonl');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || !inside(folder, fs.realpathSync(file)))) throw new Error('工作者收件箱不可用。');
  return file;
}

// The bytes a run's inbox still takes. It holds every message of the run, read ones too.
const inboxLeft = (team, id) => MAX_INBOX - fs.statSync(inboxFile(team, id)).size;

// How far a run has read its inbox, written before the messages are handed on, so it outlives a helper that is killed:
// what stands past the mark was never taken. A run without a mark (an older helper, a write cut short) proves nothing.
const markOf = file => file.replace(/\.jsonl$/, '.taken');
function writeMark(file, offset) {
  const mark = markOf(file);
  retryBoardFile(() => fs.rmSync(mark, { force: true }));
  // Created anew each time: never written through a link.
  fs.writeFileSync(mark, String(offset), { flag: 'wx', mode: 0o600 });
}

// True only where the inbox proves that no helper took the owner's message and none is left to take it.
async function neverTaken(team, id, ownerMessageId) {
  return team.locked(async () => {
    if (team.live().some(entry => entry.id === id)) return false;
    const file = inboxFile(team, id), mark = markOf(file);
    if (!fs.lstatSync(mark, { throwIfNoEntry: false })?.isFile() || fs.statSync(file).size > MAX_INBOX) return false;
    const text = fs.readFileSync(mark, 'utf8'), data = await fs.promises.readFile(file);
    if (!/^\d+$/.test(text)) return false;
    let found = false;
    for (let start = 0, end; (end = data.indexOf(10, start)) >= 0; start = end + 1) {
      const line = data.subarray(start, end);
      if (!line.includes(ownerMessageId)) continue;
      let control;
      try { control = controlOf(line.toString('utf8')); } catch { continue; }
      if (control.room?.ownerMessageId !== ownerMessageId) continue;
      if (start < Number(text)) return false;
      found = true;
    }
    return found;
  });
}

const boardSharing = new Set(['EPERM', 'EBUSY', 'EACCES']);
const boardWait = new Int32Array(new SharedArrayBuffer(4));
function retryBoardFile(operation) {
  for (let attempt = 0; ; attempt++) {
    try { return operation(); }
    catch (error) {
      if (attempt >= 10 || !boardSharing.has(error.code)) throw error;
      const ceiling = Math.min(500, 10 * 2 ** attempt);
      Atomics.wait(boardWait, 0, 0, ceiling / 2 + Math.random() * ceiling / 2);
    }
  }
}

function writeBoard(board, id, entry) {
  const temporary = path.join(board, id + '.tmp');
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(boardEntry(entry)) + '\n'); } finally { fs.closeSync(fd); }
    retryBoardFile(() => fs.renameSync(temporary, path.join(board, id + '.json')));
  } catch (error) {
    retryBoardFile(() => fs.rmSync(temporary, { force: true }));
    throw error;
  }
}

function updateWorker(team, id, patch) {
  const root = fs.realpathSync(team.directory), board = fs.realpathSync(team.board), file = path.join(board, id + '.json');
  if (!inside(root, board) || fs.lstatSync(team.board).isSymbolicLink() || !fs.lstatSync(file).isFile() || !inside(board, fs.realpathSync(file))) throw new Error('工作者收件箱不可用。');
  const entry = readBoard(fs.readFileSync(file, 'utf8'));
  if (!entry) throw new Error('工作者收件箱不可用。');
  writeBoard(board, id, { ...entry, ...patch });
}

// Both producers and the final empty check hold the process-owned lock, including while notify is pending.
// The callback validates the binding; wake-up signals happen after this transaction commits.
async function queueControl(team, id, input, notify, record) {
  const control = controlOf(input);
  return team.locked(async () => {
    const worker = team.live().find(entry => entry.id === id);
    if (!worker?.controls || worker.closing) {
      throw Object.assign(new Error('工作者已结束或收件箱不可用。'), { code: 'worker_unavailable', closing: worker?.closing === true, live: !!worker,
        opened: fs.existsSync(path.join(team.directory, 'inbox', id + '.jsonl')) });
    }
    const file = inboxFile(team, id);
    const bytes = Buffer.byteLength(inboxLine(control)), rollbackBytes = Buffer.byteLength(inboxLine(withdrawalOf(control))) + 1;
    if (bytes + rollbackBytes > inboxLeft(team, id)) throw new Error('工作者收件箱已满，请稍后再试。');
    if (control.noResume) updateWorker(team, id, { closing: true });
    const admit = control.room && notify ? () => notify(worker) : notify;
    try { return await recordControl(id, control, admit, record, file); }
    catch (error) { if (control.noResume) updateWorker(team, id, { closing: false }); throw error; }
  });
}

async function recordControl(id, control, notify, record, inbox) {
  const { id: messageId, at, type: kind = 'intervention', ...details } = control;
  if (details.room?.images || details.room?.imageFiles || details.room?.brokerImageRef) delete details.room;
  const save = async fact => {
    try { await record?.(fact); } catch { /* The sender reports a failed audit write and can proceed. */ }
  };
  await save({ ...details, type: kind, id, messageId, at });
  let inboxAttempted = false;
  try {
    await notify?.();
    if (inbox) { inboxAttempted = true; fs.appendFileSync(inbox, inboxLine(control)); }
    return control;
  } catch (error) {
    // A helper may already hold an offset. Record the compensating withdrawal in the same channels.
    const withdrawn = withdrawalOf(control);
    await save({ ...withdrawn, id, messageId });
    if (inboxAttempted) {
      try { fs.appendFileSync(inbox, '\n' + inboxLine(withdrawn)); } catch {}
    }
    throw error;
  }
}

class RunInbox {
  constructor(team, id) { this.team = team; this.id = id; this.offset = 0; this.seen = new Set(); this.receipts = new Map(); }
  receipt(messageId) { return this.receipts.get(messageId) || null; }
  async recordReceipt(messageId, status) {
    if (!runId(messageId) || !['queued', 'delivered', 'rejected', 'unknown'].includes(status)) throw new Error('invalid_receipt');
    await this.team.locked(() => {
      if (this.receipts.has(messageId)) return;
      this.receipts.set(messageId, status);
    });
  }
  async open() {
    await this.team.locked(() => {
      this.file = inboxFile(this.team, this.id, true);
      fs.closeSync(fs.openSync(this.file, 'wx', 0o600));
      writeMark(this.file, 0);
      const stat = fs.statSync(this.file, { bigint: true }); this.identity = `${stat.dev}:${stat.ino}`;
      updateWorker(this.team, this.id, { controls: true });
    });
  }
  async take(finishIfEmpty = false) {
    return this.team.locked(() => {
      const file = inboxFile(this.team, this.id), fd = fs.openSync(file, 'r');
      let data;
      try {
        const stat = fs.fstatSync(fd, { bigint: true }), size = Number(stat.size);
        if (`${stat.dev}:${stat.ino}` !== this.identity || size > MAX_INBOX || size < this.offset) throw new Error('工作者收件箱不可用。');
        data = Buffer.alloc(size - this.offset);
        const bytes = fs.readSync(fd, data, 0, data.length, this.offset);
        data = data.subarray(0, bytes);
      } finally { fs.closeSync(fd); }
      const end = data.lastIndexOf(10);
      const messages = [], withdrawn = new Set(), seen = new Set();
      if (end >= 0) {
        for (const line of data.subarray(0, end + 1).toString('utf8').split('\n').filter(Boolean)) {
          let control;
          try { control = controlOf(line, { withdrawal: true }); }
          catch (error) { if (error.code === 'wire.unsupported_version') throw error; continue; }
          if (control.type === 'withdrawn') withdrawn.add(control.id);
          else if (!this.seen.has(control.id) && !seen.has(control.id)) messages.push(control);
          seen.add(control.id);
        }
        writeMark(file, this.offset + end + 1);
        for (const id of seen) this.seen.add(id);
        this.offset += end + 1;
      }
      const accepted = messages.filter(control => !withdrawn.has(control.id));
      const close = typeof finishIfEmpty === 'function' ? Boolean(finishIfEmpty()) : Boolean(finishIfEmpty);
      if (close && !accepted.length) {
        // A partial external write is not an accepted API message; do not silently close over it.
        if (data.length !== end + 1) throw new Error('工作者收件箱含有未完成的消息。');
        updateWorker(this.team, this.id, { closing: true });
      }
      return accepted;
    });
  }
  async readyRoom(room, seat) {
    await this.team.locked(() => updateWorker(this.team, this.id, { room, seat }));
  }
  async close() {
    await this.team.locked(() => updateWorker(this.team, this.id, { closing: true }));
  }
}

module.exports = { RunInbox, inboxLeft, neverTaken, updateWorker, queueControl, recordControl, controlOf, readBoard, boardEntry, writeBoard, validText, runId, MAX_INBOX, readRows };
