// What a dispatched worker may change and what it must know: globs, a project's BOUNDARY.md files, and the files a
// worker changed in its git working tree. Plain Node: the dispatch helper carries it (integration/dispatch.cjs RUNTIME_FILES).
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');

const posix = file => file.split(path.sep).join('/');
const statKeyOf = stat => `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

// `*` stays within a name, `**` crosses folders (the BOUNDARY.md and --allow syntax).
function globRegExp(glob) {
  const source = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\0').replace(/\*/g, '[^/]*').replace(/\0/g, '(?:.*/)?');
  return new RegExp(`^${source.replace(/\(\?:\.\*\/\)\?$/, '.*')}$`);
}
const matches = (globs, file) => globs.some(glob => globRegExp(glob).test(file));
const matchesAny = (regexes, file) => regexes.some(regex => regex.test(file));

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'buffer', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, windowsHide: true });

// The repo-relative files git sees in cwd's repository (tracked and untracked, not ignored); null outside git.
// Captures staged metadata in one ls-files call so local codeFingerprint can reuse it without spawning Git again.
function repoFiles(cwd) {
  try {
    const root = git(cwd, ['rev-parse', '--show-toplevel']).toString('utf8').trim();
    const stage = git(root, ['ls-files', '-t', '--stage', '--cached', '--others', '--exclude-standard', '-z']);
    const files = [];
    for (const rec of stage.toString('utf8').split('\0')) {
      if (!rec) continue;
      const file = rec.startsWith('? ') ? rec.slice(2) : rec.slice(rec.indexOf('\t') + 1);
      if (file) files.push(file);
    }
    return Object.defineProperty({ root, files }, '_stage', { value: stage });
  } catch { return null; }
}

const SNAPSHOT_FILE_BYTES = 32 * 1024 * 1024;
const SNAPSHOT_TOTAL_BYTES = 128 * 1024 * 1024;

// A dirty file's change marker: its SHA-256 content hash (reusing a verified digest when supplied), or size/time if huge.
function snapshotHash(filename, file, budget, digests, safeOnly) {
  const stat = fs.statSync(filename, { bigint: true });
  const size = Number(stat.size);
  if (stat.isFile() && (size > SNAPSHOT_FILE_BYTES || budget.bytes + size > SNAPSHOT_TOTAL_BYTES)) return `stat:${size}:${stat.mtimeMs}`;
  budget.bytes += size;
  const known = stat.isFile() && digests?.get(file);
  if (known && (!safeOnly || known.safe) && known.statKey === statKeyOf(stat)) return known.hash;
  return createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
}

// Newer Git ends the status (128) where a link stands in place of a submodule, unless it is told not to look inside submodules.
function changeList(root) {
  const list = (...options) => git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', ...options]);
  try { return list(); } catch (error) { if (error.status === 128) return list('--ignore-submodules=dirty'); throw error; }
}

// Change markers of dirty files for change checks, plus their status for the worker's repository brief.
// Agentrix's own project folder (.agentrix/) is not the worker's work and is left out.
function snapshot(cwd, repo, opts = {}) {
  let root = repo?.root;
  try { root ||= git(cwd, ['rev-parse', '--show-toplevel']).toString('utf8').trim(); } catch { return null; }
  const head = opts?.head !== undefined ? opts.head
    : (() => { try { return git(root, ['rev-parse', 'HEAD']).toString('utf8').trim(); } catch { return null; } })();
  const dirty = changeList(root).toString('utf8').split('\0').filter(Boolean);
  const files = new Map(), statuses = [], unreadable = new Set(), budget = { bytes: 0 }, { digests, safeOnly } = opts || {};
  for (let i = 0; i < dirty.length; i++) {
    const entry = dirty[i], status = entry.slice(0, 2), file = entry.slice(3);
    const source = status[0] === 'R' || status[0] === 'C' ? dirty[++i] : undefined;
    if (file === '.agentrix' || file.startsWith('.agentrix/')) continue;
    let hash = 'deleted';
    try { hash = snapshotHash(path.join(root, file), file, budget, digests, safeOnly); }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) unreadable.add(file); }
    files.set(file, hash);
    statuses.push({ status, file, ...(source ? { source } : {}) });
  }
  return { root, head, files, status: statuses, unreadable };
}

// Files changed between two snapshots of the same working tree (commits made in between count by their diff).
function changedBetween(before, after) {
  if (!before || !after || before.root !== after.root) return null;
  const changed = new Set();
  for (const [file, hash] of after.files) if (before.files.get(file) !== hash) changed.add(file);
  for (const file of before.files.keys()) if (!after.files.has(file)) changed.add(file);
  if (before.head && after.head && before.head !== after.head) {
    try { for (const file of git(after.root, ['diff', '--name-only', '-z', before.head, after.head]).toString('utf8').split('\0').filter(Boolean)) changed.add(file); } catch {}
  }
  return [...changed].sort();
}

const DIFF_LIMIT = 32 * 1024 * 1024;
const unknownBytes = { exists: null };
const absentBytes = { exists: false };
const regularBytes = bytes => ({ exists: true, bytes });

function treeEntries(root, head) {
  if (!head) return null;
  try {
    return new Map(git(root, ['ls-tree', '-rlz', head]).toString('utf8').split('\0').filter(Boolean).map(line => {
      const split = line.indexOf('\t');
      const [mode, type, oid, size] = line.slice(0, split).split(/ +/);
      return [line.slice(split + 1), { mode, type, oid, size: Number(size) }];
    }));
  } catch { return null; }
}

function originalBytes(before, tree, dirtyBytes, file) {
  const hash = before.files.get(file), saved = dirtyBytes.get(file);
  if (before.unreadable?.has(file)) return unknownBytes;
  if (hash === 'deleted') return absentBytes;
  if (hash !== undefined) return regularBytes(saved && createHash('sha256').update(saved).digest('hex') === hash ? saved : null);
  if (!tree) return unknownBytes;
  const entry = tree.get(file);
  if (!entry) return absentBytes;
  if (entry.type !== 'blob' || !entry.mode.startsWith('100') || entry.size > DIFF_LIMIT) return regularBytes(null);
  try { return regularBytes(git(before.root, ['cat-file', 'blob', entry.oid])); } catch { return regularBytes(null); }
}

function workingBytes(after, root, file) {
  const filename = path.join(root, file);
  try {
    const relative = path.relative(root, fs.realpathSync(path.dirname(filename)));
    if (path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') return unknownBytes;
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > DIFF_LIMIT) return regularBytes(null);
    const bytes = fs.readFileSync(filename), hash = after.files.get(file);
    return regularBytes(bytes.length <= DIFF_LIMIT && (!hash || createHash('sha256').update(bytes).digest('hex') === hash) ? bytes : null);
  } catch (error) { return error.code === 'ENOENT' ? absentBytes : unknownBytes; }
}

function diffCounts(left, right, temporary) {
  if (!left || !right || left.includes(0) || right.includes(0)) return [null, null];
  if (left.equals(right)) return [0, 0];
  const previous = path.join(temporary, 'before'), current = path.join(temporary, 'after');
  fs.writeFileSync(previous, left, { mode: 0o600 });
  fs.writeFileSync(current, right, { mode: 0o600 });
  const args = ['diff', '--no-index', '--numstat', '--no-ext-diff', '--no-textconv', '--', previous, current];
  let result;
  try { result = git(temporary, args); } catch (error) { if (error.status === 1) result = error.stdout; }
  const match = /^(\d+)\t(\d+)\t/.exec(result?.toString('utf8') ?? '');
  return match ? [Number(match[1]), Number(match[2])] : [null, null];
}

// Use the captured pre-run bytes for dirty paths. Reading HEAD for those paths would credit the worker for earlier edits.
function diffStatsBetween(before, after, dirtyBytes, changed = changedBetween(before, after)) {
  if (!changed?.length) return [];
  const files = new Set(changed), originals = new Map(), tree = treeEntries(before.root, before.head);
  for (const { status, file, source } of after.status) {
    if (!source || !files.has(file) || status[0] === 'R' && !files.has(source)) continue;
    if (before.status.some(entry => entry.file === file && entry.source === source)) continue;
    originals.set(file, { source, op: status[0] });
  }
  for (const { source, op } of originals.values()) if (op === 'R') files.delete(source);
  const root = fs.realpathSync(after.root), empty = Buffer.alloc(0);
  let temporary;
  try {
    return [...files].map(file => {
      const { source, op } = originals.get(file) ?? {};
      const left = originalBytes(before, tree, dirtyBytes, source ?? file), right = workingBytes(after, root, file);
      const operation = op ?? (left.exists === false && right.exists ? 'A' : left.exists && right.exists === false ? 'D'
        : left.exists && right.exists ? 'M' : 'U');
      const oldBytes = left.exists === false ? empty : left.bytes, newBytes = right.exists === false ? empty : right.bytes;
      const [added, deleted] = oldBytes && newBytes
        ? diffCounts(oldBytes, newBytes, temporary ??= fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-numstat-'))) : [null, null];
      return { file_path: file, old_path: source ?? null, op: operation, lines_added: added, lines_deleted: deleted };
    });
  } finally {
    if (temporary) {
      for (const file of ['before', 'after']) fs.rmSync(path.join(temporary, file), { force: true });
      fs.rmdirSync(temporary);
    }
  }
}

// A BOUNDARY.md's Owns globs (the full format is checked by the project's own tests).
function ownsOf(text) {
  const heading = /^## Owns[ \t]*\r?$/m.exec(text);
  if (!heading) return [];
  const start = heading.index + heading[0].length;
  const end = text.indexOf('\n## ', start);
  return [...text.slice(start, end < 0 ? undefined : end).matchAll(/^- `([^`]+)`/gm)].map(match => match[1]);
}

