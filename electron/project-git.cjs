const { execFile } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const nodePath = require('node:path');
const { promisify, TextDecoder } = require('node:util');
const exec = promisify(execFile);
const realpathNative = promisify(fs.realpath.native);
const utf8Fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const MAX_OUTPUT = 1024 * 1024, MAX_FILES = 5000, PAGE_SIZE = 40;
const MAX_CONCURRENT_GIT = 4, REPO_CACHE_LIMIT = 128;
const FORMAT = '%H%x00%P%x00%an%x00%aI%x00%D%x00%s';
const BINARY_DIFF = /^(?:Binary files .* differ|GIT binary patch)$/m;
const NEW_FILE_HEADER = /^(?:--- \/dev\/null|new file mode \d+)/m;
const statSig = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.birthtimeMs}`;
const normDir = value => (process.platform === 'win32' ? value.toLowerCase() : value);

function hasSpecialConfig(text) {
  if (text.includes('\0')) return true;
  let section = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line[0] === '#' || line[0] === ';') continue;
    if (line[0] === '[') {
      const match = /^\[([A-Za-z0-9.-]+)(?:[ \t]+("(?:\\.|[^"\\])*"))?\][ \t]*(.*)$/.exec(line);
      if (!match) return true;
      section = match[1].toLowerCase();
      if (section === 'include' || section === 'includeif' || section.startsWith('includeif.')) return true;
      if (match[2] && (section === 'core' || section === 'extensions')) return true;
      const tail = match[3];
      if (tail && tail[0] !== '#' && tail[0] !== ';') return true;
      continue;
    }
    if (!section) return true;
    const kv = /^([A-Za-z][A-Za-z0-9-]*)(?:[ \t]*=[ \t]*(.*))?$/.exec(line);
    if (!kv) return true;
    const key = kv[1].toLowerCase(), value = kv[2];
    if (section === 'core' && key === 'bare') {
      if (value === undefined || !/^false[ \t]*$/i.test(value)) return true;
    } else if (section === 'core' && key === 'worktree') {
      return true;
    } else if (section === 'extensions' && key === 'worktreeconfig') {
      return true;
    }
    if (value !== undefined) {
      let inQuote = false;
      for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        if (ch === '\\') { if (i + 1 === value.length) return true; i++; continue; }
        if (ch === '"') inQuote = !inQuote;
        else if (!inQuote && (ch === '#' || ch === ';')) break;
      }
      if (inQuote) return true;
    }
  }
  return false;
}

async function gitCeilingSet() {
  const raw = process.env.GIT_CEILING_DIRECTORIES;
  if (!raw) return null;
  const parts = raw.split(nodePath.delimiter);
  if (parts.some(part => !part || !nodePath.isAbsolute(part))) return false;
  const set = new Set();
  for (const part of parts) {
    set.add(normDir(nodePath.resolve(part)));
    try { set.add(normDir(await realpathNative(part))); } catch {}
  }
  return set;
}

let activeGit = 0, cachedGitPathKey = null, cachedGitCommand = null;
const gitWaiters = [], repoCache = new Map();

function withGitSlot(task) {
  const acquire = activeGit < MAX_CONCURRENT_GIT
    ? (activeGit++, Promise.resolve())
    : new Promise(resolve => gitWaiters.push(resolve));
  return acquire.then(async () => {
    try { return await task(); }
    finally {
      if (gitWaiters.length) gitWaiters.shift()();
      else activeGit--;
    }
  });
}

async function resolveGitCommand(env) {
  if (process.platform !== 'win32') return 'git';
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
  const pathValue = pathKey ? String(env[pathKey] || '') : '';
  if (!pathValue) return 'git';
  if (cachedGitPathKey === pathValue && cachedGitCommand) return cachedGitCommand;
  const candidates = pathValue.split(';').map(raw => raw.trim().replace(/^"|"$/g, '')).filter(Boolean).map(dir => nodePath.join(dir, 'git.exe'));
  const checks = await Promise.all(candidates.map(candidate => fsp.stat(candidate).then(info => info.isFile(), () => false)));
  const found = candidates.find((_, index) => checks[index]);
  if (found) {
    cachedGitPathKey = pathValue;
    cachedGitCommand = found;
    return found;
  }
  return 'git';
}

function clearGitCommandCache(failedCommand) {
  if (!failedCommand || cachedGitCommand === failedCommand) {
    cachedGitPathKey = null;
    cachedGitCommand = null;
  }
}

async function lstatInfo(target) {
  try { return await fsp.lstat(target); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function looksLikeGitDir(dir) {
  const head = await lstatInfo(nodePath.join(dir, 'HEAD'));
  if (!head?.isFile()) return false;
  const [objects, commondir] = await Promise.all([lstatInfo(nodePath.join(dir, 'objects')), lstatInfo(nodePath.join(dir, 'commondir'))]);
  return Boolean(objects?.isDirectory() || commondir?.isFile());
}

async function resolveDotGit(dotGit, dotStat) {
  let gitDir = dotGit, gitDirSig = statSig(dotStat), commonDir = dotGit;
  let commonFile = null, commonFileSig = null;
  if (dotStat.isFile()) {
    if (!dotStat.size || dotStat.size > 8192) return null;
    const match = /^gitdir:[ \t]*([^\r\n]+)/.exec(await fsp.readFile(dotGit, 'utf8'));
    if (!match) return null;
    gitDir = nodePath.resolve(nodePath.dirname(dotGit), match[1].trim());
    const dirInfo = await lstatInfo(gitDir);
    if (!dirInfo?.isDirectory()) return null;
    gitDirSig = statSig(dirInfo);
    commonDir = gitDir;
    commonFile = nodePath.join(gitDir, 'commondir');
    const commonInfo = await lstatInfo(commonFile);
    if (commonInfo) {
      if (!commonInfo.isFile() || commonInfo.size > 8192) return null;
      commonFileSig = statSig(commonInfo);
      const rel = (await fsp.readFile(commonFile, 'utf8')).replace(/[\r\n]+$/, '');
      if (rel) commonDir = nodePath.resolve(gitDir, rel);
    }
  } else if (!dotStat.isDirectory()) {
    return null;
  }
  const configPath = nodePath.join(commonDir, 'config');
  const [head, objects, refs, configInfo] = await Promise.all([
    lstatInfo(nodePath.join(gitDir, 'HEAD')), lstatInfo(nodePath.join(commonDir, 'objects')),
    lstatInfo(nodePath.join(commonDir, 'refs')), lstatInfo(configPath),
  ]);
  if (!head?.isFile() || !objects?.isDirectory() || !refs?.isDirectory() || !configInfo?.isFile()) return null;
  if (hasSpecialConfig(await fsp.readFile(configPath, 'utf8'))) return null;
  return { gitDir, gitDirSig, commonFile, commonFileSig, configPath, configSig: statSig(configInfo) };
}

async function isRepoCacheValid(entry, realDir) {
  if ((process.env.GIT_CEILING_DIRECTORIES || '') !== entry.ceilingEnv) return false;
  const checks = [lstatInfo(realDir), lstatInfo(entry.dotGit), lstatInfo(entry.configPath)];
  if (entry.gitDir !== entry.dotGit) checks.push(lstatInfo(entry.gitDir));
  if (entry.commonFile) checks.push(lstatInfo(entry.commonFile));
  for (const dir of entry.between) checks.push(lstatInfo(nodePath.join(dir, '.git')));
  const results = await Promise.all(checks);
  let i = 0;
  const dirInfo = results[i++], dotInfo = results[i++], configInfo = results[i++];
  if (!dirInfo?.isDirectory() || statSig(dirInfo) !== entry.dirSig) return false;
  if (!dotInfo || statSig(dotInfo) !== entry.dotGitSig) return false;
  if (!configInfo?.isFile() || statSig(configInfo) !== entry.configSig) return false;
  if (entry.gitDir !== entry.dotGit) {
    const gitInfo = results[i++];
    if (!gitInfo?.isDirectory() || statSig(gitInfo) !== entry.gitDirSig) return false;
  }
  if (entry.commonFile) {
    const cfInfo = results[i++];
    if (entry.commonFileSig ? (!cfInfo?.isFile() || statSig(cfInfo) !== entry.commonFileSig) : Boolean(cfInfo)) return false;
  }
  for (; i < results.length; i++) if (results[i]) return false;
  return true;
}

async function inspectGitRepo(directory) {
  if (process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM) return null;
  const ceilings = await gitCeilingSet();
  if (ceilings === false) return null;
  const ceilingEnv = process.env.GIT_CEILING_DIRECTORIES || '';
  let realDir;
  try { realDir = await realpathNative(directory); } catch { return null; }
  const cached = repoCache.get(realDir);
  if (cached) {
    try {
      if (await isRepoCacheValid(cached, realDir)) return { repository: true, top: cached.top, prefix: cached.prefix };
    } catch {}
    if (repoCache.get(realDir) === cached) repoCache.delete(realDir);
  }
  try {
    const dirInfo = await lstatInfo(realDir);
    if (!dirInfo?.isDirectory()) return null;
    const between = [];
    for (let dir = realDir, parent; ; dir = parent) {
      const dotGit = nodePath.join(dir, '.git');
      const dotStat = await lstatInfo(dotGit);
      if (dotStat) {
        const resolved = await resolveDotGit(dotGit, dotStat);
        if (!resolved) return null;
        const rel = nodePath.relative(dir, realDir);
        const prefix = rel ? rel.split(nodePath.sep).join('/') + '/' : '';
        if (repoCache.size >= REPO_CACHE_LIMIT) repoCache.delete(repoCache.keys().next().value);
        repoCache.set(realDir, { top: dir, prefix, dotGit, dotGitSig: statSig(dotStat), dirSig: statSig(dirInfo), between, ceilingEnv, ...resolved });
        return { repository: true, top: dir, prefix };
      }
      if (await looksLikeGitDir(dir)) return null;
      between.push(dir);
      parent = nodePath.dirname(dir);
      if (parent === dir || ceilings?.has(normDir(parent))) return { repository: false, top: '', prefix: '' };
    }
  } catch { return null; }
}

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
function extractDiffBody(output, prefix, path, strictUtf8) {
  if (!output || !output.length) return '';
  if (Buffer.isBuffer(output)) {
    const first = output.indexOf(0), record = Buffer.from('\0' + prefix + path + '\0', 'utf8');
    if (first < 0 || !output.subarray(first, first + record.length).equals(record)) throw new Error('无效的文件路径。');
    const rest = output.subarray(first + record.length);
    if (!rest.length) return '';
    if (rest[0] !== 0) throw new Error('无效的文件路径。');
    const body = rest.subarray(1);
    if (!strictUtf8) return body.toString('utf8');
    try { return utf8Fatal.decode(body); } catch { throw new Error('无效的补丁。'); }
  }
  const first = output.indexOf('\0'), record = '\0' + prefix + path + '\0';
  if (first < 0 || !output.startsWith(record, first)) throw new Error('无效的文件路径。');
  const rest = output.slice(first + record.length);
  if (!rest) return '';
  if (!rest.startsWith('\0')) throw new Error('无效的文件路径。');
  return rest.slice(1);
}

async function fileDiff(run, repo, { path, staged, untracked, strictUtf8 = false }) {
  const prefix = typeof repo === 'string' ? repo : repo.prefix;
  const options = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--raw', '-z', '-p'];
  const diffOpts = strictUtf8 ? { encoding: 'buffer' } : {};
  let output;
  if (untracked) {
    // A view opened before staging must no longer compare the file with /dev/null.
    const top = (typeof repo === 'object' && repo.top) || (await run(['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
    const stat = await lstatInfo(nodePath.join(top, prefix + path)).catch(() => null);
    if (stat && (stat.isFile() || stat.isSymbolicLink())) {
      const [others, diff] = await Promise.all([
        run(['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', path]),
        run(['-C', top, 'diff', '--no-index', ...options, '--', '/dev/null', prefix + path], { ...diffOpts, exitCodes: [1] })
          .then(value => ({ ok: true, value }), error => ({ ok: false, error })),
      ]);
      if (others !== path + '\0') return '';
      if (!diff.ok) throw diff.error;
      output = diff.value;
    } else {
      const others = await run(['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', path]);
      if (others !== path + '\0') return '';
      output = await run(['-C', top, 'diff', '--no-index', ...options, '--', '/dev/null', prefix + path], { ...diffOpts, exitCodes: [1] });
    }
  } else {
    output = await run(['--literal-pathspecs', 'diff', ...(staged ? ['--cached'] : []), ...options, '--', path], diffOpts);
  }
  // Even a literal directory selects its children. Require a single raw record with the exact repository path.
  return extractDiffBody(output, prefix, path, strictUtf8);
}
// A type change (a file that became a symbolic link, or back) is two sections of one path: a deletion, then an addition.
const SECTION_START = /(?<=\n)(?=diff --git )/, HUNK_START = /(?<=\n)(?=@@ )/;
const normalizeHunk = hunk => hunk.replace(/(?<=\n)(?=\r?\n)/g, ' ');
const GIT_ESCAPES = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };

function unquoteGitPath(raw) {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const bytes = [];
  for (let i = 1; i < raw.length - 1;) {
    if (raw[i] !== '\\') {
      const ch = String.fromCodePoint(raw.codePointAt(i));
      bytes.push(...Buffer.from(ch, 'utf8'));
      i += ch.length;
      continue;
    }
    const octal = /^[0-7]{3}/.exec(raw.slice(i + 1));
    if (octal) { bytes.push(parseInt(octal[0], 8)); i += 4; }
    else if (i + 1 < raw.length - 1) {
      const ch = String.fromCodePoint(raw.codePointAt(i + 1));
      bytes.push(...Buffer.from(GIT_ESCAPES[ch] || ch, 'utf8'));
      i += 1 + ch.length;
    } else {
      i++;
    }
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

function sectionTargetPath(section) {
  const header = section.split(HUNK_START)[0];
  for (const line of header.split(/\r?\n/)) {
    if (!line.startsWith('--- ') && !line.startsWith('+++ ')) continue;
    const raw = line.slice(4), trimmed = raw.startsWith('"') ? raw.replace(/\t.*$/, '') : raw.split('\t')[0];
    if (trimmed === '/dev/null') continue;
    const decoded = unquoteGitPath(trimmed).replace(/^[ab]\//, '');
    if (decoded) return decoded;
  }
  return header.startsWith('diff --git ') ? parseDiffGitPath(/^[^\r\n]*/.exec(header)[0].slice(11)) : null;
}

function parsePatchPaths(patch, prefix = '') {
  if (typeof patch !== 'string' || !patch) return [];
  const found = new Set();
  for (const section of patch.split(SECTION_START)) {
    const scoped = scopedPath(sectionTargetPath(section), prefix);
    if (scoped) found.add(scoped);
  }
  return [...found];
}

function singlePatchTarget(patch, prefix) {
  let target = null;
  for (const section of patch.split(SECTION_START)) {
    const scoped = scopedPath(sectionTargetPath(section), prefix);
    if (!scoped || (target !== null && target !== scoped)) return null;
    target = scoped;
  }
  return target;
}

const patchHasNewFileHeader = patch => patch.split(SECTION_START).some(section => NEW_FILE_HEADER.test(section.split(HUNK_START)[0]));

function createGitRunner(directory) {
  // input: text for git's standard input (a patch). exitCodes: codes besides 0 whose output is still wanted.
  const invoke = async (command, args, env, { input, encoding = 'utf8' }) => {
    const child = exec(command, ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', '-c', 'color.ui=false',
      '-c', 'i18n.logOutputEncoding=UTF-8', '-C', directory, ...args],
      { env, windowsHide: true, encoding, timeout: 8000, maxBuffer: MAX_OUTPUT });
    if (input !== undefined) { child.child.stdin.on('error', () => {}); child.child.stdin.end(input); }
    return (await child).stdout;
  };
  return (args, options = {}) => withGitSlot(async () => {
    const env = gitEnvironment();
    let command = await resolveGitCommand(env);
    try {
      return await invoke(command, args, env, options);
    } catch (error) {
      if (error.code === 'ENOENT' && command !== 'git') {
        clearGitCommandCache(command); command = 'git';
        try { return await invoke('git', args, env, options); } catch (retryError) { error = retryError; }
      }
      const hasStdout = options.encoding === 'buffer' ? Buffer.isBuffer(error.stdout) : typeof error.stdout === 'string';
      if ((options.exitCodes || []).includes(error.code) && hasStdout) return error.stdout;
      if (error.code === 'ENOENT') throw new Error('未找到 Git，请先安装 Git 并重新打开应用。');
      if (error.killed || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('Git 读取超时或结果过大，请缩小项目范围后重试。');
      throw new Error(String(error.stderr || error.message).trim().slice(0, 600));
    }
  });
}

async function resolvePatchTarget(directory, patch) {
  if (typeof patch !== 'string' || !patch || patch.length > MAX_OUTPUT) return null;
  const run = createGitRunner(directory);
  const detected = await inspectGitRepo(directory);
  if (detected && !detected.repository) return null;
  const prefix = detected ? detected.prefix : (await run(['rev-parse', '--show-prefix'])).replace(/\r?\n$/, '');
  const stat = await run(['apply', '--numstat', '-z', '-'], { input: patch });
  const target = scopedPath(/^\d+\t\d+\t([^\0]+)\0(?:\d+\t\d+\t\1\0)*$/.exec(stat)?.[1], prefix);
  if (!target) return null;
  validatePath(target);
  return target;
}

async function applyPatch(run, repo, { path, patch, cached, reverse }) {
  const target = singlePatchTarget(patch, repo.prefix);
  if (!target || (path !== undefined && path !== target)) throw new Error('无效的补丁。');
  validatePath(target);
  // Recheck the current diff first. Intent-to-add entries also produce new-file patches.
  const staged = cached && reverse;
  let output;
  if (!staged && patchHasNewFileHeader(patch)) {
    const [tracked, untracked] = await Promise.all([
      fileDiff(run, repo, { path: target, staged: false, strictUtf8: true }),
      fileDiff(run, repo, { path: target, untracked: true, strictUtf8: true }).catch(error => ({ error })),
    ]);
    if (tracked) output = tracked;
    else if (untracked && typeof untracked === 'object') throw untracked.error;
    else output = untracked;
  } else {
    output = await fileDiff(run, repo, { path: target, staged, strictUtf8: true });
  }
  // Match the window's raw patch: the whole file, one section or one hunk. Git can omit the space on empty context lines.
  const wanted = normalizeHunk(patch), actual = normalizeHunk(output);
  if (!actual || BINARY_DIFF.test(actual)) throw new Error('无效的补丁。');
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

async function readHistoryOutput(run, prefix, skip) {
  try {
    return await run(['log', '--topo-order', '-z', `--format=${FORMAT}`, `--max-count=${PAGE_SIZE + 1}`, `--skip=${skip}`,
      ...(prefix ? ['--full-history', '--', '.'] : ['--'])]);
  } catch (error) {
    if (/does not have any commits yet|bad default revision 'HEAD'/i.test(error.message)) {
      const head = await run(['rev-parse', '--verify', '--quiet', 'HEAD'], { exitCodes: [1] });
      if (!head.trim()) return '';
    }
    throw error;
  }
}

async function readGitRaw(directory, action, value) {
  validateQuery(action, value);
  const run = createGitRunner(directory);
  try {
    const detected = await inspectGitRepo(directory);
    if (detected && !detected.repository) return { repository: false, prefix: '', output: '' };
    const prefix = detected ? detected.prefix : (await run(['rev-parse', '--show-prefix'])).replace(/\r?\n$/, '');
    const repo = detected || { repository: true, prefix, top: '' };
    if (action === 'status') {
      return { repository: true, prefix, output: await run(['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--ignore-submodules=none', '--', '.']) };
    }
    if (action === 'diff') return { repository: true, prefix, output: await fileDiff(run, repo, value) };
    if (action === 'apply') {
      await applyPatch(run, repo, value);
      return { repository: true, prefix, output: '' };
    }
    if (action === 'history') return { repository: true, prefix, output: await readHistoryOutput(run, prefix, value) };
    const output = await run(['show', '--root', '--first-parent', '-m', '--no-notes', '--format=', '--no-relative',
      '--name-status', '-z', '--no-ext-diff', '--no-textconv', '-M', `${value}^{commit}`, '--', '.']);
    return { repository: true, prefix, output };
  } catch (error) {
    if (/not a git repository|gitfile does not point to a valid repository|must be run in a work tree/i.test(error.message)) return { repository: false, prefix: '', output: '' };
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

const prefixKey = project => JSON.stringify([project.id, project.kind === 'ssh' ? 'ssh' : 'local', project.path ?? '']);

class ProjectGit {
  constructor(remote) { this.remote = remote; this.pending = new Map(); this.prefixes = new Map(); this.prefixSeq = 0; this.applyQueues = new Map(); }
  async patchTarget(project, patch) {
    if (typeof patch !== 'string' || !patch) return [];
    if (project.kind !== 'ssh' && typeof project.path === 'string') {
      try {
        const target = await resolvePatchTarget(project.path, patch);
        if (target) return [target];
      } catch {}
    }
    return parsePatchPaths(patch, this.prefixes.get(prefixKey(project))?.prefix || '');
  }
  recordPrefix(project, raw, seq) {
    const key = prefixKey(project);
    const current = this.prefixes.get(key);
    if (current && current.seq > seq) return;
    if (!current && this.prefixes.size >= REPO_CACHE_LIMIT) this.prefixes.delete(this.prefixes.keys().next().value);
    this.prefixes.set(key, { prefix: raw.repository && typeof raw.prefix === 'string' ? raw.prefix : '', seq });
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
      const seq = ++this.prefixSeq;
      const raw = project.kind === 'ssh'
        ? await this.remote(project.id).request('git', { action, value })
        : await readGitRaw(project.path, action, value);
      this.recordPrefix(project, raw, seq);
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
module.exports = {
  ProjectGit, readGitRaw, parseStatus, parseHistory, parseFiles, parseDiff, parsePatchPaths,
  gitEnvironment, inspectGitRepo, withGitSlot, resolveGitCommand, clearGitCommandCache,
};
