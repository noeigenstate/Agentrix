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
async function readHeadFromFiles(folder) {
  if (process.env.GIT_CEILING_DIRECTORIES) return null;
  try {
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
        const head = (await fsp.readFile(path.join(dirs.gitDir, 'HEAD'), 'utf8')).replace(/[\r\n]+$/, '');
        if (head.startsWith('ref: refs/heads/')) {
          const branch = head.slice('ref: refs/heads/'.length);
          return isValidBranchName(branch) ? { branch } : null;
        }
        if (GIT_OID.test(head)) return { branch: `HEAD ${head.slice(0, 8)}` };
        return null;
      }
      if (await lstatKind(path.join(dir, 'HEAD')) && await lstatKind(path.join(dir, 'objects'))) return null;
      parent = path.dirname(dir);
      if (parent === dir) return { branch: '' };
    }
  } catch {
    return null;
  }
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
    cancelProbe(id);
    if (!getProjects().some(item => item.id === id) || branches.get(id) === branch) return;
    branches.set(id, branch); broadcast();
  }
  function captureBranch(project) {
    if (project.kind === 'ssh') return;
    cancelProbe(project.id);
    const options = { env: gitEnvironment(), windowsHide: true, timeout: 3000 };
    const probe = { child: null };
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
    void readHeadFromFiles(project.path).then(found => {
      if (probes.get(project.id) !== probe) return;
      if (found) setBranch(project.id, found.branch);
      else runGit();
    });
  }
  function forgetBranch(id) { cancelProbe(id); return branches.delete(id); }
  function remoteBranch(id, branch) { setBranch(id, String(branch || '').slice(0, 120)); }
  return { setBranch, captureBranch, getBranch: id => branches.get(id), forgetBranch, remoteBranch };
}

module.exports = { createGitRuntime, readHeadFromFiles };
