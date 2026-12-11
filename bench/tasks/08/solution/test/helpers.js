import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../src/cli/index.js';
import { createCatalogService } from '../src/features/catalog.js';
import { createCirculationService } from '../src/features/circulation.js';
import { createMemberService } from '../src/features/members.js';
import { createStores } from '../src/store/index.js';

// A temporary data folder removed after the test, a settable UTC clock and the existing services on it.
export function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfkeep-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }));
  const clock = { current: new Date('2026-03-01T10:00:00.000Z') };
  const now = () => new Date(clock.current);
  const stores = createStores(dataDir);
  return {
    dataDir, now, stores,
    setDay: day => { clock.current = new Date(`${day}T10:00:00.000Z`); },
    catalog: createCatalogService({ ...stores, now }),
    members: createMemberService({ members: stores.members, now }),
    circulation: createCirculationService({ ...stores, now }),
    async cli(...argv) {
      const out = { code: null, stdout: '', stderr: '' };
      out.code = await runCli(argv, { dataDir, now, stdout: { write: text => { out.stdout += text; } }, stderr: { write: text => { out.stderr += text; } } });
      return out;
    },
  };
}

export const book = (env, title, totalCopies = 1) => env.catalog.addBook({
  isbn: `978000000${String(env.stores.books.list().length + 1).padStart(3, '0')}0`, title, author: 'Someone', totalCopies,
});
export const member = (env, name) => env.members.registerMember({ name, email: `${name.toLowerCase()}@example.com` });
