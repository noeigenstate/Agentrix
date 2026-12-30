// What a revert in the Git panel leaves on disk when something stands in its way.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

// Every git command the panel runs, and whether as a step that is ended with all it started; set up before project-git takes execFile and spawn.
const commands = [], { execFile, execFileSync, spawn } = childProcess;
// What another program does just before or after the first command that matches.
let meddler = null;
function meddled(args, held, run, then) {
  const step = args.slice(args.indexOf('-C') + 2).join(' ');
  commands.push({ step, held });
  if (!meddler?.match.test(step)) return run();
  const { before, after } = meddler;
  meddler = null; before?.();
  return after ? then(run(), after) : run();
}
childProcess.execFile = Object.assign((...args) => execFile(...args), { [promisify.custom]: (command, args, options) =>
  meddled(args, false, () => execFile[promisify.custom](command, args, options), (done, after) => Object.assign(done.finally(after), { child: done.child })) });
childProcess.spawn = (command, args, options) => meddled(args, true, () => spawn(command, args, options), (child, after) => child.once('close', after));
const { ProjectGit, gitEnvironment } = require('../electron/project-git.cjs');
const { registerGitIpc } = require('../electron/features/git/ipc.cjs');
const { LONG, withAside } = require('../electron/features/git/binary-step.cjs');

const DONE = { applied: true }, LINK = /是一个链接/;
const TEXT = Array.from({ length: 30 }, (_, at) => `line ${at}\n`).join('');
// The same content as a text file and as a binary one.
const KINDS = [['txt', text => Buffer.from(text)], ['png', text => Buffer.from(`\0${text}`)]];

// A repository with files committed, opened at open(its folder); revert goes through the main process's own handler.
function fixture(t, files, open = dir => dir) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-git-faults-')), dir = path.join(root, 'repo');
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { env: gitEnvironment(), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const at = name => path.join(dir, name), read = name => fs.readFileSync(at(name));
  const write = (name, data) => { fs.mkdirSync(path.dirname(at(name)), { recursive: true }); fs.writeFileSync(at(name), data); };
  fs.mkdirSync(dir); git('init', '-b', 'main');
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['core.autocrlf', 'false']]) git('config', key, value);
  for (const [name, data] of Object.entries(files)) write(name, data);
  git('add', '.'); git('commit', '--allow-empty', '-qm', 'base');
  const reader = new ProjectGit(), project = { id: 'p', path: open(dir), kind: 'local' }, handlers = new Map();
  const f = { trash: async file => fs.renameSync(file, path.join(root, 'binned')) };
  registerGitIpc({ handle: (name, run) => handlers.set(name, run), findProject: () => project, projectGit: reader, affectsEditor: () => false, trash: file => f.trash(file) });
  const patch = async (name, options) => (await reader.read(project, 'diff', { path: name, ...options })).patch;
  const revert = async (name, seen) => handlers.get('project:git-apply')('p', seen ?? await patch(name), { path: name, binary: name.endsWith('.png'), reverse: true });
  const list = async () => (await reader.read(project, 'status')).files.map(file => `${file.index}${file.worktree} ${file.path}`).sort();
  const rename = (from, to, data) => { write(to, data); fs.rmSync(at(from)); git('add', '-N', '--', to); };
  // The folder now stands outside the repository, and a link in its place leads there.
  const linkOut = name => { fs.mkdirSync(at(name), { recursive: true }); fs.renameSync(at(name), path.join(root, 'outside')); fs.symlinkSync(path.join(root, 'outside'), at(name), 'junction'); };
  const outside = () => Object.fromEntries(fs.readdirSync(path.join(root, 'outside')).map(name => [name, fs.readFileSync(path.join(root, 'outside', name))]));
  return Object.assign(f, { root, at, git, read, write, patch, revert, list, rename, linkOut, outside, binned: () => fs.existsSync(path.join(root, 'binned')) });
}

