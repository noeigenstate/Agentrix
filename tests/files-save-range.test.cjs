const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { readProjectFile, saveProjectFile, TEXT_PAGE_BYTES: P } = require('../electron/project-files.cjs');
const { registerFilesIpc } = require('../electron/features/files/ipc.cjs');

// The SSH host answers through the files IPC; its worker stands in with the same file functions, as the SSH fixture does.
function hosts(directory) {
  const local = { id: 'local', kind: 'local', path: directory }, remote = { id: 'remote', kind: 'ssh', path: '/srv/project' };
  const handles = new Map();
  registerFilesIpc({ handle: (name, fn) => handles.set(name, fn), listen() {}, send() {}, findProject: id => id === 'local' ? local : remote,
    remoteFor: () => ({ request: async (op, message) => op === 'save-file'
      ? saveProjectFile({ path: directory }, message.path, message.page, message.revision, Buffer.from(message.data, 'base64').toString('utf8'))
      : readProjectFile({ path: directory }, message.path, message.page) }),
    previewResources: { open: () => ({}) } });
  const save = handles.get('project:save-file');
  return { local: (...args) => save('local', ...args), ssh: (...args) => save('remote', ...args) };
}

async function setup(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'files-save-range-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, file: path.join(directory, 'big.txt'), project: { path: directory } };
}

// Page 0 ends inside "中" (one byte before the page end), so its boundary moves over a character; the file uses CRLF.
const original = 'line\r\n' + 'a'.repeat(P - 7) + '中文' + 'b'.repeat(P) + '\r\nTAIL';
const bytes = text => Buffer.from(text.replace(/\r?\n/g, '\r\n'));

test('adjacent reads follow the edited range in both directions and reassemble the file after successive edits', async t => {
  const { file, project } = await setup(t);
  const read = position => readProjectFile(project, 'big.txt', position);
  const save = (page, draft) => saveProjectFile(project, 'big.txt', page.page.index, page.revision, draft);
  const rest = 'TAIL1\nTAIL2\n' + 'b'.repeat(P) + 'end';
  for (const prefix of ['a'.repeat(P - 12), 'a'.repeat(P) + 'XY', 'a'.repeat(P + 8), '']) {
    await fs.writeFile(file, 'a'.repeat(P) + rest);
    const first = await save(await read(0), prefix);
    const next = await read({ byteStart: first.page.byteEnd });
    assert.equal(next.content, rest.slice(0, P));
    const second = await save(next, '中'.repeat(5));
    if (prefix) assert.equal((await read({ byteEnd: second.page.byteStart })).page.byteEnd, Buffer.byteLength(prefix));
    const third = await read({ byteStart: second.page.byteEnd });
    assert.equal(third.content, rest.slice(P));
    const suffix = 'x'.repeat(P - 1) + '🙂\r\nend';
    await save(third, suffix);
    const disk = await fs.readFile(file);
    assert.ok(disk.equals(Buffer.from(prefix + second.content + suffix)));
    const pages = [];
    for (let byteStart = 0; byteStart < disk.length;) {
      const page = await read({ byteStart });
      assert.ok(page.page.byteStart === byteStart && page.page.byteEnd > byteStart);
      pages.push(page.content);
      byteStart = page.page.byteEnd;
    }
    assert.ok(Buffer.from(pages.join('')).equals(disk));
  }
});

test('a CRLF formed across a saved range keeps both exact edges when paging either way', async t => {
  const { file, project } = await setup(t);
  const read = request => readProjectFile(project, 'big.txt', request);
  await fs.writeFile(file, 'a'.repeat(P - 1) + '\r' + 'b'.repeat(P) + '\nKEEP');
  const middle = await read(1);
  const saved = await saveProjectFile(project, 'big.txt', 1, middle.revision, '');
  const left = await read({ byteEnd: saved.page.byteStart }), right = await read({ byteStart: saved.page.byteEnd });
  assert.deepEqual([left.page.byteEnd, right.page.byteStart, right.content], [P, P, '\nKEEP']);
  const inserted = await saveProjectFile(project, 'big.txt', 1, saved.revision, 'X');
  assert.ok(Buffer.from(left.content + inserted.content + right.content).equals(await fs.readFile(file)));
});

test('only a byteEnd at EOF assigns the last index to a range starting on the previous page', async t => {
  const { file, project } = await setup(t), size = 3 * P + 1;
  await fs.writeFile(file, 'a'.repeat(size));
  const requests = [{ byteEnd: size }, { byteStart: size - P }, { byteEnd: size - P }, 3];
  const pages = await Promise.all(requests.map(request => readProjectFile(project, 'big.txt', request)));
  assert.deepEqual(pages.map(({ page }) => page.index), [3, 2, 1, 3]);
});

test('a final character spanning a fixed jump leaves a nonempty last page without overlapping numbered pages', async t => {
  const { file, project } = await setup(t);
  const original = 'a'.repeat(2 * P - 1) + '🙂';
  await fs.writeFile(file, original);
  const read = request => readProjectFile(project, 'big.txt', request);
  const [first, middle, last] = await Promise.all([0, 1, 2].map(read));
  assert.ok(last.content && first.content + middle.content + last.content === original);
  const tail = await read({ byteEnd: first.size });
  assert.ok(tail.page.byteStart === first.size - P && tail.content.endsWith('🙂'));
});

