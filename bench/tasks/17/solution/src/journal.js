// The files of a data folder: journal.log, one line per change, and snapshot.json, every change up to the last compact().
import fsp from 'node:fs/promises';
import path from 'node:path';
import { crc32 } from './crc32.js';
import { HallError } from './errors.js';
import { isInt, isObject } from './check.js';

const NEWLINE = 0x0a;
const corrupt = (message) => { throw new HallError('CORRUPT', message); };

async function onDisk(step) {
  try {
    return await step();
  } catch (error) {
    throw new HallError('STORAGE', error.message);
  }
}

async function ifThere(step, missing) {
  try {
    return await step();
  } catch (error) {
    if (error.code === 'ENOENT') return missing;
    throw error;
  }
}

const readBytes = (file) => ifThere(() => fsp.readFile(file), Buffer.alloc(0));
const sizeOf = async (file) => (await ifThere(() => fsp.stat(file), { size: 0 })).size;

function parseChecked(sumText, body, where) {
  if (sumText !== crc32(body)) corrupt(`${where}: the checksum does not match`);
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return corrupt(`${where}: not JSON`);
  }
}

function readSnapshot(bytes) {
  if (!bytes.length) return [];
  if (bytes[8] !== NEWLINE || bytes.at(-1) !== NEWLINE) corrupt('snapshot.json: not a snapshot');
  const { version, changes } = parseChecked(bytes.toString('latin1', 0, 8), bytes.subarray(9, -1), 'snapshot.json') ?? {};
  if (version !== 1 || !Array.isArray(changes) || changes.some((change, index) => change?.rev !== index + 1)) corrupt('snapshot.json: not a snapshot');
  return changes;
}

function readJournal(bytes) {
  const lines = [];
  let start = 0;
  for (let end = bytes.indexOf(NEWLINE); end !== -1; end = bytes.indexOf(NEWLINE, start)) {
    const line = bytes.subarray(start, end), where = `journal.log line ${lines.length + 1}`;
    if (line[8] !== 0x20) corrupt(`${where}: not a change`);
    const change = parseChecked(line.toString('latin1', 0, 8), line.subarray(9), where);
    if (!isObject(change) || !isInt(change.rev, 1) || (lines.length && change.rev !== lines.at(-1).rev + 1)) corrupt(`${where}: out of order`);
    lines.push(change);
    start = end + 1;
  }
  return { lines, size: start };
}

function encodeLine(change) {
  const body = Buffer.from(JSON.stringify(change));
  return Buffer.concat([Buffer.from(`${crc32(body)} `), body, Buffer.from('\n')]);
}

export class Journal {
  constructor(dir, io) {
    this.io = io;
    this.file = path.join(dir, 'journal.log');
    this.snapshot = path.join(dir, 'snapshot.json');
    this.draft = path.join(dir, 'snapshot.tmp');
  }

  // Reads every stored change. A last line without its newline never finished and is cut off.
  async load() {
    const [stored, bytes] = await onDisk(() => Promise.all([readBytes(this.snapshot), readBytes(this.file)]));
    const changes = readSnapshot(stored), { lines, size } = readJournal(bytes);
    if (lines.length && lines[0].rev > changes.length + 1) corrupt('journal.log: changes are missing');
    this.count = lines.length;
    this.size = size;
    this.torn = size < bytes.length; // the file holds bytes past `size` that belong to no change
    await onDisk(() => this.mend());
    return [...changes, ...lines.slice(Math.max(0, changes.length - (lines[0]?.rev ?? 1) + 1))];
  }

  async mend() {
    if (!this.torn) return;
    await this.io.truncate(this.file, this.size);
    this.torn = false;
  }

  append(changes) {
    const bytes = Buffer.concat(changes.map(encodeLine));
    return onDisk(async () => {
      await this.mend();
      this.size = await sizeOf(this.file);
      try {
        this.torn = true;
        await this.io.append(this.file, bytes);
        this.torn = false;
      } catch (error) {
        await this.mend().catch(() => {});
        throw error;
      }
      this.count += changes.length;
    });
  }

  compact(changes) {
    const body = Buffer.from(JSON.stringify({ version: 1, changes }));
    return onDisk(async () => {
      await this.io.write(this.draft, Buffer.concat([Buffer.from(`${crc32(body)}\n`), body, Buffer.from('\n')]));
      await this.io.rename(this.draft, this.snapshot);
      await this.io.truncate(this.file, 0);
      this.count = 0;
    });
  }
}
