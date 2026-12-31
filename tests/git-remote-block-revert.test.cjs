// Keeping, unstaging and taking back a block does the same in a project on a server as in one on this computer: one list of cases runs through both. The server's side is the
// real worker (integration/remote-worker.py) on a repository of this computer; tests/git-block-revert.test.cjs asks more of the local side alone.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { ProjectGit, gitEnvironment } = require('../electron/project-git.cjs');

const worker = path.resolve(__dirname, '../integration/remote-worker.py'), python = process.platform === 'win32' ? 'python' : 'python3';
const skip = spawnSync(python, ['--version']).error ? 'Python is not installed' : false;
const SCRIPT = `import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location("w", sys.argv[1]); w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
worker = w.Worker(lambda message: None); worker.root = os.path.realpath(sys.argv[2]); request = json.load(sys.stdin.buffer)
try: answer = {"value": worker.git(request["action"], request.get("value"))}
except (OSError, ValueError) as error: answer = {"error": str(error)}
print(json.dumps(answer))`;
const NOT_SHOWN = 'Git 显示的内容和磁盘上的文件对不上（过滤器、ident 或编码转换改动了它），还原会丢掉或改掉没有显示的内容，所以没有改动任何内容；请在编辑器里手动改回，或先备份这个文件再到终端里用 git 还原。';
const LINES = Array.from({ length: 30 }, (_, at) => `line ${at}`);
const put = changes => LINES.map((line, at) => changes[at] ?? line);
const text = (lines, end = '\n') => lines.map((line, at) => line + (typeof end === 'function' ? end(at) : end)).join('');
const half = at => at < 15 ? '\r\n' : '\n', other = at => at % 2 ? '\r\n' : '\n', BARE = text(LINES).slice(0, -1);
const CRLF = { 'core.autocrlf': 'true' }, DROP = { 'filter.f.clean': 'sed /LOCAL/d', 'filter.f.smudge': 'cat' }, FILTER = { config: DROP, attributes: 'filter=f' };
const EDITS = { 0: 'first', 12: 'twelve', 29: 'last' }, RAW = LINES.map((line, at) => line + half(at));
const ID = put({ 5: '$Id: 0123 $' }), wide = lines => Buffer.from(text(lines), 'utf16le').toString('latin1');

// base is committed, then edited stands on disk; hunk: the block taken back, or the whole file. back: the file afterwards; without it the step is refused.
// config is set before the commit and later after the view was read; name: what a.txt is called by then; folder: the project's folder in the repository.
const CASES = {
  'a line that a filter hides, one block': { ...FILTER, edited: text(put({ 1: 'one', 10: 'line 10\nLOCAL', 25: 'more' })), hunk: 0 },
  'a line that a filter hides, the whole file': { ...FILTER, edited: text(put({ 1: 'one', 10: 'line 10\nLOCAL' })) },
  'a line that a filter hides, a new file': { ...FILTER, untracked: 'n.txt', edited: 'new\nLOCAL\n' },
  'a line that a filter hides, a renamed file': { ...FILTER, name: 'n.txt', edited: text(put({ 1: 'one', 10: 'line 10\nLOCAL' })) },
  'a filter that would write other lines anew': { ...FILTER, edited: text(put({ 1: 'one', 25: 'more' })), hunk: 0, later: { 'filter.f.smudge': 'sed s/more/MORE/' } },
  'a filter that hides nothing': { ...FILTER, edited: text(put({ 1: 'one', 25: 'more' })), hunk: 0, later: { 'filter.f.smudge': 'sed "s/line 1$/LINE 1/"' },
    back: text(put({ 1: 'LINE 1', 25: 'more' })) },
  'a filter and other line ends': { config: { ...DROP, ...CRLF }, attributes: 'filter=f', edited: text(put(EDITS), half), hunk: 1, back: text(put({ ...EDITS, 12: undefined }), half) },
  'a filter that fails when Git writes': { ...FILTER, edited: text(put({ 1: 'one' })), later: { 'filter.f.smudge': 'false', 'filter.f.required': 'true' }, error: /smudge filter f failed/ },
  'a new file that hides nothing': { ...FILTER, untracked: 'n.txt', edited: 'new\n', back: null },
  ident: { attributes: 'ident', base: text(ID), edited: text(ID.with(1, 'one')) },
  'an encoding': { attributes: 'working-tree-encoding=UTF-16LE', base: wide(LINES), edited: wide(put({ 1: 'one' })) },
  'ident where both views are the same': { attributes: 'ident', config: CRLF, edited: text(put({ 1: 'one' })), back: text(LINES) },
  'eol=crlf': { attributes: 'text eol=crlf', edited: text(put(EDITS), half), hunk: 1, back: text(put({ ...EDITS, 12: undefined }), half) },
  'autocrlf=input': { config: { 'core.autocrlf': 'input' }, edited: text(put(EDITS), '\r\n'), hunk: 2, back: text(put({ ...EDITS, 29: undefined }), '\r\n') },
  'a project below the top': { config: CRLF, folder: 'sub', edited: text(put(EDITS), other), hunk: 0, back: text(put({ ...EDITS, 0: undefined }), other) },
  'lines taken away and added': { config: CRLF, edited: [...RAW.slice(2, 10), 'added\n', ...RAW.slice(10, 20), ...RAW.slice(22)].join(''), back: RAW.join('') },
  'a last line that had no newline': { config: CRLF, base: BARE, edited: text(LINES, '\r\n'), back: text(LINES, '\r\n').slice(0, -2) },
  'a last line that has no newline now': { config: CRLF, edited: text(LINES, '\r\n').slice(0, -2), back: text(LINES, '\r\n') },
  'line ends that Git shows, and bytes that are no UTF-8': { base: text(put({ 10: '\xff' }), '\r\n'), edited: text(put({ 1: 'one', 10: '\xff', 25: 'more' }), '\r\n'), hunk: 0,
    later: CRLF, back: text(put({ 10: '\xff', 25: 'more' }), '\r\n') },
  'a block with bytes that are no UTF-8': { base: text(put({ 1: '\xff' })), edited: text(put({ 1: 'one' })), hunk: 0, error: '无效的补丁。' },
  'a file emptied, and nothing that Git converts': { edited: '', back: text(LINES) },
};
for (const [name, end] of Object.entries({ LF: '\n', CRLF: '\r\n', 'both halves': half, 'every other line': other })) for (const hunk of [0, 1, 2, undefined]) {
  const back = hunk === undefined ? LINES : put({ ...EDITS, [[0, 12, 29][hunk]]: undefined });
  CASES[`autocrlf, line ends ${name}, ${hunk === undefined ? 'the whole file' : `block ${hunk + 1}`}`] = { config: CRLF, edited: text(put(EDITS), end), hunk, back: text(back, end) };
}

