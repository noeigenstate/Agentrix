import fs from 'node:fs/promises';
import path from 'node:path';

export function createStore(filePath) {
  async function load() {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        nextId: Number.isInteger(parsed.nextId) ? parsed.nextId : 1,
        tickets: Array.isArray(parsed.tickets) ? parsed.tickets : [],
      };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { nextId: 1, tickets: [] };
      }
      throw err;
    }
  }

  async function save(data) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
  }

  return { load, save };
}
