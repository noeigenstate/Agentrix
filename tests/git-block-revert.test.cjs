// Taking back a block changes the bytes of that block alone, whatever Git does to the file between the disk and its own view.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { revertBlocks } = require('../electron/git-block-revert.cjs');
const { ProjectGit, gitEnvironment } = require('../electron/project-git.cjs');

const DONE = { applied: true }, REFUSED = /Git 显示的内容和磁盘上的文件对不上.*没有改动任何内容/;
const LINES = Array.from({ length: 30 }, (_, at) => `line ${at}`);
const text = (lines, end = '\n') => lines.map((line, at) => line + (typeof end === 'function' ? end(at) : end)).join('');
const put = changes => LINES.map((line, at) => changes[at] ?? line);
const DROP = { 'filter.f.clean': 'sed /LOCAL/d', 'filter.f.smudge': 'cat' };

// A repository with a.txt committed as base; config is set before that, and attributes are those of a.txt.
function fixture(t, base, { config = {}, attributes } = {}) {
  // The real path, as Git names it: the tests that stand between two steps know the folder by it.
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-block-'))), file = path.join(dir, 'a.txt');
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { env: gitEnvironment(), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  git('init', '-q');
  for (const [key, value] of Object.entries({ 'user.name': 'Test', 'user.email': 'test@example.invalid', 'core.autocrlf': 'false', ...config })) git('config', key, value);
  if (attributes) fs.writeFileSync(path.join(dir, '.gitattributes'), `*.txt ${attributes}\n`);
  fs.writeFileSync(file, base); git('add', '.'); git('commit', '-qm', 'base');
  const reader = new ProjectGit(), project = { id: 'p', path: dir, kind: 'local' };
  const diff = options => reader.read(project, 'diff', { path: 'a.txt', ...options });
  const apply = (patch, name = 'a.txt') => reader.read(project, 'apply', { path: name, patch, reverse: true });
  const read = () => fs.readFileSync(file, 'latin1');
  const refused = async (patch, name) => {
    const before = fs.readdirSync(dir).map(entry => [entry, fs.statSync(path.join(dir, entry)).mtimeMs]);
    await assert.rejects(apply(patch, name), REFUSED);
    assert.deepEqual(fs.readdirSync(dir).map(entry => [entry, fs.statSync(path.join(dir, entry)).mtimeMs]), before);
  };
  const names = () => fs.readdirSync(dir).filter(name => !name.startsWith('.git'));
  return { dir, file, git, reader, project, diff, apply, read, refused, names, write: data => fs.writeFileSync(file, data) };
}

describe('taking back a block', { concurrency: 4 }, () => {
  test('lines a filter hides are never lost: one block, the whole file, a new and a renamed one are refused', async t => {
    const f = fixture(t, text(LINES), { config: DROP, attributes: 'filter=f' });
    const edited = text(put({ 1: 'one', 10: 'line 10\nLOCAL', 25: 'more' }));
    f.write(edited);
    const { patch, hunks } = await f.diff();
    assert.equal(hunks.length, 2); assert.doesNotMatch(patch, /LOCAL/);
    for (const wanted of [hunks[0].patch, patch]) { await f.refused(wanted); assert.equal(f.read(), edited); }
    const added = 'new\nLOCAL\n', at = path.join(f.dir, 'n.txt');
    fs.writeFileSync(at, added);
    await f.refused((await f.reader.read(f.project, 'diff', { path: 'n.txt', untracked: true })).patch, 'n.txt');
    assert.equal(fs.readFileSync(at, 'utf8'), added);
    fs.renameSync(f.file, at); f.git('add', '-N', 'n.txt');
    const renamed = (await f.reader.read(f.project, 'diff', { path: 'n.txt' })).patch;
    assert.match(renamed, /\nrename from /);
    await f.refused(renamed, 'n.txt');
    assert.equal(fs.readFileSync(at, 'utf8'), edited);
  });

  test('with a filter that hides nothing the block goes, and one that would write other lines anew is refused', async t => {
    const f = fixture(t, text(LINES), { config: DROP, attributes: 'filter=f' });
    f.write(text(put({ 1: 'one', 25: 'more' })));
    const [first] = (await f.diff()).hunks;
    f.git('config', 'filter.f.smudge', 'sed s/more/MORE/');
    await f.refused(first.patch);
    f.git('config', 'filter.f.smudge', 'sed "s/line 1$/LINE 1/"');
    assert.deepEqual([await f.apply(first.patch), f.read()], [DONE, text(put({ 1: 'LINE 1', 25: 'more' }))]);
  });

  test('ident and an encoding that Git converts are refused, and taken back where both views are the same', async t => {
    for (const [attributes, encoding, old] of [['ident', 'utf8', '$Id: 0123 $'], ['working-tree-encoding=UTF-16LE', 'utf16le', 'line 5']]) {
      const f = fixture(t, Buffer.from(text(put({ 5: old })), encoding), { attributes });
      f.write(Buffer.from(text(put({ 1: 'one', 5: old })), encoding));
      const before = f.read();
      await f.refused((await f.diff()).patch);
      assert.equal(f.read(), before);
    }
    const f = fixture(t, text(LINES), { attributes: 'ident', config: { 'core.autocrlf': 'true' } });
    f.write(text(put({ 1: 'one' })));
    assert.deepEqual([await f.apply((await f.diff()).patch), f.read()], [DONE, text(LINES)]);
  });

  for (const [name, options] of [['autocrlf', { config: { 'core.autocrlf': 'true' } }], ['autocrlf=input', { config: { 'core.autocrlf': 'input' } }],
    ['eol=crlf', { attributes: 'text eol=crlf' }]]) test(`${name}: only the block changes, whatever line ends the file has`, async t => {
    const f = fixture(t, text(LINES), options);
    for (const end of ['\n', '\r\n', at => at < 15 ? '\r\n' : '\n', at => at % 2 ? '\r\n' : '\n']) {
      const all = { 0: 'first', 12: 'twelve', 29: 'last' }, edited = text(put(all), end);
      f.write(edited);
      const { hunks, patch } = await f.diff();
      assert.equal(hunks.length, 3);
      for (const [at, line] of [0, 12, 29].entries()) {
        f.write(edited);
        assert.deepEqual([await f.apply(hunks[at].patch), f.read()], [DONE, text(put({ ...all, [line]: undefined }), end)]);
      }
      f.write(edited);
      assert.deepEqual([await f.apply(patch), f.read(), f.names()], [DONE, text(LINES, end), ['a.txt']]);
    }
  });

  test('lines taken away and added come back with the line ends around them', async t => {
    const f = fixture(t, text(LINES), { config: { 'core.autocrlf': 'true' } }), end = at => at < 15 ? '\r\n' : '\n';
    const raw = LINES.map((line, at) => line + end(at));
    f.write([...raw.slice(2, 10), 'added\n', ...raw.slice(10, 20), ...raw.slice(22)].join(''));
    assert.deepEqual([await f.apply((await f.diff()).patch), f.read()], [DONE, raw.join('')]);
  });

  test('a file without a newline at its end, before or now', async t => {
    const bare = text(LINES).slice(0, -1);
    for (const [base, edited, back] of [[bare, text(LINES, '\r\n'), text(LINES, '\r\n').slice(0, -2)], [text(LINES), text(LINES, '\r\n').slice(0, -2), text(LINES, '\r\n')],
      [bare, text(put({ 29: 'last' })).slice(0, -1), bare]]) {
      const f = fixture(t, base, { config: { 'core.autocrlf': 'true' } });
      f.write(edited);
      assert.deepEqual([await f.apply((await f.diff()).patch), f.read()], [DONE, back]);
    }
  });

  test('line ends the view does show, and other bytes, come back as they were', async t => {
    const latin = (changes, end) => Buffer.from(text(put({ 10: '\xff', ...changes }), end), 'latin1');
    const f = fixture(t, latin({}, '\r\n')), end = at => at < 20 ? '\r\n' : '\n', later = { 25: 'more' };
    f.git('config', 'core.autocrlf', 'true');
    f.write(latin({ 1: '\xc3\xa9', ...later }, end));
    const [first] = (await f.diff()).hunks;
    assert.deepEqual([await f.apply(first.patch), f.read()], [DONE, latin(later, end).toString('latin1')]);
  });

  test('a file changed or written anew during the revert keeps that text', async t => {
    for (const name of ['writeFile', 'link']) {
      const f = fixture(t, text(LINES), { config: { 'core.autocrlf': 'true' } }), theirs = text(put({ 1: 'one', 2: 'theirs' }));
      f.write(text(put({ 1: 'one' })));
      const { patch } = await f.diff(), real = fs.promises[name];
      t.after(() => { fs.promises[name] = real; });
      // The new text is written beside the file first, and put in its place last.
      fs.promises[name] = async (from, ...rest) => {
        if (path.dirname(String(from)) === f.dir) { fs.promises[name] = real; f.write(theirs); }
        return real(from, ...rest);
      };
      await assert.rejects(f.apply(patch), name === 'link' ? /没有丢掉任何内容/ : { code: 'OUTDATED' });
      assert.equal(f.read(), theirs);
      const beside = f.names().filter(entry => entry !== 'a.txt').map(entry => fs.readFileSync(path.join(f.dir, entry), 'utf8'));
      assert.deepEqual(beside, name === 'link' ? [text(put({ 1: 'one' }))] : []);
    }
  });

  test('the file keeps its rights, and a change of rights alone leaves its bytes', { skip: process.platform === 'win32' && 'Windows has no such rights' }, async t => {
    const f = fixture(t, text(LINES), { config: { ...DROP, 'core.autocrlf': 'true', 'core.filemode': 'true' }, attributes: 'filter=f' }), mode = () => fs.statSync(f.file).mode & 0o777;
    fs.chmodSync(f.file, 0o600); f.write(text(put({ 1: 'one' })));
    assert.deepEqual([await f.apply((await f.diff()).patch), mode()], [DONE, 0o600]);
    f.write(`${text(LINES)}LOCAL\n`); fs.chmodSync(f.file, 0o755);
    assert.deepEqual([await f.apply((await f.diff()).patch), mode(), f.read()], [DONE, 0o644, `${text(LINES)}LOCAL\n`]);
  });
});

// Replaces functions of fs, so it runs beside no other test.
test('a full disk without second names never leaves a part of the file', async t => {
  const f = fixture(t, text(LINES), { config: { 'core.autocrlf': 'true' } }), { link, copyFile } = fs.promises;
  f.write(text(put({ 1: 'one' })));
  const { patch } = await f.diff();
  t.after(() => Object.assign(fs.promises, { link, copyFile }));
  fs.promises.link = async (from, to) => { if (path.dirname(to) === f.dir) throw Object.assign(new Error('no links'), { code: 'EPERM' }); return link(from, to); };
  fs.promises.copyFile = async (from, to, mode) => {
    if (path.dirname(to) !== f.dir) return copyFile(from, to, mode);
    fs.writeFileSync(to, 'line 0\nli'); throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  };
  assert.deepEqual([await f.apply(patch), f.read(), f.names()], [DONE, text(LINES), ['a.txt']]);
});

// A block that is kept, unstaged or taken back is the one at the clicked place, also where the file holds the same passage twice.
const numbered = (name, count) => Array.from({ length: count }, (_, at) => `${name} ${at}`);
// The passage, whose fifth line is the one that changes.
const passage = value => ['fn() {', '  a;', '  b;', '  c;', `  value = ${value};`, '  d;', '  e;', '  f;', '  return;', '}'];

// What a file holds between its two passages, and what is added or taken away above them: as many lines as from one passage to the other, so a
// start line that does not count them is that of the wrong passage.
const FILES = Object.fromEntries([['near', 0], ['far', 40]].flatMap(([distance, count]) => ['added', 'deleted'].map(above => {
  const moved = numbered('above', count + 10), between = numbered('between', count);
  const lines = (first, second, hasMoved) => [...hasMoved ? moved : [], ...numbered('top', 10), ...passage(first), ...between, ...passage(second)];
  return [`${distance}-${above}.txt`, { before: (...values) => lines(...values, above === 'deleted'), now: (...values) => lines(...values, above === 'added') }];
})));

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-place-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function twice(t, autocrlf, filter) {
  const dir = folder(t), end = autocrlf ? '\r\n' : '\n';
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { env: gitEnvironment(), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  const write = (name, lines) => fs.writeFileSync(path.join(dir, name), text(lines, end));
  git('init', '-q');
  for (const [key, value] of Object.entries({ 'user.name': 'Test', 'user.email': 'test@example.invalid', 'core.autocrlf': String(autocrlf),
    'filter.same.clean': 'cat', 'filter.same.smudge': 'cat' })) git('config', key, value);
  if (filter) fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=same\n');
  for (const [name, { before }] of Object.entries(FILES)) write(name, before(1, 1));
  git('add', '.'); git('commit', '-qm', 'base');
  for (const [name, { now }] of Object.entries(FILES)) write(name, now(2, 2));
  const reader = new ProjectGit(), project = { id: 'p', path: dir, kind: 'local' };
  const blocks = async (name, staged) => {
    const { hunks } = await reader.read(project, 'diff', { path: name, staged });
    assert.equal(hunks.length, 3);
    return hunks.slice(1).map(hunk => hunk.patch);
  };
  const apply = (name, patch, options) => reader.read(project, 'apply', { path: name, patch, ...options });
  return { end, git, write, blocks, apply, disk: name => fs.readFileSync(path.join(dir, name), 'utf8'), index: name => git('show', `:${name}`) };
}

describe('the same passage twice', { concurrency: 4 }, () => {
  for (const autocrlf of [false, true]) for (const filter of [false, true]) {
    test(`only the clicked block changes: autocrlf=${autocrlf}, ${filter ? 'a' : 'no'} filter`, async t => {
      const f = twice(t, autocrlf, filter), wrong = [];
      const check = (what, found, lines, end) => { if (found !== text(lines, end)) wrong.push(what); };
      for (const [name, { before, now }] of Object.entries(FILES)) {
        const unstaged = await f.blocks(name, false);
        f.git('add', name);
        const staged = await f.blocks(name, true);
        for (const at of [0, 1]) {
          const only = [1, 1].with(at, 2), others = [2, 2].with(at, 1);
          f.git('add', name);
          await f.apply(name, staged[at], { cached: true, reverse: true });
          check(`unstage ${name} ${at}`, f.index(name), now(...others));
          f.git('reset', '-q');
          await f.apply(name, unstaged[at], { cached: true });
          check(`keep ${name} ${at}`, f.index(name), before(...only));
          check(`disk of ${name} ${at}`, f.disk(name), now(2, 2), f.end);
          f.git('reset', '-q');
          await f.apply(name, unstaged[at], { reverse: true }).catch(error => wrong.push(error.message));
          check(`revert ${name} ${at}`, f.disk(name), now(...others), f.end);
          f.write(name, now(2, 2));
        }
      }
      assert.deepEqual(wrong, []);
    });
  }
});

// A file with the passage twice, both changed; step stands for git apply, and start is where the hunk of the second one says it begins.
function secondBlock(t, start, step) {
  const dir = folder(t), file = path.join(dir, 'a.txt'), edited = text([...passage(2), ...passage(2)]);
  fs.writeFileSync(file, edited);
  const lines = passage(2).slice(1, 8).flatMap((line, at) => at === 3 ? [{ type: '-', text: '  value = 1;' }, { type: '+', text: line }] : [{ type: ' ', text: line }]);
  const run = async ([command, , ...names]) => command === 'check-attr' ? names.slice(0, -2).map(name => `a.txt\0${name}\0unspecified\0`).join('') : '';
  const reverted = revertBlocks(run, { path: 'a.txt', fullPath: 'a.txt', file, before: fs.lstatSync(file, { bigint: true }), gitDir: dir, patch: '',
    hunks: [{ newStart: start, newLines: 7, lines }], step: () => step(file) });
  return { dir, edited, reverted, read: () => fs.readFileSync(file, 'utf8') };
}

test('a block that is not at its place is refused before anything is written', async t => {
  const f = secondBlock(t, 11, () => assert.fail('git apply ran'));
  await assert.rejects(f.reverted, { code: 'OUTDATED' });
  assert.deepEqual([f.read(), fs.readdirSync(f.dir)], [f.edited, ['a.txt']]);
});

test('a step that changed the other passage is no success, and the file before it stays beside', async t => {
  const write = lines => file => { fs.rmSync(file); fs.writeFileSync(file, text(lines)); };
  await secondBlock(t, 12, write([...passage(2), ...passage(1)])).reverted;
  const f = secondBlock(t, 12, write([...passage(1), ...passage(2)]));
  await assert.rejects(f.reverted, /没有丢掉任何内容/);
  const beside = fs.readdirSync(f.dir).filter(name => name !== 'a.txt').map(name => fs.readFileSync(path.join(f.dir, name), 'utf8'));
  assert.deepEqual(beside, [f.edited]);
});