// A block that is kept, unstaged or taken back is the one that was clicked, also where a file holds the same passage twice. Between the two stand as many
// lines as were added or taken away above them, so a start line that does not count those is that of the wrong passage. The fifth line of each changes.
const numbered = (name, count) => Array.from({ length: count }, (_, at) => `${name} ${at}`);
const passage = value => ['fn() {', '  a;', '  b;', '  c;', `  value = ${value};`, '  d;', '  e;', '  f;', '  return;', '}'];
const TWICE = Object.fromEntries([['near', 0], ['far', 40]].flatMap(([distance, count]) => ['added', 'deleted'].map(above => {
  const lines = (values, hasMoved) => [...hasMoved ? numbered('above', count + 10) : [], ...numbered('top', 10), ...passage(values[0]), ...numbered('between', count), ...passage(values[1])];
  return [`${distance}-${above}.txt`, { before: values => lines(values, above === 'deleted'), now: values => lines(values, above === 'added') }];
})));
const STEPS = { keep: { cached: true }, unstage: { cached: true, reverse: true }, revert: { reverse: true } };
for (const step of Object.keys(STEPS)) for (const autocrlf of [false, true]) for (const filter of [false, true]) {
  const end = autocrlf ? '\r\n' : '\n', back = {};
  for (const [file, { before, now }] of Object.entries(TWICE)) for (const at of [0, 1]) {
    const clicked = [1, 1].with(at, 2), others = [2, 2].with(at, 1), index = { keep: before(clicked), unstage: now(others), revert: before([1, 1]) }[step];
    back[`${file}, block ${at + 1}`] = { error: null, index: text(index), disk: text(now(step === 'revert' ? others : [2, 2]), end) };
  }
  CASES[`the same passage twice, ${step}, autocrlf=${autocrlf}, ${filter ? 'a' : 'no'} filter`] = { step, end, back,
    config: { 'core.autocrlf': String(autocrlf), 'filter.same.clean': 'cat', 'filter.same.smudge': 'cat' }, ...(filter ? { attributes: 'filter=same' } : {}) };
}

