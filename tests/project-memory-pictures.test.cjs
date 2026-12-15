const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const sync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { folderKey, gather, readArchive, remember, writeMemoryBook } = require('../electron/features/agents/project-memory.cjs');
const { setThumbnailer } = require('../electron/conversation.cjs');

const marks = text => text.split('﻿').length - 1, BOM = process.platform === 'win32' ? 1 : 0;
const lines = async file => (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));

async function memoryRoot(t, name) {
  const prefix = path.join(os.tmpdir(), `agentrix-memory-${name}-`), root = await fs.mkdtemp(prefix);
  t.after(async () => { assert.ok(path.resolve(root).startsWith(prefix)); await fs.rm(root, { recursive: true, force: true }); });
  const folder = path.join(root, 'project'), base = path.join(root, folderKey(folder));
  return { root, folder, archive: base + '.jsonl', book: base + '.md', meta: base + '.meta.json' };
}

// Which files were renamed into place and which were appended to, by extension.
function watchWrites(t) {
  const seen = { rename: [], append: [] }, rename = fs.rename, appendFile = fs.appendFile;
  t.mock.method(fs, 'rename', (source, target) => { seen.rename.push(path.extname(target)); return rename(source, target); });
  t.mock.method(fs, 'appendFile', (file, ...rest) => { seen.append.push(path.extname(file)); return appendFile(file, ...rest); });
  seen.clear = () => { seen.rename.length = 0; seen.append.length = 0; };
  return seen;
}

test('archive and book are renamed into place the first time and only appended to afterwards', async t => {
  const { root, folder, book, meta } = await memoryRoot(t, 'append'), seen = watchWrites(t), round = { key: 'one', at: 1, agent: 'claude', ask: 'original round' };
  await remember(root, folder, [round]);
  await writeMemoryBook(root, folder);
  assert.deepEqual(seen.rename, ['.jsonl', '.md', '.json']);
  seen.clear();
  assert.equal((await writeMemoryBook(root, folder)).rounds.length, 1);
  assert.equal(await remember(root, folder, [round]), 0);
  assert.deepEqual([seen.rename, seen.append], [[], []], 'nothing changed, nothing written');
  await remember(root, folder, [{ ...round, key: 'two', at: 2, ask: 'second round' }]);
  assert.deepEqual((await writeMemoryBook(root, folder)).rounds.map(entry => entry.key), ['one', 'two']);
  assert.deepEqual([seen.rename, seen.append], [[], ['.jsonl', '.md']]);
  const text = await fs.readFile(book, 'utf8');
  assert.equal(marks(text), BOM);
  assert.equal(text.startsWith('﻿'), BOM === 1);
  assert.match(text, /agentrix-memory-book:v2[\s\S]*original round[\s\S]*second round/);
  assert.equal(JSON.parse(await fs.readFile(meta, 'utf8')).bookSize, Buffer.byteLength(text));
});

test('remember calls on one folder are written one after another', async t => {
  const { root, folder, archive } = await memoryRoot(t, 'serial'), renaming = Promise.withResolvers(), publish = Promise.withResolvers();
  const rename = fs.rename, appendFile = fs.appendFile, round = { key: 'one', at: 1, agent: 'codex', ask: 'first' };
  t.mock.method(fs, 'rename', async (source, target) => { if (target === archive) { renaming.resolve(); await publish.promise; } return rename(source, target); });
  const appended = t.mock.method(fs, 'appendFile', (...args) => appendFile(...args));
  const first = remember(root, folder, [round]), second = remember(root, folder, [{ ...round, key: 'two', at: 2 }]);
  await renaming.promise;
  assert.deepEqual(await readArchive(root, folder), []);
  assert.equal(appended.mock.callCount(), 0);
  publish.resolve();
  assert.deepEqual([await first, await second], [1, 1]);
  assert.deepEqual((await lines(archive)).map(entry => entry.key), ['one', 'two']);
});

test('old states of a round are compacted away with an atomic rename and the book is made again', async t => {
  const { root, folder, archive, meta } = await memoryRoot(t, 'compact'), seen = watchWrites(t);
  for (let i = 0; i <= 15; i++) await remember(root, folder, [{ key: 'one', at: 1, agent: 'claude', ask: 'ask', reply: `reply ${i}` }]);
  assert.deepEqual([seen.rename, (await lines(archive)).length], [['.jsonl'], 16]);
  await remember(root, folder, [{ key: 'one', at: 1, agent: 'claude', ask: 'ask', reply: 'reply 16' }]);
  assert.deepEqual([seen.rename, (await lines(archive)).map(entry => entry.reply)], [['.jsonl', '.jsonl'], ['reply 16']]);
  await writeMemoryBook(root, folder);
  assert.equal(JSON.parse(await fs.readFile(meta, 'utf8')).archiveSyncedBytes, (await fs.stat(archive)).size);
});

test('a version 1 archive and newest-first book move to the oldest-first book', async t => {
  const { root, folder, archive, book, meta } = await memoryRoot(t, 'legacy'), rounds = [{ key: 'a', at: 1, agent: 'codex', ask: 'older' }, { key: 'b', at: 2, agent: 'codex', ask: 'newer' }];
  await fs.writeFile(archive, rounds.map(round => JSON.stringify(round)).join('\n') + '\n');
  await fs.writeFile(book, '﻿# Development memory\n\nnewest first.\n\n**User:** newer\n\n**User:** older\n');
  await writeMemoryBook(root, folder);
  const text = await fs.readFile(book, 'utf8');
  assert.ok(text.includes('agentrix-memory-book:v2') && text.indexOf('older') < text.indexOf('newer') && marks(text) === BOM);
  assert.equal(JSON.parse(await fs.readFile(meta, 'utf8')).version, 2);
  const seen = watchWrites(t);
  await remember(root, folder, [{ key: 'c', at: 3, agent: 'codex', ask: 'latest' }]);
  await writeMemoryBook(root, folder);
  assert.deepEqual([seen.rename, (await lines(archive)).length], [[], 3]);
});

