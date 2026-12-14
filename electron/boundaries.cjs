// What a dispatched worker may change and what it must know: globs, a project's BOUNDARY.md files, and the files a
// worker changed in its git working tree. Plain Node: the dispatch helper carries it (integration/dispatch.cjs RUNTIME_FILES).
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const posix = file => file.split(path.sep).join('/');

// `*` stays within a name, `**` crosses folders (the BOUNDARY.md and --allow syntax).
function globRegExp(glob) {
  const source = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\0').replace(/\*/g, '[^/]*').replace(/\0/g, '(?:.*/)?');
  return new RegExp(`^${source.replace(/\(\?:\.\*\/\)\?$/, '.*')}$`);
}
const matches = (globs, file) => globs.some(glob => globRegExp(glob).test(file));

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'buffer', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, windowsHide: true });

// The repo-relative files git sees in cwd's repository (tracked and untracked, not ignored); null outside git.
function repoFiles(cwd) {
  try {
    const root = git(cwd, ['rev-parse', '--show-toplevel']).toString('utf8').trim();
    const files = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).toString('utf8').split('\0').filter(Boolean);
    return { root, files };
  } catch { return null; }
}

const SNAPSHOT_FILE_BYTES = 32 * 1024 * 1024;
const SNAPSHOT_TOTAL_BYTES = 128 * 1024 * 1024;

// A dirty file's change marker: its content hash, or its size and time once a file or the whole read would be too large.
function snapshotHash(filename, budget) {
  const stat = fs.statSync(filename);
  if (stat.isFile() && (stat.size > SNAPSHOT_FILE_BYTES || budget.bytes + stat.size > SNAPSHOT_TOTAL_BYTES)) return `stat:${stat.size}:${stat.mtimeMs}`;
  budget.bytes += stat.size;
  return createHash('sha1').update(fs.readFileSync(filename)).digest('hex');
}

// Change markers of dirty files for change checks, plus their status for the worker's repository brief.
// Agentrix's own project folder (.agentrix/) is not the worker's work and is left out.
// A precomputed repository listing supplies the root without another Git lookup.
function snapshot(cwd, repo) {
  let root = repo?.root;
  try { root ||= git(cwd, ['rev-parse', '--show-toplevel']).toString('utf8').trim(); } catch { return null; }
  const head = (() => { try { return git(root, ['rev-parse', 'HEAD']).toString('utf8').trim(); } catch { return null; } })();
  const dirty = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).toString('utf8').split('\0').filter(Boolean);
  const files = new Map(), statuses = [], unreadable = new Set(), budget = { bytes: 0 };
  for (let i = 0; i < dirty.length; i++) {
    const entry = dirty[i], status = entry.slice(0, 2), file = entry.slice(3);
    const source = status[0] === 'R' || status[0] === 'C' ? dirty[++i] : undefined;
    if (file === '.agentrix' || file.startsWith('.agentrix/')) continue;
    let hash = 'deleted';
    try { hash = snapshotHash(path.join(root, file), budget); }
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
  if (hash !== undefined) return regularBytes(saved && createHash('sha1').update(saved).digest('hex') === hash ? saved : null);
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
    return regularBytes(bytes.length <= DIFF_LIMIT && (!hash || createHash('sha1').update(bytes).digest('hex') === hash) ? bytes : null);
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

function scanJsStrings(source) {
  const out = [];
  let i = 0;
  const walk = stopAtBrace => {
    let prev = '', depth = 0;
    while (i < source.length) {
      const ch = source[i], next = source[i + 1];
      if (stopAtBrace) {
        if (ch === '{') { depth++; prev = ch; i++; continue; }
        if (ch === '}') { if (depth === 0) { i++; return; } depth--; prev = ch; i++; continue; }
      }
      if (ch === '/' && next === '/') { while (i < source.length && source[i] !== '\n') i++; continue; }
      if (ch === '/' && next === '*') { const end = source.indexOf('*/', i + 2); i = end < 0 ? source.length : end + 2; continue; }
      if (ch === '/' && (prev === '' || '([{,;:?!=&|^~+-*/%<>'.includes(prev) || REGEX_KEYWORDS.has(prev))) {
        i++;
        let inClass = false;
        while (i < source.length && source[i] !== '\n' && source[i] !== '\r') {
          if (source[i] === '\\') { i += 2; continue; }
          if (source[i] === '[') inClass = true;
          else if (source[i] === ']') inClass = false;
          else if (source[i] === '/' && !inClass) { i++; break; }
          i++;
        }
        prev = 'regex'; continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        const quote = ch; i++;
        let value = '', ok = true;
        while (i < source.length && source[i] !== quote) {
          if (quote === '`' && source[i] === '$' && source[i + 1] === '{') { ok = false; i += 2; walk(true); continue; }
          if (source[i] === '\n' || source[i] === '\r') { ok = false; if (quote !== '`') break; i++; continue; }
          if (source[i] === '\\') {
            const esc = source[i + 1];
            if (esc === undefined) break;
            if (esc === '\\' || esc === quote || esc === '/') value += esc; else ok = false;
            i += 2; continue;
          }
          value += source[i++];
        }
        if (source[i] === quote) i++;
        if (ok && value) out.push(value);
        prev = 'str'; continue;
      }
      if (/[A-Za-z0-9_$]/.test(ch)) {
        let end = i + 1;
        while (end < source.length && /[A-Za-z0-9_$]/.test(source[end])) end++;
        prev = source.slice(i, end); i = end; continue;
      }
      if (!/\s/.test(ch)) prev = ch;
      i++;
    }
  };
  walk(false);
  return out;
}

function scanPythonStrings(source) {
  const out = [];
  let prevStr = null, sawSlash = false;
  for (let i = 0; i < source.length; ) {
    const ch = source[i];
    if (ch === '#') { while (i < source.length && source[i] !== '\n') i++; continue; }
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
        out.push(value);
        if (sawSlash && prevStr) {
          const joined = `${prevStr}/${value}`;
          out.push(joined);
          prevStr = joined;
        } else prevStr = value;
      } else prevStr = null;
      sawSlash = false; continue;
    }
    if (ch === '/') { sawSlash = Boolean(prevStr); i++; continue; }
    if (!/\s/.test(ch)) { prevStr = null; sawSlash = false; }
    i++;
  }
  return out;
}

