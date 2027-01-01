const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const nodePath = require('node:path');
const { promisify, TextDecoder } = require('node:util');
const { INVALID_PATCH, LONG, PRIVATE_NAME, applyBinary, checkOut, isSameContent, lstatInfo, outdated, runStep, withAside } = require('./features/git/binary-step.cjs');
const { readUnderWay, resolveConflict } = require('./features/git/conflicts.cjs');
const { placeAlone, refuseHidden, revertBlocks } = require('./git-block-revert.cjs');
const exec = promisify(execFile);
const realpathNative = promisify(fs.realpath.native);
const utf8Fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// Lists and comparisons longer than MAX_OUTPUT are cut there, which also stops git; anything else that long fails.
const MAX_OUTPUT = 4 * 1024 * 1024, MAX_FILES = 5000, PAGE_SIZE = 40;
const MAX_CONCURRENT_GIT = 4, REPO_CACHE_LIMIT = 128, MAX_REF_FOLDERS = 200;
const FORMAT = '%H%x00%P%x00%an%x00%aI%x00%D%x00%s';
const BINARY_DIFF = /^(?:Binary files .* differ|GIT binary patch)$/m;
const NEW_FILE_HEADER = /^(?:--- \/dev\/null|new file mode \d+)/m;
// Lines of a patch's content start with a space, + or -, so only a header can match.
const DELETED = /\ndeleted file mode /, RENAMED = /\nrename from ([^\r\n]*)\nrename to ([^\r\n]*)\n/;
const PLACE_TAKEN = '原来的位置已被占用，无法恢复原文件；没有改动任何内容。';
// A step that writes may take the server two minutes, and a revert has several. Given up on, it would still go on there.
const WRITES = { timeout: 5 * 60_000, timeoutMessage: '服务器还没有答复，这一步可能仍在进行。请稍后刷新，看看结果。' };
const FOLDER_IS_LINK = '这个文件现在或原来所在的文件夹是一个链接，还原会改动链接指向的地方；没有改动任何内容。';
const NEW_FILE_KEPT = '原来的文件已经恢复；新文件刚才又有改动，所以没有删除，现在两个文件都在。';
const NEW_FILE_STUCK = '原来的文件已经恢复；新文件正被其他程序占用，或它所在的文件夹刚才变成了链接，所以没有删除新文件。';
const SUBMODULE_REVERT = '子模块的文件由它自己的仓库管理，请到它自己的文件夹里还原；没有改动任何内容。';
const SUBMODULE_KEEP = '子模块还停在原来的提交，没有可以保留的更改；请先在它自己的文件夹里提交里面的修改。';
const BINARY_REMOTE = '服务器项目不能在这里处理二进制文件，请在服务器的终端里用 git 处理。';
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
      if (await isRepoCacheValid(cached, realDir)) return { repository: true, top: cached.top, prefix: cached.prefix, gitDir: cached.gitDir };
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
        return { repository: true, top: dir, prefix, gitDir: resolved.gitDir };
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
  // Paths over Windows' 260 characters are left out of every answer without this. It lives in the environment, never in the owner's configuration.
  if (process.platform === 'win32') {
    const count = Number(env.GIT_CONFIG_COUNT) || 0;
    Object.assign(env, { GIT_CONFIG_COUNT: String(count + 1), [`GIT_CONFIG_KEY_${count}`]: 'core.longpaths', [`GIT_CONFIG_VALUE_${count}`]: 'true' });
  }
  return env;
}
// A path inside the project, as the window names files: forward slashes, relative, no parent steps.
function validatePath(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\0\\]/.test(value) || value.startsWith('/') || /^[a-z]:/i.test(value) || value.split('/').includes('..')) throw new Error('无效的文件路径。');
}
// What a patch says of a submodule (mode 160000), null for any other: whether its commit differs, and whether changes inside it are not committed.
function submoduleChange(patch) {
  // Where only changes inside it differ, git names no mode; a file's changed lines always come with an index line.
  const section = patch.split(SECTION_START).find(text => {
    const [header, body = ''] = text.split(HUNK_START);
    return /^(?:index \S+ |(?:new|deleted) file mode )160000$/m.test(header) || !/^index /m.test(header) && /^-Subproject commit \w+$/m.test(body);
  });
  if (!section) return null;
  const from = /^-Subproject commit (\w+)/m.exec(section), to = /^\+Subproject commit (\w+)(-dirty)?/m.exec(section);
  return { moved: from?.[1] !== to?.[1], dirty: Boolean(to?.[2]) };
}
// git apply ends well on a submodule's patch without touching the files in it, or the index where its commit is the same.
function refuseSubmodule({ patch, cached, reverse }) {
  const submodule = submoduleChange(patch);
  if (submodule && reverse && !cached) throw new Error(SUBMODULE_REVERT);
  if (submodule && !reverse && !submodule.moved) throw new Error(SUBMODULE_KEEP);
}
function validateQuery(action, value) {
  if (!['status', 'history', 'files', 'diff', 'apply', 'resolve'].includes(action)) throw new Error('无效的 Git 请求。');
  if (action === 'history' && (!Number.isInteger(value) || value < 0 || value > 100000)) throw new Error('无效的历史页码。');
  if (action === 'files' && (typeof value !== 'string' || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value))) throw new Error('无效的提交标识。');
  if (action === 'diff' || action === 'resolve') { if (!value || typeof value !== 'object') throw new Error('无效的 Git 请求。'); validatePath(value.path); }
  if (action === 'apply' && (!value || typeof value !== 'object' || typeof value.patch !== 'string' || !value.patch || value.patch.length > MAX_OUTPUT)) throw new Error(INVALID_PATCH);
  if (action === 'apply' && value.path !== undefined) validatePath(value.path);
  if (action === 'apply') refuseSubmodule(value);
}
// names: what the raw record names, the path alone or the old and the new name of a rename.
function extractDiffBody(output, names, strictUtf8) {
  if (!output || !output.length) return '';
  if (Buffer.isBuffer(output)) {
    const first = output.indexOf(0), record = Buffer.from(`\0${names.join('\0')}\0`, 'utf8');
    if (first < 0 || !output.subarray(first, first + record.length).equals(record)) throw new Error('无效的文件路径。');
    const rest = output.subarray(first + record.length);
    if (!rest.length) return '';
    if (rest[0] !== 0) throw new Error('无效的文件路径。');
    const body = rest.subarray(1);
    if (!strictUtf8) return body.toString('utf8');
    try { return utf8Fatal.decode(body); } catch { throw outdated(); }
  }
  const first = output.indexOf('\0'), record = `\0${names.join('\0')}\0`;
  if (first < 0 || !output.startsWith(record, first)) throw new Error('无效的文件路径。');
  const rest = output.slice(first + record.length);
  if (!rest) return '';
  if (!rest.startsWith('\0')) throw new Error('无效的文件路径。');
  return rest.slice(1);
}