for (const [type, data] of KINDS) {
  const OLD = data(TEXT), NEW = data(TEXT.replace('line 2\n', 'two\n')), a = `a.${type}`, b = `b.${type}`;

  test(`a .${type} file is not reverted through a folder that is a link now, whatever its change`, async t => {
    const changed = fixture(t, { [`img/${a}`]: OLD });
    changed.write(`img/${a}`, NEW);
    const seen = await changed.patch(`img/${a}`);
    changed.linkOut('img');
    await assert.rejects(changed.revert(`img/${a}`, seen), LINK);
    assert.deepEqual(changed.outside(), { [a]: NEW });

    const added = fixture(t, { 'x.txt': 'x' });
    added.write(`img/${a}`, NEW);
    const untracked = await added.patch(`img/${a}`, { untracked: true });
    added.linkOut('img');
    await assert.rejects(added.revert(`img/${a}`, untracked), LINK);
    assert.deepEqual([added.outside(), added.binned()], [{ [a]: NEW }, false]);

    for (const [folder, left] of [['old', {}], ['new', { [b]: NEW }]]) {
      const renamed = fixture(t, { [`old/deep/${a}`]: OLD });
      renamed.rename(`old/deep/${a}`, `new/deep/${b}`, NEW);
      const both = await renamed.patch(`new/deep/${b}`);
      assert.match(both, /\nrename from /);
      renamed.linkOut(`${folder}/deep`);
      await assert.rejects(renamed.revert(`new/deep/${b}`, both), LINK);
      assert.deepEqual([renamed.outside(), renamed.read(`new/deep/${b}`)], [left, NEW]);
    }
  });

  test(`a .${type} file is reverted in a project opened through a link`, async t => {
    const f = fixture(t, { [`img/${a}`]: OLD }, dir => { fs.symlinkSync(dir, `${dir}-link`, 'junction'); return `${dir}-link`; });
    f.write(`img/${a}`, NEW);
    assert.deepEqual([await f.revert(`img/${a}`), f.read(`img/${a}`)], [DONE, OLD]);
  });

  test(`every step of a .${type} revert that writes has the long limit and is ended with all it started`, async t => {
    const f = fixture(t, { [a]: OLD }), slow = [];
    const writes = /^(?:-C \S+ )?(?:--literal-pathspecs )?(?:checkout-index|rm|update-index|add|apply(?!.*--numstat))\b/;
    const run = async name => { commands.length = 0; assert.deepEqual(await f.revert(name), DONE); slow.push(...commands.filter(({ step }) => writes.test(step))); };
    f.write(a, NEW); await run(a);
    f.rename(a, b, NEW); await run(b);
    f.write(b, NEW); f.git('add', '-N', b); await run(b);
    assert.ok(slow.length >= 4);
    assert.deepEqual([slow.filter(({ held }) => !held), LONG.timeout >= 120_000], [[], true]);
    assert.deepEqual([f.read(a), fs.existsSync(f.at(b))], [OLD, false]);
  });

  // The filter stands for another program that touches the new file while git writes the old one.
  for (const [what, meanwhile] of [['changes', `printf more >> ${b}`], ['is gone', `rm ${b}`]]) test(`the new .${type} file ${what} while the old one is brought back`, async t => {
    const f = fixture(t, { '.gitattributes': `${a} filter=busy\n`, [a]: OLD });
    f.rename(a, b, NEW);
    const seen = await f.patch(b);
    f.git('config', 'filter.busy.smudge', `${meanwhile}; cat`);
    if (what === 'is gone') {
      assert.deepEqual([await f.revert(b, seen), f.read(a), await f.list()], [DONE, OLD, []]);
      return;
    }
    await assert.rejects(f.revert(b, seen), /原来的文件已经恢复.*两个文件都在/);
    assert.deepEqual([f.read(a), f.read(b)], [OLD, Buffer.concat([NEW, Buffer.from('more')])]);
  });
}

test('a changed file that is itself a tracked link is reverted', async t => {
  const f = fixture(t, { 'x.txt': 'x' });
  try { fs.symlinkSync('one', f.at('link')); } catch (error) { if (error.code !== 'EPERM') throw error; return t.skip('this account may not create links to files'); }
  f.git('-c', 'core.symlinks=true', 'add', 'link'); f.git('config', 'core.symlinks', 'true'); f.git('commit', '-qm', 'link');
  fs.rmSync(f.at('link')); fs.symlinkSync('two', f.at('link'));
  assert.deepEqual([await f.revert('link'), fs.readlinkSync(f.at('link'))], [DONE, 'one']);
});

