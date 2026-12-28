// Pure-Node scope suggestion before dispatch: explicit paths, BOUNDARY.md matching, optional affected-tests map,
// injected direct-test lookup, active-run conflict checks, and optional project-memory fallback.
const fs = require('node:fs');
const path = require('node:path');
const boundaries = require('../../boundaries.cjs');
const { baseSeatId } = require('./call-seat.cjs');

const { globRegExp, posix, repoFiles, ownsOf } = boundaries;

const MAX_MODULES = 4;
const MAX_DIRECT_TESTS = 12;
const MAX_MEMORY_PATHS = 8;
const MIN_MODULE_SCORE = 6;

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'only', 'when', 'not', 'are', 'was', 'were',
  'been', 'being', 'have', 'has', 'had', 'does', 'did', 'will', 'would', 'should', 'could', 'must', 'can',
  'but', 'out', 'off', 'over', 'under', 'also', 'just', 'more', 'than', 'then', 'each', 'some', 'any', 'none',
  'true', 'false', 'null', 'undefined', 'all', 'new', 'old', 'set', 'get', 'add', 'fix', 'bug', 'update',
  'change', 'changes', 'check', 'checks', 'file', 'files', 'code', 'test', 'tests', 'task', 'tasks', 'role',
  'roles', 'run', 'runs', 'make', 'use', 'using', 'used', 'work', 'works', 'working', 'need', 'needs', 'keep',
  'allow', 'scope', 'module', 'modules', 'feature', 'features', 'item', 'items', 'data', 'line', 'lines',
  'text', 'name', 'names', 'list', 'path', 'paths', 'state', 'type', 'types', 'read', 'write', 'open', 'close',
  'start', 'stop', 'end', 'show', 'hide', 'call', 'calls', 'return', 'returns', 'value', 'values', 'error',
  'errors', 'default', 'option', 'options', 'after', 'before', 'without', 'instead', 'never', 'always', 'still',
  'same', 'other', 'every', 'first', 'last', 'next', 'back', 'here', 'there', 'where', 'what', 'which',
  'onto', 'about', 'through', 'between', 'while', 'during', 'until', 'since', 'because', 'given',
]);

const GENERIC_SEGMENTS = new Set([
  'src', 'electron', 'integration', 'features', 'app', 'shared', 'lib', 'utils', 'util', 'common', 'core',
  'components', 'tests', 'test', 'scripts', 'resources', 'index', 'main', 'types', 'helpers', 'fixtures',
]);

const CJK_STOP = new Set([
  '修复', '修改', '新增', '优化', '支持', '问题', '功能', '测试', '代码', '文件', '范围', '模块', '任务',
  '检查', '需要', '不要', '已经', '可以', '进行', '处理', '实现', '更新', '增加', '删除', '改一', '一下',
  '一个', '这个', '那个', '如果', '但是', '因为', '所以', '以及', '或者', '相关', '对应', '所有', '全部',
]);

function normPath(value) {
  if (typeof value !== 'string') return '';
  let text = posix(value.trim()).replace(/\\/g, '/');
  while (text.startsWith('./')) text = text.slice(2);
  return text.replace(/\/+$/, '');
}

const stripLineRef = value => value.replace(/:\d+(?:-\d+)?$/, '');
const dedupe = list => [...new Set(list.filter(Boolean))];
const compileGlobs = globs => globs.map(globRegExp);
const matchesAny = (regexes, file) => regexes.some(regex => regex.test(file));

function seatPrefixes(seat) {
  if (typeof seat !== 'string' || !seat.trim()) return null;
  const lower = baseSeatId(seat).toLowerCase();
  const base = lower.includes('/') ? lower.split('/').pop() : lower;
  if (base === 'frontend' || base === 'designer') return ['src/'];
  if (base === 'backend') return ['electron/', 'integration/'];
  return null;
}

const matchesSeat = (file, prefixes) => prefixes ? prefixes.some(prefix => file.startsWith(prefix)) : false;

function indexRepo(repo, fallbackRoot) {
  const files = dedupe((repo.files || []).map(normPath));
  const set = new Set(files);
  const byBase = new Map();
  for (const file of files) {
    const base = path.posix.basename(file);
    const list = byBase.get(base);
    if (list) list.push(file);
    else byBase.set(base, [file]);
  }
  return { root: repo.root || fallbackRoot || '', files, set, byBase };
}

