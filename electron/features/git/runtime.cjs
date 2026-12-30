const { execFile: nodeExecFile } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { gitEnvironment } = require('../../project-git.cjs');

const realpathNative = promisify(fs.realpath.native);

const GIT_OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const SPECIAL_CONFIG = /^\s*(?:bare\b(?!\s*=\s*false\s*$)|worktree\s*=|worktreeConfig\b|refstorage\b|\[include|\[extensions\][^\n]*\brefstorage\b)/im;

function isValidBranchName(branch) {
  if (!branch || branch === '@' || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.')) return false;
  if (branch.includes('..') || branch.includes('@{') || branch.includes('//')) return false;
  if (/[\x00-\x1f\x7f ~^:?*[\\]/.test(branch)) return false;
  return branch.split('/').every(part => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
}

async function lstatKind(target) {
  try {
    const info = await fsp.lstat(target);
    if (info.isSymbolicLink()) return 'link';
    if (info.isDirectory()) return 'dir';
    if (info.isFile()) return info.size ? 'file' : 'empty';
    return 'other';
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function resolveGitDirs(dotGit, kind) {
  let gitDir = dotGit;
  if (kind === 'file') {
    const text = await fsp.readFile(dotGit, 'utf8');
    const match = /^gitdir:\s*([^\r\n]+)/.exec(text);
    if (!match) return null;
    gitDir = path.resolve(path.dirname(dotGit), match[1].trim());
  } else if (kind !== 'dir') {
    return null;
  }
  let commonDir = gitDir;
  try {
    const common = (await fsp.readFile(path.join(gitDir, 'commondir'), 'utf8')).replace(/[\r\n]+$/, '');
    if (common) commonDir = path.resolve(gitDir, common);
  } catch (error) {
    if (error.code !== 'ENOENT') return null;
  }
  return { gitDir, commonDir };
}

// Reads .git/HEAD directly off-thread without spawning a git child process.
// Returns { branch } when certain, or null to fall back to `git`.
const pendingHeadReads = new Map();
const MAX_LOOSE_REFS = 200;
const normDir = value => (process.platform === 'win32' ? value.toLowerCase() : value);

async function gitCeilingSet() {
  const raw = process.env.GIT_CEILING_DIRECTORIES;
  if (!raw) return null;
  const parts = raw.split(path.delimiter);
  if (parts.some(part => !part || !path.isAbsolute(part))) return false;
  const set = new Set();
  for (const part of parts) {
    set.add(normDir(path.resolve(part)));
    try { set.add(normDir(await realpathNative(part))); } catch {}
  }
  return set;
}

async function findSimpleGitDirs(folder) {
  const ceilings = await gitCeilingSet();
  if (ceilings === false) return null;
  for (let dir = await realpathNative(folder), parent; ; dir = parent) {
    const dotGit = path.join(dir, '.git');
    const kind = await lstatKind(dotGit);
    if (kind) {
      const dirs = await resolveGitDirs(dotGit, kind);
      if (!dirs) return null;
      const [headKind, objKind, refsKind] = await Promise.all([
        lstatKind(path.join(dirs.gitDir, 'HEAD')),
        lstatKind(path.join(dirs.commonDir, 'objects')),
        lstatKind(path.join(dirs.commonDir, 'refs')),
      ]);
      if (headKind !== 'file' || objKind !== 'dir' || refsKind !== 'dir') return null;
      const config = await fsp.readFile(path.join(dirs.commonDir, 'config'), 'utf8');
      if (SPECIAL_CONFIG.test(config)) return null;
      return dirs;
    }
    if (await lstatKind(path.join(dir, 'HEAD')) && await lstatKind(path.join(dir, 'objects'))) return null;
    parent = path.dirname(dir);
    if (parent === dir || ceilings?.has(normDir(parent))) return { none: true };
  }
}

async function readHeadUncached(folder) {
  try {
    const dirs = await findSimpleGitDirs(folder);
    if (!dirs) return null;
    if (dirs.none) return { branch: '' };
    const head = (await fsp.readFile(path.join(dirs.gitDir, 'HEAD'), 'utf8')).replace(/[\r\n]+$/, '');
    if (head.startsWith('ref: refs/heads/')) {
      const branch = head.slice('ref: refs/heads/'.length);
      return isValidBranchName(branch) ? { branch } : null;
    }
    return GIT_OID.test(head) ? { branch: `HEAD ${head.slice(0, 8)}` } : null;
  } catch { return null; }
}

function readHeadFromFiles(folder) {
  const key = process.platform === 'win32' ? path.resolve(folder).toLowerCase() : path.resolve(folder);
  const active = pendingHeadReads.get(key);
  if (active) return active;
  const task = readHeadUncached(folder).finally(() => { if (pendingHeadReads.get(key) === task) pendingHeadReads.delete(key); });
  pendingHeadReads.set(key, task);
  return task;
}

const fileSig = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

// '-' when the file does not exist; any other failure is thrown, so nothing is cached on a guess.
const optionalSig = file => fsp.lstat(file, { bigint: true }).then(fileSig, error => {
  if (error.code === 'ENOENT') return '-';
  throw error;
});

// Where a shallow clone's history ends, which also decides the files its oldest commits list. Worktrees share it.
async function gitShallowSignature(folder) {
  try {
    const dirs = await findSimpleGitDirs(folder);
    return !dirs || dirs.none ? null : await optionalSig(path.join(dirs.commonDir, 'shallow'));
  } catch { return null; }
}

// Exact fingerprint of HEAD, the shallow boundary, packed-refs and all loose refs under refs/ for caching git history safely.
// Returns null for non-simple repos or repos with more than MAX_LOOSE_REFS loose refs.
async function gitRefsSignature(folder) {
  try {
    const dirs = await findSimpleGitDirs(folder);
    if (!dirs || dirs.none) return null;
    const headFile = path.join(dirs.gitDir, 'HEAD');
    const [headText, ...parts] = await Promise.all([
      fsp.readFile(headFile, 'utf8'),
      optionalSig(headFile), optionalSig(path.join(dirs.commonDir, 'packed-refs')), optionalSig(path.join(dirs.commonDir, 'shallow')),
    ]);
    parts.unshift(headText.trim());
    let count = 0;
    const walk = async dir => {
      const entries = (await fsp.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (++count > MAX_LOOSE_REFS) return false;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (!await walk(full)) return false; }
        else if (entry.isFile()) {
          const info = await fsp.lstat(full, { bigint: true });
          parts.push(path.relative(dirs.commonDir, full) + ':' + fileSig(info));
        } else return false;
      }
      return true;
    };
    return await walk(path.join(dirs.commonDir, 'refs')) ? parts.join('\n') : null;
  } catch { return null; }
}

function killChild(child) {
  if (child && typeof child.kill === 'function' && child.exitCode == null && child.signalCode == null) {
    try { child.kill(); } catch {}
  }
}

function createGitRuntime({ getProjects, execFile, broadcast }) {
  const branches = new Map(), probes = new Map();
  const useFileProbe = execFile === nodeExecFile;
  function cancelProbe(id) {
    const active = probes.get(id);
    if (!active) return;
    probes.delete(id);
    const { child } = active;
    active.child = null;
    killChild(child);
  }
  // Same label as project:git-status ("HEAD 1a2b3c4d" when detached), so the two sources never flip
  // the header back and forth; broadcast only when the label actually changes.
  function setBranch(id, branch) {
    const again = probes.get(id)?.again;
    cancelProbe(id);
    if (!getProjects().some(item => item.id === id)) return;
    if (branches.get(id) !== branch) { branches.set(id, branch); broadcast(); }
    if (again) startProbe(again, readHeadUncached);
  }
  const captureBranch = project => startProbe(project, readHeadFromFiles);
  // A command in the project's terminal has ended and may have changed the branch. One reading runs at a time: whatever ends
  // meanwhile shares one more after it. It reads HEAD itself, as a shared reading may have begun before the command ended.
  function refreshBranch(project) {
    const active = probes.get(project.id);
    if (active) active.again = project;
    else startProbe(project, readHeadUncached);
  }
  function startProbe(project, readHead) {
    if (project.kind === 'ssh') return;
    const options = { env: gitEnvironment(), windowsHide: true, timeout: 3000 };
    // again: the project to read once more afterwards; the probe that replaces this one still owes that reading.
    const probe = { child: null, again: probes.get(project.id)?.again };
    cancelProbe(project.id);
    probes.set(project.id, probe);
    // A newer probe or panel status supersedes both steps of this lookup and stops its running child.
    const git = (args, done) => {
      let settled = false, spawned;
      const child = execFile('git', ['-C', project.path, ...args], options, (error, stdout) => {
        settled = true;
        if (probe.child === spawned) probe.child = null;
        if (probes.get(project.id) === probe) done(error ? '' : String(stdout || '').trim());
      });
      spawned = child;
      if (settled) return;
      if (probes.get(project.id) === probe) probe.child = child;
      else killChild(child);
    };
    const runGit = () => {
      git(['symbolic-ref', '--short', '-q', 'HEAD'], branch => {
        if (branch) setBranch(project.id, branch);
        else git(['rev-parse', 'HEAD'], head => setBranch(project.id, head ? `HEAD ${head.slice(0, 8)}` : ''));
      });
    };
    if (!useFileProbe) return runGit();
    void readHead(project.path).then(found => {
      if (probes.get(project.id) !== probe) return;
      if (found) setBranch(project.id, found.branch);
      else runGit();
    });
  }
  function forgetBranch(id) { cancelProbe(id); return branches.delete(id); }
  function remoteBranch(id, branch) { setBranch(id, String(branch || '').slice(0, 120)); }
  return { setBranch, captureBranch, refreshBranch, getBranch: id => branches.get(id), forgetBranch, remoteBranch };
}

module.exports = { createGitRuntime, readHeadFromFiles, gitRefsSignature, gitShallowSignature };