function resolveSource(candidate, allowedSet) {
  const norm = path.posix.normalize(candidate);
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../')) return false;
  if (allowedSet.has(norm)) return true;
  for (const ext of SOURCE_EXTS) if (allowedSet.has(norm + ext)) return true;
  for (const ext of INDEX_EXTS) if (allowedSet.has(norm + '/index' + ext)) return true;
  return false;
}

function literalMatchesSource(raw, testDir, allowedSet) {
  if (raw.length > 260 || /[\s\0*?<>|:]/.test(raw)) return false;
  const s = raw.replace(/\\/g, '/');
  if (s.startsWith('./') || s.startsWith('../')) return resolveSource(path.posix.join(testDir, s), allowedSet);
  if (s.startsWith('/')) return false;
  if (s.includes('/')) return resolveSource(s, allowedSet) || resolveSource('src/' + s, allowedSet);
  return /^[\w.-]+\.[a-z0-9]{1,10}$/i.test(s) && allowedSet.has(s);
}

function sourceNeedle(file) {
  const base = path.posix.basename(file), ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  if (stem === 'index') {
    const dir = path.posix.dirname(file);
    if (dir && dir !== '.') return path.posix.basename(dir);
  }
  return stem || base;
}

// Strict 1-hop direct tests for an editable scope: never recursive, never broad, excluding guards and live peer scopes.
function directTestsFor(cwd, allow, repo = repoFiles(cwd), opts = {}) {
  const { readOnly = false, peerAllow = [], peers = [], maxSources = MAX_AUTO_ALLOW_SOURCES, maxTests = MAX_AUTO_ALLOW_TESTS } = opts;
  if (readOnly) return { tests: [], skipped: 'read_only', candidateCount: 0 };
  const normalizedAllow = Array.isArray(allow) ? allow.map(normalizeGlob).filter(Boolean) : [];
  if (!normalizedAllow.length) return { tests: [], skipped: 'no_sources', candidateCount: 0 };
  if (normalizedAllow.some(isBroadGlob)) return { tests: [], skipped: 'broad_scope', candidateCount: 0 };
  if (!repo?.root || !Array.isArray(repo.files)) return { tests: [], skipped: 'no_sources', candidateCount: 0 };
  const allowedSources = repo.files.filter(file => matches(normalizedAllow, file)
    && !file.startsWith('tests/') && path.posix.basename(file) !== 'BOUNDARY.md');
  if (!allowedSources.length) return { tests: [], skipped: 'no_sources', candidateCount: 0 };
  if (allowedSources.length > maxSources) return { tests: [], skipped: 'broad_scope', candidateCount: 0 };
  const peerGlobs = [
    ...(Array.isArray(peerAllow) ? peerAllow : []),
    ...(Array.isArray(peers) ? peers.flatMap(peer => Array.isArray(peer?.allow) ? peer.allow : []) : []),
  ].map(normalizeGlob).filter(Boolean);
  const allowedSet = new Set(allowedSources);
  const needles = [...new Set(allowedSources.map(sourceNeedle))];
  const globals = globalTestsOf(repo.root);
  const matched = [];
  for (const file of repo.files) {
    if (!TEST_FILE.test(file) || matches(normalizedAllow, file) || isGuardTest(file) || globals.has(file)) continue;
    if (peerGlobs.length && matches(peerGlobs, file)) continue;
    let text;
    try { text = fs.readFileSync(path.join(repo.root, file), 'utf8'); } catch { continue; }
    if (!needles.some(needle => text.includes(needle))) continue;
    const strings = file.endsWith('.py') ? scanPythonStrings(text) : scanJsStrings(text);
    if (strings.some(value => literalMatchesSource(value, 'tests', allowedSet))) matched.push(file);
  }
  matched.sort();
  if (matched.length > maxTests) return { tests: [], skipped: 'cap_exceeded', candidateCount: matched.length };
  return { tests: matched, skipped: null, candidateCount: matched.length };
}

module.exports = { globRegExp, matches, posix, repoFiles, snapshot, changedBetween, diffStatsBetween, ownsOf, boundariesFor, directTestsFor, MAX_AUTO_ALLOW_TESTS };
