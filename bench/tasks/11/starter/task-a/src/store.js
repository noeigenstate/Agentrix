import fs from 'node:fs';
import path from 'node:path';

export function createStore(filePath) {
  function load() {
    if (!fs.existsSync(filePath)) {
      return { nextId: 1, tickets: [] };
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      nextId: Number.isInteger(parsed.nextId) ? parsed.nextId : 1,
      tickets: Array.isArray(parsed.tickets) ? parsed.tickets : [],
    };
  }

  function save(data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  }

  return { load, save };
}