function splitWordTokens(text) {
  const words = new Set();
  const add = value => {
    const token = value.toLowerCase();
    if (token.length >= 2 && !STOP_WORDS.has(token)) words.add(token);
  };
  for (const match of String(text || '').matchAll(/[A-Za-z0-9][A-Za-z0-9_-]*/g)) {
    const raw = match[0];
    add(raw);
    const expanded = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
    if (expanded !== raw || raw.includes('-') || raw.includes('_')) {
      for (const part of expanded.split(/[\s_-]+/)) add(part);
    }
  }
  return words;
}

function extractKeywords(title, brief) {
  const combined = `${title || ''}\n${brief || ''}`;
  const words = splitWordTokens(combined);
  const cjk = new Set();
  for (const match of combined.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const phrase = match[0];
    if (!CJK_STOP.has(phrase)) cjk.add(phrase);
    for (let i = 0; i <= phrase.length - 2; i++) {
      const gram = phrase.slice(i, i + 2);
      if (!CJK_STOP.has(gram)) cjk.add(gram);
    }
  }
  return { words, cjk, rawLower: combined.toLowerCase() };
}

function narrowBySeat(candidates, prefixes) {
  if (!prefixes || candidates.length <= 1) return candidates;
  const preferred = candidates.filter(file => matchesSeat(file, prefixes));
  return preferred.length ? preferred : candidates;
}

function resolveCandidate(raw, repoIndex, prefixes, fromFilesArg) {
  const clean = stripLineRef(normPath(raw));
  if (!clean || clean.includes('://') || clean.startsWith('/')) return null;
  if (clean.includes('*')) {
    if (!fromFilesArg && /^[*./]+$/.test(clean)) return null;
    const regex = globRegExp(clean);
    const matched = repoIndex.files.filter(file => regex.test(file));
    return matched.length ? { pattern: clean, matched } : null;
  }
  if (repoIndex.set.has(clean)) return { pattern: clean, matched: [clean] };
  const dirPrefix = clean + '/';
  const underDir = repoIndex.files.filter(file => file.startsWith(dirPrefix));
  if (underDir.length) return { pattern: clean + '/**', matched: underDir };
  if (clean.includes('/')) {
    const suffixMatches = narrowBySeat(repoIndex.files.filter(file => file.endsWith('/' + clean)), prefixes);
    return suffixMatches.length === 1 ? { pattern: suffixMatches[0], matched: suffixMatches } : null;
  }
  if (clean.includes('.')) {
    const baseMatches = narrowBySeat(repoIndex.byBase.get(clean) || [], prefixes);
    return baseMatches.length === 1 ? { pattern: baseMatches[0], matched: baseMatches } : null;
  }
  return null;
}

