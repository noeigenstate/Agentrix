const fs = require('node:fs/promises');
const { transcriptWindow, LIVE_READ_LIMIT } = require('./transcript-window.cjs');
const { CompletionHistory } = require('./completion-history.cjs');
const { ClaudeImageLine, readTranscriptChunk } = require('./oversized-record.cjs');

const FINGERPRINT_BYTES = 256;
const PARSE_SLICE_BYTES = 8192;
const PARSE_BUDGET_MS = 2.5;

async function parseChunkBounded(reader, chunk, onRecord) {
  let pos = 0, sliceStart = performance.now();
  while (pos < chunk.length) {
    const end = Math.min(chunk.length, pos + PARSE_SLICE_BYTES);
    const slice = chunk.subarray(pos, end);
    reader.offset += slice.length;
    readTranscriptChunk(reader, slice, onRecord, reader.oversizedLine);
    pos = end;
    if (pos < chunk.length && performance.now() - sliceStart >= PARSE_BUDGET_MS) {
      await new Promise(resolve => setImmediate(resolve));
      sliceStart = performance.now();
    }
  }
}

async function readSlice(file, start, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await file.read(buffer, total, length - total, start + total);
    if (!bytesRead) break;
    total += bytesRead;
  }
  return buffer.subarray(0, total);
}

async function resolveWindow(file, size) {
  const window = transcriptWindow(size);
  if (window.offset > 0) {
    const prev = await readSlice(file, window.offset - 1, 1);
    if (prev.length === 1 && prev[0] === 10) window.skipping = false;
  }
  return window;
}

async function captureAnchor(file, end, head = null) {
  const headLength = Math.min(end, FINGERPRINT_BYTES);
  const nextHead = head && head.length === headLength ? head : await readSlice(file, 0, headLength);
  const tailPos = end > FINGERPRINT_BYTES ? end - FINGERPRINT_BYTES : 0;
  const tail = tailPos > 0 ? await readSlice(file, tailPos, FINGERPRINT_BYTES) : Buffer.alloc(0);
  return { head: nextHead, tail, tailPos };
}

async function anchorMatches(file, anchor) {
  if (!anchor) return true;
  if (anchor.head.length && !(await readSlice(file, 0, anchor.head.length)).equals(anchor.head)) return false;
  if (anchor.tail.length && !(await readSlice(file, anchor.tailPos, anchor.tail.length)).equals(anchor.tail)) return false;
  return true;
}

// Follows a growing JSON-lines file from where the last read stopped, a bounded amount per call.
class TranscriptTail {
  constructor(filename, {
    onHistory = () => {}, onWorkRecord = null, onReset = () => {},
    catchUpHistory = false, isCurrent = () => true, oversizedLine = ClaudeImageLine,
  } = {}) {
    this.filename = filename; this.offset = 0; this.buffer = Buffer.alloc(0); this.skipping = false; this.oversized = null;
    this.onHistory = onHistory; this.historyPending = true; onHistory(false);
    this.onWorkRecord = onWorkRecord;
    this.onReset = onReset;
    this.catchUpHistory = catchUpHistory; this.isCurrent = isCurrent;
    this.oversizedLine = oversizedLine ?? ClaudeImageLine;
    this.anchor = null;
    this.reading = null;
  }
  read(onRecord) {
    const run = (this.reading || Promise.resolve()).then(() => this.#read(onRecord));
    const pending = this.reading = run.catch(() => {}).finally(() => { if (this.reading === pending) this.reading = null; });
    return run;
  }
  async #read(onRecord) {
    let file;
    try { file = await fs.open(this.filename, 'r'); this.missing = false; }
    catch (error) { this.missing = error.code === 'ENOENT'; return false; }
    try {
      // NTFS file IDs can exceed Number's exact range; keep their identity as bigint.
      const stat = await file.stat({ bigint: true }), size = Number(stat.size);
      const identity = `${stat.dev}:${stat.ino}`;
      const rebinding = this.fileIdentity != null;
      const changed = !rebinding || this.fileIdentity !== identity || size < this.fileSize || !await anchorMatches(file, this.anchor);
      if (changed) {
        const window = await resolveWindow(file, size);
        const anchor = window.offset > 0 ? await captureAnchor(file, window.offset) : null;
        await this.onReset(window.offset > 0, file);
        this.offset = window.offset; this.skipping = window.skipping;
        this.buffer = Buffer.alloc(0); this.oversized = null;
        this.workHistory = this.onWorkRecord ? new CompletionHistory(window.skipping ? window.offset : Math.max(0, window.offset - 1)) : null;
        this.historyPending = true;
        this.fileIdentity = identity; this.fileSize = size; this.anchor = anchor;
        if (rebinding) this.onHistory(false);
      } else {
        this.fileSize = size;
      }
      if (this.workHistory && !await (this.catchUpHistory
        ? this.workHistory.catchUp(file, this.onWorkRecord, this.isCurrent)
        : this.workHistory.read(file, this.onWorkRecord))) return true;
      const previousOffset = this.offset;
      if (this.buffer.includes(10)) readTranscriptChunk(this, Buffer.alloc(0), onRecord, this.oversizedLine);
      const end = this.historyPending ? size : Math.min(size, this.offset + LIVE_READ_LIMIT);
      while (this.offset < end) {
        const chunk = Buffer.allocUnsafe(Math.min(65536, end - this.offset));
        const { bytesRead } = await file.read(chunk, 0, chunk.length, this.offset);
        if (!bytesRead) break;
        await parseChunkBounded(this, chunk.subarray(0, bytesRead), onRecord);
      }
      if (!this.anchor || this.offset !== previousOffset) this.anchor = await captureAnchor(file, this.offset, this.anchor?.head);
      if (this.historyPending && this.offset >= size) { this.historyPending = false; this.onHistory(true); }
      return true;
    } finally { await file.close(); }
  }
}

module.exports = { TranscriptTail };