// The BOUNDARY.md files of the modules owning any file the worker may change, with their text.
function boundariesFor(cwd, allow, repo = repoFiles(cwd)) {
  if (!repo || !allow.length) return [];
  const allowed = repo.files.filter(file => matches(allow, file));
  return repo.files.filter(file => path.posix.basename(file) === 'BOUNDARY.md').flatMap(file => {
    let text;
    try { text = fs.readFileSync(path.join(repo.root, file), 'utf8'); } catch { return []; }
    const owns = ownsOf(text);
    return allowed.some(item => matches(owns, item)) ? [{ file, text }] : [];
  });
}

const MAX_AUTO_ALLOW_SOURCES = 40;
const MAX_AUTO_ALLOW_TESTS = 12;
const BROAD_ROOTS = new Set(['src', 'electron', 'integration', 'scripts', 'resources']);
const TEST_FILE = /^tests\/[^/]+(?:\.test\.[cm]?[jt]sx?|_test\.py)$/;
const GUARD_TESTS = new Set([
  'module-boundaries', 'affected-tests', 'self-format-guard', 'cli-branch-guard',
  'wire-format', 'test-hygiene', 'undeclared-names', 'memory-fixture-isolation',
]);
const SOURCE_EXTS = ['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.json'];
const INDEX_EXTS = ['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx'];
const REGEX_KEYWORDS = new Set(['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'await', 'yield', 'else']);

const normalizeGlob = glob => String(glob).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');

function isBroadGlob(glob) {
  const normalized = normalizeGlob(glob);
  if (!normalized) return false;
  const parts = normalized.split('/');
  if (parts[0].includes('*')) return true;
  return parts.length >= 2 && BROAD_ROOTS.has(parts[0]) && parts[1].startsWith('*');
}

function isGuardTest(file) {
  const stem = path.posix.basename(file).replace(/(?:\.test\.[cm]?[jt]sx?|_test\.py)$/, '');
  return GUARD_TESTS.has(stem) || stem.startsWith('boundary-');
}

function globalTestsOf(root) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts/affected-tests-map.json'), 'utf8'));
    if (!Array.isArray(data?.globalTests)) return new Set();
    return new Set(data.globalTests.filter(file => typeof file === 'string').map(file => file.replace(/\\/g, '/')));
  } catch { return new Set(); }
}