test('a line cut short by a crash is neither glued to nor kept beside the next round', async t => {
  const whole = await memoryRoot(t, 'tail'), broken = await memoryRoot(t, 'broken'), round = { key: 'a', at: 1, ask: 'kept' };
  await fs.writeFile(whole.archive, JSON.stringify(round));
  await fs.writeFile(broken.archive, JSON.stringify(round) + '\n{"key":"b","at');
  const seen = watchWrites(t);
  for (const { root, folder } of [whole, broken]) await remember(root, folder, [{ key: 'c', at: 2, ask: 'added' }]);
  assert.deepEqual(seen.rename, ['.jsonl'], 'only the broken archive is written again');
  for (const { archive } of [whole, broken]) assert.deepEqual((await lines(archive)).map(entry => entry.key), ['a', 'c']);
});

test('a lost or damaged sidecar or book is made again from the archive', async t => {
  const { root, folder, book, meta } = await memoryRoot(t, 'rebuild');
  await remember(root, folder, [{ key: 'a', at: 1, ask: 'kept round' }]);
  await writeMemoryBook(root, folder);
  const original = await fs.readFile(book, 'utf8');
  for (const damage of [() => fs.rm(meta), () => fs.writeFile(meta, '{'), () => fs.rm(book), () => fs.appendFile(book, 'edited')]) {
    await damage();
    await writeMemoryBook(root, folder);
    assert.equal(await fs.readFile(book, 'utf8'), original);
    assert.equal(JSON.parse(await fs.readFile(meta, 'utf8')).bookSize, Buffer.byteLength(original));
  }
});

test('an archive with repeated keys reads as its latest states and keeps only round lines', async t => {
  const { root, folder, archive } = await memoryRoot(t, 'duplicates');
  await remember(root, folder, [{ key: 'z', at: 9, ask: 'replaced outside' }]);
  const rows = [{ key: 'one', at: 1, ask: 'ask' }, { key: 'two', at: 2, ask: 'other' }, { key: 'one', at: 1, ask: 'ask', reply: 'done' }];
  await fs.writeFile(archive, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  assert.deepEqual((await writeMemoryBook(root, folder)).rounds.map(round => [round.key, round.reply]), [['one', 'done'], ['two', undefined]]);
  assert.equal(await remember(root, folder, [{ key: 'two', at: 2, ask: 'other', reply: 'ok' }]), 1);
  const stored = await lines(archive);
  assert.ok(stored.every(row => row.key && row.at && row.ask), 'every line is a whole round');
  assert.deepEqual((await readArchive(root, folder)).map(round => round.reply), ['done', 'ok']);
});

test('project memory gathers text without statting or decoding attached and generated pictures', async t => {
  const prefix = path.join(os.tmpdir(), 'agentrix-memory-pictures-'), root = await fs.mkdtemp(prefix);
  t.after(async () => { setThumbnailer(() => null); assert.ok(path.resolve(root).startsWith(prefix)); await fs.rm(root, { recursive: true, force: true }); });
  const cwd = path.join(root, 'project'), codexHome = path.join(root, 'codex'), claudeHome = path.join(root, 'claude'), dir = path.join(codexHome, 'sessions');
  await fs.mkdir(cwd); await fs.mkdir(dir, { recursive: true });
  const file = path.join(root, 'must-not-be-read.png'), id = randomUUID(), at = new Date().toISOString();
  let stats = 0, decoded = 0;
  const stat = sync.statSync;
  t.mock.method(sync, 'statSync', (...args) => { if (args[0] === file) stats++; return stat(...args); });
  setThumbnailer(() => { decoded++; throw new Error('image decoding is forbidden'); }, () => { decoded++; throw new Error('image decoding is forbidden'); });
  const values = [
    { type: 'session_meta', payload: { id, cwd, source: 'cli' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<image name="[Image #1]" path="synthetic.png">' }, { type: 'input_image', image_url: 'data:image/png;base64,SYNTHETIC' }, { type: 'input_text', text: '</image>\nDescribe this' }] } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'ask', content: [{ type: 'local_image', path: file }, { type: 'text', text: 'Describe this' }] } } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', id: 'reply', content: [{ type: 'text', text: 'A synthetic test image.' }] } } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'imageGeneration', id: 'generated', status: 'completed', savedPath: path.join(root, 'generated_images', 'thread', 'generated.png'), result: 'AAAA' } } },
  ];
  await fs.writeFile(path.join(dir, `rollout-${id}.jsonl`), values.map(value => JSON.stringify({ timestamp: at, ...value })).join('\n') + '\n');
  const memory = path.join(root, 'memory'); await gather(memory, cwd, { codexHome, claudeHome });
  const rounds = await readArchive(memory, cwd);
  assert.equal(rounds.length, 1); assert.equal(rounds[0].ask, 'Describe this'); assert.equal(rounds[0].reply, 'A synthetic test image.');
  assert.equal(stats, 0); assert.equal(decoded, 0); assert.ok(!JSON.stringify(rounds).includes('base64'));
});
