// What a revert on a server leaves on disk when something stands in its way, as tests/git-revert-faults.test.cjs asks of this
// computer: the app's own ProjectGit asks the real worker (integration/remote-worker.py) about a repository of this computer.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { ProjectGit, gitEnvironment } = require('../electron/project-git.cjs');

const exec = promisify(execFile), worker = path.resolve(__dirname, '../integration/remote-worker.py');
const python = process.platform === 'win32' ? 'python' : 'python3';
const skip = spawnSync(python, ['--version']).error ? 'Python is not installed' : false;
const DONE = { applied: true }, LINK = { message: '这个文件现在或原来所在的文件夹是一个链接，还原会改动链接指向的地方；没有改动任何内容。' };
const KEPT = { message: '原来的文件已经恢复；新文件刚才又有改动，所以没有删除，现在两个文件都在。' };
const STOPPED = { message: '这一步用时太久，已经停止；文件和之前一样。请稍后再试。' };
const ASIDE = /^还原没有顺利完成，两份都保留了：原来的那一份在同一个文件夹里，名为 (\.agentrix-revert-[0-9a-f]{12})。$/;
const OLD = Array.from({ length: 30 }, (_, at) => `line ${at}\n`).join(''), NEW = OLD.replace('line 2\n', 'two\n');
// Answers one request, with every git command it ran and the time that was given. Links to folders are junctions on Windows,
// where the worker itself never runs: they are shown to it as the links they stand for. meanwhile: { step, code }, Python that stands for
// another program, or for what stops git, right before the first git command that holds step ('' is before the request).
const script = `import importlib.util, json, os, stat, subprocess, sys, types
spec = importlib.util.spec_from_file_location("w", sys.argv[1]); w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
worker = w.Worker(lambda message: None); worker.root = os.path.realpath(sys.argv[2])
request, steps, run, lstat = json.load(sys.stdin.buffer), [], subprocess.run, os.lstat
meanwhile = request.get("meanwhile")
at = lambda name: os.path.join(worker.root, name)
def write(name, text, mode="w"):
    with open(at(name), mode, newline="") as file: file.write(text)
def act(line):
    global meanwhile
    if meanwhile and meanwhile["step"] in line:
        code, meanwhile = meanwhile["code"], None
        exec(code, globals())
def noted(args, **options):
    act(" ".join(args))
    steps.append({"step": " ".join(args), "timeout": options.get("timeout")})
    return run(args, **options)
def linked(name):
    info = lstat(name)
    return types.SimpleNamespace(st_mode=stat.S_IFLNK) if getattr(info, "st_reparse_tag", 0) == 0xA0000003 else info
subprocess.run = noted
if os.name == "nt": os.lstat = linked
act("")
try: answer = {"value": worker.git(request["action"], request.get("value"))}
except (OSError, ValueError) as error: answer = {"error": str(error)}
print(json.dumps(dict(answer, steps=steps)))`;

// A repository with files committed, opened at open(its folder).
async function fixture(t, files, open = dir => dir) {
  let meanwhile;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-remote-revert-'))), dir = path.join(root, 'repo'), steps = [];
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const at = name => path.join(dir, name), read = name => fs.readFileSync(at(name), 'utf8');
  const git = (...args) => exec('git', ['-C', dir, ...args], { env: gitEnvironment(), windowsHide: true });
  const write = (name, text) => { fs.mkdirSync(path.dirname(at(name)), { recursive: true }); fs.writeFileSync(at(name), text); };
  fs.mkdirSync(dir); await git('init', '-q');
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['core.autocrlf', 'false']]) await git('config', key, value);
  for (const [name, text] of Object.entries(files)) write(name, text);
  await git('add', '.'); await git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(root, 'ask.py'), script);
  const opened = open(dir);
  const request = async (_op, message) => {
    const asked = exec(python, ['-B', path.join(root, 'ask.py'), worker, opened], { maxBuffer: 1 << 24, windowsHide: true });
    asked.child.stdin.end(JSON.stringify({ ...message, meanwhile }));
    meanwhile = undefined;
    const answer = JSON.parse((await asked).stdout);
    steps.push(...answer.steps);
    if (answer.error) throw new Error(answer.error);
    return answer.value;
  };
  const reader = new ProjectGit(() => ({ request })), project = { id: 'p', kind: 'ssh', path: '/srv/p' };
  const patch = async (name, options) => (await reader.read(project, 'diff', { path: name, ...options })).patch;
  const revert = async (name, seen, options) => reader.read(project, 'apply', { path: name, patch: seen ?? await patch(name), reverse: true, ...options });
  const list = async () => (await reader.read(project, 'status')).files.map(file => `${file.index}${file.worktree} ${file.path}`);
  const rename = async (from, to, text) => { write(to, text); fs.rmSync(at(from)); await git('add', '-N', '--', to); };
  // The folder now stands outside the repository, and a link in its place leads there.
  const outside = path.join(root, 'outside');
  const linkOut = name => { fs.mkdirSync(at(name), { recursive: true }); fs.renameSync(at(name), outside); fs.symlinkSync(outside, at(name), 'junction'); };
  const left = () => Object.fromEntries(fs.readdirSync(outside).map(name => [name, fs.readFileSync(path.join(outside, name), 'utf8')]));
  // Reverts name as seen while code runs at step.
  const revertWhile = (name, seen, step, code) => { meanwhile = { step, code }; return revert(name, seen); };
  const names = (folder = '.') => fs.readdirSync(at(folder)).filter(name => name !== '.git').sort();
  return { at, git, read, write, patch, revert, revertWhile, names, list, rename, linkOut, left, steps };
}