const JS_TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|['"`/{}]/g;
const isIdentCode = c => c >= 65 && c <= 90 || c >= 97 && c <= 122 || c >= 48 && c <= 57 || c === 95 || c === 36;
const isBadPathCode = (s, i, c) => c <= 32 ? c === 32 || c === 0 || c >= 9 && c <= 13
  : c === 42 || c === 63 || c === 60 || c === 62 || c === 124 || c === 58 || c > 127 && /\s/.test(s[i]);

function addRef(raw, r, p, e) {
  if (!raw || raw.length > 260 || /[\s\0*?<>|:]/.test(raw)) return;
  const s = raw.replace(/\\/g, '/');
  if (s.startsWith('./') || s.startsWith('../')) {
    const n = path.posix.normalize(path.posix.join('tests', s));
    if (n && n !== '.' && n !== '..' && !n.startsWith('../') && !n.startsWith('tests/')) r.add(n);
  } else if (s.startsWith('/')) return;
  else if (s.includes('/')) {
    const n = path.posix.normalize(s);
    if (n && n !== '.' && n !== '..' && !n.startsWith('../')) p.add(n);
    if (s.includes('..') || n === '.') {
      const n2 = path.posix.normalize('src/' + s);
      if (n2 && n2 !== '.' && n2 !== '..' && !n2.startsWith('../') && !n2.startsWith('tests/')) r.add(n2);
    }
  } else if (/^[\w.-]+\.[a-z0-9]{1,10}$/i.test(s)) e.add(s);
}

function scanJsRefs(source, r, p, e) {
  const n = source.length;
  let i = 0;
  const walk = stopAtBrace => {
    let prev = '', depth = 0;
    const prevOf = (from, to) => {
      let j = to - 1;
      while (j >= from && (source.charCodeAt(j) === 32 || source.charCodeAt(j) >= 9 && source.charCodeAt(j) <= 13)) j--;
      if (j < from) return;
      if (isIdentCode(source.charCodeAt(j))) {
        let k = j;
        while (k > from && isIdentCode(source.charCodeAt(k - 1))) k--;
        prev = j - k < 6 ? source.slice(k, j + 1) : 'id';
      } else prev = source[j];
    };
    while (i < n) {
      JS_TOKEN.lastIndex = i;
      const m = JS_TOKEN.exec(source);
      if (!m) { i = n; return; }
      const at = m.index, tok = m[0];
      prevOf(i, at);
      i = at + tok.length;
      if (tok.length > 1) continue;
      if (stopAtBrace) {
        if (tok === '{') { depth++; prev = '{'; continue; }
        if (tok === '}') { if (depth === 0) return; depth--; prev = '}'; continue; }
      }
      if (tok === '{' || tok === '}') { prev = tok; continue; }
      if (tok === '/') {
        if (prev === '' || '([{,;:?!=&|^~+-*/%<>'.includes(prev) || REGEX_KEYWORDS.has(prev)) {
          let inClass = false;
          while (i < n) {
            const rc = source.charCodeAt(i);
            if (rc === 10 || rc === 13) break;
            if (rc === 92) { i += 2; continue; }
            if (rc === 91) inClass = true;
            else if (rc === 93) inClass = false;
            else if (rc === 47 && !inClass) { i++; break; }
            i++;
          }
          prev = 'regex';
        } else prev = '/';
        continue;
      }
      const quote = tok.charCodeAt(0);
      let seg = i, val = '', esc = false, ok = true, len = 0;
      while (i < n && source.charCodeAt(i) !== quote) {
        const ch = source.charCodeAt(i);
        if (quote === 96 && ch === 36 && source.charCodeAt(i + 1) === 123) { ok = false; i += 2; walk(true); continue; }
        if (ch === 10 || ch === 13) { ok = false; if (quote !== 96) break; i++; continue; }
        if (ch === 92) {
          const nx = source.charCodeAt(i + 1);
          if (i + 1 >= n) break;
          if (nx === 92 || nx === quote || nx === 47) {
            if (ok) { val += source.slice(seg, i) + source[i + 1]; esc = true; seg = i + 2; if (++len > 260) ok = false; }
          } else ok = false;
          i += 2; continue;
        }
        if (ok && (isBadPathCode(source, i, ch) || ++len > 260)) ok = false;
        i++;
      }
      const end = i;
      if (i < n && source.charCodeAt(i) === quote) i++;
      if (ok && len > 0) addRef(esc ? val + source.slice(seg, end) : source.slice(seg, end), r, p, e);
      prev = 'str';
    }
  };
  walk(false);
}

function scanPythonRefs(source, r, p, e) {
  let prevStr = null, sawSlash = false;
  for (let i = 0; i < source.length; ) {
    const ch = source[i];
    if (ch === '#') { const end = source.indexOf('\n', i + 1); i = end < 0 ? source.length : end + 1; continue; }
    if ((ch === "'" || ch === '"') && source[i + 1] === ch && source[i + 2] === ch) {
      const end = source.indexOf(ch.repeat(3), i + 3);
      i = end < 0 ? source.length : end + 3;
      prevStr = null; sawSlash = false; continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch; i++;
      let value = '', ok = true;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\n' || source[i] === '\r') { ok = false; break; }
        if (source[i] === '\\') {
          const esc = source[i + 1];
          if (esc === undefined) break;
          if (esc === '\\' || esc === quote || esc === '/') value += esc; else ok = false;
          i += 2; continue;
        }
        value += source[i++];
      }
      if (source[i] === quote) i++;
      if (ok && value) {
        addRef(value, r, p, e);
        if (sawSlash && prevStr) {
          const joined = `${prevStr}/${value}`;
          addRef(joined, r, p, e);
          prevStr = joined;
        } else prevStr = value;
      } else prevStr = null;
      sawSlash = false; continue;
    }
    if (ch === '/') { sawSlash = Boolean(prevStr); i++; continue; }
    if (!/\s/.test(ch)) { prevStr = null; sawSlash = false; }
    i++;
  }
}

