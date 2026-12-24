const { execFile } = require('node:child_process');
const fs = require('node:fs');
const nodePath = require('node:path');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const MAX_OUTPUT = 1024 * 1024, MAX_FILES = 5000, PAGE_SIZE = 40;
const FORMAT = '%H%x00%P%x00%an%x00%aI%x00%D%x00%s';

function gitEnvironment(source = process.env) {
  const env = { ...source, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' };
  for (const key of Object.keys(env)) if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'].includes(key.toUpperCase())) delete env[key];
  return env;
}
// A path inside the project, as the window names files: forward slashes, relative, no parent steps.
function validatePath(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\0\\]/.test(value) || value.startsWith('/') || /^[a-z]:/i.test(value) || value.split('/').includes('..')) throw new Error('无效的文件路径。');
}
function validateQuery(action, value) {
  if (!['status', 'history', 'files', 'diff', 'apply'].includes(action)) throw new Error('无效的 Git 请求。');
  if (action === 'history' && (!Number.isInteger(value) || value < 0 || value > 100000)) throw new Error('无效的历史页码。');
  if (action === 'files' && (typeof value !== 'string' || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value))) throw new Error('无效的提交标识。');
  if (action === 'diff') { if (!value || typeof value !== 'object') throw new Error('无效的 Git 请求。'); validatePath(value.path); }
  if (action === 'apply' && (!value || typeof value !== 'object' || typeof value.patch !== 'string' || !value.patch || value.patch.length > MAX_OUTPUT)) throw new Error('无效的补丁。');
  if (action === 'apply' && value.path !== undefined) validatePath(value.path);
}
async function fileDiff(run, prefix, { path, staged, untracked }) {
  const options = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--raw', '-z', '-p'];
  let output;
  if (untracked) {
    // A view opened before staging must no longer compare the file with /dev/null.
    const others = await run(['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', path]);
    if (others !== path + '\0') return '';
    const top = (await run(['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
    output = await run(['-C', top, 'diff', '--no-index', ...options, '--', '/dev/null', prefix + path], { exitCodes: [1] });
  } else {
    output = await run(['--literal-pathspecs', 'diff', ...(staged ? ['--cached'] : []), ...options, '--', path]);
  }
  if (!output) return '';
  // Even a literal directory selects its children. Require a single raw record with the exact repository path.
  const first = output.indexOf('\0'), record = '\0' + prefix + path + '\0';
  if (first < 0 || !output.startsWith(record, first)) throw new Error('无效的文件路径。');
  const rest = output.slice(first + record.length);
  if (!rest) return '';
  if (!rest.startsWith('\0')) throw new Error('无效的文件路径。');
  return rest.slice(1);
}
// A type change (a file that became a symbolic link, or back) is two sections of one path: a deletion, then an addition.
const SECTION_START = /(?<=\n)(?=diff --git )/, HUNK_START = /(?<=\n)(?=@@ )/;
const normalizeHunk = hunk => hunk.replace(/(?<=\n)(?=\r?\n)/g, ' ');
const GIT_ESCAPES = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };

function unquoteGitPath(raw) {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const bytes = [];
  for (let i = 1; i < raw.length - 1; i++) {
    if (raw[i] !== '\\') { bytes.push(...Buffer.from(raw[i], 'utf8')); continue; }
    const octal = /^[0-7]{3}/.exec(raw.slice(i + 1));
    if (octal) { bytes.push(parseInt(octal[0], 8)); i += 3; }
    else { const next = raw[++i]; bytes.push(...Buffer.from(GIT_ESCAPES[next] || next, 'utf8')); }
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseDiffGitPath(names) {
  let second;
  if (names.startsWith('"')) {
    let i = 1;
    while (i < names.length && names[i] !== '"') i += names[i] === '\\' ? 2 : 1;
    second = names.slice(i + 2);
  } else {
    second = names.slice((names.length + 1) / 2);
  }
  return unquoteGitPath(second).replace(/^b\//, '');
}

function parsePatchPaths(patch, prefix = '') {
  if (typeof patch !== 'string' || !patch) return [];
  const found = new Set();
  for (const section of patch.split(SECTION_START)) {
    const header = section.split(HUNK_START)[0];
    let sectionPath = null;
    for (const line of header.split(/\r?\n/)) {
      if (!line.startsWith('--- ') && !line.startsWith('+++ ')) continue;
      const raw = line.slice(4), trimmed = raw.startsWith('"') ? raw.replace(/\t.*$/, '') : raw.split('\t')[0];
      if (trimmed === '/dev/null') continue;
      const decoded = unquoteGitPath(trimmed).replace(/^[ab]\//, '');
      if (decoded) { sectionPath = decoded; break; }
    }
    if (!sectionPath && header.startsWith('diff --git ')) sectionPath = parseDiffGitPath(/^.*/.exec(header)[0].slice(11));
    const scoped = scopedPath(sectionPath, prefix);
    if (scoped) found.add(scoped);
  }
  return [...found];
}

function createGitRunner(directory) {
  // input: text for git's standard input (a patch). exitCodes: codes besides 0 whose output is still wanted.
  return async (args, { input, exitCodes = [] } = {}) => {
    try {
      const child = exec('git', ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', '-c', 'color.ui=false',
        '-c', 'i18n.logOutputEncoding=UTF-8', '-C', directory, ...args],
        { env: gitEnvironment(), windowsHide: true, encoding: 'utf8', timeout: 8000, maxBuffer: MAX_OUTPUT });
      if (input !== undefined) { child.child.stdin.on('error', () => {}); child.child.stdin.end(input); }
      return (await child).stdout;
    } catch (error) {
      if (exitCodes.includes(error.code) && typeof error.stdout === 'string') return error.stdout;
      if (error.code === 'ENOENT') throw new Error('未找到 Git，请先安装 Git 并重新打开应用。');
      if (error.killed || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('Git 读取超时或结果过大，请缩小项目范围后重试。');
      throw new Error(String(error.stderr || error.message).trim().slice(0, 600));
    }
  };
}

async function resolvePatchTarget(directory, patch) {
  if (typeof patch !== 'string' || !patch || patch.length > MAX_OUTPUT) return null;
  const run = createGitRunner(directory);
  const prefix = (await run(['rev-parse', '--show-prefix'])).replace(/\r?\n$/, '');
  const stat = await run(['apply', '--numstat', '-z', '-'], { input: patch });
  const target = scopedPath(/^\d+\t\d+\t([^\0]+)\0(?:\d+\t\d+\t\1\0)*$/.exec(stat)?.[1], prefix);
  if (!target) return null;
  validatePath(target);
  return target;
}

async function applyPatch(run, prefix, { path, patch, cached, reverse }) {
  // Git decodes quoted paths. A type change reports a deletion and an addition, both for the same path.
  const stat = await run(['apply', '--numstat', '-z', '-'], { input: patch });
  const target = scopedPath(/^\d+\t\d+\t([^\0]+)\0(?:\d+\t\d+\t\1\0)*$/.exec(stat)?.[1], prefix);
  if (!target || (path !== undefined && path !== target)) throw new Error('无效的补丁。');
  validatePath(target);
  // Recheck the current diff first. Intent-to-add entries also produce new-file patches.
  const staged = cached && reverse;
  let output = await fileDiff(run, prefix, { path: target, staged });
  if (!staged && !output) output = await fileDiff(run, prefix, { path: target, untracked: true });
  // Match the window's raw patch: the whole file, one section or one hunk. Git can omit the space on empty context lines.
  const wanted = normalizeHunk(patch), actual = normalizeHunk(output);
  if (wanted !== actual) {
    const sections = actual.split(SECTION_START);
    const at = sections.findIndex(section => {
      const [header, ...hunks] = section.split(HUNK_START);
      return section === wanted || hunks.some(hunk => header + hunk === wanted);
    });
    if (at < 0) throw new Error('无效的补丁。');
    // Each half of a type change needs the path free: the addition after the deletion, and the other way round in reverse.
    if (at !== (reverse ? sections.length - 1 : 0)) throw new Error('文件类型已改变，这一处不能单独处理，请对整个文件一起操作。');
  }
  await run(['apply', ...(reverse ? ['-R'] : []), ...(cached ? ['--cached'] : []), '--whitespace=nowarn', '-'], { input: patch });
}
async function readGitRaw(directory, action, value) {
  validateQuery(action, value);
  const run = createGitRunner(directory);
  try {
    const prefix = (await run(['rev-parse', '--show-prefix'])).replace(/\r?\n$/, '');
    if (action === 'status') return { repository: true, prefix, output: await run(['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--ignore-submodules=none', '--', '.']) };
    if (action === 'diff') return { repository: true, prefix, output: await fileDiff(run, prefix, value) };
    if (action === 'apply') {
      await applyPatch(run, prefix, value);
      return { repository: true, prefix, output: '' };
    }
    if (action === 'history') {
      const head = await run(['rev-parse', '--verify', '--quiet', 'HEAD'], { exitCodes: [1] });
      const output = head.trim() ? await run(['log', '--topo-order', '-z', `--format=${FORMAT}`, `--max-count=${PAGE_SIZE + 1}`, `--skip=${value}`,
        ...(prefix ? ['--full-history', '--', '.'] : ['--'])]) : '';
      return { repository: true, prefix, output };
    }
    const parents = (await run(['show', '-s', '--format=%P', `${value}^{commit}`, '--'])).trim().split(/\s+/).filter(Boolean);
    const args = parents.length
      ? ['diff', '--no-relative', '--name-status', '-z', '--no-ext-diff', '--no-textconv', '-M', parents[0], value, '--', '.']
      : ['diff-tree', '--root', '--no-relative', '--no-commit-id', '-r', '--name-status', '-z', '--no-ext-diff', '--no-textconv', value, '--', '.'];
    return { repository: true, prefix, output: await run(args) };
  } catch (error) {
    if (/not a git repository|must be run in a work tree/i.test(error.message)) return { repository: false, prefix: '', output: '' };
    throw error;
  }
}
function scopedPath(value, prefix) {
  if (typeof value !== 'string' || !value.startsWith(prefix)) return null;
  const relative = value.slice(prefix.length);
  if (!relative || relative.length > 4096 || relative.startsWith('/') || relative.split('/').includes('..')) return null;
  return relative;
}
function change(path, index, worktree, originalPath = null, submodule = false) {
  const conflict = index === 'U' || worktree === 'U' || ['AA', 'DD'].includes(index + worktree);
  return { path, index, worktree, originalPath, submodule, conflict, untracked: index === '?' };
}
function parseStatus(raw) {
  const result = { repository: raw.repository, branch: '', head: '', detached: false, unborn: false, upstream: null, ahead: null, behind: null, files: [], total: 0, staged: 0, unstaged: 0, conflicts: 0, truncated: false };
  const tokens = raw.output.split('\0'), paths = new Set();
  for (let at = 0; at < tokens.length; at++) {
    const line = tokens[at]; if (!line) continue;
    if (line.startsWith('# ')) {
      if (line.startsWith('# branch.oid ')) { result.head = line.slice(13); result.unborn = result.head === '(initial)'; }
      if (line.startsWith('# branch.head ')) { result.branch = line.slice(14); result.detached = result.branch === '(detached)'; }
      if (line.startsWith('# branch.upstream ')) result.upstream = line.slice(18);
      const tracking = /^# branch\.ab \+(\d+) -(\d+)$/.exec(line);
      if (tracking) { result.ahead = Number(tracking[1]); result.behind = Number(tracking[2]); }
      continue;
    }
    let file;
    if (line.startsWith('? ')) {
      const name = scopedPath(line.slice(2), raw.prefix);
      if (name) file = change(name, '?', '?');
    } else if (/^[12u] /.test(line)) {
      const fieldCount = line[0] === '1' ? 8 : line[0] === '2' ? 9 : 10;
      let cursor = 0;
      for (let count = 0; count < fieldCount; count++) { cursor = line.indexOf(' ', cursor); if (cursor < 0) throw new Error('无法解析 Git 状态。'); cursor++; }
      const fields = line.slice(0, cursor - 1).split(' '), original = line[0] === '2' ? tokens[++at] : null;
      const name = scopedPath(line.slice(cursor), raw.prefix), oldName = original ? scopedPath(original, raw.prefix) : null;
      if (name) file = change(name, fields[1][0], fields[1][1], oldName, fields[2][0] === 'S');
      else if (oldName) file = change(oldName, 'D', '.');
    } else if (!line.startsWith('! ')) throw new Error('无法解析 Git 状态。');
    if (!file) continue;
    paths.add(file.path);
    if (file.conflict) result.conflicts++;
    else {
      if (!file.untracked && file.index !== '.') result.staged++;
      if (file.untracked || file.worktree !== '.') result.unstaged++;
    }
    if (result.files.length < MAX_FILES) result.files.push(file); else result.truncated = true;
  }
  result.total = paths.size;
  return result;
}
function parseHistory(raw, skip) {
  const fields = raw.output.split('\0');
  if (fields.at(-1) === '') fields.pop();
  if (fields.length % 6) throw new Error('无法解析 Git 历史。');
  const commits = [];
  for (let index = 0; index < fields.length; index += 6) {
    const [hash, parents, author, date, refs, subject] = fields.slice(index, index + 6);
    if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/.test(hash)) throw new Error('无法解析 Git 提交。');
    commits.push({ hash, parents: parents.split(' ').filter(Boolean), author, date, refs, subject });
  }
  return { commits: commits.slice(0, PAGE_SIZE), nextOffset: commits.length > PAGE_SIZE && skip + PAGE_SIZE <= 100000 ? skip + PAGE_SIZE : null };
}
function parseFiles(raw) {
  const tokens = raw.output.split('\0'), files = []; let total = 0;
  for (let index = 0; index < tokens.length && tokens[index]; index++) {
    const code = tokens[index], first = tokens[++index];
    const renamed = /^[RC]/.test(code), target = renamed ? tokens[++index] : first;
    const name = scopedPath(target, raw.prefix), oldName = renamed ? scopedPath(first, raw.prefix) : null;
    if (!name && !oldName) continue;
    total++;
    if (files.length < MAX_FILES) files.push({ path: name || oldName, status: name ? code[0] : 'D', originalPath: oldName });
  }
  return { files, total, truncated: total > MAX_FILES };
}
// git diff of one file as hunks the window shows and applies one at a time; each hunk carries a patch
// of its own (the file header and that hunk). text is false when the file is not UTF-8 text, whose
// patch could not be rebuilt from decoded text.
function parseDiff(raw) {
  const result = { repository: raw.repository, binary: false, text: !raw.output.includes('\uFFFD'), added: 0, removed: 0, hunks: [], patch: raw.output };
  for (const section of raw.output.split(SECTION_START)) parseSection(section, result);
  return result;
}
// Adds one file section's hunks and counts to the result; each hunk carries its own section's header.
function parseSection(section, result) {
  const lines = section.split('\n'), header = [], hunks = [];
  if (lines.at(-1) === '') lines.pop();
  let hunk = null;
  for (const line of lines) {
    if (line.startsWith('@@ ')) {
      const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!range) throw new Error('无法解析 Git 差异。');
      hunk = { header: line, oldStart: Number(range[1]), oldLines: range[2] === undefined ? 1 : Number(range[2]), newStart: Number(range[3]), newLines: range[4] === undefined ? 1 : Number(range[4]), lines: [], patch: '' };
      hunks.push(hunk);
    } else if (!hunk) {
      header.push(line);
      if (/^Binary files .* differ$/.test(line)) result.binary = true;
    } else if (line.startsWith('\\')) hunk.lines.push({ type: '\\', text: line.slice(2) });
    else {
      const marker = line[0];
      const type = marker === '+' ? '+' : marker === '-' ? '-' : ' ';
      if (type === '+') result.added++; else if (type === '-') result.removed++;
      hunk.lines.push({ type, text: marker === '+' || marker === '-' || marker === ' ' ? line.slice(1) : line });
    }
  }
  for (const item of hunks) item.patch = [...header, item.header, ...item.lines.map(line => (line.type === '\\' ? '\\ ' : line.type) + line.text)].join('\n') + '\n';
  result.hunks.push(...hunks);
}
function canonicalPath(target) {
  try {
    return (fs.realpathSync.native || fs.realpathSync)(target);
  } catch {
    const resolved = nodePath.resolve(target);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
}

function isGitDirectory(candidate) {
  try {
    return fs.existsSync(nodePath.join(candidate, 'HEAD'))
      && (fs.existsSync(nodePath.join(candidate, 'objects')) || fs.existsSync(nodePath.join(candidate, 'commondir')));
  } catch {
    return false;
  }
}

function localRepositoryKey(directory) {
  if (typeof directory !== 'string' || !directory) return '';
  const resolved = canonicalPath(directory);
  let current = resolved;
  try {
    if (fs.existsSync(current) && !fs.statSync(current).isDirectory()) current = nodePath.dirname(current);
  } catch {}
  for (;;) {
    const dotGit = nodePath.join(current, '.git');
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isDirectory()) {
        if (isGitDirectory(dotGit)) return canonicalPath(dotGit);
      } else if (stat.isFile() && stat.size <= 8192) {
        const match = /^gitdir:[ \t]*([^\r\n]+)/.exec(fs.readFileSync(dotGit, 'utf8'));
        if (match) {
          const target = nodePath.resolve(current, match[1].trim());
          if (isGitDirectory(target)) return canonicalPath(target);
        }
      }
    } catch {}
    const parent = nodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolved;
}

function applyQueueKey(project) {
  if (project.kind === 'ssh') return `ssh\0${project.id}\0${project.path}`;
  return `local\0${localRepositoryKey(project.path)}`;
}

function applyOperationKey(project, value) {
  const scope = project.kind === 'ssh'
    ? project.path
    : (typeof project.path === 'string' && project.path ? canonicalPath(project.path) : '');
  return JSON.stringify([project.id, scope, value.path ?? null, value.patch, Boolean(value.cached), Boolean(value.reverse)]);
}

class ProjectGit {
  constructor(remote) { this.remote = remote; this.pending = new Map(); this.prefixes = new Map(); this.applyQueues = new Map(); }
  async patchTarget(project, patch) {
    if (typeof patch !== 'string' || !patch) return [];
    if (project.kind !== 'ssh' && typeof project.path === 'string') {
      try {
        const target = await resolvePatchTarget(project.path, patch);
        if (target) return [target];
      } catch {}
    }
    return parsePatchPaths(patch, this.prefixes.get(project.id) || '');
  }
  enqueueApply(project, value, execute) {
    // Serialize patch writes per repository so concurrent clicks never collide on .git/index.lock.
    // Deduplicate only against an unsettled matching queue tail so double-clicks collapse while A -> B -> A runs in order.
    const queueKey = applyQueueKey(project);
    const opKey = applyOperationKey(project, value);
    const previous = this.applyQueues.get(queueKey);
    if (previous && !previous.settled && previous.key === opKey) return previous.task;
    const prevDone = previous ? previous.done : Promise.resolve();
    const entry = { key: opKey, task: null, done: null, settled: false };
    entry.task = prevDone.then(async () => {
      try {
        return await execute();
      } finally {
        entry.settled = true;
        if (this.applyQueues.get(queueKey) === entry) this.applyQueues.delete(queueKey);
      }
    });
    entry.done = entry.task.then(() => {}, () => {});
    this.applyQueues.set(queueKey, entry);
    return entry.task;
  }
  async read(project, action, value) {
    validateQuery(action, value);
    const execute = async () => {
      const raw = project.kind === 'ssh'
        ? await this.remote(project.id).request('git', { action, value })
        : await readGitRaw(project.path, action, value);
      if (raw.repository && typeof raw.prefix === 'string') this.prefixes.set(project.id, raw.prefix);
      switch (action) {
        case 'status': return parseStatus(raw);
        case 'history': return parseHistory(raw, value);
        case 'files': return parseFiles(raw);
        case 'diff': return parseDiff(raw);
        default: return { applied: raw.repository };
      }
    };
    if (action === 'apply') return await this.enqueueApply(project, value, execute);
    const key = JSON.stringify([project.id, project.path, action, value]);
    if (this.pending.has(key)) return this.pending.get(key);
    const task = execute();
    this.pending.set(key, task);
    try { return await task; } finally { if (this.pending.get(key) === task) this.pending.delete(key); }
  }
}
module.exports = { ProjectGit, readGitRaw, parseStatus, parseHistory, parseFiles, parseDiff, parsePatchPaths, gitEnvironment };