test('a picture with a name of 220 characters is reverted, and nothing stays beside it', async t => {
  const name = `${'n'.repeat(216)}.png`, f = fixture(t, { [name]: Buffer.from([0, 1]) });
  f.write(name, Buffer.from([0, 2]));
  assert.deepEqual([await f.revert(name), f.read(name)], [DONE, Buffer.from([0, 1])]);
  assert.deepEqual(fs.readdirSync(f.at('.')).sort(), ['.git', name]);
});

test('an announced picture goes to the recycle bin only once git has let go of its name, and gets the name back when the bin refuses', async t => {
  const f = fixture(t, { '.gitignore': '*.png\n' }), name = 'new [1].png', data = Buffer.from([0, 1]);
  f.write(name, data); f.git('add', '-N', '-f', '--', name);
  const seen = await f.patch(name), untouched = async () => assert.deepEqual([f.read(name), f.binned(), await f.list()], [data, false, [`.A ${name}`]]);
  f.write('.git/index.lock', '');
  await assert.rejects(f.revert(name, seen), /index\.lock/);
  fs.rmSync(f.at('.git/index.lock'));
  await untouched();
  const bin = f.trash;
  f.trash = async () => { throw new Error('no bin'); };
  await assert.rejects(f.revert(name, seen), /没能把文件移入回收站/);
  await untouched();
  f.trash = bin;
  assert.deepEqual([await f.revert(name, seen), f.binned(), await f.list()], [DONE, true, []]);
});

const TWO = TEXT.replace('line 2\n', 'two\n').replace('line 25\n', 'twenty-five\n'), MORE = `${TWO}typed meanwhile\n`;
const BOTH_KEPT = /没有丢掉任何内容.*\.agentrix-/, APPLY = /^apply -R --whitespace/, UNLIST = /(^| )rm /;
const firstHunk = patch => patch.slice(0, patch.indexOf('\n@@ ', patch.indexOf('@@ ') + 3) + 1);
const names = (f, folder = '.') => fs.readdirSync(f.at(folder)).filter(name => name !== '.git').sort();
const besides = f => names(f).filter(name => name.includes('.agentrix-'));
const text = (f, name) => f.read(name).toString();

// a.txt was renamed to n/b.txt and edited; revert takes that back.
async function renamedFixture(t) {
  const f = fixture(t, { 'a.txt': TEXT });
  f.rename('a.txt', 'n/b.txt', TWO);
  const seen = await f.patch('n/b.txt');
  return Object.assign(f, { back: () => f.revert('n/b.txt', seen) });
}

test('a rename taken back leaves neither the new file nor its empty folder', async t => {
  const f = await renamedFixture(t);
  assert.deepEqual([await f.back(), names(f), text(f, 'a.txt'), await f.list()], [DONE, ['a.txt'], TEXT, []]);
});

test('a file saved again at the new name while the rename is taken back stays', async t => {
  const f = await renamedFixture(t);
  meddler = { match: UNLIST, before: () => f.write('n/b.txt', MORE) };
  assert.deepEqual([await f.back(), text(f, 'a.txt'), text(f, 'n/b.txt'), names(f, 'n')], [DONE, TEXT, MORE, ['b.txt']]);
});

test('a new file saved after the last look at it is put back', async t => {
  const f = await renamedFixture(t), { rename } = fs.promises;
  t.after(() => { fs.promises.rename = rename; });
  fs.promises.rename = (...args) => { fs.promises.rename = rename; f.write('n/b.txt', MORE); return rename(...args); };
  await assert.rejects(f.back(), /原来的文件已经恢复.*两个文件都在/);
  assert.deepEqual([text(f, 'a.txt'), text(f, 'n/b.txt'), names(f, 'n')], [TEXT, MORE, ['b.txt']]);
});

test('the new file is put back when git cannot let go of its name', async t => {
  const f = await renamedFixture(t);
  meddler = { match: UNLIST, before: () => f.write('.git/index.lock', '') };
  await assert.rejects(f.back(), /index\.lock/);
  assert.deepEqual([text(f, 'a.txt'), text(f, 'n/b.txt'), names(f, 'n')], [TEXT, TWO, ['b.txt']]);
});

