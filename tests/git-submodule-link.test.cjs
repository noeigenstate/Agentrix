// A link where a submodule was: newer Git ends every read that would look into the submodule, and the Git panel must still show the changes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

// Plays what Git 2.56 does, so that it also happens with a Git that does not check: played answers the path it stops at, if any.
let played = () => null;
const { execFile, execFileSync, spawnSync } = childProcess;
childProcess.execFile = Object.assign((...args) => execFile(...args), { [promisify.custom]: (command, args, options) => {
  const looksInside = args.includes('--ignore-submodules=none') && (args.includes('status') || args.includes('-p') && !args.includes('--cached'));
  const name = looksInside && played(args);
  if (!name) return execFile[promisify.custom](command, args, options);
  const stderr = Buffer.from(`error: expected submodule path '${name}' not to be a symbolic link\n`);
  return Object.assign(Promise.reject(Object.assign(new Error('Command failed'), { code: 128, stdout: Buffer.alloc(0), stderr })), { child: null });
} });
const { ProjectGit } = require('../electron/project-git.cjs');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always',
  '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

// The project is a subfolder of the repository, with the submodules sub and inner. Git is stopped wherever it would look into app/sub, no folder any more.
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-submodule-link-'));
  t.after(() => { played = () => null; return fs.promises.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const lib = path.join(base, 'lib'), root = path.join(base, 'root'), dir = path.join(root, 'app'), moved = path.join(base, 'moved');
  const at = name => path.join(dir, name), write = (name, text) => fs.writeFileSync(at(name), text);
  for (const folder of [lib, root]) { fs.mkdirSync(folder); git(folder, 'init', '-q'); }
  fs.writeFileSync(path.join(lib, 's.txt'), '1\n'); git(lib, 'add', '-A'); git(lib, 'commit', '-qm', 'c');
  for (const name of ['sub', 'inner']) git(root, 'submodule', '--quiet', 'add', lib, `app/${name}`);
  write('a.txt', '1\n'); write('old.txt', 'a\nb\nc\n'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'c');
  fs.renameSync(at('sub'), moved);
  played = args => {
    const paths = args.slice(args.indexOf('--') + 1), asked = args.includes('status') ? !paths.some(name => /exclude.*\)app\/sub$/.test(name)) : paths.includes('sub');
    return asked && !fs.lstatSync(at('sub')).isDirectory() && 'app/sub';
  };
  const project = { id: 'p', kind: 'local', path: dir }, panel = new ProjectGit();
  return { root, at, write, moved, read: (action, value) => panel.read(project, action, value) };
}
// Git on Windows takes a junction for a folder, and a real link needs a right there; a file then stands in, which Git reads as it reads a link.
function replace(f) {
  try { fs.symlinkSync(f.moved, f.at('sub'), 'dir'); } catch (error) { if (error.code !== 'EPERM') throw error; f.write('sub', 'moved'); }
}
const states = status => Object.fromEntries(status.files.map(file => [file.path, file.index + file.worktree]));

test('the list comes with the replaced submodule as changed, and misses nothing else, not even changes inside another submodule', async t => {
  const f = fixture(t); replace(f);
  f.write('a.txt', '2\n'); f.write('new.txt', 'n\n'); f.write('inner/s.txt', '2\n'); git(f.root, 'mv', 'app/old.txt', 'app/name.txt');
  const status = await f.read('status');
  assert.deepEqual(states(status), { sub: '.T', 'a.txt': '.M', 'new.txt': '??', inner: '.M', 'name.txt': 'R.' });
  assert.deepEqual([status.files.length, status.total, status.truncated, Boolean(status.branch)], [5, 5, false, true]);
  assert.match((await f.read('diff', { path: 'name.txt', staged: true })).patch, /^rename from app\/old\.txt$/m);
});

test('the replaced submodule opens as the change it is', async t => {
  const f = fixture(t); replace(f);
  const diff = await f.read('diff', { path: 'sub' });
  assert.deepEqual([diff.submodule, diff.hunks.length], [{ moved: true, dirty: false }, 2]);
});

test('a submodule in conflict stays in conflict, and resolving it is refused with nothing staged', async t => {
  const f = fixture(t), id = git(f.root, 'rev-parse', 'HEAD:app/sub').trim(), entry = stage => `160000 ${stage === 2 ? '1'.repeat(40) : id} ${stage}\tapp/sub\n`;
  const made = spawnSync('git', ['-C', f.root, 'update-index', '--index-info'], { input: `0 ${'0'.repeat(40)}\tapp/sub\n${[1, 2, 3].map(entry).join('')}`, windowsHide: true });
  assert.equal(made.status, 0);
  fs.symlinkSync(f.moved, f.at('sub'), 'junction'); f.write('inner/s.txt', '2\n');
  const before = git(f.root, 'ls-files', '-s');
  await assert.rejects(f.read('resolve', { path: 'sub' }), /是一个文件夹/);
  assert.equal(git(f.root, 'ls-files', '-s'), before);
  const status = await f.read('status');
  assert.deepEqual([states(status), status.conflicts], [{ sub: 'UU', inner: '.M' }, 1]);
});

test('where a link inside another submodule stops Git too, the list says that it is not whole', async t => {
  const f = fixture(t); replace(f); f.write('a.txt', '2\n'); played = () => 'nested';
  const status = await f.read('status');
  assert.deepEqual([states(status), status.truncated, status.totalCut], [{ sub: '.T', 'a.txt': '.M' }, true, true]);
});
