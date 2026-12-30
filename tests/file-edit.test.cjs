const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { readProjectFile, saveProjectFile, TEXT_PAGE_BYTES } = require('../electron/project-files.cjs');
const { projectPaths } = require('../electron/project-paths.cjs');

test('page boundaries keep CRLF and Unicode intact through edits on either side and successive pages', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-boundary-edit-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const project = { path: directory }, filename = path.join(directory, 'boundary.txt');
  for (const [encoding, bom] of [['utf-8', []], ['utf-8', [239, 187, 191]], ['utf-16le', [255, 254]], ['utf-16be', [254, 255]]]) {
    const units = TEXT_PAGE_BYTES / (encoding === 'utf-8' ? 1 : 2);
    const encode = text => {
      const bytes = Buffer.from(text, encoding === 'utf-8' ? 'utf8' : 'utf16le');
      return Buffer.concat([Buffer.from(bom), encoding === 'utf-16be' ? bytes.swap16() : bytes]);
    };
    const originals = [
      'x'.repeat(units - 1) + '\r\n' + 'y'.repeat(units - 2) + '\r\nTAIL中文🙂\r\nlast',
      ...[1, ...(encoding === 'utf-8' ? [2, 3] : [])].map(offset => 'x'.repeat(units - offset) + '🙂\r\nTAIL中文\r\nlast'),
      ...(encoding === 'utf-8' ? [1, 2].map(offset => 'x'.repeat(units - offset) + '中\r\nTAIL\r\nlast') : []),
    ];
    for (const original of originals) {
      await fs.writeFile(filename, encode(original));
      const first = await readProjectFile(project, 'boundary.txt');
      const pages = await Promise.all(Array.from({ length: first.page.count }, (_, index) => readProjectFile(project, 'boundary.txt', index)));
      assert.equal(pages.map(page => page.content).join(''), original);
      assert.equal(pages[0].page.byteStart, bom.length);
      assert.equal(pages.at(-1).page.byteEnd, encode(original).length);
      for (let index = 1; index < pages.length; index++) {
        assert.equal(pages[index - 1].page.byteEnd, pages[index].page.byteStart);
        assert.ok(!(pages[index - 1].content.endsWith('\r') && pages[index].content.startsWith('\n')), encoding);
      }
      // Each save reads the current revision/page, as the editor does after another page was saved.
      let expected = original;
      for (let index = 0; index < pages.length; index++) {
        const page = await readProjectFile(project, 'boundary.txt', index);
        const [before, after] = index === 0 ? ['x', 'X'] : index === pages.length - 1 ? ['last', 'LAST'] : ['y', 'Y'];
        assert.ok(page.content.includes(before));
        const edited = page.content.replace(/\r\n/g, '\n').replace(before, after);
        await saveProjectFile(project, 'boundary.txt', index, page.revision, edited);
        expected = expected.replace(before, after);
        assert.deepEqual(await fs.readFile(filename), encode(expected), `${encoding} page ${index}`);
      }
      const disk = await fs.readFile(filename), parts = [];
      for (let byteStart = bom.length; byteStart < disk.length;) {
        const next = await readProjectFile(project, 'boundary.txt', { byteStart });
        assert.ok(next.page.byteStart === byteStart && next.page.byteEnd > byteStart);
        assert.ok(!(parts.at(-1)?.endsWith('\r') && next.content.startsWith('\n')));
        parts.push(next.content);
        byteStart = next.page.byteEnd;
      }
      assert.ok(encode(parts.join('')).equals(disk));
    }
  }
});

test('saving an edited page preserves the rest of a large Unicode file and original BOM/encoding', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-file-edit-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const project = { path: directory };
  for (const encoding of ['utf-8', 'utf-16le', 'utf-16be']) {
    const original = 'line\r\n中文🙂 '.repeat(50000);
    let body = Buffer.from(original, encoding === 'utf-8' ? 'utf8' : 'utf16le');
    if (encoding === 'utf-16be') body = body.swap16();
    const bom = Buffer.from(encoding === 'utf-8' ? [239, 187, 191] : encoding === 'utf-16le' ? [255, 254] : [254, 255]);
    const bytes = Buffer.concat([bom, body]);
    await fs.writeFile(path.join(directory, 'large.txt'), bytes);
    const page = await readProjectFile(project, 'large.txt', 1);
    assert.ok(page.size > TEXT_PAGE_BYTES * 2);
    const content = '替换当前段🙂\n第二行';
    let replacement = Buffer.from(content.replace(/\n/g, '\r\n'), encoding === 'utf-8' ? 'utf8' : 'utf16le');
    if (encoding === 'utf-16be') replacement = replacement.swap16();
    await saveProjectFile(project, 'large.txt', 1, page.revision, content);
    assert.deepEqual(await fs.readFile(path.join(directory, 'large.txt')), Buffer.concat([bytes.subarray(0, page.page.byteStart), replacement, bytes.subarray(page.page.byteEnd)]));
  }
});