function extractExplicit(task, repoIndex, prefixes) {
  const text = `${task.title || ''}\n${task.brief || ''}`;
  const backticks = dedupe([...text.matchAll(/`([^`\r\n]+)`/g)].map(match => match[1].trim()));
  const prosePaths = dedupe([...text.matchAll(/[A-Za-z0-9_.*-]+(?:[\\/][A-Za-z0-9_.*-]+)+(?::\d+(?:-\d+)?)?/g)].map(match => match[0]));
  const proseFiles = dedupe(
    [...text.matchAll(/\b[A-Za-z0-9_.-]+\.(?:[cm]?[jt]sx?|json|md|css|scss|html|py|ps1|sh|bash|zsh|yml|yaml|sql)\b/g)]
      .map(match => match[0]),
  );
  const patterns = [];
  const matchedFiles = new Set();
  const accept = (raw, fromFilesArg) => {
    const resolved = resolveCandidate(raw, repoIndex, prefixes, fromFilesArg);
    if (!resolved) return;
    patterns.push(resolved.pattern);
    for (const file of resolved.matched) matchedFiles.add(file);
  };
  for (const item of Array.isArray(task.files) ? task.files : []) accept(item, true);
  for (const token of backticks) if (!/\s/.test(token)) accept(token, false);
  for (const token of prosePaths) accept(token, false);
  for (const token of proseFiles) accept(token, false);
  return { patterns: dedupe(patterns), matchedFiles: [...matchedFiles], backticks };
}

function parseBoundaryDoc(file, text) {
  const sections = { intro: [], Owns: [], Interface: [], Invariants: [] };
  let name = path.posix.dirname(file), current = 'intro';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('# Boundary:')) { name = line.slice(11).trim() || name; continue; }
    if (line.startsWith('## ')) { current = line.slice(3).trim(); continue; }
    if (current === 'intro') sections.intro.push(line);
    else if (Object.hasOwn(sections, current)) sections[current].push(line);
  }
  const owns = ownsOf(text).map(normPath).filter(Boolean);
  const interfaces = [];
  for (const line of sections.Interface) {
    const pair = /^-\s+`([^`]+)`\s*\(`([^`]+)`\)/.exec(line);
    if (pair) { interfaces.push({ symbol: pair[1], file: normPath(pair[2]) }); continue; }
    const fileMatch = /\(`([^`]+\/[^`]+)`\)/.exec(line);
    if (!fileMatch) continue;
    const target = normPath(fileMatch[1]);
    for (const sym of line.slice(0, fileMatch.index).matchAll(/`([^`]+)`/g)) {
      interfaces.push({ symbol: sym[1], file: target });
    }
  }
  const pathTokens = new Set();
  for (const glob of [...owns, file]) {
    for (const segment of glob.replace(/\*/g, '').split('/')) {
      const clean = segment.replace(/\.[^.]+$/, '');
      for (const token of splitWordTokens(clean)) if (!GENERIC_SEGMENTS.has(token)) pathTokens.add(token);
    }
  }
  const descText = `${sections.intro.join(' ')}\n${sections.Interface.join('\n')}`;
  const invText = sections.Invariants.join('\n');
  return {
    boundary: file, name, owns, ownsRegex: compileGlobs(owns), interfaces,
    nameLower: name.toLowerCase(),
    nameTokens: splitWordTokens(name),
    pathTokens,
    descTokens: splitWordTokens(descText),
    invTokens: splitWordTokens(invText),
    fullText: `${name}\n${descText}\n${invText}`,
  };
}

function loadBoundaries(repoIndex) {
  const docs = [];
  for (const file of repoIndex.files) {
    if (path.posix.basename(file) !== 'BOUNDARY.md') continue;
    let text;
    try { text = fs.readFileSync(path.join(repoIndex.root, file), 'utf8'); } catch { continue; }
    docs.push(parseBoundaryDoc(file, text));
  }
  return docs;
}

function scoreOneBoundary(doc, { explicitFiles, backtickSet, backtickLower, keywords, prefixes, commonTokens }) {
  const weight = token => commonTokens.has(token) ? 0.35 : 1;
  const ownedExplicit = explicitFiles.filter(file => matchesAny(doc.ownsRegex, file));
  const matchedSymbols = [];
  const matchedInterfaceFiles = [];
  for (const item of doc.interfaces) {
    const symLower = item.symbol.toLowerCase();
    const hit = backtickSet.has(item.symbol) || backtickLower.has(symLower)
      || item.symbol.length >= 4 && keywords.words.has(symLower);
    if (!hit) continue;
    matchedSymbols.push(item.symbol);
    if (item.file) matchedInterfaceFiles.push(item.file);
  }
  let score = ownedExplicit.length ? 100 : 0;
  score += dedupe(matchedSymbols).length * 20;
  const hitWords = [];
  let strongHits = ownedExplicit.length + matchedSymbols.length;
  if (doc.nameLower.length >= 3 && keywords.rawLower.includes(doc.nameLower)) {
    score += 14;
    strongHits++;
  }
  for (const token of doc.nameTokens) {
    if (!keywords.words.has(token)) continue;
    score += 6 * weight(token);
    hitWords.push(token);
    if (!commonTokens.has(token)) strongHits++;
  }
  for (const token of doc.pathTokens) {
    if (!keywords.words.has(token)) continue;
    score += 5 * weight(token);
    hitWords.push(token);
    if (!commonTokens.has(token)) strongHits++;
  }
  let weakHits = 0;
  for (const token of doc.descTokens) {
    if (!keywords.words.has(token) || doc.nameTokens.has(token) || doc.pathTokens.has(token)) continue;
    score += 2 * weight(token);
    hitWords.push(token);
    if (!commonTokens.has(token)) weakHits++;
  }
  for (const token of doc.invTokens) {
    if (!keywords.words.has(token) || doc.descTokens.has(token) || doc.nameTokens.has(token)) continue;
    score += 1 * weight(token);
    hitWords.push(token);
    if (!commonTokens.has(token)) weakHits++;
  }
  for (const phrase of keywords.cjk) {
    if (!doc.fullText.includes(phrase)) continue;
    score += phrase.length >= 3 ? 6 : 4;
    hitWords.push(phrase);
    strongHits++;
  }
  if (!ownedExplicit.length && score > 0 && prefixes) {
    const aligned = doc.owns.some(glob => matchesSeat(glob, prefixes)) || matchesSeat(doc.boundary, prefixes);
    score = aligned ? score * 1.4 + 2 : score * 0.45;
  }
  const reasons = [];
  if (ownedExplicit.length) reasons.push(`owns explicit path (${ownedExplicit.slice(0, 2).join(', ')})`);
  if (matchedSymbols.length) reasons.push(`interface symbol (${dedupe(matchedSymbols).slice(0, 3).join(', ')})`);
  const uniqueHits = dedupe(hitWords).slice(0, 4);
  if (uniqueHits.length && !ownedExplicit.length) reasons.push(`keywords (${uniqueHits.join(', ')})`);
  return {
    doc, score, strongHits, weakHits, ownedExplicit,
    matchedSymbols: dedupe(matchedSymbols),
    matchedInterfaceFiles: dedupe(matchedInterfaceFiles),
    reason: reasons.join('; ') || 'module match',
  };
}

function selectModules(docs, context) {
  const docFreq = new Map();
  for (const doc of docs) {
    const seen = new Set([...doc.nameTokens, ...doc.pathTokens, ...doc.descTokens, ...doc.invTokens]);
    for (const token of seen) docFreq.set(token, (docFreq.get(token) || 0) + 1);
  }
  const commonTokens = new Set();
  if (docs.length >= 4) {
    for (const [token, count] of docFreq) if (count > docs.length * 0.5) commonTokens.add(token);
  }
  const scored = docs.map(doc => scoreOneBoundary(doc, { ...context, commonTokens }));
  const explicit = scored.filter(item => item.ownedExplicit.length > 0).sort((a, b) => b.score - a.score);
  const inferredPool = scored.filter(item => !item.ownedExplicit.length && item.score >= MIN_MODULE_SCORE
    && (item.strongHits > 0 || item.weakHits >= 2)).sort((a, b) => b.score - a.score);
  const topInferred = inferredPool[0]?.score || 0;
  const inferred = inferredPool.filter(item => {
    if (explicit.length && item.matchedSymbols.length === 0 && item.score < 14) return false;
    return item.score >= topInferred * 0.5;
  }).slice(0, MAX_MODULES);
  return { selected: [...explicit, ...inferred], hasSymbolMatch: [...explicit, ...inferred].some(item => item.matchedSymbols.length > 0) };
}

function readAffectedMap(root) {
  if (!root) return null;
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts/affected-tests-map.json'), 'utf8'));
    if (!data || typeof data !== 'object') return null;
    return {
      fullOn: Array.isArray(data.fullOn) ? data.fullOn.map(normPath).filter(Boolean) : [],
      globalTests: new Set(Array.isArray(data.globalTests) ? data.globalTests.map(normPath).filter(Boolean) : []),
      tests: data.tests && typeof data.tests === 'object' ? data.tests : {},
    };
  } catch { return null; }
}

