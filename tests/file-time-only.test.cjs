// A save after another program touched the file: refused only when its content is no longer what the editor loaded.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { readProjectFile, saveProjectFile, projectFileState, TEXT_PAGE_BYTES } = require('../electron/project-files.cjs');

const CHANGED = /已被其他程序修改/;
async function fixture(t, text) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-time-only-')), file = path.join(dir, 'a.txt'), project = { path: dir };
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(file, text);
  let year = 2001;
  return { file, dir, touch: () => fs.utimes(file, new Date(), new Date(`${year++}-01-01`)), text: () => fs.readFile(file, 'utf8'),
    read: page => readProjectFile(project, 'a.txt', page), state: ({ revision }) => projectFileState(project, 'a.txt', revision),
    save: ({ page, revision }, text) => saveProjectFile(project, 'a.txt', page.index, revision, text) };
}

test('a file whose times alone changed is saved, after a read and after a save', async t => {
  const f = await fixture(t, 'one\r\ntwo\r\n'), first = await f.read();
  await f.touch();
  assert.equal(await f.state(first), 'same');
  const second = await f.save(first, 'one\n2\n');
  await f.touch();
  await f.save(second, 'one\n3\n');
  assert.equal(await f.text(), 'one\r\n3\r\n');
  // The same bytes in a new file, as many programs save.
  const third = await f.read(), other = path.join(f.dir, 'b.txt');
  await fs.writeFile(other, 'one\r\n3\r\n'); await fs.rename(other, f.file);
  await f.save(third, 'one\n4\n');
  assert.equal(await f.text(), 'one\r\n4\r\n');
});

test('a real change is refused, of the same length and outside the part shown too', async t => {
  const long = 'a'.repeat(TEXT_PAGE_BYTES) + 'tail', f = await fixture(t, long), first = await f.read(), theirs = `${long.slice(0, -1)}L`;
  await fs.writeFile(f.file, theirs); await f.touch();
  assert.equal(await f.state(first), 'changed');
  await assert.rejects(f.save(first, 'mine'), CHANGED);
  assert.equal(await f.text(), theirs);
});

test('a change that comes while the content is compared is refused', async t => {
  const f = await fixture(t, 'one\n'), first = await f.read();
  await f.touch();
  const handle = await fs.open(f.file), kind = Object.getPrototypeOf(handle), { read } = kind;
  await handle.close();
  t.after(() => { kind.read = read; });
  kind.read = async function (...args) {
    const answer = await read.apply(this, args);
    if (kind.read !== read) { kind.read = read; await fs.writeFile(f.file, 'two\n'); await f.touch(); }
    return answer;
  };
  await assert.rejects(f.save(first, 'mine\n'), CHANGED);
  assert.equal(await f.text(), 'two\n');
});