test('empty and nonempty save ranges cannot split UTF-8 characters or UTF-16 surrogate pairs', async t => {
  const { file, project } = await setup(t);
  const utf16 = Buffer.from('\ufeff🙂Z', 'utf16le');
  for (const [data, cut] of [[Buffer.from('中Z'), 1], [utf16, 4], [Buffer.from(utf16).swap16(), 4]]) {
    await fs.writeFile(file, data);
    const { revision, page } = await readProjectFile(project, 'big.txt');
    for (const [start, end] of [[cut, cut], [page.bom, cut], [cut, data.length]]) {
      const forged = revision.split('#')[0] + '#' + start + '-' + end + '-0';
      await assert.rejects(saveProjectFile(project, 'big.txt', 0, forged, 'X'), /重新读取/);
    }
    assert.deepEqual(await fs.readFile(file), data);
  }
});

test('only one nonnegative byte anchor is accepted and stale offsets read the shorter file', async t => {
  const { file, project } = await setup(t);
  await fs.writeFile(file, 'latest');
  const read = anchor => readProjectFile(project, 'big.txt', anchor);
  for (const anchor of [{}, { byteStart: -1 }, { byteEnd: 1.5 }, { byteStart: 0, byteEnd: 3 }, { byteEnd: 2 ** 53 }]) {
    await assert.rejects(read(anchor), /页码/);
  }
  assert.equal((await read({ byteStart: P })).content, 'latest');
  const page = await read({ byteEnd: P });
  await assert.rejects(saveProjectFile(project, 'big.txt', -1, page.revision, 'x'), /页码/);
  await assert.rejects(saveProjectFile(project, 'big.txt', 0, page.revision, 'x'.repeat(16 * P + 1)), /4 MB/);
  assert.equal((await saveProjectFile(project, 'big.txt', 0, page.revision, 'x'.repeat(16 * P))).size, 16 * P);
});

test('BM text stays editable on repeated saves and an extensionless bitmap is still an image', async t => {
  const { file, project } = await setup(t);
  await fs.writeFile(file, 'BMI = weight / height');
  let page = await readProjectFile(project, 'big.txt');
  assert.equal(page.kind, 'text');
  for (const draft of ['BM25 search index\n'.repeat(4), 'BM']) page = await saveProjectFile(project, 'big.txt', 0, page.revision, draft);
  assert.equal(await fs.readFile(file, 'utf8'), 'BM');
  const bmp = Buffer.from('424d3a0000000000000036000000280000000100000001000000010018000000000004000000000000000000000000000000000000000000ff00', 'hex');
  await fs.writeFile(path.join(project.path, 'bitmap'), bmp);
  assert.equal((await readProjectFile(project, 'bitmap')).mimeType, 'image/bmp');
});

test('saves while typing replace only the bytes each save wrote: deletions, insertions and repeated saves, local and SSH', async t => {
  const { directory, file, project } = await setup(t);
  for (const [name, save] of Object.entries(hosts(directory))) {
    await fs.writeFile(file, original);
    const page = await readProjectFile(project, 'big.txt', 0);
    assert.ok(page.content.endsWith('中') && page.page.byteEnd === P + 2, name);
    const rest = original.slice(page.content.length);
    // Each draft is typed on top of the text the previous save sent, before that save answered.
    let draft = page.content.replace(/\r\n/g, '\n'), revision = page.revision;
    const steps = [
      text => text.slice(40), // delete: the fixed page would now pull 40 bytes of the next page in
      text => text + '尾巴', // typed at the end of the page while the deletion was being written
      text => '插入🙂中文'.repeat(30) + text, // insert: the fixed page would push the end of this text out
      text => text + 'Y', // typed at the page end again
      text => text.replace('a', ''),
    ];
    for (const step of steps) {
      const sent = step(draft);
      const answer = await save('big.txt', 0, revision, sent);
      assert.equal(answer.content.replace(/\r\n/g, '\n'), sent, `${name}: the answer is the text written`);
      assert.deepEqual(await fs.readFile(file), Buffer.concat([bytes(sent), Buffer.from(rest)]), name);
      draft = sent; revision = answer.revision;
    }
    // Reading and editing the next page leaves the previous edit intact.
    const fresh = await readProjectFile(project, 'big.txt', 1);
    await save('big.txt', 1, fresh.revision, fresh.content.replace(/\r\n/g, '\n').replace('b', 'B'));
    assert.equal((await fs.readFile(file, 'utf8')).replace(/\r\n/g, '\n'), (draft + rest).replace(/\r\n/g, '\n').replace(/b/, 'B'), name);
  }
});

test('a written range is refused after an outside change, and a forged range that cuts a character is refused', async t => {
  const { directory, file, project } = await setup(t);
  for (const save of Object.values(hosts(directory))) {
    await fs.writeFile(file, original);
    const page = await readProjectFile(project, 'big.txt', 0);
    const answer = await save('big.txt', 0, page.revision, 'short\n');
    await fs.appendFile(file, 'outside');
    await assert.rejects(save('big.txt', 0, answer.revision, 'my draft'), /其他程序修改/);
    assert.ok((await fs.readFile(file, 'utf8')).startsWith('short\r\n文b'));
    const current = await readProjectFile(project, 'big.txt', 0);
    await fs.writeFile(file, '中文');
    const whole = await readProjectFile(project, 'big.txt', 0);
    await assert.rejects(save('big.txt', 0, `${whole.revision.split('#')[0]}#1-6-0`, 'x'), /重新读取/);
    await assert.rejects(save('big.txt', 0, current.revision, 'x'), /其他程序修改/);
    assert.equal(await fs.readFile(file, 'utf8'), '中文');
  }
});