function extractTestRefs(file, text) {
  const r = new Set(), p = new Set(), e = new Set();
  if (file.endsWith('.py')) scanPythonRefs(text, r, p, e);
  else scanJsRefs(text, r, p, e);
  return [[...r], [...p], [...e]];
}

function allowedMatchSets(allowedSources) {
  const targets = new Set(), srcTargets = new Set(), rootExact = new Set();
  const add = t => { targets.add(t); if (t.startsWith('src/')) srcTargets.add(t.slice(4)); };
  for (const file of allowedSources) {
    add(file);
    if (!file.includes('/')) rootExact.add(file);
    for (const ext of SOURCE_EXTS) if (file.endsWith(ext)) add(file.slice(0, -ext.length));
    for (const ext of INDEX_EXTS) if (file.endsWith('/index' + ext)) add(file.slice(0, -('/index'.length + ext.length)));
  }
  return { targets, srcTargets, rootExact };
}

function refsMatchAllowed([, , r, p, e], { targets, srcTargets, rootExact }) {
  for (let i = 0; i < r.length; i++) if (targets.has(r[i])) return true;
  for (let i = 0; i < p.length; i++) if (targets.has(p[i]) || srcTargets.size && srcTargets.has(p[i])) return true;
  if (rootExact.size) for (let i = 0; i < e.length; i++) if (rootExact.has(e[i])) return true;
  return false;
}