test('the new file is not deleted through a folder that became a link while the old one came back', async t => {
  const f = await renamedFixture(t);
  meddler = { match: / diff .*--raw -z -- a\.txt$/, after: () => f.linkOut('n') };
  await assert.rejects(f.back(), /原来的文件已经恢复.*链接/);
  assert.deepEqual([text(f, 'a.txt'), f.outside()], [TEXT, { 'b.txt': Buffer.from(TWO) }]);
});

test('a file held by another program is left untouched', { skip: process.platform !== 'win32' && 'only Windows refuses here' }, async t => {
  const f = await renamedFixture(t), g = fixture(t, { 'c.txt': TEXT });
  g.write('c.txt', TWO);
  const seen = await g.patch('c.txt'), quoted = [f.at('n/b.txt'), g.at('c.txt')].map(file => `'${file.replaceAll("'", "''")}'`);
  const holder = spawn('powershell', ['-NoProfile', '-Command',
    `$held = ${quoted.join(',')} | % { [IO.File]::Open($_, 'Open', 'Read', 'Read') }; 'held'; Start-Sleep 30`], { windowsHide: true });
  const ended = new Promise(resolve => holder.once('exit', resolve));
  try {
    await new Promise(resolve => holder.stdout.once('data', resolve));
    await assert.rejects(f.back(), /原来的文件已经恢复.*占用/);
    assert.deepEqual([text(f, 'a.txt'), text(f, 'n/b.txt'), names(f, 'n')], [TEXT, TWO, ['b.txt']]);
    await assert.rejects(g.revert('c.txt', firstHunk(seen)), /正被其他程序占用.*没有还原/);
    assert.deepEqual([text(g, 'c.txt'), names(g)], [TWO, ['c.txt']]);
  } finally { holder.kill(); await ended; }
});

// Git runs the filter once it has made way for the file it writes, which is empty until the filter is done.
async function filtered(t, name, smudge) {
  const f = fixture(t, { '.gitattributes': `${name} filter=busy\n`, [name]: name.endsWith('.png') ? `\0${TEXT}` : TEXT });
  const edited = name.endsWith('.png') ? `\0${TWO}` : TWO;
  f.write(name, edited);
  const whole = await f.patch(name);
  f.git('config', 'filter.busy.required', 'true'); f.git('config', 'filter.busy.clean', 'cat'); f.git('config', 'filter.busy.smudge', smudge);
  return Object.assign(f, { edited, back: () => f.revert(name, name.endsWith('.png') ? whole : firstHunk(whole)) });
}

// Git for Windows has a launcher in cmd, which the system's PATH names, and the program itself, which its own shell finds first.
const GIT_ROOT = process.platform === 'win32' && path.resolve(execFileSync('git', ['--exec-path'], { windowsHide: true }).toString().trim(), '../../..');
const PATHS = GIT_ROOT ? ['cmd', 'mingw64/bin'].map(folder => [path.join(GIT_ROOT, folder), process.env.PATH].join(path.delimiter)) : [process.env.PATH];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

for (const name of ['a.txt', 'a.png']) {
  PATHS.forEach((PATH, at) => test(`${name} is as it was, rights included, after a revert that is cut off or fails, and stays so (${GIT_ROOT ? ['launcher', 'git itself'][at] : 'git'})`, async t => {
    const { timeout } = LONG, before = process.env.PATH;
    t.after(() => { LONG.timeout = timeout; process.env.PATH = before; });
    process.env.PATH = PATH;
    // What the filter does once its time is over would show that it, or git, went on.
    for (const [smudge, limit] of [['sleep 4; echo > went-on; cat', 1500], ['exit 1', timeout]]) {
      const f = await filtered(t, name, smudge);
      fs.chmodSync(f.at(name), 0o440);
      const { mode } = fs.statSync(f.at(name)), start = Date.now();
      LONG.timeout = limit;
      await assert.rejects(f.back(), limit === timeout ? /smudge/ : /超时/);
      LONG.timeout = timeout;
      assert.deepEqual([text(f, name), fs.statSync(f.at(name)).mode, besides(f)], [f.edited, mode, []]);
      if (limit === timeout) continue;
      fs.chmodSync(f.at(name), 0o640); f.write(name, MORE);
      await sleep(start + 5500 - Date.now());
      assert.deepEqual([text(f, name), names(f)], [MORE, ['.gitattributes', name]]);
    }
  }));

  test(`${name} written by another program during a revert that fails stays, and so does the version before`, async t => {
    const f = await filtered(t, name, `printf theirs > ${name}; exit 1`);
    await assert.rejects(f.back(), BOTH_KEPT);
    const [beside, ...more] = besides(f);
    assert.deepEqual([text(f, name), text(f, beside), more], ['theirs', f.edited, []]);
  });
}

