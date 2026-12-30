const { execFile, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { COPYFILE_EXCL, COPYFILE_FICLONE } = require('node:fs').constants;
const fsp = require('node:fs/promises');
const nodePath = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const IN_USE = '文件正被其他程序占用，或没有写入权限，没有还原。请稍后再试。';
const BOTH_KEPT = '还原没有顺利完成，或文件在这期间又有改动；没有丢掉任何内容：另一份就在旁边，文件名里带有“.agentrix-”，请对照后再处理。';
const GOES_ON = 'Git 没有在限定时间内完成，也没能确认它已经停下，可能还会改动文件。请稍等一会儿再刷新，看看结果。';
const KEPT_GOES_ON = '还原没有在限定时间内完成，也没能确认 Git 已经停下，它可能还会改动这个文件。原来的内容没有丢，就在旁边，文件名里带有“.agentrix-”，请稍等一会儿再对照处理。';
const INVALID_PATCH = '无效的补丁。';
const NO_BIN = '没能把文件移入回收站，没有还原；文件还在原处。';
// Git stopped halfway through a large file would leave its lock on the index behind.
const LONG = { timeout: 120_000 };
// Git gives these errors before it writes: the file is not the one the step was for, or another stands in its place.
const REFUSED = /^(?:error: (?!unable |cannot ).*: (?:patch does not apply|already exists in working directory|wrong type|No such file or directory)|.* already exists, no checkout)$/m;
const PRIVATE_NAME = /\.agentrix-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;

const WINDOWS = process.platform === 'win32', HELPER_MS = 10_000, GONE_MS = 5000, MAX_STEP_OUTPUT = 4 * 1024 * 1024;
// The packaged app has it beside its archive.
const JOB_HELPER = nodePath.join(__dirname, '../../../integration/process-job.exe').replace(/([\\/])app\.asar[\\/]/, '$1');
// Null when it could not do it.
const askJob = (...args) => promisify(execFile)(JOB_HELPER, args, { windowsHide: true, encoding: 'utf8', timeout: HELPER_MS }).then(({ stdout }) => stdout, () => null);

// Whether the promise settles in time.
async function within(promise, ms) {
  const timer = new AbortController();
  try { return await Promise.race([promise.then(() => true), delay(ms, false, { signal: timer.signal })]); } finally { timer.abort(); }
}

// Ends the step's process and all it started, and says whether that is certain.
async function endStep({ pid }, job, closed) {
  if (WINDOWS) return Boolean(job) && await askJob('end', job) !== null && within(closed, GONE_MS);
  const send = signal => { try { process.kill(-pid, signal); return true; } catch (error) { return error.code !== 'ESRCH'; } };
  // Asked first, git takes its locks away.
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    send(signal);
    for (const end = Date.now() + GONE_MS; Date.now() < end; await delay(20)) if (!send(0)) return within(closed, GONE_MS);
  }
  return false;
}

function collect(stream) {
  const chunks = [];
  let size = 0;
  stream.on('data', chunk => { size += chunk.length; if (size <= MAX_STEP_OUTPUT) chunks.push(chunk); });
  return () => Buffer.concat(chunks);
}

// Runs a git command that writes and answers its output; its errors are those of execFile. After the timeout it is ended with all it started: git on
// Windows is often a launcher, whose end alone leaves the real one writing. So the step has a job of its own there, and a process group elsewhere.
// The error with goesOn: that end is not certain, and files may still change.
async function runStep(command, args, { env, input, timeout }) {
  const child = spawn(command, args, { env, windowsHide: true, detached: !WINDOWS });
  const closed = new Promise((resolve, reject) => { child.on('error', reject).once('close', resolve); });
  const stdout = collect(child.stdout), stderr = collect(child.stderr);
  child.stdin.on('error', () => {});
  // Git that waits for its input has started no filter yet, which could be outside the job.
  const job = WINDOWS && child.pid ? await askJob('own', String(child.pid)) : null;
  child.stdin.end(input);
  const killed = !await within(closed, timeout);
  if (killed) {
    if (!await endStep(child, job, closed)) { child.kill(); throw Object.assign(new Error(GOES_ON), { goesOn: true }); }
  // Gives the job's handle back.
  } else if (job) void askJob('end', job);
  if (child.exitCode === 0) return stdout();
  throw Object.assign(new Error(`Git: ${child.signalCode ?? child.exitCode}`), { code: child.exitCode, killed, stdout: stdout(), stderr: stderr() });
}

// The patch was right when it was read, but the file or the index has changed since. Nothing was applied; the code tells it from a patch that never was right.
const outdated = () => Object.assign(new Error(INVALID_PATCH), { code: 'OUTDATED' });