const userTempDir = name => path.join(os.tmpdir(), process.platform === 'win32' ? name : `${name}-${process.getuid()}`);
const validRefEntry = v => Array.isArray(v) && v.length === 5 && Array.isArray(v[2]) && Array.isArray(v[3]) && Array.isArray(v[4]);

function createRepoCache(defaultName, validEntry) {
  const mem = new Map();
  const own = dir => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    return st.isDirectory() && !st.isSymbolicLink() && (process.platform === 'win32' || st.uid === process.getuid() && (st.mode & 0o077) === 0);
  };
  const remember = (k, v) => { mem.delete(k); mem.set(k, v); if (mem.size > 8) mem.delete(mem.keys().next().value); };
  const load = (root, dir) => {
    let realRoot = root;
    try { realRoot = fs.realpathSync.native(root); } catch { realRoot = path.resolve(root); }
    const file = dir ? path.join(dir, `${createHash('sha256').update(realRoot).digest('hex').slice(0, 32)}.json`) : null;
    const key = file ?? realRoot, hit = mem.get(key);
    let stamp = null;
    if (file) try { const st = fs.lstatSync(file, { bigint: true }); if (st.isFile() && !st.isSymbolicLink()) stamp = `${st.size}:${st.mtimeNs}`; } catch {}
    if (hit && (!file || hit.stamp === stamp)) return { realRoot, file, dir, entries: hit.entries };
    const entries = new Map();
    if (file && stamp) try {
      if (own(dir)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed?.v === 1 && parsed.root === realRoot && parsed.files && typeof parsed.files === 'object') {
          for (const [k, v] of Object.entries(parsed.files)) if (validEntry(v)) entries.set(k, v);
        }
      }
    } catch {}
    remember(key, { stamp, entries });
    return { realRoot, file, dir, entries };
  };
  const save = ({ dir, file, realRoot }, entries) => {
    remember(file ?? realRoot, { stamp: null, entries });
    if (!dir || !file) return;
    const part = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
      if (!own(dir)) return;
      fs.writeFileSync(part, JSON.stringify({ v: 1, root: realRoot, files: Object.fromEntries(entries) }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(part, file);
      const st = fs.lstatSync(file, { bigint: true });
      remember(file, { stamp: `${st.size}:${st.mtimeNs}`, entries });
      const names = fs.readdirSync(dir).filter(n => n.endsWith('.json'));
      if (names.length > 32) names.map(n => { try { return [n, fs.lstatSync(path.join(dir, n)).mtimeMs]; } catch { return [n, 0]; } })
        .sort((a, b) => a[1] - b[1]).slice(0, names.length - 32).forEach(([n]) => { try { fs.rmSync(path.join(dir, n), { force: true }); } catch {} });
    } catch { try { fs.rmSync(part, { force: true }); } catch {} }
  };
  return { load: (root, opts = {}) => load(root, opts.cache === false ? null : (opts.cacheDir ?? userTempDir(defaultName))), save };
}