function applyAffectedMap(map, repoIndex, allow, modules, peerAllow) {
  if (!map) return { mapTests: [], sharedWarnings: [] };
  const boundarySet = new Set(modules.map(item => item.boundary));
  const peerRegex = compileGlobs(peerAllow);
  const candidates = [];
  for (const [rawTest, list] of Object.entries(map.tests)) {
    const testFile = normPath(rawTest);
    if (!testFile || map.globalTests.has(testFile) || !repoIndex.set.has(testFile)) continue;
    if (!Array.isArray(list) || !list.some(item => boundarySet.has(normPath(item)))) continue;
    if (peerRegex.length && matchesAny(peerRegex, testFile)) continue;
    candidates.push({ testFile, fanout: list.length });
  }
  candidates.sort((a, b) => a.fanout - b.fanout || a.testFile.localeCompare(b.testFile));
  const allowRegex = compileGlobs(allow);
  const allowFiles = allowRegex.length ? repoIndex.files.filter(file => matchesAny(allowRegex, file)) : [];
  const sharedWarnings = [];
  for (const glob of map.fullOn) {
    const regex = globRegExp(glob);
    const hits = allowFiles.filter(file => regex.test(file));
    const directGlobHit = !hits.length && allow.some(entry => entry === glob || regex.test(entry));
    if (!hits.length && !directGlobHit) continue;
    sharedWarnings.push(hits.length === 1
      ? `${hits[0]} matches fullOn (${glob}): edits trigger full test verification`
      : hits.length > 1
        ? `${glob} (${hits.length} files, e.g. ${hits[0]}): edits trigger full test verification`
        : `${glob}: edits trigger full test verification`);
  }
  return { mapTests: candidates.map(item => item.testFile), sharedWarnings: dedupe(sharedWarnings) };
}

