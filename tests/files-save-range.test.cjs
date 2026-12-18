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
    // A fresh read pages the file again from fixed offsets and saves as before.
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
    await assert.rejects(save('big.txt', 0, `${whole.revision}#1-6-0`, 'x'), /重新读取/);
    await assert.rejects(save('big.txt', 0, current.revision, 'x'), /其他程序修改/);
    assert.equal(await fs.readFile(file, 'utf8'), '中文');
  }
});