describe('a revert on a server', { skip, concurrency: 4 }, () => {
  test('a changed file is not reverted through a folder that is a link now', async t => {
    const f = await fixture(t, { 'img/a.txt': OLD });
    f.write('img/a.txt', NEW);
    const seen = await f.patch('img/a.txt');
    f.linkOut('img');
    await assert.rejects(f.revert('img/a.txt', seen), LINK);
    assert.deepEqual(f.left(), { 'a.txt': NEW });
  });

  test('a new file is not deleted through a folder that is a link now', async t => {
    const f = await fixture(t, { 'x.txt': 'x' });
    f.write('img/a.txt', NEW);
    const seen = await f.patch('img/a.txt', { untracked: true });
    f.linkOut('img');
    await assert.rejects(f.revert('img/a.txt', seen), LINK);
    assert.deepEqual(f.left(), { 'a.txt': NEW });
  });

  for (const [folder, left] of [['old', {}], ['new', { 'b.txt': NEW }]]) test(`a rename is not reverted when the ${folder} name's folder is a link now`, async t => {
    const f = await fixture(t, { 'old/deep/a.txt': OLD });
    await f.rename('old/deep/a.txt', 'new/deep/b.txt', NEW);
    const seen = await f.patch('new/deep/b.txt');
    assert.match(seen, /\nrename from /);
    f.linkOut(`${folder}/deep`);
    await assert.rejects(f.revert('new/deep/b.txt', seen), LINK);
    assert.deepEqual([f.left(), f.read('new/deep/b.txt')], [left, NEW]);
  });

  test('a file is reverted in a project opened through a link', async t => {
    const f = await fixture(t, { 'img/a.txt': OLD }, dir => { fs.symlinkSync(dir, `${dir}-link`, 'junction'); return `${dir}-link`; });
    f.write('img/a.txt', NEW);
    assert.deepEqual([await f.revert('img/a.txt'), f.read('img/a.txt')], [DONE, OLD]);
  });

  test('a changed file that is itself a tracked link is reverted', async t => {
    const f = await fixture(t, { 'x.txt': 'x' });
    try { fs.symlinkSync('one', f.at('link')); } catch (error) { if (error.code !== 'EPERM') throw error; return t.skip('this account may not create links to files'); }
    await f.git('add', 'link'); await f.git('commit', '-qm', 'link');
    fs.rmSync(f.at('link')); fs.symlinkSync('two', f.at('link'));
    const cut = 'os.remove(at("link")); raise subprocess.TimeoutExpired("git", 120)';
    await assert.rejects(f.revertWhile('link', await f.patch('link'), '--whitespace=nowarn', cut), STOPPED);
    assert.deepEqual([fs.readlinkSync(f.at('link')), f.names()], ['two', ['link', 'x.txt']]);
    assert.deepEqual([await f.revert('link'), fs.readlinkSync(f.at('link'))], [DONE, 'one']);
  });

  // The filter stands for another program that touches the new file while git writes the old one.
  for (const [what, meanwhile] of [['changes', 'printf more >> b.txt'], ['is gone', 'rm b.txt']]) test(`the new file ${what} while the old one is brought back`, async t => {
    const f = await fixture(t, { '.gitattributes': 'a.txt filter=busy\n', 'a.txt': OLD });
    await f.rename('a.txt', 'b.txt', NEW);
    const seen = await f.patch('b.txt');
    await f.git('config', 'filter.busy.smudge', `${meanwhile}; cat`);
    if (what === 'is gone') assert.deepEqual([await f.revert('b.txt', seen), f.read('a.txt'), await f.list()], [DONE, OLD, []]);
    else {
      await assert.rejects(f.revert('b.txt', seen), KEPT);
      assert.deepEqual([f.read('a.txt'), f.read('b.txt')], [OLD, `${NEW}more`]);
    }
  });

  test('every step that writes has the long limit, and one that only reads keeps the short one', async t => {
    const f = await fixture(t, { 'a.txt': OLD }), writes = / (?:checkout-index|rm|apply(?!.* --(?:numstat|check)\b))\b/;
    f.write('a.txt', NEW); await f.revert('a.txt');
    f.write('a.txt', NEW); await f.revert('a.txt', await f.patch('a.txt'), { reverse: false, cached: true });
    await f.git('reset', '-q', '--hard');
    await f.rename('a.txt', 'b.txt', NEW); await f.revert('b.txt');
    const slow = f.steps.filter(({ step }) => writes.test(step));
    assert.equal(slow.length, 4);
    assert.deepEqual(slow.filter(({ timeout }) => !(timeout >= 120)), []);
    assert.ok(f.steps.filter(({ step }) => / (?:status|--numstat)\b/.test(step)).every(({ timeout }) => timeout <= 8));
    assert.deepEqual([f.read('a.txt'), fs.existsSync(f.at('b.txt'))], [OLD, false]);
  });

  const LAST = 'line 25\n', TWO = NEW.replace(LAST, 'mine\n'), firstHunk = seen => seen.slice(0, seen.indexOf('\n@@ ', seen.indexOf('@@ ') + 3) + 1);
  const CUT = 'os.remove(at("a.txt")); write("a.txt", ""); raise subprocess.TimeoutExpired("git", 120)';
  const NO_LINKS = 'import errno\ndef refused(*names, **options): raise OSError(errno.EPERM, "no hard links here")\nos.link = refused\n';
  async function renamed(t) {
    const f = await fixture(t, { 'a.txt': OLD });
    await f.rename('a.txt', 'n/b.txt', NEW);
    return { ...f, seen: await f.patch('n/b.txt') };
  }

  test('a new file that is saved again right before it goes stays, and nothing else is left', async t => {
    const f = await renamed(t);
    assert.deepEqual(await f.revertWhile('n/b.txt', f.seen, ' rm ', 'write("n/b.txt", "typed meanwhile")'), DONE);
    assert.deepEqual([f.read('a.txt'), f.read('n/b.txt'), f.names('n')], [OLD, 'typed meanwhile', ['b.txt']]);
  });

  test('a rename taken back leaves no empty folder and no private file', async t => {
    const f = await renamed(t);
    assert.deepEqual([await f.revert('n/b.txt', f.seen), f.names(), await f.list()], [DONE, ['a.txt'], []]);
  });

  for (const links of [true, false]) test(`a new file written between the last look and the move is put back${links ? '' : ' where the disk has no hard links'}`, async t => {
    const f = await renamed(t), code = `rename = os.rename
def late(source, target):
    if source.endswith("b.txt"): write("n/b.txt", "more", "a")
    return rename(source, target)
os.rename = late`;
    await assert.rejects(f.revertWhile('n/b.txt', f.seen, '', (links ? '' : NO_LINKS) + code), KEPT);
    assert.deepEqual([f.read('a.txt'), f.read('n/b.txt'), f.names('n')], [OLD, `${NEW}more`, ['b.txt']]);
  });

  test('a new file stays when the old one is rewritten, or its folder becomes a link, before it goes', async t => {
    const f = await renamed(t);
    await assert.rejects(f.revertWhile('n/b.txt', f.seen, ' rm ', 'write("a.txt", "of someone else")'), { message: '远程文件已变化，请重试。' });
    assert.deepEqual([f.read('a.txt'), f.read('n/b.txt'), f.names('n')], ['of someone else', NEW, ['b.txt']]);
    const g = await renamed(t), swap = 'out = os.path.abspath(at("../outside")); os.rename(at("n"), out); subprocess.check_call(LINK + [at("n"), out], stdout=subprocess.DEVNULL)';
    const link = 'LINK = ["cmd", "/c", "mklink", "/J"] if os.name == "nt" else ["python3", "-c", "import os, sys; os.symlink(sys.argv[2], sys.argv[1])"]\n';
    await assert.rejects(g.revertWhile('n/b.txt', g.seen, ' rm ', link + swap), KEPT);
    assert.deepEqual([g.read('a.txt'), g.left()], [OLD, { 'b.txt': NEW }]);
  });

  for (const [ending, setup] of [['', ''], [' where the disk has no hard links', NO_LINKS]]) test(`a revert that is cut off leaves the file as it was${ending}`, async t => {
    const crlf = text => text.replaceAll('\n', '\r\n'), f = await fixture(t, { 'a.txt': crlf(OLD) });
    f.write('a.txt', crlf(TWO)); fs.chmodSync(f.at('a.txt'), 0o600);
    const seen = await f.patch('a.txt');
    await assert.rejects(f.revertWhile('a.txt', firstHunk(seen), '--whitespace=nowarn', setup + CUT), STOPPED);
    assert.deepEqual([f.read('a.txt'), f.names()], [crlf(TWO), ['a.txt']]);
    if (process.platform !== 'win32') assert.equal(fs.statSync(f.at('a.txt')).mode & 0o777, 0o600);
    assert.deepEqual([await f.revert('a.txt', firstHunk(seen)), f.read('a.txt'), f.names()], [DONE, crlf(OLD.replace(LAST, 'mine\n')), ['a.txt']]);
  });

  test('a file another program wrote while the revert was cut off stays, with the earlier one beside it', async t => {
    const f = await fixture(t, { 'a.txt': OLD });
    f.write('a.txt', TWO);
    const cut = CUT.replace('""', '"of someone else"');
    const { message } = await f.revertWhile('a.txt', await f.patch('a.txt'), '--whitespace=nowarn', cut).then(assert.fail, error => error);
    assert.match(message, ASIDE);
    assert.deepEqual([f.read('a.txt'), f.read(ASIDE.exec(message)[1]), f.names().length], ['of someone else', TWO, 2]);
  });

  test('what a program writes into the open file while git replaces it is kept beside the reverted one', async t => {
    const f = await fixture(t, { 'a.txt': OLD });
    f.write('a.txt', NEW);
    const code = `replace = run
def run(args, **options):
    done = replace(args, **options)
    if "--whitespace=nowarn" in args:
        with open(at(next(name for name in os.listdir(worker.root) if name.startswith(".agentrix-revert-"))), "a") as file: file.write("late")
    return done`;
    const { message } = await f.revertWhile('a.txt', await f.patch('a.txt'), '--whitespace=nowarn', code).then(assert.fail, error => error);
    assert.match(message, ASIDE);
    assert.deepEqual([f.read('a.txt'), f.read(ASIDE.exec(message)[1]).replaceAll('\r', '')], [OLD, `${NEW}late`]);
  });

  test('a deleted file whose revert is cut off is not left empty, and a new file still goes with its folder', async t => {
    const f = await fixture(t, { 'a.txt': OLD });
    fs.rmSync(f.at('a.txt'));
    const seen = await f.patch('a.txt');
    await assert.rejects(f.revertWhile('a.txt', seen, '--whitespace=nowarn', CUT.replace('os.remove(at("a.txt")); ', '')), STOPPED);
    assert.deepEqual(f.names(), []);
    assert.deepEqual([await f.revert('a.txt', seen), f.read('a.txt')], [DONE, OLD]);
    f.write('new/deep/b.txt', NEW);
    assert.deepEqual([await f.revert('new/deep/b.txt', await f.patch('new/deep/b.txt', { untracked: true })), f.names()], [DONE, ['a.txt']]);
  });

  // Another program saves right before git looks at the file, so git refuses. What it saved can look like what a cut-off leaves.
  for (const [ending, setup] of [['', ''], [' where the disk has no hard links', NO_LINKS]]) {
    test(`a save that git refuses to revert over stays as it is, and nothing is left beside it${ending}`, async t => {
      const f = await fixture(t, { 'a.txt': OLD });
      for (const theirs of ['', TWO.slice(0, 12), TWO.slice(0, -20), 'of someone else']) {
        f.write('a.txt', TWO);
        const save = `${setup}os.remove(at("a.txt")); write("a.txt", ${JSON.stringify(theirs)})`;
        await assert.rejects(f.revertWhile('a.txt', await f.patch('a.txt'), '--whitespace=nowarn', save), /patch does not apply/);
        assert.deepEqual([f.read('a.txt'), f.names()], [theirs, ['a.txt']]);
      }
    });
  }

  test('an empty file another program puts where a deleted or renamed one comes back stays', async t => {
    const f = await fixture(t, { 'a.txt': OLD });
    fs.rmSync(f.at('a.txt'));
    await assert.rejects(f.revertWhile('a.txt', await f.patch('a.txt'), '--whitespace=nowarn', 'write("a.txt", "")'), /already exists in working directory/);
    assert.deepEqual([f.read('a.txt'), f.names()], ['', ['a.txt']]);
    const g = await renamed(t);
    await assert.rejects(g.revertWhile('n/b.txt', g.seen, 'checkout-index', 'write("a.txt", "")'), /already exists, no checkout/);
    assert.deepEqual([g.read('a.txt'), g.read('n/b.txt'), g.names('n')], ['', NEW, ['b.txt']]);
  });

  // How git ends once it has left text in a.txt: stopped by the limit, killed, or with an error of its own.
  const ends = (text, how) => `os.path.lexists(at("a.txt")) and os.remove(at("a.txt")); write("a.txt", ${JSON.stringify(text)})\n${how}`;
  const LIMIT = 'raise subprocess.TimeoutExpired("git", 120)', KILLED = 'run = lambda args, **options: subprocess.CompletedProcess(args, -9)';
  const fails = said => `run = lambda args, **options: options["stderr"].write(${JSON.stringify(said)}.encode()) and subprocess.CompletedProcess(args, 128)`;
  const FULL = "error: unable to write file 'a.txt' mode 100644: No space left on device", UNKNOWN = 'fatal: something new';

  for (const [what, how, error] of [['stopped', LIMIT, STOPPED], ['killed', KILLED, Error], ['out of disk space', fails(FULL), { message: FULL }]]) {
    test(`a step that is ${what} past the first changed line leaves everything as it was`, async t => {
      const f = await fixture(t, { 'a.txt': OLD }), half = ends(OLD.slice(0, 60), how);
      f.write('a.txt', TWO);
      await assert.rejects(f.revertWhile('a.txt', await f.patch('a.txt'), '--whitespace=nowarn', half), error);
      assert.deepEqual([f.read('a.txt'), f.names()], [TWO, ['a.txt']]);
      fs.rmSync(f.at('a.txt'));
      await assert.rejects(f.revertWhile('a.txt', await f.patch('a.txt'), '--whitespace=nowarn', half), error);
      assert.deepEqual(f.names(), []);
      const g = await renamed(t);
      await assert.rejects(g.revertWhile('n/b.txt', g.seen, 'checkout-index', half), error);
      assert.deepEqual([g.names(), g.read('n/b.txt')], [['n'], NEW]);
    });
  }

  test('an error that does not say what became of the file leaves both, and none beside a file that is untouched', async t => {
    const f = await fixture(t, { 'a.txt': OLD });
    f.write('a.txt', TWO);
    const seen = await f.patch('a.txt');
    await assert.rejects(f.revertWhile('a.txt', seen, '--whitespace=nowarn', fails(UNKNOWN)), { message: UNKNOWN });
    assert.deepEqual([f.read('a.txt'), f.names()], [TWO, ['a.txt']]);
    const { message } = await f.revertWhile('a.txt', seen, '--whitespace=nowarn', ends('', fails(UNKNOWN))).then(assert.fail, error => error);
    assert.match(message, ASIDE);
    assert.deepEqual([f.read('a.txt'), f.read(ASIDE.exec(message)[1]), f.names().length], ['', TWO, 2]);
  });

  test('a revert never undoes another one of the same file that ended well meanwhile', async t => {
    const f = await fixture(t, { 'a.txt': OLD }), other = 'worker.git("apply", request["value"])\n';
    // Without its last line the file is the start of what it was.
    for (const now of [`${OLD}added\n`, TWO]) {
      for (const [how, ended] of [['', /patch does not apply/], [LIMIT, null]]) {
        f.write('a.txt', now);
        const asked = f.revertWhile('a.txt', await f.patch('a.txt'), '--whitespace=nowarn', other + how);
        if (ended) await assert.rejects(asked, ended); else assert.deepEqual(await asked, DONE);
        assert.deepEqual([f.read('a.txt'), f.names(), await f.list()], [OLD, ['a.txt'], []]);
      }
    }
  });
});
