const fs = require('node:fs');
const { setImmediate: yieldToLoop } = require('node:timers/promises');

const FILE_LIMIT = 20 * 1024 * 1024, LINE_LIMIT = 16 * 1024, READ_LIMIT = 10000;
const BATCH_BYTES = 256 * 1024, BATCH_LINES = 512;

// Start at the last complete line. Once the newest matching records are known, older lines need no decoding.
function* decodeTail(buffer, start, { since = 0, timeKey = 'at', version = 1, limit = READ_LIMIT } = {}) {
  const records = [];
  let end = buffer.lastIndexOf(10), batchEnd = end, lines = 0;
  while (end > 0) {
    if (lines === BATCH_LINES || batchEnd - end >= BATCH_BYTES) {
      yield;
      batchEnd = end;
      lines = 0;
    }
    lines++;
    const until = end;
    end = buffer.lastIndexOf(10, until - 1);
    if (start && end < 0) break;
    if (until - end - 1 > LINE_LIMIT || until === end + 1) continue;
    const line = buffer.toString('utf8', end + 1, until);
    if (Buffer.byteLength(line) > LINE_LIMIT) continue;
    let record; try { record = JSON.parse(line); } catch { continue; }
    if (!record || Array.isArray(record) || typeof record !== 'object' || version !== null && record.v !== version ||
      !Number.isFinite(record[timeKey]) || record[timeKey] < since) continue;
    records.push(record);
    if (records.length === limit) break;
  }
  return records.reverse();
}

// Both readers share the short-read loop. A yield without read arguments gives the event loop a turn between batches.
function* readTail(size, options) {
  const bytes = Math.min(FILE_LIMIT, options?.bytes ?? FILE_LIMIT, size);
  const start = size - bytes, buffer = Buffer.alloc(bytes);
  let offset = 0;
  while (offset < buffer.length) {
    const bytesRead = yield [buffer, offset, buffer.length - offset, start + offset];
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return yield* decodeTail(buffer.subarray(0, offset), start, options);
}

async function readJsonl(filename, options) {
  let file;
  try {
    file = await fs.promises.open(filename, 'r');
    const reader = readTail((await file.stat()).size, options);
    let step = reader.next();
    while (!step.done) step = reader.next(step.value ? (await file.read(...step.value)).bytesRead : await yieldToLoop());
    return step.value;
  } catch { return []; } finally { await file?.close().catch(() => {}); }
}

function readJsonlSync(filename, options) {
  let file;
  try {
    file = fs.openSync(filename, 'r');
    const reader = readTail(fs.fstatSync(file).size, options);
    let step = reader.next();
    while (!step.done) step = reader.next(step.value && fs.readSync(file, ...step.value));
    return step.value;
  } catch { return []; } finally { if (file !== undefined) fs.closeSync(file); }
}

module.exports = { readJsonl, readJsonlSync, FILE_LIMIT, LINE_LIMIT, READ_LIMIT };
