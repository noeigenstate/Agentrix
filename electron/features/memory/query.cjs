const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { globRegExp } = require('../../boundaries.cjs');
const {
  bytes, getRow, gitExecEnv, hasRunFacts, hasRunSteps, hasStageMarks, hasTeamEntries, isCorruption,
  isStorageError, isUnavailable, prefixBytes, rowStatement, timelineId,
} = require('./db.cjs');
const { briefPaths, pathOf, scopesIntersect } = require('./path-scopes.cjs');
const { teamBrief, teamEntries, visibleEntry, visibleEntryIds } = require('./team-projection.cjs');
const { entryPlaces, isConstraintCheck, isNumber, outdatedContracts } = require('./team-evidence.cjs');
const { gateFactTypes, readRunSteps, runFactTypes, runSteps } = require('./write.cjs');
const {
  createCheckEvaluationContext, isPlaceholderBug, isSettledTask, isStaleWaitingTask, supersededCheckVerdict,
} = require('./predicates.cjs');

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

function filterSeat(seat, filters, values) {
  if (seat == null) return;
  values.push(seat);
  if (seat.includes('#')) return filters.push('seat=?');
  filters.push("(seat=? OR (seat GLOB '*#[2-9]' AND substr(seat,1,length(seat)-2)=?))");
  values.push(seat);
}

