// What a role would otherwise spend its first seconds finding out: the project's source and test files and its test command.
// Plain Node, synchronous, and never throws: a folder it cannot read, or one with nothing to say, gives ''. The same folder with
// the same files gives the same bytes (fixed order, no time, no absolute path), so the text can sit in a cached prompt prefix.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const TIME_LIMIT_MS = 300;
const MAX_LISTED = 200;
const SOURCE = new Set(['js', 'cjs', 'mjs', 'jsx', 'ts', 'cts', 'mts', 'tsx', 'vue', 'svelte', 'py', 'go', 'rs', 'java', 'kt', 'kts', 'scala',
  'rb', 'php', 'cs', 'fs', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'm', 'mm', 'swift', 'dart', 'lua', 'sh', 'ps1', 'sql', 'ex', 'exs', 'erl',
  'clj', 'hs', 'r', 'jl', 'zig']);
// Dependency and build output folders; a folder whose name starts with a dot is skipped as well.
const SKIPPED = new Set(['node_modules', 'bower_components', 'vendor', 'dist', 'build', 'out', 'coverage', 'target', '__pycache__', 'venv']);
const byCodeUnit = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function projectFacts(cwd, { now = () => performance.now() } = {}) {
  try {
    const start = now(), left = () => TIME_LIMIT_MS - (now() - start);
    if (typeof cwd !== 'string' || !fs.statSync(cwd).isDirectory()) return '';
    const command = testCommand(cwd), files = left() > 0 ? sourceFiles(cwd, left) : null;
    return [files?.length && fileLines(files), command && `Test command: npm test (${command})`].filter(Boolean).join('\n');
  } catch { return ''; }
}

const wanted = file => {
  const parts = file.split('/'), name = parts.at(-1);
  return !parts.slice(0, -1).some(part => part.startsWith('.') || SKIPPED.has(part))
    && SOURCE.has(path.extname(name).slice(1).toLowerCase()) && !name.endsWith('.min.js');
};

// Git's list keeps ignored files out and untracked ones in; a folder that is no Git work tree is walked instead. Out of time: null.
function sourceFiles(cwd, left) {
  let listed;
  try {
    listed = execFileSync('git', ['-c', 'core.quotepath=off', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: Math.max(1, Math.floor(left())),
      maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).split('\0');
  } catch {
    if (left() <= 0) return null;
    listed = walk(cwd, left);
    if (!listed) return null;
  }
  const files = [...new Set(listed.filter(file => file && wanted(file)))].sort(byCodeUnit);
  // A file deleted from the working tree stays in Git's list until the deletion is staged.
  return files.length > MAX_LISTED ? files : files.filter(file => fs.existsSync(path.join(cwd, file)));
}

function walk(root, left) {
  const files = [], folders = [''];
  while (folders.length) {
    if (left() <= 0) return null;
    const folder = folders.pop();
    for (const entry of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) {
      const relative = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isFile()) files.push(relative);
      else if (entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED.has(entry.name)) folders.push(relative);
    }
  }
  return files;
}

function fileLines(files) {
  if (files.length <= MAX_LISTED) return ['Project files (source and tests, relative to the project folder):', ...files.map(file => `- ${file}`)].join('\n');
  const folders = [...new Set(files.filter(file => file.includes('/')).map(file => file.split('/')[0]))].sort(byCodeUnit);
  return `This project has ${files.length} source and test files.${folders.length ? `\nTop-level folders: ${folders.map(name => `${name}/`).join(', ')}` : ''}`;
}

// package.json's scripts.test, unless it is npm's placeholder that only fails.
function testCommand(cwd) {
  try {
    const script = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'))?.scripts?.test;
    return typeof script === 'string' && script.trim() && !/no test specified/.test(script) ? script.trim().replace(/\s+/g, ' ') : null;
  } catch { return null; }
}

module.exports = { projectFacts };