function activeWritableRuns(liveRuns) {
  if (!Array.isArray(liveRuns)) return [];
  return liveRuns.filter(run => run && run.readOnly !== true && !run.end).map(run => ({
    runId: String(run.runId ?? run.id ?? ''),
    seat: String(run.seat ?? run.role ?? ''),
    title: String(run.title ?? ''),
    allow: dedupe((Array.isArray(run.allow) ? run.allow : []).map(normPath)),
  })).filter(run => run.allow.length > 0);
}

// As in globRegExp, a non-final ** (with or without a slash) can disappear or
// consume a prefix ending in /. Once it consumes a character it must reach that slash.
function globStates(pattern) {
  const states = [], tokens = pattern.match(/\*\*\/?|\*|./gs);
  for (const [i, token] of tokens.entries()) {
    const at = states.length;
    if (!token.startsWith('*')) states.push({ edges: [[token, at + 1]] });
    else if (token === '*' || i === tokens.length - 1) states.push({ skip: at + 1, edges: [[token, at]] });
    else {
      const edges = [['**', at + 1], ['/', at + 2]];
      states.push({ skip: at + 2, edges }, { edges });
    }
  }
  states.push({ edges: [] });
  return states;
}

// Windows and macOS take names that differ only in letter case as one file.
const foldCase = platform => text => ['win32', 'darwin'].includes(platform) ? text.toLowerCase() : text;

function globsOverlap(a, b, platform = process.platform) {
  const [left, right] = [a, b].map(normPath).map(foldCase(platform));
  if (!left || !right) return false;
  if (!left.includes('*') && !right.includes('*')) return left === right;
  if (!left.includes('*')) return globRegExp(right).test(left);
  if (!right.includes('*')) return globRegExp(left).test(right);
  // Advance both globs on the same character, or skip a wildcard on either side.
  const x = globStates(left), y = globStates(right), pending = [[0, 0]], seen = new Set();
  const accepts = (token, char) => token === '*' ? char !== '/' : token === '**' && /./.test(char);
  while (pending.length) {
    const [i, j] = pending.pop(), key = i * y.length + j;
    if (seen.has(key)) continue;
    if (i === x.length - 1 && j === y.length - 1) return true;
    seen.add(key);
    if (x[i].skip) pending.push([x[i].skip, j]);
    if (y[j].skip) pending.push([i, y[j].skip]);
    for (const [l, next] of x[i].edges) for (const [r, other] of y[j].edges) {
      if (l === r || accepts(l, r) || accepts(r, l)) pending.push([next, other]);
    }
  }
  return false;
}

function findScopeConflicts(allow, runs, { repo, platform = process.platform } = {}) {
  const patterns = dedupe(allow.map(normPath)), writers = activeWritableRuns(runs);
  if (!patterns.length || !writers.length) return [];
  const fold = foldCase(platform), allowRegex = compileGlobs(patterns.map(fold));
  const allowFiles = (repo?.files ?? []).filter(file => matchesAny(allowRegex, fold(file)));
  const conflicts = [];
  for (const run of writers) {
    const runRegex = compileGlobs(run.allow.map(fold));
    let paths = allowFiles.filter(file => matchesAny(runRegex, fold(file)));
    if (!paths.length) {
      // A shared file may not exist yet. Prefer the concrete name when either side supplies one.
      const overlaps = new Set();
      for (const pattern of patterns) for (const peer of run.allow) {
        if (globsOverlap(pattern, peer, platform)) overlaps.add(peer.includes('*') ? pattern : peer);
      }
      paths = [...overlaps];
    }
    if (paths.length) conflicts.push({ runId: run.runId, seat: run.seat, title: run.title, paths });
  }
  return conflicts;
}

