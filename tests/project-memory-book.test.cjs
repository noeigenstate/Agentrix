const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { folderKey, remember, writeMemoryBook } = require('../electron/features/agents/project-memory.cjs');

async function memoryRoot(t, name) {
  const prefix = path.join(os.tmpdir(), `agentrix-memory-book-${name}-`), root = await fs.mkdtemp(prefix);
  t.after(async () => { assert.ok(path.resolve(root).startsWith(prefix)); await fs.rm(root, { recursive: true, force: true }); });
  const folder = path.join(root, 'project'), base = path.join(root, folderKey(folder));
  return { root, folder, archive: base + '.jsonl', book: base + '.md', meta: base + '.meta.json' };
}

test('a sidecar with a negative archive offset is treated as lost and the book is made again from every round', async t => {
  const { root, folder, archive, book, meta } = await memoryRoot(t, 'negative');
  const lines = [{ key: 'a', at: 1, ask: 'first round' }, { key: 'b', at: 2, ask: 'second round' }].map(round => JSON.stringify(round) + '\n');
  await fs.writeFile(archive, lines.join(''));
  await fs.writeFile(book, 'stale book\n');
  await fs.writeFile(meta, JSON.stringify({ version: 2, archiveGeneration: 'g', archiveSyncedBytes: -Buffer.byteLength(lines[1]),
    bookSize: Buffer.byteLength('stale book\n'), bookStaleRounds: 0, bookTotalRounds: 0, lastBookAt: 0 }));
  await writeMemoryBook(root, folder);
  const text = await fs.readFile(book, 'utf8');
  assert.ok(text.includes('first round') && text.includes('second round') && !text.includes('stale book'));
  assert.equal(JSON.parse(await fs.readFile(meta, 'utf8')).archiveSyncedBytes, (await fs.stat(archive)).size);
});

test('a sidecar rewritten outside to the same size is read again while the archive stays cached', async t => {
  const { root, folder, book, meta } = await memoryRoot(t, 'same-size');
  await remember(root, folder, [{ key: 'a', at: 1, ask: 'kept round' }]);
  await writeMemoryBook(root, folder);
  const size = (await fs.stat(meta)).size, past = new Date(Date.now() - 60_000);
  await fs.writeFile(meta, 'x'.repeat(size));
  await fs.utimes(meta, past, past);
  await writeMemoryBook(root, folder);
  assert.equal(JSON.parse(await fs.readFile(meta, 'utf8')).bookSize, (await fs.stat(book)).size);
});