// Needs an account that belongs to a second group.
const group = process.getgroups?.().find(id => id !== process.getgid());
test('a saved file stays with its group and its permissions', { skip: group === undefined }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-edit-group-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'shared.conf'), project = { path: directory };
  await fs.writeFile(filename, 'original');
  await fs.chown(filename, -1, group); await fs.chmod(filename, 0o664);
  const preview = await readProjectFile(project, 'shared.conf');
  await saveProjectFile(project, 'shared.conf', 0, preview.revision, 'saved');
  const saved = await fs.stat(filename);
  assert.deepEqual([await fs.readFile(filename, 'utf8'), saved.gid, saved.mode & 0o777], ['saved', group, 0o664]);
});

test('a changed file cannot be overwritten by an old editor revision', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-edit-conflict-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'source.ts'), project = { path: directory };
  await fs.writeFile(filename, 'original');
  const preview = await readProjectFile(project, 'source.ts');
  await fs.writeFile(filename, 'external newer content');
  await assert.rejects(saveProjectFile(project, 'source.ts', 0, preview.revision, 'my draft'), /其他程序修改|变化/);
  assert.equal(await fs.readFile(filename, 'utf8'), 'external newer content');
  assert.deepEqual((await fs.readdir(directory)).filter(name => name.startsWith('.agentrix-edit-')), []);
  await assert.rejects(saveProjectFile(project, '../outside.txt', 0, preview.revision, 'bad'), /路径/);
  await fs.writeFile(filename, '');
  const empty = await readProjectFile(project, 'source.ts');
  await saveProjectFile(project, 'source.ts', 0, empty.revision, 'new content');
  assert.equal(await fs.readFile(filename, 'utf8'), 'new content');
});

test('path copy preserves selections and uses host-specific absolute paths', () => {
  const local = { path: path.resolve('test project'), kind: 'local' };
  assert.equal(projectPaths(local, ['src/main.ts', 'README.md'], 'relative'), 'src/main.ts\nREADME.md');
  assert.equal(projectPaths(local, ['src/main.ts'], 'absolute'), path.join(local.path, 'src', 'main.ts'));
  assert.equal(projectPaths({ kind: 'ssh' }, ['src/中文.py'], 'absolute', '/srv/my project'), '/srv/my project/src/中文.py');
  assert.equal(projectPaths({ kind: 'ssh' }, ['logs/12:30.txt'], 'absolute', '/srv/my project'), '/srv/my project/logs/12:30.txt');
  assert.throws(() => projectPaths({ kind: 'ssh' }, ['C:/secret'], 'absolute', '/srv/my project'), /路径/);
  if (process.platform === 'win32') assert.throws(() => projectPaths(local, ['12:30.txt'], 'absolute'), /路径/);
  else assert.equal(projectPaths(local, ['12:30.txt'], 'relative'), '12:30.txt');
  assert.equal(projectPaths(local, [''], 'relative'), '.');
  assert.throws(() => projectPaths(local, ['../secret'], 'absolute'), /路径/);
});

test('a save retries a replacement Windows refuses for a moment, and gives up on an outside edit', { skip: process.platform !== 'win32' }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-file-edit-'));
  const rename = fs.rename;
  t.after(async () => { fs.rename = rename; await fs.rm(directory, { recursive: true, force: true }); });
  const project = { path: directory }, file = path.join(directory, 'locked.txt');
  await fs.writeFile(file, 'original');
  let refusals = 2;
  fs.rename = async (...args) => { if (refusals-- > 0) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' }); return rename(...args); };
  const preview = await readProjectFile(project, 'locked.txt', 0);
  await saveProjectFile(project, 'locked.txt', 0, preview.revision, 'saved after two refusals');
  assert.equal(await fs.readFile(file, 'utf8'), 'saved after two refusals');
  const next = await readProjectFile(project, 'locked.txt', 0);
  fs.rename = async () => { await fs.writeFile(file, 'edited elsewhere meanwhile'); throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  await assert.rejects(saveProjectFile(project, 'locked.txt', 0, next.revision, 'my draft'), /其他程序修改/);
  assert.equal(await fs.readFile(file, 'utf8'), 'edited elsewhere meanwhile');
  assert.deepEqual((await fs.readdir(directory)).filter(name => name.endsWith('.tmp')), [], 'no temporary file is left behind');
});