const directCache = createRepoCache('agentrix-direct-tests', validRefEntry);

// Strict 1-hop direct tests for an editable scope: never recursive, never broad, excluding guards and live peer scopes.
// Stores only extracted path refs per test file (keyed by size and timestamp), never file text; stops on cap when exactCount is false.
function directTestsFor(cwd, allow, repo = repoFiles(cwd), opts = {}) {
  const { readOnly = false, peerAllow = [], peers = [], maxSources = MAX_AUTO_ALLOW_SOURCES, maxTests = MAX_AUTO_ALLOW_TESTS, exactCount = true } = opts;
  if (readOnly) return { tests: [], skipped: 'read_only', candidateCount: 0 };
  const normalizedAllow = Array.isArray(allow) ? allow.map(normalizeGlob).filter(Boolean) : [];
  if (!normalizedAllow.length) return { tests: [], skipped: 'no_sources', candidateCount: 0 };
  if (normalizedAllow.some(isBroadGlob)) return { tests: [], skipped: 'broad_scope', candidateCount: 0 };
  if (!repo?.root || !Array.isArray(repo.files)) return { tests: [], skipped: 'no_sources', candidateCount: 0 };
  const allowRe = normalizedAllow.map(globRegExp);
  const allowedSources = repo.files.filter(file => matchesAny(allowRe, file) && !file.startsWith('tests/') && path.posix.basename(file) !== 'BOUNDARY.md');
  if (!allowedSources.length) return { tests: [], skipped: 'no_sources', candidateCount: 0 };
  if (allowedSources.length > maxSources) return { tests: [], skipped: 'broad_scope', candidateCount: 0 };
  const peerRe = [
    ...(Array.isArray(peerAllow) ? peerAllow : []),
    ...(Array.isArray(peers) ? peers.flatMap(peer => Array.isArray(peer?.allow) ? peer.allow : []) : []),
  ].map(normalizeGlob).filter(Boolean).map(globRegExp);
  const matchSets = allowedMatchSets(allowedSources), globals = globalTestsOf(repo.root);
  const handle = directCache.load(repo.root, opts), { entries } = handle;
  const matched = [];
  let dirty = false;
  for (const file of repo.files) {
    if (!TEST_FILE.test(file) || matchesAny(allowRe, file) || isGuardTest(file) || globals.has(file)) continue;
    if (peerRe.length && matchesAny(peerRe, file)) continue;
    const full = path.join(repo.root, file);
    let stat;
    try { stat = fs.statSync(full, { bigint: true }); } catch { continue; }
    const size = Number(stat.size), mtime = stat.mtimeNs != null ? String(stat.mtimeNs) : stat.mtimeMs;
    let entry = entries.get(file);
    if (!entry || entry[0] !== size || entry[1] !== mtime) {
      let text;
      try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
      entry = [size, mtime, ...extractTestRefs(file, text)];
      entries.set(file, entry);
      dirty = true;
    }
    if (refsMatchAllowed(entry, matchSets)) {
      matched.push(file);
      if (!exactCount && matched.length > maxTests) break;
    }
  }
  if (dirty) {
    const live = new Set(repo.files);
    for (const key of entries.keys()) if (!live.has(key)) entries.delete(key);
    directCache.save(handle, entries);
  }
  if (matched.length > maxTests) return { tests: [], skipped: 'cap_exceeded', candidateCount: matched.length };
  matched.sort();
  return { tests: matched, skipped: null, candidateCount: matched.length };
}

module.exports = { globRegExp, matches, posix, repoFiles, snapshot, statKeyOf, createRepoCache, changedBetween, diffStatsBetween, ownsOf, boundariesFor, directTestsFor, MAX_AUTO_ALLOW_TESTS };
