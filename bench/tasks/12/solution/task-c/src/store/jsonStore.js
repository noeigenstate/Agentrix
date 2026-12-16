// The JSON file store of one data folder: nine collections, the journal and the counters, read fresh from disk on every
// call. A transaction buffers every write in memory and puts it on disk only when its function returns, so an operation
// that throws leaves the folder exactly as it was.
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

function writeAtomic(dir, name, text) {
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${name}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  fs.writeFileSync(temp, text);
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(temp, path.join(dir, name)); return; } catch (error) {
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) { fs.rmSync(temp, { force: true }); throw error; }
      const until = Date.now() + 20 * (attempt + 1);
      while (Date.now() < until) { /* brief wait for a reader on Windows */ }
    }
  }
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

function appendLines(dir, entries) {
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, JOURNAL), lines(entries));
}

export function createJsonStore(dataDir) {
  const dir = path.resolve(dataDir);
  let tx = null;
  const meta = () => (tx ? (tx.meta ??= diskMeta(dir)) : diskMeta(dir));
  const saveMeta = value => writeAtomic(dir, META, json(value));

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
      else writeAtomic(dir, `${name}.json`, json(copy));
    },

    nextId(prefix) {
      if (!ID_PREFIXES.includes(prefix)) throw new ValidationError(`unknown id prefix ${prefix}`);
      const current = meta();
      current.counters[prefix] += 1;
      if (!tx) saveMeta(current);
      return formatId(prefix, current.counters[prefix]);
    },

    appendJournal(entry) {
      const current = meta();
      current.counters.JRN += 1;
      const full = { seq: current.counters.JRN, ...entry };
      if (tx) tx.journal.push(full);
      else {
        appendLines(dir, [full]);
        saveMeta(current);
      }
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
      for (const [name, records] of done.collections) writeAtomic(dir, `${name}.json`, json(records));
      if (done.journal.length) appendLines(dir, done.journal);
      if (done.meta) saveMeta(done.meta);
      return result;
    },

    // Replaces the whole folder's data: every collection, the journal and the counters.
    replaceAll({ collections, journal, counters }) {
      if (tx) throw new Error('replaceAll cannot run inside a transaction');
      for (const name of COLLECTIONS) writeAtomic(dir, `${name}.json`, json(collections[name]));
      writeAtomic(dir, JOURNAL, lines(journal));
      saveMeta({ schemaVersion: 2, counters: { ...emptyCounters(), ...counters } });
    },
  };
}
