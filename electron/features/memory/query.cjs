const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { globRegExp } = require('../../boundaries.cjs');
const {
  bytes, getRow, hasConsolidation, hasExtractions, hasRunFacts, hasRunSteps, isCorruption,
  isStorageError, isUnavailable, posixPath, prefixBytes, projectPath, timelineId,
} = require('./db.cjs');
const { readRunSteps, runFactTypes, runSteps } = require('./write.cjs');
const {
  createCheckEvaluationContext, isPlaceholderBug, isStaleWaitingTask, normalizeCommandKey, supersededCheckVerdict,
} = require('./consolidate.cjs');

const RESPONSE_BYTES = 12 * 1024;
const ENTRY_BYTES = 64 * 1024;
const HISTORY_FILES = 5;
const HISTORY_FILE_BYTES = 1024;
const tables = { task: 'tasks', run: 'runs', change: 'changes', check: 'checks', bug: 'bugs', timeline: 'timeline', rule: 'rules' };
const DONE = ['verified', 'accepted', 'failed', 'cancelled'];
const ACTIVE = ['planned', 'queued', 'running', 'waiting', 'blocked', 'changes_requested', 'handed_back'];
const DAY = 24 * 60 * 60 * 1000;
const json = (value, fallback = []) => {
  try { return JSON.parse(value) ?? fallback; } catch { return fallback; }
};
const placeholders = values => values.map(() => '?').join(',');
const limitOf = (value, fallback, max, min = 1) => Number.isSafeInteger(value) ? Math.max(min, Math.min(value, max)) : fallback;
const sizeOf = value => bytes(JSON.stringify(value));
const pathOf = value => projectPath(posixPath(value)?.replace(/\/+$/, ''));
const clip = (value, max = 240) => {
  if (!value) return '';
  const prefix = prefixBytes(value, max);
  return prefix === value ? value : max <= 3 ? prefix : prefixBytes(prefix, max - 3) + '…';
};

function resultList(result, key) {
  while (result[key].length && sizeOf(result) > RESPONSE_BYTES) {
    result[key].pop();
    result.has_more = true;
  }
  return result;
}

function pathBounds(file) {
  return [file, file + '/', file + '0'];
}

const pathSql = column => '(' + column + '=? OR (' + column + '>=? AND ' + column + '<?))';

function scopesOf(files) {
  return (files || []).map(pathOf).filter(Boolean).map(file => file.includes('*')
    ? globRegExp(file) : { test: name => name === file || name.startsWith(file + '/') });
}

function scopesIntersect(left, right) {
  const bothLiteral = !left.includes('*') && !right.includes('*');
  if (bothLiteral) return left === right || left.startsWith(right + '/') || right.startsWith(left + '/');
  if (!left.includes('*') && globRegExp(right).test(left) || !right.includes('*') && globRegExp(left).test(right)) return true;
  return globIntersection(left, right);
}

// Each glob becomes a small state graph. Walk pairs of states to find a name both patterns can match.
function globStates(pattern) {
  const tokens = (pattern.includes('*') ? pattern : pattern + '/**').match(/\*\*\/?|\*|./gu) || [];
  const states = Array.from({ length: tokens.length + 1 }, () => ({ next: [], empty: [] }));
  for (const [index, token] of tokens.entries()) {
    const state = states[index], next = index + 1;
    if (token === '*') {
      state.empty.push(next);
      state.next.push(['component', index]);
    } else if (token.startsWith('**')) {
      state.empty.push(next);
      if (next === tokens.length) state.next.push(['any', index]);
      else {
        const loop = states.length;
        states.push({ empty: [], next: [['any', loop], ['/', next]] });
        state.next.push(['any', loop], ['/', next]);
      }
    } else state.next.push([token, next]);
  }
  return { states, end: tokens.length };
}

function globIntersection(left, right) {
  const a = globStates(left), b = globStates(right);
  const visit = [[0, 0]], seen = new Set();
  const compatible = (x, y) => x === y || x === 'any' || y === 'any' || x === 'component' && y !== '/' || y === 'component' && x !== '/';
  for (let i = 0; i < visit.length; i++) {
    const [x, y] = visit[i], id = x * b.states.length + y;
    if (seen.has(id)) continue;
    if (x === a.end && y === b.end) return true;
    seen.add(id);
    for (const to of a.states[x].empty) visit.push([to, y]);
    for (const to of b.states[y].empty) visit.push([x, to]);
    for (const [type, to] of a.states[x].next) {
      for (const [other, target] of b.states[y].next) if (compatible(type, other)) visit.push([to, target]);
    }
  }
  return false;
}

function listActiveRules(db, allowGlobs) {
  const rows = db.prepare(
    "SELECT r.* FROM rules r WHERE r.status='active' AND r.confirmed_by='owner' AND NOT EXISTS ("
    + "SELECT 1 FROM rules next WHERE next.rule_key=r.rule_key AND next.version>r.version AND next.confirmed_by='owner') ORDER BY r.created_at DESC, r.id",
  ).all();
  if (allowGlobs == null) return rows;
  const allow = allowGlobs.map(pathOf).filter(Boolean);
  return rows.filter(row => row.scope === 'project' || row.scope === 'workflow'
    || json(row.scope_paths_json).some(pattern => allow.some(file => scopesIntersect(pattern, file))));
}

const searchStatus = "CASE entity_type WHEN 'task' THEN (SELECT status FROM tasks WHERE id=entity_id)"
  + " WHEN 'run' THEN (SELECT status FROM tasks WHERE id=search_index.task_id) WHEN 'check' THEN (SELECT status FROM checks WHERE id=entity_id)"
  + " WHEN 'bug' THEN (SELECT status FROM bugs WHERE id=entity_id) WHEN 'rule' THEN (SELECT status FROM rules WHERE id=entity_id) END";
const searchModel = "CASE entity_type WHEN 'run' THEN (SELECT observed_model FROM runs WHERE id=entity_id)"
  + " WHEN 'change' THEN (SELECT model FROM changes WHERE id=entity_id) WHEN 'timeline' THEN (SELECT speaker_model FROM timeline WHERE id=entity_id)"
  + " WHEN 'check' THEN (SELECT coalesce(c.actor_model,r.observed_model) FROM checks c LEFT JOIN runs r ON r.id=c.run_id WHERE c.id=entity_id)"
  + " WHEN 'bug' THEN (SELECT found_by_model FROM bugs WHERE id=entity_id) END";

const escapeLike = value => value.replace(/[\\%_]/g, '\\$&');
const STALE_ANNOTATION_KINDS = new Set(['stale_path', 'stale_symbol', 'stale_waiting', 'settled_task', 'placeholder_bug', 'resolved_decision']);

function readAnnotations(db, entityType, entityIds, kinds = null) {
  const result = new Map();
  if (!hasConsolidation(db) || !entityIds?.length) return result;
  const uniqueIds = [...new Set(entityIds)];
  const sql = `SELECT entity_id,annotation_kind,status,detail_json,evidence_type,evidence_id,repo_head,updated_at
    FROM memory_annotations WHERE entity_type=? AND entity_id IN (${placeholders(uniqueIds)})`
    + (kinds?.length ? ` AND annotation_kind IN (${placeholders(kinds)})` : '');
  const rows = db.prepare(sql).all(entityType, ...uniqueIds, ...(kinds?.length ? kinds : []));
  for (const row of rows) {
    if (!result.has(row.entity_id)) result.set(row.entity_id, new Map());
    result.get(row.entity_id).set(row.annotation_kind, row);
  }
  return result;
}

function listActiveDigests(db, { kinds, paths, limit = 10 } = {}) {
  if (!hasConsolidation(db)) return [];
  const max = limitOf(limit, 10, 50), where = ["d.status='active'"], values = [];
  if (kinds?.length) { where.push('d.kind IN (' + placeholders(kinds) + ')'); values.push(...kinds); }
  const rows = db.prepare(`SELECT d.*,(SELECT count(*) FROM memory_digest_sources s WHERE s.digest_id=d.id) AS source_count
    FROM memory_digests d WHERE ${where.join(' AND ')}
    ORDER BY coalesce(d.source_watermark,d.updated_at) DESC,d.updated_at DESC,d.id DESC LIMIT ?`)
    .all(...values, paths?.length ? Math.max(max * 4, 50) : max);
  const parsed = rows.map(row => ({ ...row, paths: json(row.paths_json, []), meta: json(row.meta_json, {}) }));
  if (!paths?.length) return parsed;
  const want = paths.map(pathOf).filter(Boolean);
  if (!want.length) return [];
  return parsed.filter(row => row.paths.some(p => {
    const clean = pathOf(p);
    return clean && want.some(target => scopesIntersect(clean, target));
  })).slice(0, max);
}

function countPendingRuleCandidates(db) {
  if (!hasConsolidation(db)) return 0;
  return db.prepare("SELECT count(*) AS n FROM memory_digests WHERE kind='rule_candidate' AND status='active'").get().n;
}

const EXTRACTION_CATEGORY_SCORE = {
  owner_correction: 3, owner_requirement: 2, owner_decision: 2, project_fact: 1.5, open_commitment: 1,
};
const EXTRACTION_CATEGORY_LABEL = { owner_requirement: '要求', owner_decision: '决定', owner_correction: '纠正' };
const EXTRACTION_LINE_MAX = 259; // <= 260 bytes with trailing newline
const formatDate = ts => Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString().slice(0, 10) : 'unknown';
const flatText = value => String(value ?? '').replace(/\s+/g, ' ').trim();

function briefTokens(text) {
  const raw = String(text ?? '').trim().toLowerCase();
  if (!raw) return [];
  const tokens = new Set();
  for (const match of raw.matchAll(/[a-z0-9]{2,}/g)) {
    tokens.add(match[0]);
    if (tokens.size >= 40) return [...tokens];
  }
  for (const match of raw.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{2,}/gu)) {
    const chars = [...match[0]];
    for (let i = 0; i < chars.length - 1; i++) {
      tokens.add(chars[i] + chars[i + 1]);
      if (tokens.size >= 40) return [...tokens];
    }
  }
  if (!tokens.size) tokens.add(raw);
  return [...tokens];
}

function textMatchScore(tokens, row) {
  if (!tokens.length) return 0;
  const haystack = [row.title, row.summary, row.verbatim_quote, row.topic_key].filter(Boolean).join(' ').toLowerCase();
  let hits = 0;
  for (const token of tokens) if (haystack.includes(token)) hits++;
  return hits ? Math.min(4, (hits / Math.min(tokens.length, 6)) * 4) : 0;
}

