// What a role would otherwise spend its first seconds finding out: the project's source and test files and its test command.
// Plain Node, and never throws: a folder it cannot read, or one with nothing to say, gives ''. The same folder with
// the same files gives the same bytes (fixed order, no time, no absolute path), so the text can sit in a cached prompt prefix.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

const TIME_LIMIT_MS = 300;
const THREAD_WAIT_MS = 5000;
const MAX_LISTED = 200;
const SOURCE = new Set(['js', 'cjs', 'mjs', 'jsx', 'ts', 'cts', 'mts', 'tsx', 'vue', 'svelte', 'py', 'go', 'rs', 'java', 'kt', 'kts', 'scala',
  'rb', 'php', 'cs', 'fs', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'm', 'mm', 'swift', 'dart', 'lua', 'sh', 'ps1', 'sql', 'ex', 'exs', 'erl',
  'clj', 'hs', 'r', 'jl', 'zig']);
// Dependency and build output folders; a folder whose name starts with a dot is skipped as well.
const SKIPPED = new Set(['node_modules', 'bower_components', 'vendor', 'dist', 'build', 'out', 'coverage', 'target', '__pycache__', 'venv']);
const byCodeUnit = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[^/]+$/;
const ENTRY_FILE = /^(?:[^/]+\/)?(?:index|main|app|server|cli|registry|routes|router)\.[^/.]+$/;
const SAMPLE_LINES = 15;

// `includePackageMeta`: package.json's module type and the first lines of the first test file, how its tests import and assert.
// `maxTotalInlineBytes` (0: none): the small entry and registry files, whole, in code unit order, up to that many bytes in all.
// `maxInlineBytes` bounds each inlined file and the test sample.
function projectFacts(cwd, { now = () => performance.now(), includePackageMeta = true, maxInlineBytes = 1536, maxTotalInlineBytes = 0 } = {}) {
  try {
    const start = now(), left = () => TIME_LIMIT_MS - (now() - start);
    if (typeof cwd !== 'string' || !fs.statSync(cwd).isDirectory()) return '';
    const command = testCommand(cwd), files = left() > 0 ? sourceFiles(cwd, left) : null;
    const type = includePackageMeta && packageJson(cwd)?.type;
    return [files?.length && fileLines(files), command && `Test command: npm test (${command})`, typeof type === 'string' && `Package type: ${type}`,
      includePackageMeta && files && testSample(cwd, files, maxInlineBytes, left),
      maxTotalInlineBytes > 0 && files && entryFiles(cwd, files, maxInlineBytes, maxTotalInlineBytes, left)].filter(Boolean).join('\n');
  } catch { return ''; }
}

// The same text for a caller whose thread must not wait for Git: projectFacts itself, on a thread of its own, so its time limit
// counts none of the caller's other work. Callers that ask the same while it is read share one reading; nothing is kept after it.
// A thread that fails or never answers must not hold a team's start: the caller's own thread then reads.
const reading = new Map();
function projectFactsAsync(cwd, options = {}, { startWorker = data => new Worker(__filename, { workerData: data }), wait = THREAD_WAIT_MS } = {}) {
  const key = JSON.stringify([cwd, options]);
  let request = reading.get(key);
  if (!request) {
    let late;
    request = new Promise((resolve, reject) => {
      const worker = startWorker({ projectFacts: { cwd, options } });
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('Project facts worker stopped')));
      late = setTimeout(() => { reject(new Error('Project facts worker is silent')); void worker.terminate(); }, wait);
    }).catch(() => projectFacts(cwd, options)).finally(() => { clearTimeout(late); reading.delete(key); });
    reading.set(key, request);
  }
  return request;
}

const fenced = text => {
  const fence = '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map(run => run.length + 1)));
  return `${fence}\n${text}\n${fence}`;
};
// A file's text when it is a regular file of at most `bytes` that reads as text, else null.
function smallText(cwd, file, bytes) {
  try {
    const filename = path.join(cwd, file), stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.size > bytes) return null;
    const text = fs.readFileSync(filename, 'utf8').replace(/\r\n/g, '\n').trimEnd();
    return text && !/[\0\uFFFD]/.test(text) ? text : null;
  } catch { return null; }
}

function testSample(cwd, files, bytes, left) {
  for (const file of files.filter(name => TEST_FILE.test(name)).slice(0, 20)) {
    if (left() <= 0) return null;
    let text;
    try { text = fs.readFileSync(path.join(cwd, file), 'utf8'); } catch { continue; }
    let lines = text.replace(/\r\n/g, '\n').split('\n').slice(0, SAMPLE_LINES);
    while (lines.length && Buffer.byteLength(lines.join('\n')) > bytes) lines.pop();
    const sample = lines.join('\n').trimEnd();
    if (sample && !/[\0\uFFFD]/.test(sample)) return `Test style (first lines of ${file}):\n${fenced(sample)}`;
  }
  return null;
}

function entryFiles(cwd, files, bytes, total, left) {
  const shown = [];
  for (const file of files.filter(name => ENTRY_FILE.test(name))) {
    if (left() <= 0) break;
    const text = smallText(cwd, file, Math.min(bytes, total));
    if (!text) continue;
    total -= Buffer.byteLength(text);
    shown.push(`Entry file ${file}:\n${fenced(text)}`);
  }
  return shown.join('\n') || null;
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

function packageJson(cwd) {
  try { return JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')); } catch { return null; }
}

// package.json's scripts.test, unless it is npm's placeholder that only fails.
function testCommand(cwd) {
  const script = packageJson(cwd)?.scripts?.test;
  return typeof script === 'string' && script.trim() && !/no test specified/.test(script) ? script.trim().replace(/\s+/g, ' ') : null;
}

if (!isMainThread && workerData?.projectFacts) parentPort.postMessage(projectFacts(workerData.projectFacts.cwd, workerData.projectFacts.options));

module.exports = { projectFacts, projectFactsAsync };