async function lstatInfo(target, options) {
  try { return await fsp.lstat(target, options); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

const look = file => lstatInfo(file, { bigint: true });
const isOneInode = (one, two) => Boolean(one && two) && one.dev === two.dev && one.ino === two.ino;
// Whether both looks saw the same file with the same content. A new name changes ctime, so that is left out.
const isSameContent = (one, two) => isOneInode(one, two) && one.size === two.size && one.mtimeNs === two.mtimeNs;
// Only the start of the file's name: with the whole of a long one, the name would be longer than the disk allows.
const privateName = file => nodePath.join(nodePath.dirname(file), `${[...nodePath.basename(file)].slice(0, 40).join('')}.agentrix-${randomUUID()}`);
// A scanner can hold it for a moment. Never recursive, which could go through a link to a folder.
async function drop(file) {
  for (const end = Date.now() + 4000; ; await delay(100)) {
    try { return await fsp.rm(file, { force: true }); } catch { if (Date.now() >= end) return; }
  }
}

// Gives the file a second name, or a copy with its rights where the disk knows no second names. Never overwrites.
async function addName(file, other) {
  const isLink = (await fsp.lstat(file)).isSymbolicLink();
  // macOS would name what a symbolic link leads to.
  if (!isLink || process.platform !== 'darwin') {
    try { return await fsp.link(file, other); } catch (error) { if (error.code === 'EEXIST') throw error; }
  }
  // Windows gives no second name to a link to a folder, and lets everyone make a junction.
  if (isLink) return fsp.symlink(await fsp.readlink(file), other, 'junction');
  return fsp.copyFile(file, other, COPYFILE_EXCL | COPYFILE_FICLONE);
}

// Puts the file seen back from aside. Only what git leaves when it is cut off, nothing or an empty file, makes way for it; otherwise false, and both stay.
async function putBack(aside, file, seen) {
  try {
    const now = await look(file);
    if (!isOneInode(now, await look(aside)) && !isSameContent(now, seen)) {
      if (now) {
        if (!now.isFile() || now.size) return false;
        const empty = privateName(file);
        await fsp.rename(file, empty);
        if ((await look(empty)).size) { await addName(empty, file); await drop(empty); return false; }
        await drop(empty);
      }
      await addName(aside, file);
    }
    await drop(aside);
    // Git on Windows makes a read-only file writable before it removes it, under all its names.
    if (seen.isFile() && (await look(file)).mode !== seen.mode) await fsp.chmod(file, Number(seen.mode) & 0o7777);
    return true;
  } catch { return false; }
}

// Runs a step that removes or rewrites the file seen, which stands beside its place until the step has ended well: one that fails or is cut off loses nothing.
// Nothing is put back where git refused before it wrote, nor while it may still be writing.
// moves: the step needs the place free; otherwise the file keeps its name too. inUse and changed: the errors when the file cannot be touched or is not the one seen.
async function withAside(file, seen, step, { moves = false, inUse = new Error(IN_USE), changed = outdated() } = {}) {
  const aside = privateName(file);
  // On Windows a file held by another program can get a second name but not lose it again, so a rename to its own name asks first.
  try { await fsp.rename(file, moves ? aside : file); if (!moves) await addName(file, aside); } catch { throw inUse; }
  const kept = await look(aside);
  try {
    if (!isSameContent(seen, moves ? kept : await look(file))) throw changed;
    await step();
  } catch (error) {
    if (error.goesOn) throw new Error(KEPT_GOES_ON);
    if (REFUSED.test(error.message)) await drop(aside);
    else if (!await putBack(aside, file, seen)) throw new Error(BOTH_KEPT);
    throw error;
  }
  // A program that had the file open wrote into it after git had read it.
  if (!isSameContent(kept, await look(aside))) throw new Error(BOTH_KEPT);
  await drop(aside);
}

// Writes the file as the index holds it, never over another. Its name goes in as input (runStep).
const checkOut = (git, path) => git(['checkout-index', '-u', '-z', '--stdin'], { ...LONG, input: `${path}\0` });

// Puts the file back as the index holds it, or brings a deleted one back.
async function restore(git, file, path, before) {
  const step = async () => { await checkOut(git, path); await fsp.lstat(file); };
  return before ? withAside(file, before, step, { moves: true }) : step();
}

// Keeps, unstages or reverts the whole change of a binary file, whose patch holds no content: Git is told its path instead. The caller has compared the patch.
// path is relative to top, the repository's folder; source is the name a renamed file had. created: Git holds no earlier version, so a revert calls trash,
// which must leave the file restorable; announced: Git was told of its name (git add -N), which is taken back then. before: the file as it was when compared, if it is on disk.
async function applyBinary(run, top, { path, source, cached, reverse, created, announced, before, trash }) {
  const git = (args, options) => run(['-C', top, ...args], options), names = source ? [source, path] : [path];
  if (cached) return git(reverse ? ['--literal-pathspecs', 'reset', '-q', '--', ...names] : ['update-index', '--add', '--remove', '--', ...names], LONG);
  const file = nodePath.join(top, path);
  if (!created) return restore(git, file, path, before);
  // Git may refuse, and what it did can be undone, so it goes before the bin.
  if (announced) await git(['update-index', '--force-remove', '--', path], LONG);
  try { await trash(file); } catch {
    if (announced) await git(['--literal-pathspecs', 'add', '-N', '-f', '--', path], LONG).catch(() => {});
    throw new Error(NO_BIN);
  }
}

module.exports = { INVALID_PATCH, LONG, PRIVATE_NAME, applyBinary, checkOut, isSameContent, lstatInfo, outdated, runStep, withAside };