function scopesOf(files) {
  return (files || []).map(pathOf).filter(Boolean).map(file => file.includes('*')
    ? globRegExp(file) : { test: name => name === file || name.startsWith(file + '/') });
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

// Every version of every owner rule, newest first, with the status it has now: a version a later one replaced reads superseded.
// A revoked version says the reason the owner gave: revokeRule keeps it as the body of the owner's timeline decision
// named after the proof of that revocation, which the version stores as its confirmation.
function listRules(db) {
  return db.prepare(
    "SELECT r.*, MAX(r.version) OVER (PARTITION BY r.rule_key) AS latest,"
    + " CASE WHEN r.status='revoked' THEN t.body ELSE NULL END AS revoked_reason"
    + " FROM rules r LEFT JOIN timeline t ON r.status='revoked' AND t.id='rule-revoked:'||r.confirm_evidence AND t.speaker_kind='owner'"
    + ' ORDER BY r.created_at DESC,r.version DESC,r.id',
  ).all().map(row => ({
    id: row.id, key: row.rule_key, version: row.version, status: row.version < row.latest && row.status !== 'proposed' ? 'superseded' : row.status,
    scope: row.scope, scopePaths: json(row.scope_paths_json), title: row.title, body: row.body, createdAt: row.created_at, confirmedAt: row.confirmed_at,
    reason: row.status === 'revoked' ? row.revoked_reason ?? null : null,
  }));
}

function listUsedSeats(db) {
  return db.prepare("SELECT DISTINCT CASE WHEN seat GLOB '*#[2-9]' THEN substr(seat,1,length(seat)-2) ELSE seat END AS seat "
    + 'FROM runs WHERE seat IS NOT NULL AND started_at IS NOT NULL ORDER BY seat').all().map(row => row.seat);
}

// A memory entry's status is its state and its model its author's. A file an older release wrote has no such table until a writable open.
const entryColumn = (db, column) => hasTeamEntries(db) ? ` WHEN 'entry' THEN (SELECT ${column} FROM team_entries WHERE id=entity_id)` : '';
const searchStatus = db => "CASE entity_type WHEN 'task' THEN (SELECT status FROM tasks WHERE id=entity_id)"
  + " WHEN 'run' THEN (SELECT status FROM tasks WHERE id=search_index.task_id) WHEN 'check' THEN (SELECT status FROM checks WHERE id=entity_id)"
  + " WHEN 'bug' THEN (SELECT status FROM bugs WHERE id=entity_id) WHEN 'rule' THEN (SELECT status FROM rules WHERE id=entity_id)"
  + entryColumn(db, 'state') + ' END';
const searchModel = db => "CASE entity_type WHEN 'run' THEN (SELECT observed_model FROM runs WHERE id=entity_id)"
  + " WHEN 'change' THEN (SELECT model FROM changes WHERE id=entity_id) WHEN 'timeline' THEN (SELECT speaker_model FROM timeline WHERE id=entity_id)"
  + " WHEN 'check' THEN (SELECT coalesce(c.actor_model,r.observed_model) FROM checks c LEFT JOIN runs r ON r.id=c.run_id WHERE c.id=entity_id)"
  + " WHEN 'bug' THEN (SELECT found_by_model FROM bugs WHERE id=entity_id)" + entryColumn(db, 'author_model') + ' END';

const escapeLike = value => value.replace(/[\\%_]/g, '\\$&');
// viewer names the reader for team memory (team-projection.cjs): a search returns only the entries that reader may see,
// and none when no reader is named.
function search(db, args = {}, viewer = null) {
  const started = performance.now(), max = limitOf(args.limit, 10, 30);
  const offset = limitOf(args.offset, 0, Number.MAX_SAFE_INTEGER, 0);
  const terms = String(args.query ?? '').trim().split(/\s+/).filter(Boolean);
  const fts = terms.length > 0 && terms.every(term => [...term].length >= 3);
  const mode = fts ? 'fts5' : 'like_fallback';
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
  if (args.kinds?.length) {
    where.push('entity_type IN (' + placeholders(args.kinds) + ')');
    values.push(...args.kinds);
  }
  if (!args.kinds?.length || args.kinds.includes('entry')) {
    where.push("(entity_type<>'entry' OR entity_id IN (SELECT value FROM json_each(?)))");
    values.push(JSON.stringify(visibleEntryIds(db, viewer)));
  }
  filterSeat(args.seat, where, values);
  if (args.since_ms != null) { where.push('occurred_at>=?'); values.push(args.since_ms); }
  if (args.status != null) { where.push(searchStatus(db) + '=?'); values.push(args.status); }
  if (args.file != null) {
    const file = pathOf(args.file);
    if (!file) return { mode, took_ms: performance.now() - started, items: [], has_more: false };
    where.push('EXISTS(SELECT 1 FROM json_each(search_index.paths) WHERE ' + pathSql('value') + ')');
    values.push(...pathBounds(file));
  }
  const filter = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const snippet = fts ? "snippet(search_index,6,'','','…',36)" : 'substr(body,max(1,instr(lower(body),lower(?))-32),260)';
  const columns = 'entity_type,entity_id,task_id,seat,' + searchModel(db) + ' AS model,occurred_at,substr(title,1,260) AS title,'
    + snippet + ' AS snippet,paths';
  const source = fts ? 'search_index' : 'search_keys AS search_index';
  const order = fts ? 'rank,occurred_at DESC,search_index.rowid DESC' : 'occurred_at DESC,search_index.id DESC';
  const rows = db.prepare('SELECT ' + columns + ' FROM ' + source + filter + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?')
    .all(...(fts ? [] : [terms[0] ?? '']), ...values, max + 1, offset);
  const shown = rows.slice(0, max), entries = shown.filter(item => item.entity_type === 'entry').map(item => item.entity_id);
  const places = entries.length ? entryPlaces(db, entries) : null;
  const items = shown.map(item => {
    const result = { ...item, ...(item.entity_type === 'entry' && { place: places.get(item.entity_id) }),
      title: clip(item.title), snippet: clip(item.snippet, 400), paths: json(item.paths).slice(0, 20) };
    while (result.paths.length && sizeOf(result) > RESPONSE_BYTES - 256) result.paths.pop();
    return result;
  });
  return resultList({ mode, took_ms: performance.now() - started, items, has_more: rows.length > max }, 'items');
}

function entryData(db, type, id, viewer) {
  if (type === 'entry') return visibleEntry(db, viewer, id);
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

// A memory entry the viewer may not see reads as absent, like an id that names nothing.
function getEntry(db, { entity_type, entity_id, byte_offset = 0 }, viewer = null) {
  if (!Object.hasOwn(tables, entity_type) && entity_type !== 'entry'
    || typeof entity_id !== 'string' || !Number.isSafeInteger(byte_offset) || byte_offset < 0) return null;
  const data = entryData(db, entity_type, entity_id, viewer);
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

// Tasks a board for a new lead leaves out, decided from the rows as they are now (predicates.cjs).
function excludedBoardTasks(db, baseWhere, baseValues, { excludeStaleWaiting, excludeSettled }) {
  const candidates = db.prepare('SELECT id,status,updated_at FROM tasks' + baseWhere).all(...baseValues);
  const now = Date.now(), unblocked = { hasActiveRun: false, hasOpenBug: false, hasOpenChild: false, now };
  // Only a waiting task or one old and closed enough to settle can leave the board; without one nothing else is read.
  const staleCandidates = excludeStaleWaiting && candidates.some(row => isStaleWaitingTask(row, false));
  const settleCandidates = excludeSettled && candidates.some(row => isSettledTask(row, unblocked));
  if (!staleCandidates && !settleCandidates) return [];
  const taskIds = sql => new Set(db.prepare(sql).all().map(row => row.id));
  const active = taskIds('SELECT DISTINCT task_id AS id FROM runs WHERE ended_at IS NULL');
  const openBugs = settleCandidates ? taskIds(`SELECT introduced_by_task_id AS id FROM bugs WHERE status IN ('open','investigating')
    UNION SELECT fixed_by_task_id FROM bugs WHERE status IN ('open','investigating')`) : new Set();
  const openChildren = settleCandidates ? taskIds(`SELECT DISTINCT parent_task_id AS id FROM tasks
    WHERE status NOT IN ('handed_back','verified','accepted','failed','cancelled')`) : new Set();
  return candidates.filter(row => {
    const hasActiveRun = active.has(row.id);
    return excludeStaleWaiting && isStaleWaitingTask(row, hasActiveRun) || excludeSettled && isSettledTask(row, {
      hasActiveRun, hasOpenBug: openBugs.has(row.id), hasOpenChild: openChildren.has(row.id), now,
    });
  }).map(row => row.id);
}

function taskBoard(db, args = {}) {
  const filters = [], values = [];
  if (!args.include_archived) filters.push('archived=0');
  if (args.status?.length) { filters.push('status IN (' + placeholders(args.status) + ')'); values.push(...args.status); }
  if (args.parent_task_id != null) { filters.push('parent_task_id=?'); values.push(args.parent_task_id); }
  filterSeat(args.seat, filters, values);
  let omitted = 0;
  if (args.exclude_stale_waiting || args.exclude_settled) {
    const baseWhere = filters.length ? ' WHERE ' + filters.join(' AND ') : '';
    const excluded = excludedBoardTasks(db, baseWhere, values, {
      excludeStaleWaiting: Boolean(args.exclude_stale_waiting), excludeSettled: Boolean(args.exclude_settled),
    });
    omitted = excluded.length;
    if (omitted) {
      filters.push('id NOT IN (SELECT value FROM json_each(?))');
      values.push(JSON.stringify(excluded));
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
  return omitted ? { ...result, omitted } : result;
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
    run: { id: run.id, seat: run.seat, agent: run.agent, model: run.observed_model, started_at: run.started_at, ended_at: run.ended_at,
      ...(run.provider_session_id != null && { provider_session_id: run.provider_session_id }) },
  };
  return resultList(resultList(result, 'depends_on'), 'allow');
}

function fileHistory(db, args = {}) {
  const max = limitOf(args.limit, 15, 50), filters = [], values = [];
  const offset = limitOf(args.offset, 0, Number.MAX_SAFE_INTEGER, 0);
  let fileBounds = [];
  if (args.path != null) {
    const file = pathOf(args.path);
    if (!file) return { entries: [], has_more: false, next_offset: null };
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
  const result = resultList({ entries, has_more, next_offset: has_more ? offset + entries.length : null }, 'entries');
  if (result.has_more) result.next_offset = offset + result.entries.length;
  return result;
}

// The time a bounded budget has left for one Git call. A Git call that outlasts it ends, so maxMs bounds Git too.
const gitTimeout = budget => Number.isFinite(budget?.maxMs) ? Math.max(1, Math.ceil(budget.maxMs - (Date.now() - budget.startedAt))) : undefined;

function fingerprintGit(cwd, args, budget) {
  return execFileSync('git', args, {
    cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: gitTimeout(budget),
    env: gitExecEnv(),
  });
}

function gitNames(buffer) {
  const names = buffer.toString('utf8');
  if (!Buffer.from(names).equals(buffer)) throw new Error('Unsupported Git filename encoding');
  return names.split('\0').filter(Boolean);
}

// Agentrix's own project folder (memory database, write queue) is never code.
const isInternalPath = file => file === '.agentrix' || file.startsWith('.agentrix/');

function fingerprintFiles(root, budget) {
  const files = new Map();
  const records = gitNames(fingerprintGit(root, ['ls-files', '-t', '--stage', '--cached', '--others', '--exclude-standard', '-z'], budget));
  for (const record of records) {
    if (record.startsWith('? ')) {
      const file = record.slice(2).replace(/\/$/, '');
      if (!isInternalPath(file) && !files.has(file)) files.set(file, {});
      continue;
    }
    const end = record.indexOf('\t');
    const [mode, object, stage] = record.slice(2, end).split(' ');
    if (stage !== '0') throw new Error('Unmerged code state');
    if (!isInternalPath(record.slice(end + 1))) files.set(record.slice(end + 1), { mode, object });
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

// Charges a file's size before it is read, so a spent budget never reads the file.
function spendBudget(budget, bytes) {
  budget.bytes += bytes;
  if (budget.bytes > budget.maxBytes || Date.now() - budget.startedAt > budget.maxMs) throw new Error('Code state budget exceeded');
}

const sameStat = (a, b) => a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size
  && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

// The digest of each regular file read in the last fingerprint of a tree, reused while the file's identity, size, times
// and Git mode are unchanged. A file modified within RACY_NS of its read can change again in the same clock tick without
// changing its times, so it is never reused (Git's racy-clean rule). Every file is still listed, checked and charged.
const RACY_NS = 2_000_000_000n, FINGERPRINT_TREES = 8;
const fileDigests = new Map();

function fingerprintFile(absolute, stat, indexed, budget) {
  spendBudget(budget, Number(stat.size));
  const known = budget.known.get(absolute);
  if (known && known.mode === indexed.mode && sameStat(known.stat, stat)) {
    budget.seen.set(absolute, known);
    return known.part;
  }
  const readAt = BigInt(Date.now()) * 1_000_000n;
  const executable = process.platform === 'win32' ? indexed.mode === '100755' : (stat.mode & 0o111n) !== 0n;
  const part = [executable ? 'executable' : 'regular', digestFile(absolute, stat)];
  if (stat.mtimeNs < readAt - RACY_NS && stat.ctimeNs < readAt - RACY_NS) budget.seen.set(absolute, { mode: indexed.mode, stat, part });
  return part;
}

function fingerprintItem(root, file, indexed, budget) {
  const absolute = path.join(root, file);
  const stat = fs.lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
  if (!stat) return ['missing', null];
  let part;
  if (stat.isDirectory()) part = fingerprintDirectory(absolute, indexed, budget);
  else if (stat.isSymbolicLink()) part = ['symlink', fs.readlinkSync(absolute, { encoding: 'buffer' }).toString('hex')];
  else if (stat.isFile()) part = fingerprintFile(absolute, stat, indexed, budget);
  else throw new Error('Unsupported working-tree entry');
  if (!sameStat(fs.lstatSync(absolute, { bigint: true }), stat)) throw new Error('A file changed while reading the code state');
  return part;
}

const gitRootOf = (cwd, budget) => fingerprintGit(cwd, ['rev-parse', '--show-toplevel'], budget).toString('utf8').replace(/\r?\n$/, '');

function fingerprintDirectory(absolute, indexed, budget) {
  const submodule = indexed.mode === '160000';
  if (indexed.mode && !submodule) throw new Error('Unsupported working-tree entry');
  const checkout = fs.lstatSync(path.join(absolute, '.git'), { throwIfNoEntry: false });
  if (!checkout && submodule) return ['submodule', 'gitlink:' + indexed.object];
  const root = checkout && gitRootOf(absolute, budget);
  if (!root || path.relative(fs.realpathSync.native(absolute), fs.realpathSync.native(root))) {
    throw new Error('Unsupported working-tree directory');
  }
  return [submodule ? 'submodule' : 'nested-repository', treeFingerprint(root, budget)];
}

function treeFingerprint(root, budget) {
  const files = fingerprintFiles(root, budget);
  const digest = createHash('sha256');
  for (const file of [...files.keys()].sort()) {
    spendBudget(budget, 0);
    digest.update(JSON.stringify([file, ...fingerprintItem(root, file, files.get(file), budget)]) + '\n');
  }
  return 'sha256-v1:' + digest.digest('hex');
}

// options.maxMs and options.maxBytes bound the work (unbounded by default); past either the code state is unknown (null).
function codeFingerprint(cwd, gitRoot, { maxMs = Infinity, maxBytes = Infinity } = {}) {
  try {
    if (!cwd || /^ssh:\/\//.test(cwd)) return null;
    const budget = { maxMs, maxBytes, bytes: 0, startedAt: Date.now(), seen: new Map() };
    const root = gitRoot ?? gitRootOf(cwd, budget);
    budget.known = fileDigests.get(root) ?? new Map();
    const fingerprint = treeFingerprint(root, budget);
    // Only the files of this tree as it is now are kept; the least recently read trees go first.
    fileDigests.delete(root);
    fileDigests.set(root, budget.seen);
    if (fileDigests.size > FINGERPRINT_TREES) fileDigests.delete(fileDigests.keys().next().value);
    return fingerprint;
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

function relatedFilePatterns(db, taskId, args) {
  const task = getRow(db, 'tasks', taskId);
  const supplied = args.files ?? args.paths ?? args.allow ?? args.allow_globs ?? [];
  const taskFiles = task ? db.prepare(
    'SELECT f.file_path FROM change_files f JOIN changes h ON h.id=f.change_id WHERE h.task_id=?'
    + ' UNION SELECT f.file_path FROM change_files f JOIN change_tasks l ON l.change_id=f.change_id WHERE l.task_id=?'
    + ' UNION SELECT f.file_path FROM check_files f JOIN checks c ON c.id=f.check_id LEFT JOIN runs r ON r.id=c.run_id WHERE c.task_id=? OR r.task_id=?',
  ).all(taskId, taskId, taskId, taskId).map(row => row.file_path) : [];
  return scopesOf([...supplied, ...json(task?.allow_globs_json), ...taskFiles]);
}

function appendRelatedFailures(db, args, since, limit, results, inBrief) {
  const taskId = args.task_id ?? args.taskId ?? null;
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
  let patterns;
  for (const candidate of rows.iterate(taskId, taskId, since)) {
    const { relevant, ...row } = candidate;
    if (current.has(row.command)) continue;
    if (!relevant) {
      // Task and dependency matches need no file lookup.
      patterns ??= relatedFilePatterns(db, taskId, args);
      if (!patterns.length || !files.all(row.id, row.change_id, row.run_id, row.commit_sha)
        .some(file => patterns.some(pattern => pattern.test(file.file_path)))) continue;
    }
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
  const scopes = [...allow, ...briefPaths(brief || task?.description)];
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
  const valid = db.prepare(`SELECT id,title,description,status,severity,updated_at FROM bugs
    WHERE status IN ('open','investigating')
      AND NOT EXISTS (SELECT 1 FROM bugs newer WHERE newer.supersedes_id=bugs.id)
    ORDER BY updated_at DESC,id DESC`).all().filter(bug => !isPlaceholderBug(bug));
  return { bugs: valid.slice(0, limit), total: valid.length };
}

function handoffFailedChecks(db, { since = Date.now() - 7 * DAY, limit = 12, head } = {}) {
  const candidates = db.prepare(`SELECT rowid,id,command,source,status,summary,commit_sha,ci_run_id,ci_job_name,finished_at,recorded_at
    FROM checks WHERE status IN ('fail','error') AND recorded_at>=? ORDER BY recorded_at DESC,rowid DESC`).all(since);
  if (!candidates.length) return { checks: [], total: 0 };
  const ctx = createCheckEvaluationContext(db, { repoHead: head, since });
  const seenLocal = new Set(), deduped = [];
  for (const row of candidates) {
    if (row.source === 'ci_github' && !row.commit_sha || supersededCheckVerdict(db, row, ctx)) continue;
    if (row.source !== 'ci_github') {
      if (seenLocal.has(row.command)) continue;
      seenLocal.add(row.command);
    }
    deduped.push(row);
  }
  deduped.sort((left, right) => right.recorded_at - left.recorded_at || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0));
  return { checks: deduped.slice(0, limit), total: deduped.length };
}

const formatHandoffBug = bug => '- ' + clip(bug.title) + ' | ' + bug.severity;
const formatHandoffCheck = check => '- ' + clip(check.command) + ' | ' + clip(check.summary);

function buildHandoffContext(db, { folderLabel = '', maxBytes = 16 * 1024, structured = false } = {}) {
  const budget = Math.max(0, limitOf(maxBytes, 16 * 1024, 16 * 1024, 0) - 3);
  const rules = listActiveRules(db);
  const board = taskBoard(db, {
    status: [...ACTIVE, 'verified', 'accepted'], include_done_limit: 5, lean: true,
    exclude_stale_waiting: true, exclude_settled: true,
  });
  const { bugs } = handoffOpenBugs(db);
  const { checks } = handoffFailedChecks(db);
  const team = teamBrief(db, { lead: true }, { maxBytes: 3 * 1024 - 64, itemBytes: 600 });
  const kinds = Object.keys(conversationLabels);
  const dialogue = db.prepare(`SELECT id,kind,body,occurred_at FROM timeline WHERE kind IN (${placeholders(kinds)}) ORDER BY occurred_at DESC,seq DESC LIMIT 12`)
    .all(...kinds);
  if (!(rules.length || board.tasks.length || bugs.length || checks.length || dialogue.length || board.omitted || team.lines.length)) {
    return { markdown: '', bytes: 0, empty: true };
  }

  const header = '# Project memory for ' + clip(folderLabel, 240) + '\n';
  const footer = 'Use memory_search, task_board or file_history for details.';
  let remaining = budget - bytes(header) - bytes(footer) - 1;
  const messages = recentConversation(dialogue, Math.min(6 * 1024 - 380, remaining - 1));
  const recentHead = '## Recent conversation\n';
  const recent = messages.length ? recentHead + messages.join('') : '';
  if (recent) remaining -= bytes(recent) + 1;
  const taskLines = board.tasks.map(task => '- ' + task.id + ' | ' + task.status + ' | ' + task.title);
  if (board.omitted > 0) {
    const visibleTotal = Object.values(board.counts).reduce((sum, count) => sum + count, 0);
    const omittedTotal = board.omitted + Math.max(0, visibleTotal - board.tasks.length);
    taskLines.push(`- (${omittedTotal} omitted; use task_board for details)`);
  }
  const summaries = [
    ['Owner rules', rules.map(rule => '- ' + clip(rule.title, 160) + ': ' + clip(rule.body, 1000)), 3 * 1024 - 32],
    // The owner's locked entries are never cut: the section's share grows to hold them.
    ['Team memory', team.lines.length ? [...team.lines, team.note] : [], Math.max(3 * 1024 - 32, team.lockedBytes + bytes(team.note) + 64)],
    ['Tasks', taskLines, 4 * 1024 - 32],
    ['Open issues and failed checks', [...bugs.map(formatHandoffBug), ...checks.map(formatHandoffCheck)], 3 * 1024 - 32],
  ];
  const sections = [];
  for (const [title, lines, cap] of summaries) {
    const sectionBudget = Math.min(cap, remaining - 2);
    const part = structured ? handoffSection(title, lines, sectionBudget) : section(title, lines, sectionBudget);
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
  // A reader that names no type gets the facts of the conversation, not the memory gate's bookkeeping.
  const selected = runFactTypes.filter(type => Array.isArray(types) ? types.includes(type) : !gateFactTypes.includes(type));
  if (!selected.length) return [];
  const where = '(' + choices.join(' OR ') + ') AND type IN (' + placeholders(selected) + ')';
  args.push(...selected);
  return db.prepare('SELECT fact_json FROM run_facts WHERE ' + where + ' ORDER BY occurred_at,rowid LIMIT ?')
    .all(...args, Number.isSafeInteger(limit) && limit >= 0 ? limit : -1).map(row => JSON.parse(row.fact_json));
}

function listWorkerSessions(db, { agent } = {}) {
  if (isUnavailable(db) || typeof agent !== 'string' || !agent) return [];
  return db.prepare("SELECT DISTINCT provider_session_id FROM runs WHERE agent=? AND provider_session_id<>'' ORDER BY provider_session_id")
    .all(agent).map(row => row.provider_session_id);
}

const END_STATES = { exit: 'done', superseded: 'stopped' };

// A killed run was stopped where someone stopped it or nothing more is said of it; one with only main's words lost its process and failed
// (the rule of src/features/agents/member-window.ts stoppedEnd).
const wasStopped = run => run.end_reason === 'killed' && (!run.end_detail || !!run.stopped_by);

// A role that handed back with a refused step still open: finished work, though its end reason is that of one refused without a result
// (the rule of agents/dispatch-events.cjs leftOpenStep, read from the run's own record).
const leftOpenStep = run => run.end_reason === 'permission' && run.answer_source === 'finish-role'
  && JSON.parse(run.needs_approval_json ?? 'null')?.length > 0;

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

// Only steps saved by older versions hold an 'ask' step (the retired owner-confirmation wait).
const isAsking = (db, runId) => hasRunSteps(db)
  && !!rowStatement(db, "SELECT 1 FROM run_steps WHERE run_id=? AND act='ask' AND status='running' LIMIT 1").get(runId);

// The one rule of a run's state, for a run row with its task's status as `task_status`.
function stateOf(db, run) {
  if (run.ended_at != null) return leftOpenStep(run) ? 'done' : wasStopped(run) ? 'stopped' : END_STATES[run.end_reason] ?? 'failed';
  if (run.confirmed_at == null) return 'starting';
  return run.task_status === 'waiting' || isAsking(db, run.id) ? 'waiting' : 'running';
}

// A run's state alone, for the poll of a working member. Null for an unknown id.
function runState(db, runId) {
  if (typeof runId !== 'string' || !runId) return null;
  // Every column: a record opened only to read may be from before end_detail and stopped_by.
  const run = rowStatement(db, 'SELECT r.*, t.status AS task_status FROM runs r JOIN tasks t ON t.id=r.task_id WHERE r.id=?').get(runId);
  return run ? { state: stateOf(db, run) } : null;
}

// A run's stored steps as its reader sees them: one still open when the run ended reads as interrupted.
function shownSteps(db, run) {
  const steps = hasRunSteps(db) ? readRunSteps(db, run.id) : [];
  return run.ended_at == null ? steps : steps.map(step => runSteps().cutAtEnd(step, run.ended_at));
}

// What the records tell of a run that is still at work or ended without a handback. Null for an unknown run and a handed-back one.
// changed are the files whose author is proven; seen are those that changed in its scope while others worked in the checkout too.
function runTrail(db, runId) {
  const run = typeof runId === 'string' && db.prepare('SELECT * FROM runs WHERE id=?').get(runId);
  if (!run || run.ended_at != null && (run.answer_source === 'finish-role' || run.end_reason === 'exit')) return null;
  const files = db.prepare("SELECT f.file_path AS file, max(c.attribution_confidence='proven') AS proven FROM changes c JOIN change_files f ON f.change_id=c.id"
    + " WHERE c.run_id=? AND c.change_kind='worker_diff' GROUP BY f.file_path ORDER BY f.file_path").all(runId);
  const changed = files.filter(row => row.proven).map(row => row.file);
  const seen = [...files.map(row => row.file), ...listRunFacts(db, { runId, types: ['changed-files'] }).flatMap(fact => fact.files)];
  const progress = db.prepare("SELECT note FROM task_events WHERE run_id=? AND evidence_kind='role_progress' ORDER BY seq DESC LIMIT 1").get(runId)?.note ?? null;
  return { cwd: run.cwd, allow: json(run.allow_globs_json), confirmed: run.confirmed_at != null, startedAt: run.started_at, endedAt: run.ended_at,
    reason: run.end_reason, detail: run.end_detail, stoppedBy: run.stopped_by, steps: shownSteps(db, run), progress,
    changed, seen: [...new Set(seen)].filter(file => !changed.includes(file) && !isNumber(file)) };
}

// One run for the member window: its record, its steps and their progress, worked out by run-steps.mjs. Null for an unknown id.
function runView(db, runId) {
  if (typeof runId !== 'string' || !runId) return null;
  const run = db.prepare('SELECT r.*, t.title, t.status AS task_status FROM runs r JOIN tasks t ON t.id=r.task_id WHERE r.id=?').get(runId);
  if (!run) return null;
  const kept = hasRunSteps(db), ended = run.ended_at != null;
  const { progressOf } = runSteps(), steps = shownSteps(db, run);
  const head = kept ? db.prepare('SELECT revision, omitted FROM run_step_heads WHERE run_id=?').get(runId) : null;
  const openStep = ended && leftOpenStep(run), state = stateOf(db, run);
  const result = ended ? runResult(db, runId) : null;
  return {
    runId, seat: run.seat, title: run.title, agent: run.agent, model: run.observed_model === 'unreported' ? run.requested_model : run.observed_model,
    state, failure: state === 'failed' ? { reason: run.end_reason ?? 'unknown', detail: run.end_detail, ...(run.exit_code != null && { exitCode: run.exit_code }) } : null,
    ...(openStep && { openStep }), startedAt: run.started_at, endedAt: run.ended_at,
    steps, progress: progressOf(steps, { live: !ended, failed: state === 'failed' || state === 'stopped', result }), report: run.answer_text, result,
    missing: steps.length ? null : missingSteps(db, run, kept), revision: head?.revision ?? 0, omitted: head?.omitted ?? 0,
  };
}

// The milliseconds at least one interval covers: work that overlaps counts once.
function coveredMs(spans) {
  let total = 0, until = -Infinity;
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, end - Math.max(start, until));
    until = Math.max(until, end);
  }
  return total;
}
const spanOf = ({ start, end }) => start != null && end != null && end >= start ? [[start, end]] : [];

// One stage as a reader gets it. What no record tells is null and named in `unknown`.
function stageRow(stage, fields) {
  const row = { stage, who: null, line: null, start: null, end: null, coveredMs: null, result: null, model: null, usage: null, source: 'record', unknown: [], ...fields };
  const [span] = spanOf(row);
  return { ...row, coveredMs: fields.coveredMs ?? (span ? span[1] - span[0] : null), unknown: [...row.end == null ? ['end'] : [], ...row.unknown] };
}

function usageOf({ input = null, cached = null, output = null, costUsd = null }) {
  return [input, cached, output, costUsd].every(value => value === null) ? null : { input, cached, output, costUsd };
}
const runUsage = run => usageOf({ input: run.input_tokens, cached: run.cached_tokens, output: run.total_output_tokens ?? run.output_tokens, costUsd: run.reported_cost_usd });

const marksOf = (db, column, id) => hasStageMarks(db)
  ? rowStatement(db, `SELECT * FROM stage_marks WHERE ${column}=? ORDER BY at,rowid`).all(id).map(row => ({ ...row, stats: json(row.stats, {}) })) : [];

// The waits for room on the computer. Each lasts from its first real wait to its answer; a cancelled one got no room.
function waitRows(marks, who) {
  const rows = [], REASONS = ['queue', 'turn', 'memory', 'cpu'];
  let open = null;
  const close = (end, result) => {
    const spent = REASONS.filter(why => end?.stats[why] > 0).map(why => `${why} ${end.stats[why]} ms`).join(', ');
    rows.push(stageRow('wait', { who, line: spent || open.code, start: open.at, end: end?.at ?? null, result, source: 'mark' }));
    open = null;
  };
  for (const mark of marks) {
    if (mark.kind === 'room-wait') { if (open) close(null, null); open = mark; }
    if (open && mark.kind === 'room-granted') close(mark, 'granted');
    if (open && mark.kind === 'room-cancelled') close(mark, 'cancelled');
  }
  if (open) close(null, null);
  return rows;
}

// The phases a run went through, each visit apart. Covered time is that of its steps; one step stands for several small acts and the gaps between them.
function phaseRows({ steps, progress }, who) {
  return progress.stretches.map(({ phase, from, to }) => {
    const own = steps.slice(from, to + 1), checks = own.filter(step => step.act === 'check'), acts = Map.groupBy(own.filter(step => step.phase), step => step.act);
    const spans = own.flatMap(({ at, endedAt }) => spanOf({ start: at, end: endedAt })), failed = checks.filter(step => step.status === 'failed').length;
    const last = checks.at(-1)?.status, isOpen = own.some(step => step.endedAt == null);
    const counts = [...acts].map(([act, list]) => `${act} ${list.reduce((sum, step) => sum + step.count, 0)}`).join(', ');
    return stageRow(phase, { who, line: counts + (failed ? ` (${failed} failed)` : ''), start: own[0].at, end: isOpen ? null : Math.max(...spans.map(([, end]) => end)),
      coveredMs: coveredMs(spans), result: last === 'ok' ? 'passed' : last === 'failed' ? 'failed' : null, source: 'steps',
      unknown: own.some(step => step.status === 'interrupted') ? ['interrupted'] : [] });
  });
}

// From when a handback was there until its first proven read, for each revision a mark tells of, else for the run's end. A notice that was only sent proves no read.
function handbackRows(db, run, marks) {
  const ready = marks.filter(mark => mark.kind === 'handback-ready'), reads = marks.filter(mark => mark.kind === 'handback-read');
  if (!ready.length && run.ended_at != null && run.answer_text) ready.push({ n: null, at: run.ended_at });
  const facts = ready.length ? listRunFacts(db, { runId: run.id, types: ['role-result-read'] }).filter(fact => fact.found && !fact.empty).map(fact => fact.at) : [];
  return ready.map(({ n, at }, index) => {
    const next = ready[index + 1]?.at ?? Infinity;
    const end = reads.find(mark => mark.n === n)?.at ?? facts.find(time => time >= at && time < next) ?? null;
    const row = stageRow('handback', { who: 'orchestrator', line: 'available until first read', start: at, end, result: end === null ? null : 'read', source: n === null ? 'record' : 'mark' });
    return end === null ? { ...row, unknown: ['read'] } : row;
  });
}

function runStages(db, run) {
  const view = runView(db, run.id), marks = marksOf(db, 'subject', run.id), who = run.seat, usage = runUsage(run);
  const start = stageRow('start', { who, line: 'launched until confirmed', start: run.started_at, end: run.confirmed_at, result: run.confirmed_at == null ? null : 'confirmed' });
  const work = run.confirmed_at == null ? [] : [stageRow('work', { who, line: run.title, start: run.confirmed_at, end: run.ended_at, model: view.model, usage,
    result: run.ended_at == null ? null : view.state, unknown: [...!view.steps.length ? ['steps'] : view.omitted ? ['omitted-steps'] : [],
      ...run.observed_model === 'unreported' ? ['model'] : [], ...usage ? [] : ['usage']] })];
  const rows = [start, ...waitRows(marks, who), ...work, ...phaseRows(view, who), ...handbackRows(db, run, marks)];
  return { marks, rows: rows.map(row => ({ ...row, runId: run.id })) };
}

// The letters of one task, the starts that were refused for it and the lead turns any of them came from.
function linkRows(db, links, runs) {
  const known = new Set(runs.map(run => run.id)), rows = [];
  for (const [id, marks] of Map.groupBy(links, mark => mark.subject)) {
    const of = kind => marks.find(mark => mark.kind === kind), sent = of('letter-sent'), refused = of('start-refused'), asked = of('start-asked');
    if (sent) rows.push(stageRow('letter', { line: sent.code, start: sent.at, end: of('letter-begun')?.at, source: 'mark' }));
    if (refused && !known.has(id)) {
      rows.push(stageRow('refused', { who: (asked ?? refused).stats.seat ?? null, line: refused.code, start: asked?.at ?? null, end: refused.at, result: 'refused', source: 'mark' }));
    }
  }
  for (const id of new Set(links.map(mark => mark.ref).filter(Boolean))) {
    for (const turn of marksOf(db, 'subject', id).filter(mark => mark.kind === 'lead-turn')) {
      rows.push(stageRow('turn', { who: 'orchestrator', line: 'lead turn', start: turn.at, end: turn.until, result: turn.code, model: turn.stats.model ?? null,
        usage: usageOf(turn.stats), source: 'mark', unknown: turn.stats.shared > 1 ? ['shared'] : [] }));
    }
  }
  return rows;
}

// Elapsed is first to last, covered counts parallel work once, memberMs adds every run's own time. Usage counts each run and turn once, where it was told.
function stageTotal(rows, marks) {
  const times = rows.flatMap(row => [row.start, row.end]).filter(value => value != null), work = rows.filter(row => row.stage === 'work'), turns = rows.filter(row => row.stage === 'turn');
  const used = [...work, ...turns].map(row => row.usage).filter(Boolean), isOpen = rows.some(row => ['start', 'work'].includes(row.stage) && row.end === null);
  const sum = key => used.some(usage => usage[key] !== null) ? used.reduce((total, usage) => total + (usage[key] ?? 0), 0) : null;
  const unknown = [!turns.length && 'lead-turns', used.length < work.length + turns.length && 'usage', marks.some(mark => mark.kind === 'conflict') && 'conflict'];
  return { start: times.length ? Math.min(...times) : null, end: isOpen || !times.length ? null : Math.max(...times),
    elapsedMs: isOpen || !times.length ? null : Math.max(...times) - Math.min(...times), coveredMs: coveredMs(rows.flatMap(spanOf)),
    memberMs: work.reduce((total, row) => total + (row.coveredMs ?? 0), 0), usage: usageOf({ input: sum('input'), cached: sum('cached'), output: sum('output'), costUsd: sum('costUsd') }),
    unknown: unknown.filter(Boolean) };
}

// What each stage did, how long it took and what came out: of one task, or of a letter's task (`letter`, a mark's parent) with every run it led to.
// runIds names runs no mark links yet. Phase rows lie inside their run's `work` row. Nothing here is stored; null where neither is known.
function taskStages(db, { taskId, letter, runIds = [] } = {}) {
  const links = letter ? marksOf(db, 'parent', letter) : [], ids = [...runIds, ...links.map(mark => mark.subject)];
  const taskIds = taskId ? [taskId] : rowStatement(db, 'SELECT DISTINCT task_id FROM runs WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)).map(row => row.task_id);
  // Every column: a record opened only to read may be from before some of them.
  const runs = rowStatement(db, `SELECT r.*, t.title FROM runs r JOIN tasks t ON t.id=r.task_id WHERE r.task_id IN (SELECT value FROM json_each(?))
    ORDER BY r.started_at, r.rowid`).all(JSON.stringify(taskIds));
  if (!runs.length && !links.length) return null;
  const stages = runs.map(run => runStages(db, run)), marks = [...links, ...stages.flatMap(stage => stage.marks)];
  const rows = [...linkRows(db, links, runs), ...stages.flatMap(stage => stage.rows)].sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity) || 0);
  const tasks = [...new Map(runs.map(run => [run.task_id, { id: run.task_id, title: run.title }])).values()];
  return { tasks, rows, total: stageTotal(rows, marks) };
}

function leadRoleResult(db, { id, leadId }) {
  if (typeof leadId !== 'string' || !/^[a-f\d]{64}$/.test(leadId) || typeof id !== 'string') return null;
  const run = db.prepare('SELECT r.*,t.title FROM runs r JOIN tasks t ON t.id=r.task_id WHERE r.id=?').get(id);
  if (!run || run.lead_id !== leadId) return null;
  if (run.ended_at == null) {
    const pending = JSON.parse(run.pending_handback_json ?? 'null');
    return { id, state: 'running', seat: run.seat, title: run.title, endedAt: null, answer: pending?.answer ?? null,
      source: pending ? 'finish-role' : 'none', needsDecision: pending?.needs_decision ?? [], needsApproval: pending?.needs_approval ?? [],
      findings: pending?.findings ?? [], verification: pending?.verification };
  }
  const list = json => { const parsed = JSON.parse(json ?? 'null'); return Array.isArray(parsed) ? parsed : []; };
  return { id, state: 'ended', seat: run.seat, title: run.title, reason: run.end_reason, exitCode: run.exit_code,
    endedAt: new Date(run.ended_at).toISOString(), answer: run.answer_text, source: run.answer_source,
    ...(run.stopped_by && { stoppedBy: run.stopped_by }), ...(run.end_detail && { detail: run.end_detail }),
    ...(run.end_reason === 'no-result' && { failed: true, lastWords: run.end_detail }),
    needsDecision: run.answer_source === 'finish-role' ? list(run.needs_decision_json) : JSON.parse(run.needs_decision_json ?? 'null'),
    needsApproval: list(run.needs_approval_json),
    findings: list(run.findings_json), refused: list(run.refused_json),
    verification: { ran: db.prepare("SELECT command,status AS result,summary AS note FROM checks WHERE run_id=? AND source='finish_role' ORDER BY rowid").all(id),
      unverified: list(run.unverified_json) } };
}

const reads = {
  leadRoleResult,
  search, getEntry, getMyTask, taskBoard, fileHistory, listActiveRules, buildBriefContext, buildHandoffContext,
  findCheckResult, recentFailedChecks: relatedFailures, protectedBugs, listRunFacts, listWorkerSessions, formatRecentRoleFindings, runState, runView, runTrail, taskStages,
  teamEntries, teamBrief, listRules,
  // What the handback gate and the check observer ask: the contracts that changed under a run, and the commands constraints name.
  outdatedContracts: (db, { runId, files, refreshed } = {}) => hasTeamEntries(db) ? outdatedContracts(db, runId, files, refreshed) : [],
  isConstraintCheck: (db, command) => hasTeamEntries(db) && typeof command === 'string' && isConstraintCheck(db, command),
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
  createMemoryReader, codeFingerprint, excludedBoardTasks, formatBriefFailure, handoffFailedChecks, handoffOpenBugs,
  listRunFacts, listUsedSeats, listWorkerSessions, runState, runView,
};