// The name a file had before, where the change list shows it as renamed. Asked of git status, so the two never disagree.
// cut.done says afterwards that the list was cut, so a name not found may still be renamed.
async function renameSource(run, prefix, path, staged, cut) {
  const tokens = (await run(['status', '--porcelain=v2', '-z', '--untracked-files=no', '--ignore-submodules=all', '--', '.'], { cut })).split('\0');
  const at = tokens.findIndex(token => {
    const record = /^2 (.)(.) (?:\S+ ){7}([^]*)$/.exec(token);
    return record && record[staged ? 1 : 2] === 'R' && record[3] === prefix + path;
  });
  return at < 0 ? null : scopedPath(tokens[at + 1], prefix);
}

// Git looks for changes inside a submodule, and newer Git ends the whole read where a link stands in its place. --ignore-submodules=dirty does
// not look inside: a submodule that was replaced or stands on another commit still counts as changed.
const isLinkedSubmodule = error => error.message.includes("expected submodule path '");

const repoTop = async (run, repo) => repo.top || (await run(['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');

// Names that differ in capitals only are one file where the disk ignores case, whatever core.ignorecase says.
const foldName = name => name.normalize('NFC').toUpperCase();
async function isOneFile(top, first, second) {
  if (first === second || foldName(first) !== foldName(second)) return false;
  const [one, two] = await Promise.all([first, second].map(name => lstatInfo(nodePath.join(top, name), { bigint: true })));
  return Boolean(one && two && one.dev === two.dev && one.ino === two.ino);
}

// The name under other capitals by which the index also holds the file on disk at path, if any.
async function findOtherName(run, top, path) {
  // Git ignores the case of ASCII letters only, so every other character matches anything here and isOneFile decides.
  const names = await run(['-C', top, 'ls-files', '-z', '--', `:(icase,glob)${path.replace(/[^\w./ -]+/g, '*')}`]);
  for (const name of names.split('\0')) if (name && await isOneFile(top, name, path)) return name;
  return null;
}

// What stands on the way from top to path in place of a folder, null where nothing does.
async function findBlockedParent(top, path) {
  const parts = path.split('/');
  for (let count = 1; count < parts.length; count++) {
    const parent = await lstatInfo(nodePath.join(top, ...parts.slice(0, count)));
    if (!parent?.isDirectory()) return parent;
  }
  return null;
}
// Whether a file cannot be put at path: something stands there, or a parent of it is not a folder.
const isPlaceTaken = async (top, path) => Boolean(await findBlockedParent(top, path) || await lstatInfo(nodePath.join(top, path)));
// Git on Windows walks through a junction as through a folder, so a revert would change files outside the repository.
async function refuseLinkedFolder(top, path) {
  if ((await findBlockedParent(top, path))?.isSymbolicLink()) throw new Error(FOLDER_IS_LINK);
}

// cut: { at: '\n' }, whose done says afterwards that the comparison was longer than MAX_OUTPUT and lacks its end.
// Its maybeRenamed says that the file reads as new, but the change list was cut and may lack its rename.
async function fileDiff(run, repo, { path, staged, untracked, strictUtf8 = false, cut }) {
  const prefix = typeof repo === 'string' ? repo : repo.prefix;
  const options = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--no-renames', '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--raw', '-z', '-p'];
  const diffOpts = { cut, ...(strictUtf8 ? { encoding: 'buffer' } : {}) };
  let output, names = [prefix + path];
  if (untracked) {
    // A view opened before staging must no longer compare the file with /dev/null.
    const top = await repoTop(run, repo);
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
    const compareWith = (submodules, paths, opts) => run(['--literal-pathspecs', 'diff', `--ignore-submodules=${submodules}`, ...(staged ? ['--cached'] : []), ...opts, '--', ...paths], diffOpts);
    const compare = (...asked) => compareWith('none', ...asked).catch(error => { if (isLinkedSubmodule(error)) return compareWith('dirty', ...asked); throw error; });
    output = await compare([path], options);
    // A renamed file reads as new on its own. It is compared under both names, so a patch of it moves both together.
    const list = { at: '\0' };
    const source = /^:000000 /.test(output.toString('latin1', 0, 8)) ? await renameSource(run, prefix, path, staged, list) : null;
    if (cut) cut.maybeRenamed = Boolean(list.done && !source);
    // Where both names are one file on disk, git cannot pair them, and the new name stays a new file.
    if (source && (staged || !await isOneFile(await repoTop(run, repo), prefix + source, prefix + path))) {
      if (cut) cut.done = false;
      output = await compare([source, path], options.map(option => option === '--no-renames' ? '-M' : option));
      names = [prefix + source, prefix + path];
    }
  }
  // Even a literal directory selects its children. Require a single raw record with the exact repository path.
  return extractDiffBody(output, names, strictUtf8);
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

// The path a section is about and, for a rename, the name it had before.
function sectionPaths(section) {
  const renamed = RENAMED.exec(section);
  return renamed ? [unquoteGitPath(renamed[2]), unquoteGitPath(renamed[1])] : [sectionTargetPath(section)];
}

const isRenamePatch = patch => typeof patch === 'string' && RENAMED.test(patch);

function parsePatchPaths(patch, prefix = '') {
  if (typeof patch !== 'string' || !patch) return [];
  const found = new Set();
  for (const section of patch.split(SECTION_START)) {
    for (const path of sectionPaths(section)) {
      const scoped = scopedPath(path, prefix);
      if (scoped) found.add(scoped);
    }
  }
  return [...found];
}

function singlePatchTarget(patch, prefix) {
  let target = null;
  for (const section of patch.split(SECTION_START)) {
    const scoped = scopedPath(sectionPaths(section)[0], prefix);
    if (!scoped || (target !== null && target !== scoped)) return null;
    target = scoped;
  }
  return target;
}

const patchHasNewFileHeader = patch => patch.split(SECTION_START).some(section => NEW_FILE_HEADER.test(section.split(HUNK_START)[0]));

function createGitRunner(directory) {
  // input: text for git's standard input (a patch). exitCodes: codes besides 0 whose output is still wanted.
  // cut: { at }, output over MAX_OUTPUT ends after its last at and sets done, instead of failing. timeout: for a step that writes (runStep).
  // index: the file that stands in for the repository's index.
  const invoke = async (command, args, env, { input, timeout }) => {
    const line = ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', '-c', 'color.ui=false',
      '-c', 'i18n.logOutputEncoding=UTF-8', '-C', directory, ...args];
    if (timeout) return runStep(command, line, { env, input, timeout });
    const child = exec(command, line, { env, windowsHide: true, encoding: 'buffer', timeout: 8000, maxBuffer: MAX_OUTPUT });
    if (input !== undefined) { child.child.stdin.on('error', () => {}); child.child.stdin.end(input); }
    return (await child).stdout;
  };
  const read = (args, options) => withGitSlot(async () => {
    const env = gitEnvironment();
    if (options.index) env.GIT_INDEX_FILE = options.index;
    let command = await resolveGitCommand(env);
    try {
      return await invoke(command, args, env, options);
    } catch (error) {
      if (error.code === 'ENOENT' && command !== 'git') {
        clearGitCommandCache(command); command = 'git';
        try { return await invoke('git', args, env, options); } catch (retryError) { error = retryError; }
      }
      if (error.goesOn) throw error;
      if ((options.exitCodes || []).includes(error.code) && Buffer.isBuffer(error.stdout)) return error.stdout;
      if (options.cut && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && error.stdout?.length >= MAX_OUTPUT) {
        options.cut.done = true;
        return error.stdout.subarray(0, error.stdout.lastIndexOf(options.cut.at) + 1);
      }
      if (error.code === 'ENOENT') throw new Error('未找到 Git，请先安装 Git 并重新打开应用。');
      if (error.killed || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('Git 读取超时或结果过大，请缩小项目范围后重试。');
      throw new Error((String(error.stderr || '').trim() || error.message).trim().slice(0, 600));
    }
  });
  return async (args, options = {}) => {
    const output = await read(args, options);
    return options.encoding === 'buffer' ? output : output.toString('utf8');
  };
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

const isSameFile = (one, two) => one && two ? isSameContent(one, two) && one.ctimeNs === two.ctimeNs : !one && !two;

// Takes back a rename in the working tree. git apply removes the new file first and can end well without writing the old one.
async function revertRename(run, { top, prefix, source, target, file, before }) {
  if (/^160000 /.test(await run(['--literal-pathspecs', 'ls-files', '-s', '--', source]))) throw new Error(SUBMODULE_REVERT);
  await checkOut(run, source);
  if (await run(['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--raw', '-z', '--', source], LONG)) throw new Error(PLACE_TAKEN);
  // The old file is back by now, so this is no outdated view.
  if ((await findBlockedParent(top, prefix + target))?.isSymbolicLink()) throw new Error(NEW_FILE_STUCK);
  const now = await lstatInfo(file, { bigint: true });
  if (now && !isSameFile(before, now)) throw new Error(NEW_FILE_KEPT);
  // Git only lets go of the name, so a file saved there again meanwhile stays.
  const unlist = () => run(['--literal-pathspecs', 'rm', '--cached', '-f', '-q', '--', target], LONG);
  if (!now) return void await unlist();
  await withAside(file, now, unlist, { moves: true, inUse: new Error(NEW_FILE_STUCK), changed: new Error(NEW_FILE_KEPT) });
  // As git does, the folders that are empty now go too; one that holds anything refuses.
  for (let count = target.split('/').length - 1, folder = nodePath.dirname(file); count > 0; count--, folder = nodePath.dirname(folder)) {
    try { await fsp.rmdir(folder); } catch { return; }
  }
}

// Why a patch that is not among the file's changes is refused: one that git can read was among them before.
async function refusal(run, patch) {
  try { await run(['apply', '--numstat', '-'], { input: patch }); } catch { return new Error(INVALID_PATCH); }
  return outdated();
}

// binary: the whole change of a binary file, whose patch only names it. trash: what a new one is reverted with, as Git holds no copy of it.
async function applyPatch(run, repo, { path, patch, cached, reverse, binary, trash }) {
  const target = singlePatchTarget(patch, repo.prefix);
  if (!target || (path !== undefined && path !== target) || BINARY_DIFF.test(patch) !== Boolean(binary)) throw new Error(INVALID_PATCH);
  validatePath(target);
  const revert = reverse && !cached, top = revert || binary ? await repoTop(run, repo) : '', file = nodePath.join(top, repo.prefix + target);
  const source = revert && isRenamePatch(patch) ? scopedPath(sectionPaths(patch)[1], repo.prefix) : null;
  if (revert) await refuseLinkedFolder(top, repo.prefix + target);
  if (source) {
    validatePath(source);
    await refuseLinkedFolder(top, repo.prefix + source);
    if (await isPlaceTaken(top, repo.prefix + source)) throw new Error(PLACE_TAKEN);
  }
  const before = (revert || binary) && await lstatInfo(file, { bigint: true });
  // Recheck the current diff first. Intent-to-add entries also produce new-file patches.
  const staged = cached && reverse, cut = { at: '\n' };
  let output, announced = false;
  if (!staged && patchHasNewFileHeader(patch)) {
    const [tracked, untracked] = await Promise.all([
      fileDiff(run, repo, { path: target, staged: false, strictUtf8: true, cut }),
      fileDiff(run, repo, { path: target, untracked: true, strictUtf8: true, cut }).catch(error => ({ error })),
    ]);
    announced = Boolean(tracked) && tracked.split(SECTION_START).length === 1;
    if (tracked) output = tracked;
    else if (untracked && typeof untracked === 'object') throw untracked.error;
    else output = untracked;
  } else {
    output = await fileDiff(run, repo, { path: target, staged, strictUtf8: true, cut });
  }
  // Match the window's raw patch: the whole file, one section or one hunk. Git can omit the space on empty context lines.
  const wanted = normalizeHunk(patch), read = normalizeHunk(output), renamed = isRenamePatch(read);
  // The last hunk of a comparison that was cut lacks its end.
  const actual = cut.done ? read.slice(0, read.lastIndexOf('\n@@ ') + 1) : read;
  if (!actual || BINARY_DIFF.test(actual) !== Boolean(binary) || binary && wanted !== actual) throw await refusal(run, patch);
  if (binary && !staged && !isSameFile(before, await lstatInfo(file, { bigint: true }))) throw outdated();
  if (wanted !== actual || cut.done) {
    const sections = actual.split(SECTION_START);
    const at = sections.findIndex(section => {
      const [header, ...hunks] = section.split(HUNK_START);
      return !cut.done && section === wanted || hunks.some(hunk => header + hunk === wanted);
    });
    if (at < 0) throw await refusal(run, patch);
    // A part of a rename would leave one of the two names behind.
    if (renamed) throw new Error(INVALID_PATCH);
    // Each half of a type change needs the path free: the addition after the deletion, and the other way round in reverse.
    if (at !== (reverse ? sections.length - 1 : 0)) throw new Error('文件类型已改变，这一处不能单独处理，请对整个文件一起操作。');
  }
  // The comparison took a while, and a folder can have become a link since.
  if (revert) await refuseLinkedFolder(top, repo.prefix + target);
  if (renamed && revert && !binary && before) await refuseHidden(run, target, file, before);
  if (renamed && revert) return revertRename(run, { top, prefix: repo.prefix, source, target, file, before });
  if (revert && cut.maybeRenamed) throw new Error('Git 结果过大，请缩小项目范围后重试。');
  // git apply can end well without writing the file. The new half of a type change stands at the path rightly.
  if (revert && DELETED.test(patch) && !patchHasNewFileHeader(patch) && await isPlaceTaken(top, repo.prefix + target)) throw new Error(PLACE_TAKEN);
  const other = revert && patchHasNewFileHeader(patch) ? await findOtherName(run, top, repo.prefix + target) : null;
  if (other) {
    // The only file on disk belongs to the other name too, so it stays: at most the announced name (git add -N) is taken back.
    if (!announced) throw new Error(PLACE_TAKEN);
    await run(['update-index', '--force-remove', '--', target], LONG);
    // Folders keep their capitals, since other files stand in them.
    await fsp.rename(file, nodePath.join(nodePath.dirname(file), nodePath.posix.basename(other)));
    return;
  }
  const created = patchHasNewFileHeader(patch) && !DELETED.test(patch);
  if (binary) {
    return applyBinary(run, top, { path: repo.prefix + target, source: renamed && sectionPaths(patch)[1], cached, reverse, announced, trash, created, before });
  }
  const { hunks } = parseDiff({ output: patch }), input = placeAlone(patch, hunks, reverse);
  const step = () => run(['apply', ...(reverse ? ['-R'] : []), ...(cached ? ['--cached'] : []), '--whitespace=nowarn', '-'], { ...LONG, input });
  if (!revert || !before) return void await step();
  if (!created && !DELETED.test(patch) && before.isFile()) {
    return revertBlocks(run, { path: target, fullPath: repo.prefix + target, file, before, gitDir: repo.gitDir, patch, hunks, step });
  }
  await refuseHidden(run, target, file, before);
  // Git empties the file before it writes. A new file is only removed.
  if (created) return void await step();
  await withAside(file, before, async () => { await step(); await fsp.lstat(file); });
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

// The project's place in its repository and the folder Git keeps for it; Git is asked where the layout is not a plain one (a submodule).
async function locateRepo(run, directory) {
  const detected = await inspectGitRepo(directory);
  if (detected) return detected;
  const [, prefix, gitDir] = /^([^]*?)\r?\n(.*)\r?\n$/.exec(await run(['rev-parse', '--show-prefix', '--git-dir']));
  return { repository: true, prefix, top: '', gitDir: nodePath.resolve(directory, gitDir) };
}

// A mark that changes with every branch, tag or other ref added, moved or removed; null where it cannot be read. Git writes a ref through a lock
// file beside it, which renews its folder's time, so only the folders are looked at, the outermost first.
async function refsMark(gitDir) {
  try {
    const commonDir = nodePath.resolve(gitDir, (await fsp.readFile(nodePath.join(gitDir, 'commondir'), 'utf8').catch(() => '')).replace(/[\r\n]+$/, ''));
    const mark = createHash('sha1'), folders = [nodePath.join(commonDir, 'refs')];
    const add = async target => { const info = await lstatInfo(target); mark.update(`${target}:${info && statSig(info)}\n`); };
    for (const name of ['packed-refs', 'reftable']) await add(nodePath.join(commonDir, name));
    for (let at = 0; at < folders.length && at < MAX_REF_FOLDERS; at++) {
      await add(folders[at]);
      const entries = await fsp.readdir(folders[at], { withFileTypes: true }).catch(() => []);
      for (const entry of entries) if (entry.isDirectory()) folders.push(nodePath.join(folders[at], entry.name));
    }
    return mark.digest('hex');
  } catch { return null; }
}

// A change list's record of a submodule, and its path. INNER_CHANGES: one of which only the files inside it differ.
const SUBMODULE_RECORD = /^(?:1 .. S\S* (?:\S+ ){5}|2 .. S\S* (?:\S+ ){6}|u .. S\S* (?:\S+ ){7})([^]*)$/, INNER_CHANGES = /^1 \.M S/;
// The change list, also where a link stands in place of a submodule. Without a look inside, submodules with INNER_CHANGES are missing from it,
// so Git is asked for those apart from the submodules it has listed already, the replaced one among them.
async function readChangeList(run, cut) {
  const list = (submodules, untracked, ...without) => run(['status', '--porcelain=v2', '-z', '--branch', `--untracked-files=${untracked}`,
    `--ignore-submodules=${submodules}`, '--', '.', ...without], { cut });
  try { return await list('none', 'all'); } catch (error) { if (!isLinkedSubmodule(error)) throw error; }
  const output = await list('dirty', 'all');
  if (cut.done) return output;
  const listed = output.split('\0').map(record => SUBMODULE_RECORD.exec(record)?.[1]).filter(Boolean);
  try {
    const others = await list('none', 'no', ...listed.map(path => `:(top,exclude,literal)${path}`));
    return output + others.split('\0').filter(record => INNER_CHANGES.test(record)).map(record => record + '\0').join('');
  } catch (error) {
    if (!isLinkedSubmodule(error)) throw error;
    // A link inside another submodule stops Git too: what is listed is right, but not all there is.
    cut.done = true;
    return output;
  }
}

async function readStatusRaw(run, { prefix, gitDir }, cut) {
  const [output, refs, underWay] = await Promise.all([
    readChangeList(run, cut), refsMark(gitDir), readUnderWay(gitDir),
  ]);
  return { repository: true, prefix, output, refs, underWay, ...(cut.done ? { truncated: true } : {}) };
}

async function readGitRaw(directory, action, value) {
  validateQuery(action, value);
  const run = createGitRunner(directory);
  try {
    const repo = await locateRepo(run, directory), { prefix } = repo;
    if (!repo.repository) return { repository: false, prefix: '', output: '' };
    const cut = { at: action === 'diff' ? '\n' : '\0' };
    const answer = output => ({ repository: true, prefix, output, ...(cut.done ? { truncated: true } : {}) });
    if (action === 'status') return await readStatusRaw(run, repo, cut);
    if (action === 'diff') return answer(await fileDiff(run, repo, { ...value, cut }));
    if (action === 'apply') {
      await applyPatch(run, repo, value);
      return { repository: true, prefix, output: '' };
    }
    if (action === 'resolve') {
      const question = await resolveConflict(run, await repoTop(run, repo), { ...value, path: prefix + value.path });
      return { repository: true, prefix, output: '', question };
    }
    if (action === 'history') return { repository: true, prefix, output: await readHistoryOutput(run, prefix, value) };
    return answer(await run(['show', '--root', '--first-parent', '-m', '--no-notes', '--format=', '--no-relative',
      '--name-status', '-z', '--no-ext-diff', '--no-textconv', '-M', `${value}^{commit}`, '--', '.'], { cut }));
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
// raw.truncated: the list was cut. Its total is then only what was read, which totalCut says.
// refs and underWay (refsMark, readUnderWay) are null where the reader does not say them, as an older server's does not.
function parseStatus(raw) {
  const result = { repository: raw.repository, branch: '', head: '', detached: false, unborn: false, upstream: null, ahead: null, behind: null,
    refs: raw.refs ?? null, underWay: raw.underWay ?? null,
    files: [], total: 0, staged: 0, unstaged: 0, conflicts: 0, truncated: Boolean(raw.truncated), ...(raw.truncated ? { totalCut: true } : {}) };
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
      if (name && !PRIVATE_NAME.test(name)) file = change(name, '?', '?');
    } else if (/^[12u] /.test(line)) {
      const fieldCount = line[0] === '1' ? 8 : line[0] === '2' ? 9 : 10;
      let cursor = 0;
      for (let count = 0; count < fieldCount; count++) { cursor = line.indexOf(' ', cursor); if (cursor < 0) throw new Error('无法解析 Git 状态。'); cursor++; }
      const fields = line.slice(0, cursor - 1).split(' '), original = line[0] === '2' ? tokens[++at] : null;
      if (raw.truncated && original === '') break;
      const name = scopedPath(line.slice(cursor), raw.prefix), oldName = original ? scopedPath(original, raw.prefix) : null;
      if (name) file = change(name, fields[1][0], fields[1][1], oldName, fields[2][0] === 'S');
      else if (oldName) file = change(oldName, 'D', '.');
      // A conflict's mode on disk: none where nothing is there to open.
      if (name && line[0] === 'u') file.missing = fields[6] === '000000';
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
    if (raw.truncated && !target) break;
    const name = scopedPath(target, raw.prefix), oldName = renamed ? scopedPath(first, raw.prefix) : null;
    if (!name && !oldName) continue;
    total++;
    if (files.length < MAX_FILES) files.push({ path: name || oldName, status: name ? code[0] : 'D', originalPath: oldName });
  }
  const result = { files, total, truncated: total > MAX_FILES || Boolean(raw.truncated), ...(raw.truncated ? { totalCut: true } : {}) };
  // Names cut out of git's output keep all of it in memory for as long as the list is kept; copies do not.
  return result.truncated ? structuredClone(result) : result;
}
// git diff of one file as hunks the window shows and applies one at a time; each hunk carries a patch
// of its own (the file header and that hunk). text is false when the file is not UTF-8 text, whose
// patch could not be rebuilt from decoded text. truncated: the output was cut, so its last hunk lacks its end.
function parseDiff(raw) {
  const submodule = submoduleChange(raw.output);
  const result = { repository: raw.repository, ...(submodule ? { submodule } : {}), binary: false, text: !raw.output.includes('\uFFFD'), added: 0, removed: 0, hunks: [], patch: raw.output,
    ...(raw.truncated ? { truncated: true } : {}) };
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
  return JSON.stringify([project.id, scope, value.path ?? null, value.patch, Boolean(value.cached), Boolean(value.reverse),
    Boolean(value.remove), Boolean(value.binary), value.agreed ?? null]);
}

const prefixKey = project => JSON.stringify([project.id, project.kind === 'ssh' ? 'ssh' : 'local', project.path ?? '']);

class ProjectGit {
  constructor(remote) { this.remote = remote; this.pending = new Map(); this.prefixes = new Map(); this.prefixSeq = 0; this.applyQueues = new Map(); }
  async patchTarget(project, patch) {
    if (typeof patch !== 'string' || !patch) return [];
    // Git names only the new name of a rename.
    if (!isRenamePatch(patch) && project.kind !== 'ssh' && typeof project.path === 'string') {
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
  // A server has one refusal for every patch it does not find among the file's changes. One that is of the file asked about was right when it was read.
  async askServer(project, action, value) {
    try { return await this.remote(project.id).request('git', { action, value }, action === 'apply' ? WRITES : undefined); }
    catch (error) {
      const prefix = this.prefixes.get(prefixKey(project))?.prefix || '';
      throw action === 'apply' && error.message === INVALID_PATCH && parsePatchPaths(value.patch, prefix).includes(value.path) ? outdated() : error;
    }
  }
  async read(project, action, value) {
    validateQuery(action, value);
    if (action === 'resolve' && project.kind === 'ssh') throw new Error('服务器项目不能在这里处理合并冲突，请在服务器的终端里用 git add 或 git rm 标记。');
    if (action === 'apply' && value.binary && project.kind === 'ssh') throw new Error(BINARY_REMOTE);
    const execute = async () => {
      const seq = ++this.prefixSeq;
      const raw = project.kind === 'ssh'
        ? await this.askServer(project, action, value)
        : await readGitRaw(project.path, action, value);
      this.recordPrefix(project, raw, seq);
      switch (action) {
        // remote: steps that only this computer's projects have are not offered.
        case 'status': return project.kind === 'ssh' ? { ...parseStatus(raw), remote: true } : parseStatus(raw);
        case 'history': return parseHistory(raw, value);
        case 'files': return parseFiles(raw);
        case 'diff': {
          const diff = parseDiff(raw);
          return diff.binary && project.kind === 'ssh' ? { ...diff, remote: true } : diff;
        }
        case 'resolve': return { applied: raw.repository && !raw.question, question: raw.question };
        default: return { applied: raw.repository };
      }
    };
    if (action === 'apply' || action === 'resolve') return await this.enqueueApply(project, value, execute);
    const key = JSON.stringify([project.id, project.path, action, value]);
    if (this.pending.has(key)) return this.pending.get(key);
    const task = execute();
    this.pending.set(key, task);
    try { return await task; } finally { if (this.pending.get(key) === task) this.pending.delete(key); }
  }
}
module.exports = {
  ProjectGit, readGitRaw, parseStatus, parseHistory, parseFiles, parseDiff, parsePatchPaths, isRenamePatch,
  gitEnvironment, inspectGitRepo, withGitSlot, resolveGitCommand, clearGitCommandCache,
};