// An empty repository, and the project in it as one side reads it.
async function open(t, side, { config, attributes, folder = '.' }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-both-'))), top = path.join(root, 'repo'), dir = path.join(top, folder), at = file => path.join(dir, file);
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const run = promisify(execFile), git = async (...args) => (await run('git', ['-C', dir, ...args], { env: gitEnvironment(), windowsHide: true, encoding: 'latin1' })).stdout;
  const set = async values => { for (const [key, value] of Object.entries(values)) await git('config', key, value); };
  fs.mkdirSync(dir, { recursive: true }); await git('init', '-q', top);
  await set({ 'user.name': 'Test', 'user.email': 'test@example.invalid', 'core.autocrlf': 'false', ...config });
  if (attributes) fs.writeFileSync(at('.gitattributes'), `*.txt ${attributes}\n`);
  const request = async (_op, message) => {
    const asked = run(python, ['-B', '-c', SCRIPT, worker, dir], { maxBuffer: 1 << 24, windowsHide: true });
    asked.child.stdin.end(JSON.stringify(message));
    const { value, error } = JSON.parse((await asked).stdout);
    if (error) throw new Error(error);
    return value;
  };
  const reader = new ProjectGit(() => ({ request })), project = side === 'server' ? { id: 'p', kind: 'ssh', path: '/srv/p' } : { id: 'p', kind: 'local', path: dir };
  const apply = (file, patch, options) => reader.read(project, 'apply', { path: file, patch, ...options }).then(() => null, ({ message }) => message);
  return { dir, at, git, set, apply, diff: (file, options) => reader.read(project, 'diff', { path: file, ...options }) };
}

// What one side makes of a case: its error, and every file of the project with its bytes.
async function outcome(t, side, { base = text(LINES), edited, hunk, later = {}, name = 'a.txt', untracked, ...given }) {
  const { dir, at, git, set, apply, diff } = await open(t, side, given), target = untracked ?? name;
  fs.writeFileSync(at('a.txt'), base, 'latin1'); await git('add', '.'); await git('commit', '-qm', 'base');
  if (name !== 'a.txt') { fs.renameSync(at('a.txt'), at(name)); fs.writeFileSync(at(name), edited, 'latin1'); await git('add', '-N', name); }
  fs.writeFileSync(at(target), edited, 'latin1');
  const seen = await diff(target, untracked ? { untracked: true } : {});
  await set(later);
  const patch = hunk === undefined ? seen.patch : seen.hunks[hunk].patch;
  assert.ok(patch);
  const error = await apply(target, patch, STEPS.revert);
  return { error, target, files: Object.fromEntries(fs.readdirSync(dir).filter(file => !file.startsWith('.git')).map(file => [file, fs.readFileSync(at(file), 'latin1')])) };
}

// What one side makes of the files of TWICE: for each block clicked its error, and the file in the index and on disk.
async function clicks(t, side, { step, end, ...given }) {
  const { at, git, apply, diff } = await open(t, side, given), found = {};
  const write = (file, lines) => fs.writeFileSync(at(file), text(lines, end));
  for (const [file, { before }] of Object.entries(TWICE)) write(file, before([1, 1]));
  await git('add', '.'); await git('commit', '-qm', 'base');
  for (const [file, { now }] of Object.entries(TWICE)) {
    const reset = async () => {
      write(file, now([2, 2]));
      if (step === 'unstage') await git('add', file);
      if (step === 'keep') await git('reset', '-q');
    };
    await reset();
    const { hunks } = await diff(file, { staged: step === 'unstage' });
    assert.equal(hunks.length, 3);
    for (const block of [1, 2]) {
      await reset();
      const error = await apply(file, hunks[block].patch, STEPS[step]);
      found[`${file}, block ${block}`] = { error, index: await git('show', `:./${file}`), disk: fs.readFileSync(at(file), 'latin1') };
    }
  }
  return found;
}

describe('a block of a file, here and on a server', { skip, concurrency: 4 }, () => {
  for (const [title, { step, back, ...given }] of Object.entries(CASES).filter(([, { step }]) => step)) test(title, async t => {
    const [here, server] = await Promise.all(['here', 'server'].map(side => clicks(t, side, { step, ...given })));
    assert.deepEqual({ here, server }, { here: back, server: back });
  });
  for (const [title, { back, error = back === undefined ? NOT_SHOWN : null, ...given }] of Object.entries(CASES).filter(([, { step }]) => !step)) test(title, async t => {
    const [here, server] = await Promise.all(['here', 'server'].map(side => outcome(t, side, given)));
    for (const [side, found] of Object.entries({ here, server })) {
      if (error instanceof RegExp) assert.match(found.error, error, side); else assert.equal(found.error, error, side);
      assert.equal(found.files[found.target] ?? null, back === undefined ? given.edited : back, side);
    }
    assert.deepEqual(server, here);
  });
});
