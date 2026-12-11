import fs from 'node:fs';
import path from 'node:path';
import { formatId } from '../core/id.js';

// A collection file holds `{ nextId, items }`. Reading parses the file afresh, so callers always get their own copy.
export function readCollection(file) {
  if (!fs.existsSync(file)) return { nextId: 1, items: [] };
  const { nextId, items } = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { nextId, items };
}

// Writes a temporary file beside the target and renames it over, so a crash never leaves half a file.
export function writeCollection(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(temp, file);
}

// Records with ids `<prefix>-0001`, `<prefix>-0002`, ... The file is read on every call, so any number of
// collections opened on the same file see each other's writes; ids are never reused, even after a removal.
export function createCollection(file, prefix) {
  const change = edit => {
    const data = readCollection(file);
    const result = edit(data);
    writeCollection(file, data);
    return result === undefined ? undefined : structuredClone(result);
  };
  const get = id => readCollection(file).items.find(item => item.id === id) ?? null;
  return {
    // `fields` must not carry an id; the new record is returned.
    create: fields => change(data => {
      const record = { id: formatId(prefix, data.nextId), ...structuredClone(fields) };
      data.nextId += 1;
      data.items.push(record);
      return record;
    }),
    get,
    list: (predicate = () => true) => readCollection(file).items.filter(predicate),
    // Shallow-merges `patch` into the record; returns the updated record, or null when there is none.
    update: (id, patch) => (get(id) ? change(data => {
      const index = data.items.findIndex(item => item.id === id);
      data.items[index] = { ...data.items[index], ...structuredClone(patch), id };
      return data.items[index];
    }) : null),
    remove(id) {
      if (!get(id)) return false;
      change(data => { data.items = data.items.filter(item => item.id !== id); });
      return true;
    },
  };
}
