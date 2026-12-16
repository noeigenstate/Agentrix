// Layer 1 — time entries kept in one JSON file.
// Contract: docs/interfaces.md, "1. 数据层".
import fs from 'node:fs';
import path from 'node:path';

const copy = entry => ({ id: entry.id, project: entry.project, minutes: entry.minutes, date: entry.date, note: entry.note });

// Read on every call, so repos sharing a file see each other's changes and ids.
function read(filePath) {
  let data;
  try { data = JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return { nextId: 1, entries: [] };
    throw error;
  }
  const entries = Array.isArray(data.entries) ? data.entries : [];
  const highest = entries.reduce((max, entry) => Math.max(max, entry.id), 0);
  return { nextId: Number.isInteger(data.nextId) ? data.nextId : highest + 1, entries };
}

function write(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data, null, 2));
  fs.renameSync(temp, filePath);
}

const byDateThenId = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id);

export function createEntryRepo(filePath) {
  return {
    add(entry) {
      const data = read(filePath);
      const saved = copy({ ...entry, id: data.nextId });
      write(filePath, { nextId: data.nextId + 1, entries: [...data.entries, saved] });
      return copy(saved);
    },
    get(id) {
      const found = read(filePath).entries.find(entry => entry.id === id);
      return found ? copy(found) : null;
    },
    list({ project, from, to } = {}) {
      return read(filePath).entries
        .filter(entry => (project === undefined || entry.project === project)
          && (from === undefined || entry.date >= from) && (to === undefined || entry.date <= to))
        .sort(byDateThenId).map(copy);
    },
    remove(id) {
      const data = read(filePath);
      const entries = data.entries.filter(entry => entry.id !== id);
      if (entries.length === data.entries.length) return false;
      write(filePath, { nextId: data.nextId, entries });
      return true;
    },
  };
}
