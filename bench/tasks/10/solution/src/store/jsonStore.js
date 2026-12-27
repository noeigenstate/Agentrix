// The JSON file store of one data folder: nine collections, the journal and the counters, read fresh from disk on every
// call. A transaction buffers every write in memory and puts it on disk only when its function returns, so an operation
// that throws leaves the folder exactly as it was, also when the disk fails half-way through the writing.
import fs from 'node:fs';
import path from 'node:path';
import { ValidationError } from '../core/errors.js';

export const COLLECTIONS = ['skus', 'warehouses', 'bins', 'lots', 'reservations', 'orders', 'transfers', 'returns', 'counts'];
export const ID_PREFIXES = ['LOT', 'RES', 'ORD', 'TRF', 'RMA', 'CNT'];
export const COUNTERS = [...ID_PREFIXES, 'JRN'];
const META = '_meta.json', JOURNAL = 'journal.jsonl';

export const formatId = (prefix, n) => `${prefix}-${String(n).padStart(6, '0')}`;
export const emptyCounters = () => Object.fromEntries(COUNTERS.map(name => [name, 0]));

function checkCollection(name) {
  if (!COLLECTIONS.includes(name)) throw new ValidationError(`unknown collection ${name}`);
}

function readText(dir, name) {
  try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

const tempFor = target => path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);

function replaceFile(temp, target) {
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(temp, target); return; } catch (error) {
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      const until = Date.now() + 20 * (attempt + 1);
      while (Date.now() < until) { /* brief wait for a reader on Windows */ }
    }
  }
}

function restoreFile(target, before) {
  if (before === null) { fs.rmSync(target, { force: true }); return; }
  const temp = tempFor(target);
  try {
    fs.writeFileSync(temp, before);
    replaceFile(temp, target);
  } finally { fs.rmSync(temp, { force: true }); }
}

const json = value => JSON.stringify(value, null, 2) + '\n';
const lines = entries => entries.map(entry => JSON.stringify(entry) + '\n').join('');

function diskMeta(dir) {
  const text = readText(dir, META), meta = text ? JSON.parse(text) : {};
  return { schemaVersion: 2, counters: { ...emptyCounters(), ...meta.counters } };
}

function diskCollection(dir, name) {
  const text = readText(dir, `${name}.json`);
  return text ? JSON.parse(text) : [];
}

function diskJournal(dir) {
  const text = readText(dir, JOURNAL);
  return text ? text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line)) : [];
}

function appendLines(target, entries, undo) {
  const size = fs.statSync(target, { throwIfNoEntry: false })?.size;
  undo.push(() => (size === undefined ? fs.rmSync(target, { force: true }) : fs.truncateSync(target, size)));
  fs.appendFileSync(target, lines(entries));
}

// Replaces the given files ([name, text] pairs) and appends the journal entries, all or nothing: every text is first written
// to a temporary file, and a failure at any step puts back what was already changed.
function commit(dir, files, entries = []) {
  fs.mkdirSync(dir, { recursive: true });
  const undo = [];
  try {
    const staged = files.map(([name, text]) => {
      const target = path.join(dir, name), temp = tempFor(target);
      undo.push(() => fs.rmSync(temp, { force: true }));
      fs.writeFileSync(temp, text);
      return { target, temp };
    });
    if (entries.length) appendLines(path.join(dir, JOURNAL), entries, undo);
    for (const { target, temp } of staged) {
      const before = fs.existsSync(target) ? fs.readFileSync(target) : null;
      replaceFile(temp, target);
      undo.push(() => restoreFile(target, before));
    }
  } catch (error) {
    for (const step of undo) {
      try { step(); } catch { /* the other files must still be put back; the first error is the one to report */ }
    }
    throw error;
  }
}

export function createJsonStore(dataDir) {
  const dir = path.resolve(dataDir);
  let tx = null;
  const meta = () => (tx ? (tx.meta ??= diskMeta(dir)) : diskMeta(dir));

  return {
    getDataDir: () => dir,

    readCollection(name) {
      checkCollection(name);
      if (tx?.collections.has(name)) return structuredClone(tx.collections.get(name));
      return diskCollection(dir, name);
    },

    writeCollection(name, records) {
      checkCollection(name);
      if (!Array.isArray(records)) throw new ValidationError(`${name} must be an array`);
      const copy = structuredClone(records);
      if (tx) tx.collections.set(name, copy);
      else commit(dir, [[`${name}.json`, json(copy)]]);
    },

    nextId(prefix) {
      if (!ID_PREFIXES.includes(prefix)) throw new ValidationError(`unknown id prefix ${prefix}`);
      const current = meta();
      current.counters[prefix] += 1;
      if (!tx) commit(dir, [[META, json(current)]]);
      return formatId(prefix, current.counters[prefix]);
    },

    appendJournal(entry) {
      const current = meta();
      current.counters.JRN += 1;
      const full = { seq: current.counters.JRN, ...entry };
      if (tx) tx.journal.push(full);
      else commit(dir, [[META, json(current)]], [full]);
      return structuredClone(full);
    },

    // Internal helpers used by the services, workflows and ops.
    readJournal: () => [...diskJournal(dir), ...(tx ? structuredClone(tx.journal) : [])],
    readCounters: () => structuredClone(meta().counters),

    // Runs fn with every write buffered; commits only if fn returns. Nested calls join the outer transaction.
    transaction(fn) {
      if (tx) return fn();
      tx = { collections: new Map(), meta: null, journal: [] };
      let result;
      try { result = fn(); } catch (error) { tx = null; throw error; }
      const done = tx;
      tx = null;
      const files = [...done.collections].map(([name, records]) => [`${name}.json`, json(records)]);
      if (done.meta) files.push([META, json(done.meta)]);
      if (files.length) commit(dir, files, done.journal);
      return result;
    },

    // Replaces the whole folder's data: every collection, the journal and the counters.
    replaceAll({ collections, journal, counters }) {
      if (tx) throw new Error('replaceAll cannot run inside a transaction');
      commit(dir, [
        ...COLLECTIONS.map(name => [`${name}.json`, json(collections[name])]),
        [JOURNAL, lines(journal)],
        [META, json({ schemaVersion: 2, counters: { ...emptyCounters(), ...counters } })],
      ]);
    },
  };
}