test('nothing is put back while git may still be writing, and the message says so', async t => {
  const f = fixture(t, { 'a.txt': TEXT }), seen = fs.lstatSync(f.at('a.txt'), { bigint: true });
  await assert.rejects(withAside(f.at('a.txt'), seen, async () => { fs.rmSync(f.at('a.txt')); throw Object.assign(new Error('late'), { goesOn: true }); }),
    /没能确认 Git 已经停下.*没有丢.*\.agentrix-/);
  assert.deepEqual([names(f).length, text(f, besides(f)[0])], [1, TEXT]);
});

// Another program has just made the file anew and not written it yet, so git gives up before it writes.
for (const [name, match] of [['a.txt', APPLY], ['a.png', /^(-C \S+ )?checkout-index/]]) test(`${name} made anew by another program is not touched when git refuses`, async t => {
  const f = await filtered(t, name, 'cat');
  let made;
  meddler = { match, before: () => { fs.rmSync(f.at(name), { force: true }); f.write(name, ''); made = fs.lstatSync(f.at(name)).ino; } };
  await assert.rejects(f.back(), /patch does not apply|already exists/);
  assert.deepEqual([text(f, name), fs.lstatSync(f.at(name)).ino, besides(f)], ['', made, []]);
});

test('the version before goes even when a scanner holds it for a moment', { skip: process.platform !== 'win32' && 'only Windows refuses here' }, async t => {
  const f = fixture(t, { 'a.txt': TEXT }), { rm } = fs.promises;
  f.write('a.txt', TWO);
  t.after(() => { fs.promises.rm = rm; });
  let holder;
  fs.promises.rm = async (file, ...rest) => {
    fs.promises.rm = rm;
    holder = spawn('powershell', ['-NoProfile', '-Command',
      `$held = [IO.File]::Open('${file.replaceAll("'", "''")}', 'Open', 'Read', 'Read'); 'held'; Start-Sleep -Milliseconds 1500`], { windowsHide: true });
    await new Promise(resolve => holder.stdout.once('data', resolve));
    return rm(file, ...rest);
  };
  assert.deepEqual([await f.revert('a.txt'), names(f)], [DONE, ['a.txt']]);
  assert.ok(holder);
});

test('a private copy that stays is not in the list of changes, any other new file is', async t => {
  const f = fixture(t, { 'x.txt': 'x' });
  for (const name of ['a.txt.agentrix-0b0e3c1e-8f7b-4c0a-9c55-0123456789ab', 'notes.agentrix-mine']) f.write(name, TEXT);
  assert.deepEqual(await f.list(), ['?? notes.agentrix-mine']);
});

test('a file comes back from a copy where the disk knows no second names', async t => {
  const f = await filtered(t, 'a.txt', 'exit 1'), { link } = fs.promises;
  t.after(() => { fs.promises.link = link; });
  fs.promises.link = async () => { throw Object.assign(new Error('no links'), { code: 'EPERM' }); };
  await assert.rejects(f.back(), /smudge/);
  assert.deepEqual([text(f, 'a.txt'), besides(f)], [TWO, []]);
  f.git('config', 'filter.busy.smudge', 'cat');
  assert.deepEqual([await f.back(), text(f, 'a.txt'), besides(f)], [DONE, TWO.replace('two\n', 'line 2\n'), []]);
});

test('what a program still writes into the file it had open is kept beside the reverted one', async t => {
  const f = fixture(t, { 'a.txt': TEXT });
  f.write('a.txt', TWO);
  const seen = await f.patch('a.txt'), open = fs.openSync(f.at('a.txt'), 'a');
  t.after(() => fs.closeSync(open));
  meddler = { match: APPLY, after: () => fs.writeSync(open, 'typed meanwhile\n') };
  await assert.rejects(f.revert('a.txt', seen), BOTH_KEPT);
  assert.deepEqual([text(f, 'a.txt'), besides(f).map(name => text(f, name))], [TEXT, [MORE]]);
});