const contains = (folder, inner) => {
  const relative = path.relative(folder, inner);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

// Where a role's files lie: its folder, and the root of its own checkout. A linked worktree and a submodule have a .git file there.
function placeOf(folder) {
  let cwd = path.resolve(folder);
  try { cwd = fs.realpathSync.native(folder); } catch { /* A removed folder keeps its name. */ }
  let checkout = cwd;
  while (!fs.existsSync(path.join(checkout, '.git'))) {
    const parent = path.dirname(checkout);
    if (parent === checkout) return { cwd, checkout: cwd };
    checkout = parent;
  }
  return { cwd, checkout };
}

// For each list of runs, the writers whose files overlap `allow` of a role in `work`, whichever of the two started first.
function checkoutConflicts(work, allow, lists) {
  const here = placeOf(work);
  let root = here.checkout;
  const placed = lists.map(list => list.map(run => {
    // A folder removed while its role runs no longer leads to the files; what was recorded at its start does.
    const place = placeOf(run.receipts?.cwd ?? run.cwd);
    if (contains(place.checkout, root)) root = place.checkout;
    return { run, place };
  }));
  // A role in a subfolder may name its files from there or from the root of its checkout, so both count.
  const rebase = ({ cwd, checkout }, globs) => [cwd, checkout]
    .flatMap(folder => globs.map(glob => path.join(path.relative(root, folder), glob.replaceAll('\\', '/'))));
  return placed.map(list => findScopeConflicts(rebase(here, allow), list.filter(({ place }) => contains(root, place.cwd))
    .map(({ run, place }) => ({ ...run, allow: rebase(place, run.allow) }))));
}

function searchMemoryFallback(memoryReader, task, keywords, repoIndex, prefixes, globalTests) {
  if (typeof memoryReader?.search !== 'function') return [];
  const wordQuery = [...keywords.words].slice(0, 6).join(' ');
  const query = wordQuery || String(task.title || task.brief || '').trim().slice(0, 80);
  if (!query) return [];
  let result;
  try { result = memoryReader.search({ query, kinds: ['task', 'change', 'bug'], limit: 5 }); }
  catch { return []; }
  const items = Array.isArray(result?.items) ? result.items : [];
  const rawPaths = dedupe(items.flatMap(item => Array.isArray(item?.paths) ? item.paths : []).map(normPath))
    .filter(file => repoIndex.set.has(file) && path.posix.basename(file) !== 'BOUNDARY.md' && !globalTests.has(file));
  return narrowBySeat(rawPaths, prefixes).slice(0, MAX_MEMORY_PATHS);
}

function resolveDirectTests(cwd, allow, repo, directTestsFor, peerAllow, mapTests, globalTests) {
  let fromLookup = [];
  if (typeof directTestsFor === 'function' && allow.length) {
    const opts = directTestsFor === boundaries.directTestsFor ? { peerAllow, exactCount: false } : { peerAllow };
    const result = directTestsFor(cwd, allow, repo, opts);
    if (Array.isArray(result?.tests)) fromLookup = result.tests.map(normPath);
  }
  return dedupe([...fromLookup, ...mapTests])
    .filter(file => !globalTests.has(file))
    .slice(0, MAX_DIRECT_TESTS);
}

function buildAdvice({ allow, modules, conflicts, sharedWarnings, confidence, repoMissing }) {
  if (repoMissing) return 'Repository file list is unavailable; inspect the folder and pass explicit globs to start_role allow.';
  if (!allow.length) {
    return 'No matching files or modules were found from the task description. Name explicit target files or module names before calling start_role.';
  }
  const notes = [confidence === 'high'
    ? 'High confidence from explicit paths or interface symbols; review and pass confirmed globs in start_role allow.'
    : `Inferred from ${modules.length ? 'module boundaries' : 'project memory'}; verify paths before passing start_role allow.`];
  if (conflicts.length) {
    const who = conflicts.map(item => `${item.seat || 'worker'}${item.runId ? ` (${item.runId})` : ''}`).join(', ');
    notes.push(`Overlaps with running ${who}: split files, sequence the task, or use a separate worktree.`);
  }
  if (sharedWarnings.length) {
    notes.push('Touches fullOn shared files; expect full verification.');
  }
  return notes.join(' ');
}

function suggestScope(cwd, task = {}, options = {}) {
  const safeTask = task && typeof task === 'object' ? task : {};
  const safeOptions = options && typeof options === 'object' ? options : {};
  const repo = safeOptions.repo ?? (cwd ? repoFiles(cwd) : null);
  if (!repo || !Array.isArray(repo.files)) {
    return {
      allow: [], directTests: [], modules: [], conflicts: [], sharedWarnings: [],
      confidence: 'low', advice: buildAdvice({ allow: [], modules: [], conflicts: [], sharedWarnings: [], confidence: 'low', repoMissing: true }),
    };
  }
  const repoIndex = indexRepo(repo, cwd);
  const prefixes = seatPrefixes(safeTask.seat);
  const keywords = extractKeywords(safeTask.title, safeTask.brief);
  const explicit = extractExplicit(safeTask, repoIndex, prefixes);
  const boundaryDocs = loadBoundaries(repoIndex);
  const backtickSet = new Set(explicit.backticks);
  const backtickLower = new Set(explicit.backticks.map(item => item.toLowerCase()));
  const { selected, hasSymbolMatch } = selectModules(boundaryDocs, {
    explicitFiles: explicit.matchedFiles, backtickSet, backtickLower, keywords, prefixes,
  });
  const map = readAffectedMap(repoIndex.root);
  const globalTests = map ? map.globalTests : new Set();

  const allowList = [...explicit.patterns];
  for (const item of selected) {
    if (item.ownedExplicit.length) continue;
    const ifaceFiles = item.matchedInterfaceFiles.filter(file => repoIndex.set.has(file));
    if (ifaceFiles.length) { allowList.push(...ifaceFiles); continue; }
    const seatOwns = prefixes ? item.doc.owns.filter(glob => matchesSeat(glob, prefixes)) : [];
    allowList.push(...(seatOwns.length ? seatOwns : item.doc.owns));
  }
  let allow = dedupe(allowList);
  const modules = selected.map(item => ({ boundary: item.doc.boundary, name: item.doc.name, reason: item.reason }));

  if (!allow.length) {
    const memoryPaths = searchMemoryFallback(safeOptions.memoryReader, safeTask, keywords, repoIndex, prefixes, globalTests);
    if (memoryPaths.length) {
      allow = memoryPaths;
      const known = new Set(modules.map(item => item.boundary));
      for (const doc of boundaryDocs) {
        if (!known.has(doc.boundary) && memoryPaths.some(file => matchesAny(doc.ownsRegex, file))) {
          modules.push({ boundary: doc.boundary, name: doc.name, reason: 'matched via project memory' });
        }
      }
    }
  }
  allow = allow.filter(entry => !globalTests.has(entry));

  const runs = activeWritableRuns(safeOptions.liveRuns);
  const peerAllow = dedupe(runs.flatMap(run => run.allow));
  const { mapTests, sharedWarnings } = applyAffectedMap(map, repoIndex, allow, modules, peerAllow);
  const directTestsFor = safeOptions.directTestsFor ?? boundaries.directTestsFor;
  const directTests = resolveDirectTests(cwd, allow, repo, directTestsFor, peerAllow, mapTests, globalTests);
  const conflicts = findScopeConflicts(allow, runs, { repo: repoIndex });
  const confidence = !allow.length ? 'low' : explicit.patterns.length || hasSymbolMatch ? 'high' : 'medium';
  const advice = buildAdvice({ allow, modules, conflicts, sharedWarnings, confidence, repoMissing: false });
  return { allow, directTests, modules, conflicts, sharedWarnings, confidence, advice };
}

module.exports = { suggestScope, globsOverlap, findScopeConflicts, checkoutConflicts };
