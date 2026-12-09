// The solver's project: a copy of the task's starter in the run's own temporary folder, a Git repository whose first
// commit is the starting point, and at the end every change since that commit for the blind review.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// Agentrix writes its own files into .agentrix/ (the project's team settings); they are not the solver's work.
const APP_FILES = ':(exclude).agentrix';

function git(cwd, args, options = {}) {
  return execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', '-c', 'core.autocrlf=false', ...args],
    { cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' }, ...options });
}

function copyTree(from, to) {
  fs.cpSync(from, to, { recursive: true, force: true, errorOnExist: false });
}

// Copies the starter and commits it; the commit is the base every later diff is taken from.
function createProject(task, dir) {
  fs.mkdirSync(dir, { recursive: true });
  copyTree(task.starter, dir);
  git(dir, ['init', '--quiet', '--initial-branch=main']);
  git(dir, ['add', '--all']);
  git(dir, ['commit', '--quiet', '--allow-empty', '-m', 'starter']);
  return { dir, base: git(dir, ['rev-parse', 'HEAD']).trim() };
}

// Every change since the base, committed or not, new files included; written before the hidden tests are copied in.
function saveDiff(project, file) {
  git(project.dir, ['add', '--all', '--', '.', APP_FILES]);
  const diff = git(project.dir, ['diff', '--cached', '--binary', project.base, '--', '.', APP_FILES]);
  const stat = git(project.dir, ['diff', '--cached', '--shortstat', project.base, '--', '.', APP_FILES]).trim();
  fs.writeFileSync(file, diff);
  return { file, bytes: Buffer.byteLength(diff), stat: stat || '没有改动' };
}

// Errors Windows gives while a process still holds a file inside the folder; they pass after the process lets go.
const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
const RENAME_TRIES = 5, RENAME_WAIT_MS = 500;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function renameWithRetry(from, to) {
  for (let attempt = 1; ; attempt++) {
    try { fs.renameSync(from, to); return null; } catch (error) {
      if (!BUSY.has(error.code) || attempt >= RENAME_TRIES) return error;
      await sleep(RENAME_WAIT_MS * attempt);
    }
  }
}

// Moves the finished project out of the work folder into the results folder, so no later solver finds an earlier
// project beside its own. A rename first; on a held file or another drive, copy and remove. Never throws: whatever
// could not be removed is returned as `left`.
async function moveProject(from, to) {
  if (!fs.existsSync(from)) return null;
  const renameError = await renameWithRetry(from, to);
  if (!renameError) return { to, by: 'rename', left: null };
  try { copyTree(from, to); } catch (error) {
    return { to, by: 'copy', left: from, error: renameError.code + '; copy: ' + error.message };
  }
  try { fs.rmSync(from, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (error) {
    return { to, by: 'copy', left: from, error: renameError.code + '; remove: ' + error.message };
  }
  return { to, by: 'copy', left: null };
}

module.exports = { createProject, saveDiff, copyTree, moveProject, git };