function recencyScore(ts, now) {
  return Number.isFinite(ts) && ts > 0 ? 1 / (1 + Math.max(0, now - ts) / (14 * DAY)) : 0;
}

function pathMatchKind(extractionPaths, targetPaths) {
  if (!extractionPaths.length || !targetPaths.length) return null;
  let matched = false;
  for (const p of extractionPaths) {
    for (const target of targetPaths) {
      if (p === target) return 'exact';
      if (!matched && scopesIntersect(p, target)) matched = true;
    }
  }
  return matched ? 'module' : null;
}

function listRelevantExtractions(db, { seat, files, brief, limit = 10, authority, categories, now = Date.now() } = {}) {
  if (!hasExtractions(db) || limit === 0) return [];
  const max = limitOf(limit, 10, 50);
  const where = ["status='active'", '(expires_at IS NULL OR expires_at>?)'], values = [now];
  const authorities = Array.isArray(authority) ? authority.filter(Boolean)
    : typeof authority === 'string' && authority ? [authority] : null;
  if (authorities?.length) { where.push(`authority IN (${placeholders(authorities)})`); values.push(...authorities); }
  const cats = Array.isArray(categories) ? categories.filter(Boolean)
    : typeof categories === 'string' && categories ? [categories] : null;
  if (cats?.length) { where.push(`category IN (${placeholders(cats)})`); values.push(...cats); }
  const rows = db.prepare(`SELECT id,category,authority,scope_type,scope_seat,scope_paths_json,topic_key,title,summary,
      verbatim_quote,source_type,source_id,source_at,updated_at,created_at
    FROM memory_extractions WHERE ${where.join(' AND ')}`).all(...values);
  if (!rows.length) return [];

  const normalizedSeat = typeof seat === 'string' && seat.trim() ? seat.trim() : null;
  const briefPaths = typeof brief === 'string'
    ? (brief.match(/[\p{L}\d_.-]+(?:[/\\][\p{L}\d_.-]+)+/gu) ?? []) : [];
  const targetPaths = [...new Set([...(Array.isArray(files) ? files : []), ...briefPaths].map(pathOf).filter(Boolean))];
  const tokens = briefTokens(brief);
  const scored = [];
  for (const row of rows) {
    const paths = json(row.scope_paths_json, []).map(pathOf).filter(Boolean);
    let scopeScore;
    if (row.scope_type === 'seat') {
      if (!normalizedSeat || row.scope_seat !== normalizedSeat) continue;
      scopeScore = 4;
    } else if (row.scope_type === 'module') {
      const match = pathMatchKind(paths, targetPaths);
      if (!match) continue;
      scopeScore = match === 'exact' ? 4 : 2;
    } else {
      scopeScore = 1;
    }
    const ts = row.source_at ?? row.updated_at ?? row.created_at ?? 0;
    const rawScore = (row.authority === 'owner_said' ? 5 : 1) + scopeScore + (EXTRACTION_CATEGORY_SCORE[row.category] ?? 1)
      + textMatchScore(tokens, row) + recencyScore(ts, now);
    scored.push({
      id: row.id, category: row.category, authority: row.authority,
      scope_type: row.scope_type, scope_seat: row.scope_seat ?? null, paths,
      summary: row.summary, verbatim_quote: row.verbatim_quote,
      source_type: row.source_type, source_id: row.source_id,
      source_at: row.source_at ?? null, score: Math.round(rawScore * 10000) / 10000,
    });
  }
  scored.sort((a, b) => b.score - a.score || (b.source_at ?? 0) - (a.source_at ?? 0)
    || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return scored.slice(0, max);
}

const formatSearchExtraction = row => ({
  id: row.id, category: row.category, authority: row.authority,
  scope_type: row.scope_type, scope_seat: row.scope_seat ?? null,
  paths: json(row.scope_paths_json, []), title: clip(row.title),
  summary: clip(row.summary, 300), verbatim_quote: clip(row.verbatim_quote, 300),
  source_type: row.source_type, source_id: row.source_id, source_at: row.source_at ?? null,
});

function searchExtractions(db, args, terms, fts, max, now = Date.now()) {
  if (!hasExtractions(db) || (args.status != null && args.status !== 'active')) return [];
  const limit = Math.min(3, max);
  const where = ["e.status='active'", '(e.expires_at IS NULL OR e.expires_at>?)'], values = [now];
  if (fts) {
    where.push('extraction_search_index MATCH ?');
    values.push(terms.map(term => '"' + term.replaceAll('"', '""') + '"').join(' AND '));
  } else {
    for (const term of terms) {
      const pattern = '%' + escapeLike(term) + '%';
      where.push("(e.title LIKE ? ESCAPE '\\' OR e.summary LIKE ? ESCAPE '\\'"
        + " OR e.verbatim_quote LIKE ? ESCAPE '\\' OR e.scope_paths_json LIKE ? ESCAPE '\\')");
      values.push(pattern, pattern, pattern, pattern);
    }
  }
  if (args.seat != null) {
    where.push("((e.scope_type='seat' AND e.scope_seat=?) OR (e.scope_type<>'seat' AND (e.scope_seat=? OR e.source_seat=?)))");
    values.push(args.seat, args.seat, args.seat);
  }
  if (args.since_ms != null) { where.push('coalesce(e.source_at,e.updated_at)>=?'); values.push(args.since_ms); }
  const file = args.file != null ? pathOf(args.file) : null;
  if (args.file != null && !file) return [];
  const from = fts
    ? 'extraction_search_index JOIN memory_extractions e ON e.id=extraction_search_index.extraction_id'
    : 'memory_extractions e';
  const order = fts
    ? "CASE e.authority WHEN 'owner_said' THEN 0 ELSE 1 END,rank,coalesce(e.source_at,e.updated_at) DESC,e.id DESC"
    : "CASE e.authority WHEN 'owner_said' THEN 0 ELSE 1 END,coalesce(e.source_at,e.updated_at) DESC,e.id DESC";
  const rows = db.prepare(`SELECT e.id,e.category,e.authority,e.scope_type,e.scope_seat,e.scope_paths_json,
      e.title,e.summary,e.verbatim_quote,e.source_type,e.source_id,e.source_at
    FROM ${from} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`)
    .all(...values, file ? Math.max(limit * 8, 30) : limit);
  const filtered = file
    ? rows.filter(row => json(row.scope_paths_json, []).map(pathOf).filter(Boolean).some(p => scopesIntersect(p, file)))
    : rows;
  return filtered.slice(0, limit).map(formatSearchExtraction);
}

function pathExtractions(db, file, limit = 3, now = Date.now()) {
  if (!hasExtractions(db) || !file) return [];
  const rows = db.prepare(`SELECT id,category,authority,scope_type,scope_seat,scope_paths_json,
      title,summary,verbatim_quote,source_type,source_id,source_at,updated_at
    FROM memory_extractions
    WHERE status='active' AND scope_paths_json<>'[]' AND (expires_at IS NULL OR expires_at>?)`).all(now);
  const matched = [];
  for (const row of rows) {
    const kind = pathMatchKind(json(row.scope_paths_json, []).map(pathOf).filter(Boolean), [file]);
    if (!kind) continue;
    const score = (row.authority === 'owner_said' ? 5 : 1) + (kind === 'exact' ? 4 : 2)
      + (EXTRACTION_CATEGORY_SCORE[row.category] ?? 1);
    matched.push({ row, score });
  }
  matched.sort((a, b) => b.score - a.score
    || (b.row.source_at ?? b.row.updated_at ?? 0) - (a.row.source_at ?? a.row.updated_at ?? 0)
    || (a.row.id < b.row.id ? 1 : a.row.id > b.row.id ? -1 : 0));
  return matched.slice(0, limit).map(({ row }) => formatSearchExtraction(row));
}

function digestSourcesMap(db, digestIds, sourceType = null) {
  const map = new Map();
  if (!hasConsolidation(db) || !digestIds?.length) return map;
  const sql = `SELECT digest_id,source_type,source_id,role,source_at FROM memory_digest_sources
    WHERE digest_id IN (${placeholders(digestIds)})` + (sourceType ? ' AND source_type=?' : '')
    + ' ORDER BY source_at DESC,source_type,source_id,role';
  const rows = db.prepare(sql).all(...digestIds, ...(sourceType ? [sourceType] : []));
  for (const row of rows) {
    if (!map.has(row.digest_id)) map.set(row.digest_id, []);
    map.get(row.digest_id).push(row);
  }
  return map;
}

function attachSearchAnnotations(db, items) {
  if (!hasConsolidation(db) || !items.length) return items;
  const byType = new Map();
  for (const item of items) {
    if (!byType.has(item.entity_type)) byType.set(item.entity_type, []);
    byType.get(item.entity_type).push(item.entity_id);
  }
  const annsByKey = new Map(), clustersByKey = new Map();
  for (const [type, ids] of byType) {
    for (const [id, kindMap] of readAnnotations(db, type, ids)) annsByKey.set(type + '\0' + id, kindMap);
    const uniqueIds = [...new Set(ids)];
    const clusterRows = db.prepare(`SELECT s.source_id,d.id AS cluster_id FROM memory_digest_sources s
      JOIN memory_digests d ON d.id=s.digest_id
      WHERE d.kind='issue_cluster' AND d.status='active' AND s.source_type=? AND s.source_id IN (${placeholders(uniqueIds)})`)
      .all(type, ...uniqueIds);
    for (const row of clusterRows) clustersByKey.set(type + '\0' + row.source_id, row.cluster_id);
  }
  return items.map(item => {
    const key = item.entity_type + '\0' + item.entity_id;
    const kindMap = annsByKey.get(key);
    let stale = false, supersededBy = null, clusterId = clustersByKey.get(key) ?? null;
    if (kindMap) {
      for (const [kind, ann] of kindMap) {
        if (ann.status !== 'active') continue;
        if (STALE_ANNOTATION_KINDS.has(kind)) stale = true;
        if (kind === 'superseded') {
          const detail = json(ann.detail_json, {});
          supersededBy = ann.evidence_id || detail.superseded_by_commit || detail.passing_check_id
            || detail.replacing_check_id || detail.reason || 'superseded';
        }
        if (kind === 'duplicate_of' && !clusterId) clusterId = json(ann.detail_json, {}).digest_id ?? null;
      }
    }
    if (!stale && !supersededBy && !clusterId) return item;
    return { ...item, ...(stale ? { stale: true } : {}), ...(supersededBy ? { superseded_by: supersededBy } : {}),
      ...(clusterId ? { cluster_id: clusterId } : {}) };
  });
}

function searchDigests(db, args, terms, fts, max) {
  if (!hasConsolidation(db)) return [];
  const limit = Math.min(3, max);
  const where = ["d.status='active'"], values = [];
  if (fts) {
    where.push('digest_search_index MATCH ?');
    values.push(terms.map(term => '"' + term.replaceAll('"', '""') + '"').join(' AND '));
  } else {
    for (const term of terms) {
      const pattern = '%' + escapeLike(term) + '%';
      where.push("(d.title LIKE ? ESCAPE '\\' OR d.body LIKE ? ESCAPE '\\' OR d.paths_json LIKE ? ESCAPE '\\')");
      values.push(pattern, pattern, pattern);
    }
  }
  if (args.since_ms != null) { where.push('coalesce(d.source_watermark,d.updated_at)>=?'); values.push(args.since_ms); }
  if (args.file != null) {
    const file = pathOf(args.file);
    if (!file) return [];
    where.push('EXISTS(SELECT 1 FROM json_each(d.paths_json) WHERE ' + pathSql('value') + ')');
    values.push(...pathBounds(file));
  }
  const filter = ' WHERE ' + where.join(' AND ');
  const snippet = fts ? "snippet(digest_search_index,3,'','','…',36)" : 'substr(d.body,max(1,instr(lower(d.body),lower(?))-32),260)';
  const from = fts ? 'digest_search_index JOIN memory_digests d ON d.id=digest_search_index.digest_id' : 'memory_digests d';
  const order = fts ? 'rank,coalesce(d.source_watermark,d.updated_at) DESC,d.id DESC' : 'coalesce(d.source_watermark,d.updated_at) DESC,d.id DESC';
  const rows = db.prepare(`SELECT d.id,d.kind,substr(d.title,1,260) AS title,${snippet} AS snippet,
      (SELECT count(*) FROM memory_digest_sources s WHERE s.digest_id=d.id) AS source_count
    FROM ${from}${filter} ORDER BY ${order} LIMIT ?`)
    .all(...(fts ? [] : [terms[0] ?? '']), ...values, limit);
  return rows.map(row => ({
    id: row.id, kind: row.kind, title: clip(row.title), snippet: clip(row.snippet, 400), source_count: row.source_count,
  }));
}

function search(db, args = {}) {
  const started = performance.now(), max = limitOf(args.limit, 10, 30), offset = limitOf(args.offset, 0, Number.MAX_SAFE_INTEGER, 0);
  const terms = String(args.query ?? '').trim().split(/\s+/).filter(Boolean);
  const fts = terms.length > 0 && terms.every(term => [...term].length >= 3);
  const mode = fts ? 'fts5' : 'like_fallback';
  const explicitDigest = Boolean(args.kinds?.includes('digest'));
  const explicitExtraction = Boolean(args.kinds?.includes('extraction'));
  const rawKinds = args.kinds?.length ? args.kinds.filter(kind => kind !== 'digest' && kind !== 'extraction') : null;
  const onlyDerived = Boolean(args.kinds?.length && rawKinds.length === 0);
  const wantDigests = !args.kinds?.length || explicitDigest;
  const wantExtractions = !args.kinds?.length || explicitExtraction;
  let items = [], hasMore = false;
  if (!onlyDerived) {
    const where = [], values = [];
    if (fts) {
      where.push('search_index MATCH ?');
      values.push(terms.map(term => '"' + term.replaceAll('"', '""') + '"').join(' AND '));
    } else {
      for (const term of terms) {
        const pattern = '%' + escapeLike(term) + '%';
        where.push("(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR paths LIKE ? ESCAPE '\\')");
        values.push(pattern, pattern, pattern);
      }
    }
    if (rawKinds?.length) {
      where.push('entity_type IN (' + placeholders(rawKinds) + ')');
      values.push(...rawKinds);
    }
    if (args.seat != null) { where.push('seat=?'); values.push(args.seat); }
    if (args.since_ms != null) { where.push('occurred_at>=?'); values.push(args.since_ms); }
    if (args.status != null) { where.push(searchStatus + '=?'); values.push(args.status); }
    if (args.file != null) {
      const file = pathOf(args.file);
      if (!file) return { mode, took_ms: performance.now() - started, items: [], has_more: false };
      where.push('EXISTS(SELECT 1 FROM json_each(search_index.paths) WHERE ' + pathSql('value') + ')');
      values.push(...pathBounds(file));
    }
    const filter = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const snippet = fts ? "snippet(search_index,6,'','','…',36)" : 'substr(body,max(1,instr(lower(body),lower(?))-32),260)';
    const columns = 'entity_type,entity_id,task_id,seat,' + searchModel + ' AS model,occurred_at,substr(title,1,260) AS title,'
      + snippet + ' AS snippet,paths';
    const source = fts ? 'search_index' : 'search_keys AS search_index';
    const order = fts ? 'rank,occurred_at DESC,search_index.rowid DESC' : 'occurred_at DESC,search_index.id DESC';
    const rows = db.prepare('SELECT ' + columns + ' FROM ' + source + filter + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?')
      .all(...(fts ? [] : [terms[0] ?? '']), ...values, max + 1, offset);
    hasMore = rows.length > max;
    items = attachSearchAnnotations(db, rows.slice(0, max).map(item => {
      const result = { ...item, title: clip(item.title), snippet: clip(item.snippet, 400), paths: json(item.paths).slice(0, 20) };
      while (result.paths.length && sizeOf(result) > RESPONSE_BYTES - 256) result.paths.pop();
      return result;
    }));
  }
  const canQueryDigests = wantDigests && offset === 0 && (explicitDigest || (args.seat == null && (args.status == null || args.status === 'active')));
  const digests = canQueryDigests ? searchDigests(db, args, terms, fts, max) : [];
  const canQueryExtractions = wantExtractions && offset === 0 && (explicitExtraction || args.status == null || args.status === 'active');
  const extractions = canQueryExtractions ? searchExtractions(db, args, terms, fts, max) : [];
  const payload = { mode, took_ms: performance.now() - started, items, has_more: hasMore,
    ...(digests.length || explicitDigest ? { digests } : {}),
    ...(extractions.length || explicitExtraction ? { extractions } : {}) };
  resultList(payload, 'items');
  if (payload.digests) {
    while (payload.digests.length && sizeOf(payload) > RESPONSE_BYTES) payload.digests.pop();
  }
  if (payload.extractions) {
    while (payload.extractions.length && sizeOf(payload) > RESPONSE_BYTES) payload.extractions.pop();
  }
  return payload;
}

function entryData(db, type, id) {
  if (type === 'digest') {
    if (!hasConsolidation(db)) return null;
    const row = getRow(db, 'memory_digests', id);
    if (!row) return null;
    const sources = db.prepare('SELECT source_type,source_id,role,source_at FROM memory_digest_sources WHERE digest_id=? ORDER BY source_at DESC,source_type,source_id,role').all(id);
    return { ...row, paths: json(row.paths_json, []), meta: json(row.meta_json, {}), sources };
  }
  if (type === 'extraction') {
    if (!hasExtractions(db)) return null;
    const row = getRow(db, 'memory_extractions', id);
    if (!row) return null;
    const sources = db.prepare('SELECT source_type,source_id,role,source_at FROM memory_extraction_sources WHERE extraction_id=? ORDER BY source_at DESC,source_type,source_id,role').all(id);
    return { ...row, paths: json(row.scope_paths_json, []), meta: json(row.meta_json, {}), sources };
  }
  const row = getRow(db, tables[type], type === 'timeline' ? timelineId(db, id) : id);
  if (!row) return null;
  switch (type) {
    case 'task': return { ...row, depends_on: dependencies(db, id), events: db.prepare('SELECT * FROM task_events WHERE task_id=? ORDER BY seq').all(id) };
    case 'change': return { ...row, files: db.prepare('SELECT * FROM change_files WHERE change_id=? ORDER BY file_path').all(id) };
    case 'check': return { ...row, files: db.prepare('SELECT file_path FROM check_files WHERE check_id=? ORDER BY file_path').all(id).map(file => file.file_path) };
    case 'bug': return {
      ...row, files: db.prepare('SELECT * FROM bug_files WHERE bug_id=? ORDER BY file_path').all(id),
      protections: db.prepare('SELECT * FROM bug_protections WHERE bug_id=? ORDER BY command').all(id),
      regressions: db.prepare('SELECT * FROM bug_regressions WHERE bug_id=? ORDER BY recorded_at,id').all(id),
      events: db.prepare('SELECT * FROM bug_events WHERE bug_id=? ORDER BY seq').all(id),
    };
    default: return row;
  }
}

function getEntry(db, { entity_type, entity_id, byte_offset = 0 }) {
  if ((entity_type !== 'digest' && entity_type !== 'extraction' && !Object.hasOwn(tables, entity_type))
    || typeof entity_id !== 'string' || !Number.isSafeInteger(byte_offset) || byte_offset < 0) return null;
  const data = entryData(db, entity_type, entity_id);
  if (!data) return null;
  const base = { entity_type, entity_id }, full = { ...base, data, next_byte_offset: null };
  if (!byte_offset && sizeOf(full) <= ENTRY_BYTES) return full;
  const raw = Buffer.from(JSON.stringify(data));
  if (byte_offset >= raw.length || (raw[byte_offset] & 0xc0) === 0x80) return null;
  const tail = raw.subarray(byte_offset, byte_offset + ENTRY_BYTES + 4).toString('utf8');
  const page = end => {
    const part = prefixBytes(tail, end);
    const next = byte_offset + bytes(part);
    return { ...base, encoding: 'json', data: part, next_byte_offset: next < raw.length ? next : null };
  };
  let low = 0, high = Math.min(raw.length - byte_offset, ENTRY_BYTES);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (sizeOf(page(middle)) <= ENTRY_BYTES) low = middle;
    else high = middle - 1;
  }
  return page(low);
}

const latestCommitSql = task => 'SELECT commit_sha FROM ('
  + 'SELECT rowid AS seq,commit_sha,coalesce(committed_at,recorded_at) AS at FROM changes WHERE task_id=' + task + ' AND commit_sha IS NOT NULL'
  + ' UNION ALL SELECT c.rowid,c.commit_sha,coalesce(c.committed_at,c.recorded_at) FROM change_tasks ct JOIN changes c ON c.id=ct.change_id'
  + ' WHERE ct.task_id=' + task + ' AND c.commit_sha IS NOT NULL) ORDER BY at DESC,seq DESC LIMIT 1';
const latestCommit = (db, taskId) => db.prepare(latestCommitSql('?')).get(taskId, taskId)?.commit_sha ?? null;

function dependencies(db, id) {
  return db.prepare(
    'SELECT t.id,t.status,t.title FROM task_deps d JOIN tasks t ON t.id=d.depends_on_task_id WHERE d.task_id=? ORDER BY d.created_at,t.id',
  ).all(id);
}

function excludedBoardTasks(db, baseWhere, baseValues, { excludeStaleWaiting, excludeSettled }) {
  const candidates = db.prepare('SELECT id,status,updated_at FROM tasks' + baseWhere).all(...baseValues);
  if (!candidates.length) return { excluded: [], omittedAnnotated: 0 };
  const activeRuns = excludeStaleWaiting
    ? new Map(db.prepare('SELECT task_id,max(started_at) AS started_at FROM runs WHERE ended_at IS NULL GROUP BY task_id').all().map(r => [r.task_id, r.started_at ?? 0]))
    : new Map();
  const endedRuns = excludeStaleWaiting && hasConsolidation(db)
    ? new Map(db.prepare('SELECT task_id,max(ended_at) AS ended_at FROM runs WHERE ended_at IS NOT NULL GROUP BY task_id').all().map(r => [r.task_id, r.ended_at ?? 0]))
    : new Map();
  const anns = readAnnotations(db, 'task', candidates.map(row => row.id), ['stale_waiting', 'settled_task']);
  const excluded = [];
  let omittedAnnotated = 0;
  for (const row of candidates) {
    const map = anns.get(row.id);
    if (excludeSettled) {
      const settled = map?.get('settled_task');
      if (settled?.status === 'active' && settled.updated_at >= row.updated_at) {
        excluded.push(row.id);
        omittedAnnotated++;
        continue;
      }
    }
    if (!excludeStaleWaiting) continue;
    const stale = map?.get('stale_waiting');
    const hasActive = activeRuns.has(row.id);
    if (stale && stale.updated_at >= row.updated_at) {
      if (stale.status === 'active' && !(hasActive && activeRuns.get(row.id) > stale.updated_at)) {
        excluded.push(row.id);
        omittedAnnotated++;
        continue;
      }
      if (stale.status === 'cleared' && !((endedRuns.get(row.id) ?? 0) > stale.updated_at)) continue;
    }
    if (isStaleWaitingTask(row, hasActive)) excluded.push(row.id);
  }
  return { excluded, omittedAnnotated };
}

function taskBoard(db, args = {}) {
  const filters = [], values = [];
  if (!args.include_archived) filters.push('archived=0');
  if (args.status?.length) { filters.push('status IN (' + placeholders(args.status) + ')'); values.push(...args.status); }
  if (args.parent_task_id != null) { filters.push('parent_task_id=?'); values.push(args.parent_task_id); }
  if (args.seat != null) { filters.push('seat=?'); values.push(args.seat); }
  let omittedAnnotated = 0;
  if (args.exclude_stale_waiting || args.exclude_settled) {
    const baseWhere = filters.length ? ' WHERE ' + filters.join(' AND ') : '';
    const filtered = excludedBoardTasks(db, baseWhere, values, {
      excludeStaleWaiting: Boolean(args.exclude_stale_waiting), excludeSettled: Boolean(args.exclude_settled),
    });
    omittedAnnotated = filtered.omittedAnnotated;
    if (filtered.excluded.length) {
      filters.push('id NOT IN (SELECT value FROM json_each(?))');
      values.push(JSON.stringify(filtered.excluded));
    }
  }
  const where = filters.length ? ' WHERE ' + filters.join(' AND ') : '';
  const counts = Object.fromEntries(db.prepare('SELECT status,count(*) AS n FROM tasks' + where + ' GROUP BY status').all(...values).map(row => [row.status, row.n]));
  const find = done => 'SELECT id,parent_task_id,title,seat,status,realized_state,updated_at FROM tasks' + where
    + (where ? ' AND ' : ' WHERE ') + "status " + (done ? 'IN' : 'NOT IN') + " ('" + DONE.join("','") + "') ORDER BY updated_at DESC,id DESC LIMIT ?";
  const rows = db.prepare(
    'WITH active AS (' + find(false) + '), done AS (' + find(true) + '), chosen AS (SELECT * FROM active UNION ALL SELECT * FROM done)'
    + (args.lean ? " SELECT t.*,'[]' AS deps,NULL AS run,NULL AS latest_commit,0 AS open_bugs FROM chosen t" : taskBoardDetails),
  ).all(...values, 60, ...values, limitOf(args.include_done_limit, 10, 100, 0));
  const tasks = rows.map(({ deps, run, ...row }) => ({
    ...row, title: clip(row.title), depends_on: json(deps).map(dep => ({ ...dep, title: clip(dep.title) })), active_run: json(run, null),
  }));
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const result = resultList({ counts, tasks, has_more: tasks.length < total }, 'tasks');
  return args.exclude_settled ? { ...result, omitted_annotated: omittedAnnotated } : result;
}

const taskBoardDetails = `
  SELECT t.*,
    (SELECT json_group_array(json_object('id',item.id,'status',item.status,'title',substr(item.title,1,240)))
       FROM task_deps d JOIN tasks item ON item.id=d.depends_on_task_id WHERE d.task_id=t.id) AS deps,
    (SELECT json_object('run_id',r.id,'agent',r.agent,'model',r.observed_model,'started_at',r.started_at)
       FROM runs r WHERE r.task_id=t.id AND r.ended_at IS NULL ORDER BY r.started_at DESC,r.rowid DESC LIMIT 1) AS run,
    (${latestCommitSql('t.id')}) AS latest_commit,
    (SELECT count(*) FROM bugs b WHERE (b.introduced_by_task_id=t.id OR b.fixed_by_task_id=t.id)
       AND b.status IN ('open','investigating')) AS open_bugs
    FROM chosen t
`;

function getMyTask(db, binding) {
  const run = getRow(db, 'runs', binding?.runId);
  if (!run || run.task_id !== binding?.taskId || binding?.seat != null && run.seat !== binding.seat) return null;
  const task = getRow(db, 'tasks', run.task_id);
  const { description, allow_globs_json, ...card } = task;
  const result = {
    ...card, title: clip(card.title), task_id: task.id, description: clip(description, 5 * 1024), allow: json(run.allow_globs_json ?? allow_globs_json),
    depends_on: dependencies(db, task.id).map(dep => ({ ...dep, title: clip(dep.title, 160), latest_commit: latestCommit(db, dep.id) })),
    latest_commit: latestCommit(db, task.id),
    run: { id: run.id, seat: run.seat, agent: run.agent, model: run.observed_model, started_at: run.started_at, ended_at: run.ended_at },
  };
  return resultList(resultList(result, 'depends_on'), 'allow');
}

function fileHistory(db, args = {}) {
  const max = limitOf(args.limit, 15, 50), filters = [], values = [];
  const offset = limitOf(args.offset, 0, Number.MAX_SAFE_INTEGER, 0);
  let fileBounds = [], queriedFile = null;
  if (args.path != null) {
    const file = pathOf(args.path);
    if (!file) return { entries: [], has_more: false, next_offset: null };
    queriedFile = file;
    filters.push('c.id IN (SELECT change_id FROM change_files WHERE ' + pathSql('file_path')
      + ' UNION SELECT change_id FROM change_files WHERE ' + pathSql('old_path') + ')');
    fileBounds = [...pathBounds(file), ...pathBounds(file)];
    values.push(...fileBounds);
  }
  if (args.task_id != null) {
    filters.push('(c.task_id=? OR c.id IN (SELECT change_id FROM change_tasks WHERE task_id=?))');
    values.push(args.task_id, args.task_id);
  }
  const where = filters.length ? ' WHERE ' + filters.join(' AND ') : '';
  const rows = db.prepare(
    'SELECT c.id AS change_id,c.task_id,t.title AS task_title,c.run_id,c.seat,c.agent,c.model,c.change_kind,c.commit_sha,c.commit_subject,'
    + 'c.attribution_confidence,t.realized_state,c.recorded_at FROM changes c LEFT JOIN tasks t ON t.id=c.task_id'
    + where + ' ORDER BY c.recorded_at DESC,c.rowid DESC LIMIT ? OFFSET ?',
  ).all(...values, max + 1, offset);
  const matching = fileBounds.length ? 'CASE WHEN ' + pathSql('file_path') + ' OR ' + pathSql('old_path') + ' THEN 0 ELSE 1 END,' : '';
  const findFiles = db.prepare('SELECT file_path,old_path,op,lines_added,lines_deleted FROM change_files WHERE change_id=? ORDER BY '
    + matching + 'file_path LIMIT ?');
  const entries = rows.slice(0, max).map(row => {
    const samples = findFiles.all(row.change_id, ...fileBounds, HISTORY_FILES + 1);
    const files = samples.slice(0, HISTORY_FILES);
    while (files.length && sizeOf(files) > HISTORY_FILE_BYTES) files.pop();
    const checks = args.include_checks === false ? {} : db.prepare(
      "SELECT count(*) FILTER (WHERE status='pass') AS passed,count(*) FILTER (WHERE status IN ('fail','error')) AS failed,"
      + "count(*) FILTER (WHERE status='skipped') AS skipped FROM checks WHERE change_id=? OR run_id=? OR commit_sha=?",
    ).get(row.change_id, row.run_id, row.commit_sha);
    const bugs = args.include_bugs === false ? [] : db.prepare(
      'SELECT id,title,status,severity FROM bugs WHERE introduced_by_change_id=? OR fixed_by_change_id=? OR introduced_by_commit=? OR fixed_by_commit=?'
      + ' ORDER BY updated_at DESC,id LIMIT 10',
    ).all(row.change_id, row.change_id, row.commit_sha, row.commit_sha).map(bug => ({ ...bug, title: clip(bug.title) }));
    return { ...row, task_title: clip(row.task_title) || null, commit_subject: clip(row.commit_subject) || null, files,
      files_truncated: samples.length > files.length, checks: { passed: 0, failed: 0, skipped: 0, ...checks }, bugs };
  });
  const has_more = rows.length > max;
  const extractions = queriedFile && offset === 0 ? pathExtractions(db, queriedFile, 3) : [];
  const payload = {
    entries, has_more, next_offset: has_more ? offset + entries.length : null,
    ...(extractions.length ? { extractions } : {}),
  };
  const result = resultList(payload, 'entries');
  if (result.extractions) {
    while (result.extractions.length && sizeOf(result) > RESPONSE_BYTES) result.extractions.pop();
    if (!result.extractions.length) delete result.extractions;
  }
  if (result.has_more) result.next_offset = offset + result.entries.length;
  return result;
}

function fingerprintGit(cwd, args) {
  return execFileSync('git', args, {
    cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
}

function gitNames(buffer) {
  const names = buffer.toString('utf8');
  if (!Buffer.from(names).equals(buffer)) throw new Error('Unsupported Git filename encoding');
  return names.split('\0').filter(Boolean);
}

function fingerprintFiles(root) {
  const files = new Map();
  const records = gitNames(fingerprintGit(root, ['ls-files', '-t', '--stage', '--cached', '--others', '--exclude-standard', '-z']));
  for (const record of records) {
    if (record.startsWith('? ')) {
      const file = record.slice(2).replace(/\/$/, '');
      if (!files.has(file)) files.set(file, {});
      continue;
    }
    const end = record.indexOf('\t');
    const [mode, object, stage] = record.slice(2, end).split(' ');
    if (stage !== '0') throw new Error('Unmerged code state');
    files.set(record.slice(end + 1), { mode, object });
  }
  return files;
}

function digestFile(file, stat) {
  const digest = createHash('sha256');
  if (stat.size <= 32n * 1024n * 1024n) {
    digest.update(fs.readFileSync(file));
  } else {
    const fd = fs.openSync(file, 'r'), buffer = Buffer.allocUnsafe(128 * 1024);
    try {
      for (let count; (count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) digest.update(buffer.subarray(0, count));
    } finally { fs.closeSync(fd); }
  }
  return digest.digest('hex');
}

function fingerprintItem(root, file, indexed) {
  const absolute = path.join(root, file);
  const stat = fs.lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
  if (!stat) return ['missing', null];
  let part;
  if (stat.isDirectory()) part = fingerprintDirectory(absolute, indexed);
  else if (stat.isSymbolicLink()) part = ['symlink', fs.readlinkSync(absolute, { encoding: 'buffer' }).toString('hex')];
  else if (stat.isFile()) {
    const executable = process.platform === 'win32' ? indexed.mode === '100755' : (stat.mode & 0o111n) !== 0n;
    part = [executable ? 'executable' : 'regular', digestFile(absolute, stat)];
  } else throw new Error('Unsupported working-tree entry');
  const after = fs.lstatSync(absolute, { bigint: true });
  if (after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs) {
    throw new Error('A file changed while reading the code state');
  }
  return part;
}

const gitRootOf = cwd => fingerprintGit(cwd, ['rev-parse', '--show-toplevel']).toString('utf8').replace(/\r?\n$/, '');

function fingerprintDirectory(absolute, indexed) {
  const submodule = indexed.mode === '160000';
  if (indexed.mode && !submodule) throw new Error('Unsupported working-tree entry');
  const checkout = fs.lstatSync(path.join(absolute, '.git'), { throwIfNoEntry: false });
  if (!checkout && submodule) return ['submodule', 'gitlink:' + indexed.object];
  const root = checkout && gitRootOf(absolute);
  if (!root || path.relative(fs.realpathSync.native(absolute), fs.realpathSync.native(root))) {
    throw new Error('Unsupported working-tree directory');
  }
  const fingerprint = codeFingerprint(absolute, root);
  if (!fingerprint) throw new Error('Indeterminate nested repository code state');
  return [submodule ? 'submodule' : 'nested-repository', fingerprint];
}

function codeFingerprint(cwd, gitRoot) {
  try {
    if (!cwd || /^ssh:\/\//.test(cwd)) return null;
    const root = gitRoot ?? gitRootOf(cwd);
    const files = fingerprintFiles(root);
    const digest = createHash('sha256');
    for (const file of [...files.keys()].sort()) {
      digest.update(JSON.stringify([file, ...fingerprintItem(root, file, files.get(file))]) + '\n');
    }
    return 'sha256-v1:' + digest.digest('hex');
  } catch { return null; }
}

const withReuse = row => ({ ...row, reusable: Boolean(row.code_fingerprint) && row.code_fingerprint_inferred === 0 });

function findCheckResult(db, args = {}) {
  const fingerprint = args.code_fingerprint ?? args.codeFingerprint ?? (args.cwd ? codeFingerprint(args.cwd) : null);
  if (!fingerprint || typeof args.command !== 'string' || !args.command.trim()) return null;
  const found = db.prepare(
    "SELECT * FROM checks WHERE command=? AND code_fingerprint=? AND status IN ('pass','fail')"
    + ' ORDER BY code_fingerprint_inferred,recorded_at DESC,rowid DESC LIMIT 1',
  ).get(args.command, fingerprint);
  return found ? withReuse(found) : null;
}

const failedCheckColumns = 'c.id,c.command,c.status,c.summary,c.recorded_at,c.code_fingerprint,c.code_fingerprint_inferred,c.run_id,c.change_id,c.commit_sha,'
  + 'coalesce(c.task_id,r.task_id,v.task_id) AS task_id';
const checkJoins = ' FROM checks c LEFT JOIN runs r ON r.id=c.run_id LEFT JOIN changes v ON v.id=c.change_id';
const noLaterPass = state => " AND NOT EXISTS (SELECT 1 FROM checks later WHERE later.command=c.command AND later.status='pass'"
  + ' AND later.code_fingerprint_inferred=0 AND (' + state + ')'
  + ' AND (later.recorded_at>c.recorded_at OR (later.recorded_at=c.recorded_at AND later.rowid>c.rowid)))';

function currentFailedChecks(db, fingerprint, since, limit) {
  const rows = db.prepare(
    'SELECT ' + failedCheckColumns + checkJoins
    + " WHERE c.code_fingerprint=? AND c.status IN ('fail','error') AND c.recorded_at>=?"
    + noLaterPass('later.code_fingerprint=c.code_fingerprint')
    + ' ORDER BY c.code_fingerprint_inferred,c.recorded_at DESC,c.rowid DESC',
  );
  const checks = [], commands = new Set();
  for (const row of rows.iterate(fingerprint, since)) {
    if (commands.has(row.command)) continue;
    checks.push(row);
    if (checks.length >= limit) break;
    commands.add(row.command);
  }
  return checks;
}

function relatedFailures(db, args = {}) {
  const limit = limitOf(args.limit, 10, 30);
  const inBrief = Object.hasOwn(args, 'code_fingerprint');
  const results = args.code_fingerprint ? currentFailedChecks(db, args.code_fingerprint, args.since_ms ?? 0, limit + 1) : [];
  const since = args.since_ms ?? (inBrief ? Date.now() - 7 * DAY : 0);
  if (results.length <= limit) appendRelatedFailures(db, args, since, limit, results, inBrief);
  return resultList({ checks: results.slice(0, limit).map(withReuse), has_more: results.length > limit }, 'checks');
}

function appendRelatedFailures(db, args, since, limit, results, inBrief) {
  const taskId = args.task_id ?? args.taskId ?? null;
  const task = getRow(db, 'tasks', taskId);
  const supplied = args.files ?? args.paths ?? args.allow ?? args.allow_globs ?? [];
  const taskFiles = task ? db.prepare(
    'SELECT f.file_path FROM change_files f JOIN changes h ON h.id=f.change_id WHERE h.task_id=?'
    + ' UNION SELECT f.file_path FROM change_files f JOIN change_tasks l ON l.change_id=f.change_id WHERE l.task_id=?'
    + ' UNION SELECT f.file_path FROM check_files f JOIN checks c ON c.id=f.check_id LEFT JOIN runs r ON r.id=c.run_id WHERE c.task_id=? OR r.task_id=?',
  ).all(taskId, taskId, taskId, taskId).map(row => row.file_path) : [];
  const patterns = scopesOf([...supplied, ...json(task?.allow_globs_json), ...taskFiles]);
  const rows = db.prepare(
    "WITH RECURSIVE wanted(id) AS (SELECT ? WHERE ? IS NOT NULL UNION SELECT d.depends_on_task_id FROM task_deps d JOIN wanted w ON w.id=d.task_id)"
    + ' SELECT ' + failedCheckColumns
    + ",(EXISTS(SELECT 1 FROM wanted w WHERE w.id=coalesce(c.task_id,r.task_id,v.task_id)) OR EXISTS("
    + " SELECT 1 FROM wanted w JOIN change_tasks l ON l.task_id=w.id JOIN changes h ON h.id=l.change_id"
    + " WHERE h.id=c.change_id OR h.commit_sha=c.commit_sha)) AS relevant"
    + checkJoins + " WHERE c.status IN ('fail','error') AND c.recorded_at>=?"
    + (inBrief ? ' AND c.code_fingerprint IS NULL' : '') + noLaterPass('c.code_fingerprint IS NULL OR later.code_fingerprint=c.code_fingerprint')
    + ' ORDER BY c.recorded_at DESC,c.rowid DESC',
  );
  const files = db.prepare(
    'SELECT file_path FROM check_files WHERE check_id=? UNION SELECT file_path FROM change_files WHERE change_id=?'
    + ' UNION SELECT f.file_path FROM change_files f JOIN changes c ON c.id=f.change_id WHERE c.run_id=? OR c.commit_sha=?',
  );
  const current = new Set(results.map(row => row.command));
  for (const candidate of rows.iterate(taskId, taskId, since)) {
    const { relevant, ...row } = candidate;
    if (current.has(row.command)) continue;
    const matching = relevant || patterns.length &&
      files.all(row.id, row.change_id, row.run_id, row.commit_sha).some(file => patterns.some(pattern => pattern.test(file.file_path)));
    if (!matching) continue;
    results.push(row);
    current.add(row.command);
    if (results.length > limit) break;
  }
}

function protectedBugs(db, args = {}) {
  const patterns = scopesOf(Array.isArray(args) ? args : args.files ?? args.paths ?? args.allow ?? []);
  if (!patterns.length) return { bugs: [], has_more: false };
  const records = db.prepare(
    'SELECT b.id,b.title,b.status,b.severity,b.fixed_by_task_id,b.fixed_by_change_id,b.fixed_by_commit,b.updated_at FROM bugs b'
    + " WHERE b.status NOT IN ('wontfix','duplicate') AND EXISTS (SELECT 1 FROM bug_protections p WHERE p.bug_id=b.id)"
    + ' AND NOT EXISTS(SELECT 1 FROM bugs replacement WHERE replacement.supersedes_id=b.id) ORDER BY b.updated_at DESC,b.id DESC',
  );
  const files = db.prepare(
    'SELECT file_path FROM bug_files WHERE bug_id=? UNION SELECT file_path FROM change_files WHERE change_id=?'
    + ' UNION SELECT f.file_path FROM change_files f JOIN changes c ON c.id=f.change_id WHERE c.commit_sha=?',
  );
  const protect = db.prepare('SELECT command,check_id FROM bug_protections WHERE bug_id=? ORDER BY command');
  const list = [], limit = limitOf(args.limit, 10, 30);
  for (const bug of records.iterate()) {
    const affected = files.all(bug.id, bug.fixed_by_change_id, bug.fixed_by_commit).map(item => item.file_path);
    if (!affected.some(file => patterns.some(pattern => pattern.test(file)))) continue;
    list.push({ ...bug, title: clip(bug.title), files: affected, protections: protect.all(bug.id) });
    if (list.length > limit) break;
  }
  return resultList({ bugs: list.slice(0, limit), has_more: list.length > limit }, 'bugs');
}

function section(heading, lines, budget) {
  if (!lines.length || budget < 8) return '';
  const text = '## ' + heading + '\n' + lines.join('\n') + '\n';
  return prefixBytes(text, budget).trimEnd() + '\n';
}

function contextResult(header, sections, footer, limit) {
  const markdown = prefixBytes([header, ...sections.filter(Boolean), footer].filter(Boolean).join('\n'), limit).trimEnd();
  return { markdown, bytes: bytes(markdown) };
}

function formatBriefFailure(check) {
  const codeState = check.code_fingerprint_inferred ? ' (inferred code state, rerun to confirm)'
    : check.code_fingerprint ? ' (observed code state)' : ' (code state unknown)';
  return '- Failed check ' + clip(check.command, 140) + ' | ' + clip(check.summary, 100) + codeState;
}

function formatRecentRoleFindings(db, { exclude = [], maxBytes = 800 } = {}) {
  const heading = '## Recent role findings\n';
  const rows = db.prepare("SELECT id,body FROM timeline WHERE kind='role_finding' AND length(trim(body))>0 ORDER BY occurred_at DESC,seq DESC LIMIT 2")
    .all().filter(row => !exclude.includes(row.id));
  if (!rows.length) return '';
  const perLine = Math.min(360, Math.floor((maxBytes - bytes(heading)) / rows.length) - 3);
  if (perLine < 8) return '';
  return heading + rows.map(row => '- ' + clip(row.body.replace(/\s+/g, ' ').trim(), perLine)).join('\n') + '\n';
}

function buildBriefContext(db, { taskId, allow = [], brief = '', small = false, code_fingerprint } = {}) {
  const task = getRow(db, 'tasks', taskId);
  const budget = small ? 1536 : 4096;
  const deps = task ? dependencies(db, task.id) : [];
  const taskLines = task ? [
    '- ' + task.id + ' | ' + task.status + ' | ' + clip(task.title),
    ...(task.parent_task_id ? ['- Parent task ' + task.parent_task_id] : []),
    ...deps.map(dep => '- Depends on ' + dep.id + ' | ' + dep.status + ' | ' + (latestCommit(db, dep.id) ?? 'commit unknown') + ' | ' + clip(dep.title, 100)),
    '- Allowed files ' + (allow.length ? allow.join(', ') : '(no file changes)'),
  ] : [];
  const fromBrief = (brief || task?.description || '').match(/[\p{L}\d_.-]+(?:[/\\][\p{L}\d_.-]+)+/gu) ?? [];
  const scopes = [...allow, ...fromBrief];
  const rules = listActiveRules(db, scopes).map(rule => '- ' + clip(rule.title, 150) + ': ' + clip(rule.body, 650));
  const sections = [section('Your task', taskLines, small ? 720 : 960), section('Owner rules', rules, small ? 650 : 960)];
  const matched = new Map();
  if (!small) {
    const tasks = taskBoard(db, { status: ACTIVE, include_done_limit: 0, lean: true }).tasks.filter(item => item.id !== taskId).slice(0, 12);
    sections.push(section('Project tasks', tasks.map(item => '- ' + item.id + ' | ' + (item.seat ?? 'unassigned') + ' | ' + item.status + ' | ' + item.title), 960));
    const history = [];
    const failures = relatedFailures(db, { task_id: taskId, files: scopes, limit: 2, code_fingerprint }).checks;
    const protectedIssues = protectedBugs(db, { files: scopes, limit: 2 }).bugs;
    history.push(...failures.map(formatBriefFailure));
    for (const bug of protectedIssues) history.push('- Fixed issue ' + bug.title + ' | ' + bug.protections.map(item => item.command).join(', '));
    for (const name of scopes.filter(file => !file.includes('*')).slice(0, 3)) {
      for (const change of fileHistory(db, { path: name, limit: 1, include_checks: false }).entries) {
        history.push('- ' + name + ' | ' + (change.commit_subject ?? change.change_kind));
      }
    }
    if (history.length < 3 && brief) {
      const query = brief.match(/[\p{L}\d_.-]{3,}/gu)?.slice(0, 2).join(' ');
      if (query) for (const item of search(db, { query, kinds: ['change', 'bug', 'timeline'], limit: 2 }).items) {
        if (item.task_id === taskId) continue;
        const line = '- ' + item.title + ' | ' + item.snippet;
        if (item.entity_type === 'timeline') matched.set(item.entity_id, line);
        history.push(line);
      }
    }
    sections.push(section('Related records', [...new Set(history)].slice(0, 5), 960));
  }
  const footer = 'Use my_task, task_board, memory_search or file_history for details.';
  const rendered = [...sections.filter(Boolean), footer].join('\n');
  const exclude = [...matched].filter(([, line]) => rendered.includes(line)).map(([id]) => id);
  sections.push(formatRecentRoleFindings(db, { exclude, maxBytes: budget - bytes(rendered) - 1 }));
  return contextResult('', sections, footer, budget);
}

const conversationLabels = { owner_ask: 'Owner', orchestrator_reply: 'Orchestrator', session_input: '输入（发送者未证实）' };

function recentConversation(dialogue, budget) {
  const heading = '## Recent conversation\n';
  const messages = [];
  let remaining = budget - bytes(heading);
  for (const row of dialogue) {
    const label = '### ' + conversationLabels[row.kind] + '\n';
    const room = remaining - bytes(label) - 1;
    if (room < 4) break;
    const body = clip(row.body, 900);
    if (messages.length && bytes(body) > room) break;
    const message = label + clip(body, room) + '\n';
    messages.push(message);
    remaining -= bytes(message);
  }
  return messages.reverse();
}

function handoffSection(title, lines, budget) {
  if (!lines.length || budget < 8) return null;
  const heading = '## ' + title + '\n';
  let remaining = budget - bytes(heading);
  const items = [];
  for (const line of lines) {
    if (remaining < 1) break;
    const text = prefixBytes(line + '\n', remaining);
    items.push(text);
    remaining -= bytes(text);
    if (text.length <= line.length) break;
  }
  if (items.length) items[items.length - 1] = items.at(-1).trimEnd() + '\n';
  return { title, head: prefixBytes(heading, budget).trimEnd() + '\n', items };
}

function handoffOpenBugs(db, { limit = 12 } = {}) {
  const candidates = db.prepare(`SELECT id,title,description,status,severity,updated_at FROM bugs
    WHERE status IN ('open','investigating')
      AND NOT EXISTS (SELECT 1 FROM bugs newer WHERE newer.supersedes_id=bugs.id)
    ORDER BY updated_at DESC,id DESC`).all();
  const anns = readAnnotations(db, 'bug', candidates.map(bug => bug.id), ['placeholder_bug', 'superseded', 'duplicate_of']);
  const valid = [];
  for (const bug of candidates) {
    const map = anns.get(bug.id);
    const placeholder = map?.get('placeholder_bug');
    if (placeholder && placeholder.updated_at >= bug.updated_at) {
      if (placeholder.status === 'active') continue;
    } else if (isPlaceholderBug(bug)) continue;
    const superseded = map?.get('superseded');
    if (superseded?.status === 'active' && superseded.updated_at >= bug.updated_at) continue;
    valid.push(bug);
  }
  const clusters = hasConsolidation(db) && valid.length
    ? listActiveDigests(db, { kinds: ['issue_cluster'], limit: 50 }).filter(d => d.meta.cluster_type === 'bug')
    : [];
  if (!clusters.length) return { bugs: valid.slice(0, limit), total: valid.length };
  const validById = new Map(valid.map(bug => [bug.id, bug]));
  const sourcesByDigest = digestSourcesMap(db, clusters.map(c => c.id), 'bug');
  const clusteredIds = new Set(), clusterItems = [];
  for (const cluster of clusters) {
    if (['fixed', 'verified', 'wontfix'].includes(cluster.meta.latest_status)) continue;
    const memberIds = (sourcesByDigest.get(cluster.id) || []).map(src => src.source_id);
    const activeMembers = memberIds.filter(id => validById.has(id));
    if (!activeMembers.length) continue;
    for (const id of memberIds) clusteredIds.add(id);
    const canonical = validById.get(cluster.meta.canonical_id) ?? validById.get(activeMembers[0]);
    clusterItems.push({
      id: cluster.id, title: canonical.title, status: cluster.meta.latest_status || canonical.status,
      severity: cluster.meta.severity || canonical.severity,
      occurrence_count: cluster.meta.occurrence_count || memberIds.length, cluster_id: cluster.id, is_cluster: true,
    });
  }
  const standalone = valid.filter(bug => {
    if (clusteredIds.has(bug.id)) return false;
    const dup = anns.get(bug.id)?.get('duplicate_of');
    return !(dup?.status === 'active' && (clusteredIds.has(dup.evidence_id) || validById.has(dup.evidence_id)));
  });
  const combined = [...clusterItems, ...standalone];
  return { bugs: combined.slice(0, limit), total: combined.length };
}

function handoffFailedChecks(db, { since = Date.now() - 7 * DAY, limit = 12, head } = {}) {
  const candidates = db.prepare(`SELECT rowid,id,command,source,status,summary,commit_sha,ci_run_id,ci_job_name,finished_at,recorded_at
    FROM checks WHERE status IN ('fail','error') AND recorded_at>=? ORDER BY recorded_at DESC,rowid DESC`).all(since);
  if (!candidates.length) return { checks: [], total: 0 };
  const ctx = createCheckEvaluationContext(db, { repoHead: head });
  const anns = readAnnotations(db, 'check', candidates.map(row => row.id), ['superseded', 'duplicate_of']);
  const surviving = [];
  for (const row of candidates) {
    if (row.source === 'ci_github' && !row.commit_sha) continue;
    const sup = anns.get(row.id)?.get('superseded');
    if (sup?.status === 'active' && (sup.repo_head == null || !ctx.repoHead || sup.repo_head === ctx.repoHead)) continue;
    if (supersededCheckVerdict(db, row, ctx)) continue;
    surviving.push(row);
  }
  const seenLocal = new Set(), deduped = [];
  for (const row of surviving) {
    if (row.source !== 'ci_github') {
      if (seenLocal.has(row.command)) continue;
      seenLocal.add(row.command);
    }
    deduped.push(row);
  }
  deduped.sort((left, right) => right.recorded_at - left.recorded_at || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0));
  const clusters = hasConsolidation(db) && surviving.length
    ? listActiveDigests(db, { kinds: ['issue_cluster'], limit: 50 }).filter(d => d.meta.cluster_type === 'check' && d.meta.latest_status !== 'pass')
    : [];
  if (!clusters.length) return { checks: deduped.slice(0, limit), total: deduped.length };
  const survivingById = new Map(surviving.map(row => [row.id, row]));
  const sourcesByDigest = digestSourcesMap(db, clusters.map(c => c.id), 'check');
  const coveredIds = new Set(), coveredKeys = new Set(), clusterItems = [];
  for (const cluster of clusters) {
    const memberIds = (sourcesByDigest.get(cluster.id) || []).filter(s => s.role !== 'invalidated_by').map(s => s.source_id);
    const activeMembers = memberIds.filter(id => survivingById.has(id));
    if (!activeMembers.length) continue;
    for (const id of memberIds) coveredIds.add(id);
    if (cluster.meta.command_key) coveredKeys.add(cluster.meta.command_key);
    const canonical = survivingById.get(cluster.meta.canonical_id) ?? survivingById.get(activeMembers[0]);
    clusterItems.push({
      id: cluster.id, command: cluster.meta.command || canonical.command,
      summary: cluster.meta.error_head || canonical.summary || '',
      recorded_at: cluster.meta.last_at ?? canonical.recorded_at,
      occurrence_count: cluster.meta.occurrence_count || memberIds.length,
      latest_status: cluster.meta.latest_status || canonical.status, cluster_id: cluster.id, is_cluster: true,
    });
  }
  const standalone = deduped.filter(row => !coveredIds.has(row.id) && !coveredKeys.has(normalizeCommandKey(row.command)));
  const combined = [...clusterItems, ...standalone];
  return { checks: combined.slice(0, limit), total: combined.length };
}

function formatTopicConclusion(digest) {
  const meta = digest.meta || {};
  const parts = [clip(digest.title, 100)];
  if (meta.latest_task?.status) parts.push(`[${meta.latest_task.status}]`);
  if (meta.latest_check?.status) parts.push(`check:${meta.latest_check.status}`);
  if (meta.latest_commit?.commit_sha) parts.push(`commit:${meta.latest_commit.commit_sha.slice(0, 8)}`);
  const finding = meta.recent_findings?.[0]?.summary;
  if (finding) parts.push(clip(finding, 90));
  const suffix = ` (${digest.source_count} sources)`;
  const bodyMax = Math.max(20, 280 - 2 - bytes(suffix));
  return '- ' + clip(parts.join(' | '), bodyMax) + suffix;
}

function formatHandoffBug(bug) {
  return '- ' + clip(bug.title) + ' | ' + bug.severity
    + (bug.is_cluster ? ` (${bug.occurrence_count}x, ${bug.status})` : '');
}

function formatHandoffCheck(check) {
  return '- ' + clip(check.command) + ' | ' + clip(check.summary)
    + (check.is_cluster ? ` (${check.occurrence_count}x, ${check.latest_status})` : '');
}

function formatPeriodSummaries(summaries, budget) {
  const label = '### Earlier conversation summaries\n';
  let remaining = budget - bytes(label);
  if (remaining < 16) return '';
  const blocks = [];
  for (const digest of summaries) {
    const head = `- ${digest.title}: `;
    const line = head + clip(digest.body.replace(/\s+/g, ' ').trim(), Math.min(360, remaining - bytes(head) - 1)) + '\n';
    if (bytes(line) > remaining) break;
    blocks.push(line);
    remaining -= bytes(line);
  }
  return blocks.length ? label + blocks.join('') : '';
}

function buildConversationMessages(db, dialogue, budget) {
  const summaries = hasConsolidation(db) ? listActiveDigests(db, { kinds: ['period_summary'], limit: 6 }) : [];
  if (!summaries.length) return recentConversation(dialogue, budget);
  const sourcesByDigest = digestSourcesMap(db, summaries.map(s => s.id), 'timeline');
  const coveredTimelineIds = new Set();
  for (const list of sourcesByDigest.values()) for (const src of list) coveredTimelineIds.add(src.source_id);
  const uncovered = dialogue.filter(row => !coveredTimelineIds.has(row.id));
  const hadCovered = uncovered.length < dialogue.length;
  const recentRaw = recentConversation(uncovered, budget);
  const truncatedRecent = recentRaw.length < uncovered.length;
  if (!hadCovered && !truncatedRecent && dialogue.length < 12) return recentRaw;
  const summaryCap = uncovered.length ? Math.min(1536, Math.floor((budget - bytes('## Recent conversation\n')) * 0.35))
    : budget - bytes('## Recent conversation\n');
  const summaryBlock = formatPeriodSummaries(summaries, summaryCap);
  if (!summaryBlock) return recentConversation(dialogue, budget);
  const verbatim = uncovered.length ? recentConversation(uncovered, budget - bytes(summaryBlock)) : [];
  return [summaryBlock, ...verbatim];
}

function formatOwnerExtraction(row) {
  const label = EXTRACTION_CATEGORY_LABEL[row.category] ?? '决定';
  const prefix = `- [${label}] `;
  const mid = ' — 原话：「';
  const suffix = `」(${formatDate(row.source_at ?? row.created_at ?? row.updated_at)}, ${clip(flatText(row.source_id), 48)})`;
  const summary = flatText(row.summary), quote = flatText(row.verbatim_quote);
  const avail = Math.max(8, EXTRACTION_LINE_MAX - bytes(prefix) - bytes(mid) - bytes(suffix));
  const sumBytes = bytes(summary), quoteBytes = bytes(quote);
  let sumCap = sumBytes, quoteCap = quoteBytes;
  if (sumBytes + quoteBytes > avail) {
    const half = Math.floor(avail / 2);
    if (sumBytes <= half) quoteCap = avail - sumBytes;
    else if (quoteBytes <= half) sumCap = avail - quoteBytes;
    else { sumCap = Math.max(4, Math.floor(avail * 0.48)); quoteCap = Math.max(4, avail - sumCap); }
  }
  return `${prefix}${clip(summary, sumCap)}${mid}${clip(quote, quoteCap)}${suffix}`;
}

function formatCommitment(row) {
  const meta = json(row.meta_json, {});
  const explicit = [meta?.when, meta?.due, meta?.due_when, meta?.deadline, meta?.fulfill_when, meta?.trigger]
    .find(v => typeof v === 'string' && v.trim());
  const when = explicit ? flatText(explicit)
    : Number.isSafeInteger(row.expires_at) ? 'due ' + formatDate(row.expires_at)
    : typeof row.ttl_policy === 'string' && row.ttl_policy.trim() ? flatText(row.ttl_policy)
    : formatDate(row.source_at ?? row.created_at ?? row.updated_at);
  const suffix = ` (${clip(when, 48)}, ${clip(flatText(row.source_id), 48)})`;
  return '- ' + clip(flatText(row.summary), Math.max(8, EXTRACTION_LINE_MAX - 2 - bytes(suffix))) + suffix;
}

function handoffActiveScope(db) {
  const tasks = db.prepare(
    `SELECT id,seat,allow_globs_json,description FROM tasks WHERE archived=0 AND status IN (${placeholders(ACTIVE)})`,
  ).all(...ACTIVE);
  const seats = new Set(tasks.map(task => task.seat).filter(Boolean));
  const paths = new Set();
  const addPaths = list => { for (const item of list) { const p = pathOf(item); if (p) paths.add(p); } };
  for (const task of tasks) {
    addPaths(json(task.allow_globs_json, []));
    addPaths((task.description || '').match(/[\p{L}\d_.-]+(?:[/\\][\p{L}\d_.-]+)+/gu) ?? []);
  }
  for (const row of db.prepare('SELECT allow_globs_json,seat FROM runs WHERE ended_at IS NULL').all()) {
    if (row.seat) seats.add(row.seat);
    addPaths(json(row.allow_globs_json, []));
  }
  for (const row of db.prepare(
    'SELECT f.file_path FROM change_files f JOIN changes c ON c.id=f.change_id ORDER BY c.recorded_at DESC,c.rowid DESC LIMIT 40',
  ).all()) addPaths([row.file_path]);
  return { seats, paths: [...paths] };
}

function handoffOwnerExtractions(db, { limit = 50, now = Date.now() } = {}) {
  if (!hasExtractions(db)) return { lines: [], total: 0 };
  const rows = db.prepare(`SELECT id,category,scope_type,scope_seat,scope_paths_json,summary,verbatim_quote,
      source_id,source_at,updated_at,created_at
    FROM memory_extractions
    WHERE status='active' AND authority='owner_said'
      AND category IN ('owner_requirement','owner_decision','owner_correction')
      AND (expires_at IS NULL OR expires_at>?)`).all(now);
  if (!rows.length) return { lines: [], total: 0 };
  const { seats, paths: activePaths } = handoffActiveScope(db);
  const rank = row => {
    if (row.scope_type === 'project' || row.scope_type === 'workflow') return row.category === 'owner_decision' ? 3 : 4;
    if (row.scope_type === 'module') return pathMatchKind(json(row.scope_paths_json, []).map(pathOf).filter(Boolean), activePaths) ? 2 : 1;
    return row.scope_seat && seats.has(row.scope_seat) ? 2 : 1;
  };
  const catRank = { owner_correction: 3, owner_requirement: 2, owner_decision: 1 };
  rows.sort((a, b) => rank(b) - rank(a) || (catRank[b.category] ?? 0) - (catRank[a.category] ?? 0)
    || (b.source_at ?? b.updated_at ?? 0) - (a.source_at ?? a.updated_at ?? 0)
    || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return { lines: rows.slice(0, limit).map(formatOwnerExtraction), total: rows.length };
}

function handoffCommitments(db, { limit = 5, now = Date.now() } = {}) {
  if (!hasExtractions(db)) return { lines: [], total: 0 };
  const rows = db.prepare(`SELECT id,authority,summary,source_id,source_at,meta_json,ttl_policy,expires_at,updated_at,created_at
    FROM memory_extractions
    WHERE status='active' AND category='open_commitment' AND (expires_at IS NULL OR expires_at>?)
    ORDER BY coalesce(source_at,updated_at,created_at) DESC,updated_at DESC,id DESC`).all(now);
  return rows.length ? { lines: rows.slice(0, limit).map(formatCommitment), total: rows.length } : { lines: [], total: 0 };
}

function fitSectionLines(title, lines, budget) {
  let left = budget - bytes('## ' + title + '\n');
  const kept = [];
  for (const line of lines) {
    const need = bytes(line) + 1;
    if (need > left) break;
    kept.push(line);
    left -= need;
  }
  return kept;
}

function buildHandoffContext(db, { folderLabel = '', maxBytes = 16 * 1024, structured = false } = {}) {
  const budget = Math.max(0, limitOf(maxBytes, 16 * 1024, 16 * 1024, 0) - 3);
  const rules = listActiveRules(db);
  const board = taskBoard(db, {
    status: [...ACTIVE, 'verified', 'accepted'], include_done_limit: 5, lean: true,
    exclude_stale_waiting: true, exclude_settled: true,
  });
  const { bugs } = handoffOpenBugs(db);
  const { checks } = handoffFailedChecks(db);
  const { lines: ownerExtractions } = handoffOwnerExtractions(db);
  const { lines: commitments } = handoffCommitments(db);
  const topics = listActiveDigests(db, { kinds: ['topic_summary'], limit: 12 });
  const pendingCandidates = countPendingRuleCandidates(db);
  const kinds = Object.keys(conversationLabels);
  const dialogue = db.prepare(`SELECT id,kind,body,occurred_at FROM timeline WHERE kind IN (${placeholders(kinds)}) ORDER BY occurred_at DESC,seq DESC LIMIT 12`)
    .all(...kinds);
  const hasPeriods = hasConsolidation(db) && listActiveDigests(db, { kinds: ['period_summary'], limit: 1 }).length > 0;
  if (!(rules.length || ownerExtractions.length || commitments.length || board.tasks.length || bugs.length
    || checks.length || dialogue.length || topics.length || pendingCandidates || hasPeriods || board.omitted_annotated)) {
    return { markdown: '', bytes: 0, empty: true };
  }

  const header = '# Project memory for ' + clip(folderLabel, 240) + '\n';
  const footer = 'Use memory_search, task_board or file_history for details.';
  let remaining = budget - bytes(header) - bytes(footer) - 1;
  const messages = buildConversationMessages(db, dialogue, Math.min(6 * 1024 - 380, remaining - 1));
  const recentHead = '## Recent conversation\n';
  const recent = messages.length ? recentHead + messages.join('') : '';
  if (recent) remaining -= bytes(recent) + 1;
  const taskLines = board.tasks.map(task => '- ' + task.id + ' | ' + task.status + ' | ' + task.title);
  if (board.omitted_annotated > 0) {
    const visibleTotal = Object.values(board.counts).reduce((sum, count) => sum + count, 0);
    const omittedTotal = board.omitted_annotated + Math.max(0, visibleTotal - board.tasks.length);
    taskLines.push(`- (${omittedTotal} omitted; use task_board for details)`);
  }
  const summaries = [
    ['Owner rules', rules.map(rule => '- ' + clip(rule.title, 160) + ': ' + clip(rule.body, 1000)), 3 * 1024 - 32, false],
    ...(ownerExtractions.length ? [['Owner decisions & requirements (extracted)', ownerExtractions, 2 * 1024, true]] : []),
    ...(commitments.length ? [['Open commitments', commitments, 1024, true]] : []),
    ...(pendingCandidates > 0 ? [['Candidate rules', [`- ${pendingCandidates} 条候选规则待主人确认`], 256, false]] : []),
    ...(topics.length ? [['Key conclusions', topics.map(formatTopicConclusion), 2 * 1024 - 32, false]] : []),
    ['Tasks', taskLines, 4 * 1024 - 32, false],
    ['Open issues and failed checks', [...bugs.map(formatHandoffBug), ...checks.map(formatHandoffCheck)], 3 * 1024 - 32, false],
  ];
  const sections = [];
  for (const [title, lines, cap, wholeLines] of summaries) {
    const sectionBudget = Math.min(cap, remaining - 2);
    const chosen = wholeLines ? fitSectionLines(title, lines, sectionBudget) : lines;
    const part = structured ? handoffSection(title, chosen, sectionBudget) : section(title, chosen, sectionBudget);
    if (!part) continue;
    sections.push(part);
    remaining -= bytes(structured ? part.head + part.items.join('') : part) + 1;
  }
  if (structured) {
    if (recent) sections.push({ title: 'Recent conversation', head: recentHead, items: messages });
    return { header, sections, empty: false };
  }
  return { ...contextResult(header, [...sections, recent], footer, budget), empty: false };
}

function listRunFacts(db, { runId, sessionId, messageIds, types, limit } = {}) {
  if (isUnavailable(db) || db.readOnly && !hasRunFacts(db)) return [];
  const choices = [], args = [];
  if (typeof runId === 'string' && runId) { choices.push('run_id=?'); args.push(runId); }
  if (typeof sessionId === 'string' && sessionId) {
    // A control can precede session confirmation. Old facts can also outlive the corresponding run row.
    choices.push('run_id IN (SELECT id FROM runs WHERE provider_session_id=? UNION SELECT run_id FROM run_facts WHERE provider_session_id=?)');
    args.push(sessionId, sessionId);
  }
  const messages = Array.isArray(messageIds) ? messageIds.filter(id => typeof id === 'string' && id.trim()) : [];
  if (messages.length) {
    choices.push('message_id IN (SELECT value FROM json_each(?))');
    args.push(JSON.stringify(messages));
  }
  if (!choices.length) return [];
  let where = '(' + choices.join(' OR ') + ')';
  if (Array.isArray(types)) {
    const selected = runFactTypes.filter(type => types.includes(type));
    if (!selected.length) return [];
    where += ' AND type IN (' + placeholders(selected) + ')';
    args.push(...selected);
  }
  return db.prepare('SELECT fact_json FROM run_facts WHERE ' + where + ' ORDER BY occurred_at,rowid LIMIT ?')
    .all(...args, Number.isSafeInteger(limit) && limit >= 0 ? limit : -1).map(row => JSON.parse(row.fact_json));
}

function listWorkerSessions(db, { agent } = {}) {
  if (isUnavailable(db) || typeof agent !== 'string' || !agent) return [];
  return db.prepare("SELECT DISTINCT provider_session_id FROM runs WHERE agent=? AND provider_session_id<>'' ORDER BY provider_session_id")
    .all(agent).map(row => row.provider_session_id);
}

const END_STATES = { exit: 'done', killed: 'stopped', superseded: 'stopped' };

// What a finished run left: the files of its own diff and, per check command, whether its latest result passed.
function runResult(db, runId) {
  const edited = db.prepare("SELECT count(DISTINCT f.file_path) AS n FROM changes c JOIN change_files f ON f.change_id=c.id WHERE c.run_id=? AND c.change_kind='worker_diff'")
    .get(runId).n;
  const latest = db.prepare(`SELECT status FROM (SELECT status, row_number() OVER (PARTITION BY command ORDER BY recorded_at DESC, rowid DESC) AS n
    FROM checks WHERE run_id=? AND status IN ('pass','fail','error')) WHERE n=1`).all(runId);
  const passed = latest.filter(row => row.status === 'pass').length;
  return { edited, checks: { passed, failed: latest.length - passed } };
}

// Why a run shows no steps: it predates keeping them in this database, or it has not started yet.
function missingSteps(db, run, kept) {
  const since = kept ? db.prepare('SELECT at FROM run_steps_since WHERE id=1').get()?.at : null;
  if (run.origin_source !== 'live' || since == null || run.started_at < since) return 'not-kept';
  return run.ended_at == null && run.confirmed_at == null ? 'not-started' : null;
}

// One run for the member window: its record, its steps and their progress, worked out by run-steps.mjs. Null for an unknown id.
function runView(db, runId) {
  if (typeof runId !== 'string' || !runId) return null;
  const run = db.prepare('SELECT r.*, t.title, t.status AS task_status FROM runs r JOIN tasks t ON t.id=r.task_id WHERE r.id=?').get(runId);
  if (!run) return null;
  const kept = hasRunSteps(db), steps = kept ? readRunSteps(db, runId) : [];
  const head = kept ? db.prepare('SELECT revision, omitted FROM run_step_heads WHERE run_id=?').get(runId) : null;
  const ended = run.ended_at != null;
  const asking = steps.some(step => step.act === 'ask' && step.status === 'running');
  const state = ended ? END_STATES[run.end_reason] ?? 'failed'
    : run.confirmed_at == null ? 'starting' : asking || run.task_status === 'waiting' ? 'waiting' : 'running';
  const result = ended ? runResult(db, runId) : null;
  const { progressOf } = runSteps();
  return {
    runId, seat: run.seat, title: run.title, agent: run.agent, model: run.observed_model === 'unreported' ? run.requested_model : run.observed_model,
    state, failure: state === 'failed' ? { reason: run.end_reason ?? 'unknown', detail: null } : null, startedAt: run.started_at, endedAt: run.ended_at,
    steps, progress: progressOf(steps, { live: !ended, failed: state === 'failed' || state === 'stopped', result }), report: run.answer_text, result,
    missing: steps.length ? null : missingSteps(db, run, kept), revision: head?.revision ?? 0, omitted: head?.omitted ?? 0,
  };
}

const reads = {
  search, getEntry, getMyTask, taskBoard, fileHistory, listActiveRules, buildBriefContext, buildHandoffContext,
  findCheckResult, recentFailedChecks: relatedFailures, protectedBugs, listRunFacts, listWorkerSessions, formatRecentRoleFindings, runView,
  listActiveDigests, listRelevantExtractions, readAnnotations, countPendingRuleCandidates,
};

function createMemoryReader(db) {
  return Object.fromEntries(Object.entries(reads).map(([name, read]) => [name, (...args) => {
    if (isUnavailable(db)) return { available: false, reason: db?.reason ?? 'memory_db_unavailable' };
    try { return read(db, ...args); } catch (error) {
      if (!isStorageError(error)) throw error;
      const reason = isCorruption(error) ? 'memory_db_corrupt' : 'memory_db_unavailable';
      if (isCorruption(error)) Object.assign(db, { available: false, reason, error });
      return { available: false, reason };
    }
  }]));
}

module.exports = {
  createMemoryReader, codeFingerprint, formatBriefFailure, formatTopicConclusion, handoffCommitments, handoffFailedChecks,
  handoffOpenBugs, handoffOwnerExtractions, listActiveDigests, listRelevantExtractions, readAnnotations,
  countPendingRuleCandidates, listRunFacts, listWorkerSessions, runView,
};
