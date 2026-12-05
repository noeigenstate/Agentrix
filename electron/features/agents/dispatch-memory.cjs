// Local collaboration memory for a dispatch. SSH helpers leave these reads and writes on the desktop.
const fs = require('node:fs');
const path = require('node:path');
const { diffStatsBetween, matches } = require('../../boundaries.cjs');
const { taskKind } = require('../dashboard/records-routing.cjs');
const { isReadOnly } = require('../cli-adapters/workers.cjs');

let loadedMemoryModules;
function memoryModules() {
  try {
    return loadedMemoryModules ??= { ...require('../memory/db.cjs'), ...require('../memory/write.cjs'), ...require('../memory/query.cjs') };
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
}

function roleMemoryUnavailable(env) {
  const modules = memoryModules();
  return modules && !modules.isSqliteAvailable(env) ? 'node_sqlite_unavailable' : null;
}

const memoryUnavailable = reason => ({ available: false, reason });

function openDispatchMemory(cwd, { env = process.env, dbPath, readOnly = false, dispatch = false, waitForLock = !dispatch, existing = false } = {}) {
  const modules = memoryModules();
  if (!modules) return memoryUnavailable('memory_modules_unavailable');
  const location = dbPath ? { dbPath, dir: path.dirname(dbPath) } : modules.resolveDbPath(cwd, { create: !readOnly && !existing, canWrite: memoryWriteRoot });
  if (!location) return memoryUnavailable('memory_db_unavailable');
  if ((dbPath || existing) && !readOnly && !memoryWriteRoot(location.dir)) return memoryUnavailable('memory_db_unavailable');
  let db, reason;
  if (existing && !fs.existsSync(location.dbPath)) reason = 'memory_db_missing';
  else {
    db = modules.openMemoryDb(location.dbPath, { env, readOnly, drain: !dispatch, waitForLock });
    reason = db.reason;
    if (dispatch && !readOnly && db.available) {
      try { db.exec('PRAGMA synchronous=NORMAL'); }
      catch (error) {
        db.close(); db = null;
        if (!modules.isStorageError(error)) throw error;
        reason = modules.isCorruption(error) ? 'memory_db_corrupt' : 'memory_db_unavailable';
      }
    }
  }
  return { available: !reason, reason, db, ...location,
    reader: reason ? null : modules.createMemoryReader(db),
    writer: readOnly ? null : modules.createMemoryWriter(db, { spoolDir: location.dir }),
    latestCiChecks: sha => modules.latestCiChecks(db, sha),
    deferWrites: () => modules.createMemoryWriter(null, { spoolDir: location.dir }),
    pendingRunWrites: id => queuedRunWrites(location.dir, 'pending-writes', id),
    close: () => db?.close() };
}

function queuedRunWrites(dir, queue, id) {
  const ops = new Set();
  const folder = path.join(dir, queue);
  let files;
  try { files = fs.readdirSync(folder, { withFileTypes: true }); }
  catch { return ops; }
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue;
    try {
      const { version, op, payload } = JSON.parse(fs.readFileSync(path.join(folder, file.name), 'utf8'));
      const [input] = payload?.args ?? [];
      const run = typeof input === 'string' ? input : input?.run_id ?? input?.runId ?? (op === 'run_fact' ? input?.id : null);
      if (version === 1 && run === id) ops.add(op);
    } catch { /* A concurrent replay may already have moved this file. */ }
  }
  return ops;
}

function memoryWriteRoot(directory) {
  const roots = process.env.AGENTRIX_TEAM_WRITE_ROOTS;
  if (!roots) return true;
  try {
    const actual = fs.realpathSync.native(fs.existsSync(directory) ? directory : path.dirname(directory));
    return roots.split(path.delimiter).filter(Boolean).some(root => {
      try {
        const relative = path.relative(fs.realpathSync.native(root), actual);
        return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
      } catch { return false; }
    });
  } catch { return false; }
}

function readCodeFingerprint(cwd, gitRoot) {
  return memoryModules()?.codeFingerprint?.(cwd, gitRoot) ?? null;
}

function dispatchMemoryWriter(memory, notice) {
  let writer = memory?.writer;
  return (op, ...args) => {
    try {
      const result = writer?.[op](...args);
      if (result?.available === false) {
        notice(result.spooled ? 'memory_write_spooled' : 'memory_write_unavailable', op);
        writer = memory.deferWrites?.() ?? writer;
      }
      return result;
    } catch (error) {
      // Invocation and evidence errors are not queued as if they were storage errors.
      if (op === 'createRun' && error?.code?.startsWith('memory.')) throw error;
      notice('memory_write_unavailable', op);
      return null;
    }
  };
}

function recordDetachedControl(cwd, env, notice, fact) {
  let memory;
  try {
    memory = openDispatchMemory(cwd, { env, dispatch: true, existing: true });
    let result = memory.writer?.run_fact(fact);
    if (result?.reason === 'memory_spool_failed' && memory.db?.available) {
      result = memoryModules().createMemoryWriter(memory.db, { spoolDir: null }).run_fact(fact);
    }
    if (result?.spooled) notice('memory_write_spooled', 'run_fact');
    else if (result?.dropped !== 0) notice('memory_write_unavailable', 'run_fact');
  } catch { notice('memory_write_unavailable', 'run_fact'); }
  finally { memory?.close?.(); }
}

function roomTimelineInput(event, { agent, model }) {
  const { id, runId, at, kind, from, to, replyTo, text } = event;
  return { id: 'room:' + id, kind: 'system_notice', speaker_kind: 'role', speaker_seat: from.seat, speaker_agent: agent, speaker_model: model,
    run_id: runId, occurred_at: at, provenance: 'finish_role', body: text, metadata: { room: { id, kind, from, to, replyTo } } };
}

function recordRoomMessage(memory, event, speaker, notice = () => {}) {
  return dispatchMemoryWriter(memory, notice)('appendTimeline', roomTimelineInput(event, speaker));
}

async function roomImages(folder) {
  const file = path.join(folder, 'room-images.json');
  const info = await fs.promises.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!info) return undefined;
  if (!info.isFile() || info.size > 12 * 1024 * 1024 + 32) throw new Error('Invalid room attachments');
  const images = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  if (!Array.isArray(images) || images.length > 8 || images.some(image => typeof image !== 'string'
    || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(image))) throw new Error('Invalid room attachments');
  return images;
}

function dispatchMemoryContext(memory, id, taskId, options, brief, notice, code_fingerprint) {
  if (!taskId || !memory?.reader) return '';
  try {
    const task = memory.reader.getMyTask({ runId: id, taskId });
    if (!task || task.available === false) return '';
    const text = brief.toString('utf8'), small = !!options.small;
    const budget = (small ? 1536 : 4096) - Buffer.byteLength(options.roleCard || '');
    if (budget <= 0) return '';
    const files = [...options.allow, ...(text.match(/[\p{L}\d_.-]+(?:\/[\p{L}\d_.-]+)+/gu) ?? [])];
    const footer = 'Use my_task, task_board, memory_search, file_history or check_result for details.';
    const sections = [briefTask(task, options.allow, small ? 510 : 1040), briefOwnerRules(memory.reader, files, small ? 640 : 1450),
      !small && briefTaskBoard(memory.db, taskId)].filter(Boolean);
    const remaining = () => budget - Buffer.byteLength([...sections, '', footer].join('\n\n'));
    if (options.roleCard) while (sections.length && remaining() < 0) sections.pop();
    const related = briefRelatedRecords(memory.reader, memory.db, { taskId, files, brief: text, small, code_fingerprint }, remaining());
    if (related.markdown) sections.push(related.markdown);
    const findings = briefRecentRoleFindings(memory.db, memory.reader, { exclude: related.exclude, maxBytes: remaining() });
    if (typeof findings === 'string' && findings) sections.push(findings.trimEnd());
    const seat = options.seat ?? task.run?.seat ?? task.seat ?? null;
    const extractions = briefExtractions(memory.reader, { seat, files, brief: text, small }, remaining());
    if (extractions) {
      const insertAt = sections.findIndex(item => !item.startsWith('## Your task\n') && !item.startsWith('## Owner rules\n'));
      sections.splice(insertAt === -1 ? sections.length : insertAt, 0, extractions);
    }
    return [...sections, footer].join('\n\n');
  } catch {
    notice('memory_write_unavailable', 'brief');
    return '';
  }
}

function utf8Prefix(text, limit) {
  const buffer = Buffer.from(text);
  if (buffer.length <= limit) return text;
  let end = limit;
  while ((buffer[end] & 0xc0) === 0x80) end--;
  return buffer.toString('utf8', 0, end);
}

function fitBriefItems(items, separator, limit) {
  let used = 0, count = 0;
  for (const item of items) {
    const size = Buffer.byteLength(item) + (count ? Buffer.byteLength(separator) : 0);
    if (used + size > limit) break;
    used += size; count++;
  }
  return items.slice(0, count).join(separator);
}

function briefSection(heading, lines, limit) {
  const title = '## ' + heading + '\n';
  const content = fitBriefItems(lines, '\n', limit - Buffer.byteLength(title));
  return content ? title + content : '';
}

const briefTitle = (value, limit) => utf8Prefix(String(value).replace(/[\r\n]+/g, ' '), limit);

function briefTask(task, allow, limit) {
  const scope = fitBriefItems(allow, ', ', 210);
  const lines = [
    `- ${task.task_id} | ${task.status} | ${briefTitle(task.title, 175)}`,
    '- Allowed files ' + (allow.length ? scope || '(see my_task)' : '(no file changes)'),
    ...(task.parent_task_id ? ['- Parent task ' + task.parent_task_id] : []),
    ...task.depends_on.map(dep => `- Depends on ${dep.id} | ${dep.status} | ${dep.latest_commit ?? 'commit unknown'} | ${briefTitle(dep.title, 100)}`),
  ];
  return briefSection('Your task', lines, limit);
}

function briefOwnerRules(reader, files, limit) {
  const rules = reader.listActiveRules(files);
  if (!Array.isArray(rules) || !rules.length) return '';
  const heading = 'Owner rules';
  const bodyLimit = limit - Buffer.byteLength('## ' + heading + '\n');
  const lines = rules.map(rule => utf8Prefix('- ' + briefTitle(rule.title, 150) + ': ' + utf8Prefix(rule.body, 650), bodyLimit).trimEnd());
  return briefSection(heading, lines, limit);
}

const STALE_PATH_HINT = ' (路径已失效)';
const EXTRACTION_HEADING = 'Relevant project facts';
const DIGEST_KINDS = ['topic_summary', 'module_hotspot', 'issue_cluster'];
const DIGEST_PRIORITY = { topic_summary: 3, module_hotspot: 2, issue_cluster: 1 };
const FILTER_ANNOTATIONS = {
  check: ['duplicate_of', 'superseded'],
  bug: ['duplicate_of', 'superseded', 'placeholder_bug'],
  change: ['duplicate_of', 'superseded'],
  timeline: ['duplicate_of', 'superseded'],
};

function hasTable(db, name) {
  if (!db?.prepare) return false;
  try { return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)); }
  catch { return false; }
}

function hasActiveAnnotation(db, entityType, kinds) {
  if (!kinds.length || !hasTable(db, 'memory_annotations')) return false;
  const marks = kinds.map(() => '?').join(',');
  return Boolean(db.prepare(
    `SELECT 1 FROM memory_annotations WHERE entity_type=? AND annotation_kind IN (${marks}) AND status='active' LIMIT 1`,
  ).get(entityType, ...kinds));
}

function activeAnnotations(reader, entityType, ids, kinds) {
  const result = new Map();
  if (!ids.length || !kinds.length || typeof reader?.readAnnotations !== 'function') return result;
  const map = reader.readAnnotations(entityType, ids, kinds);
  if (!(map instanceof Map)) return result;
  for (const [id, kindMap] of map) {
    const active = new Set();
    for (const [kind, row] of kindMap) if (row.status === 'active') active.add(kind);
    if (active.size) result.set(id, active);
  }
  return result;
}

function clipText(text, max) {
  if (max <= 0) return '';
  const prefix = utf8Prefix(text, max);
  return prefix === text ? text : utf8Prefix(prefix, Math.max(0, max - 3)) + '…';
}

function formatBriefExtraction(item, maxBytes) {
  const flat = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const summary = flat(item.summary), quote = flat(item.verbatim_quote);
  if (!summary && !quote) return '';
  const prefix = item.authority === 'owner_said' ? '- [Owner] ' : '- [Fact] ';
  const prefixBytes = Buffer.byteLength(prefix);
  if (summary && quote) {
    const sep = ' — 「', close = '」';
    const room = maxBytes - prefixBytes - Buffer.byteLength(sep + close);
    if (room < 12) {
      const fallback = maxBytes - prefixBytes;
      return fallback >= 8 ? prefix + clipText(summary, fallback) : '';
    }
    const summaryBytes = Buffer.byteLength(summary), quoteBytes = Buffer.byteLength(quote);
    let summaryMax = Math.floor(room * 0.55), quoteMax = room - summaryMax;
    if (summaryBytes < summaryMax) quoteMax += summaryMax - summaryBytes;
    else if (quoteBytes < quoteMax) summaryMax += quoteMax - quoteBytes;
    return prefix + clipText(summary, summaryMax) + sep + clipText(quote, quoteMax) + close;
  }
  const room = maxBytes - prefixBytes;
  if (summary) return room >= 8 ? prefix + clipText(summary, room) : '';
  return room >= 10 ? prefix + '「' + clipText(quote, room - 6) + '」' : '';
}

function briefExtractions(reader, { seat, files, brief, small }, limit) {
  if (small || typeof reader?.listRelevantExtractions !== 'function') return '';
  const sectionLimit = Math.min(700, limit);
  const bodyLimit = sectionLimit - Buffer.byteLength('## ' + EXTRACTION_HEADING + '\n');
  if (bodyLimit < 24) return '';
  const rows = reader.listRelevantExtractions({
    seat, files, brief, limit: 2, categories: ['project_fact'],
  });
  if (!Array.isArray(rows) || !rows.length) return '';
  const picked = rows.filter(row => row?.category === 'project_fact').slice(0, 2);
  if (!picked.length) return '';
  const perLine = Math.min(
    240,
    Math.max(72, Math.floor((bodyLimit - (picked.length - 1)) / picked.length)),
    bodyLimit,
  );
  const lines = picked.map(item => formatBriefExtraction(item, perLine)).filter(Boolean);
  return briefSection(EXTRACTION_HEADING, lines, sectionLimit);
}

function formatBriefDigest(digest) {
  const flatBody = String(digest.body ?? '').replace(/\r?\n+/g, '; ').replace(/\s+/g, ' ').trim();
  const prefix = digest.kind === 'topic_summary' ? 'Topic' : digest.kind === 'module_hotspot' ? 'Module hotspot' : 'Issue cluster';
  const title = digest.kind === 'module_hotspot' ? digest.title.replace(/^Module hotspot:\s*/i, '') : digest.title;
  return `- ${prefix} ${briefTitle(title, 100)} | ${utf8Prefix(flatBody, 140)}`;
}

function briefDigests(reader, files, limit) {
  if (limit <= 0 || !files?.length || typeof reader?.listActiveDigests !== 'function') return [];
  const rows = reader.listActiveDigests({ kinds: DIGEST_KINDS, paths: files, limit: Math.max(limit * 3, 9) });
  if (!Array.isArray(rows) || !rows.length) return [];
  return [...rows]
    .sort((a, b) => (DIGEST_PRIORITY[b.kind] ?? 0) - (DIGEST_PRIORITY[a.kind] ?? 0) || b.updated_at - a.updated_at)
    .slice(0, limit)
    .map(formatBriefDigest);
}

function briefRelatedRecords(reader, db, { taskId, files, brief, small, code_fingerprint }, limit) {
  const count = small ? 1 : 2;
  const checkAnnotated = hasActiveAnnotation(db, 'check', FILTER_ANNOTATIONS.check);
  const rawFailures = reader.recentFailedChecks?.({ task_id: taskId, files, limit: checkAnnotated ? count + 6 : count, code_fingerprint })?.checks ?? [];
  const checkFlags = checkAnnotated ? activeAnnotations(reader, 'check', rawFailures.map(item => item.id), FILTER_ANNOTATIONS.check) : null;
  const failures = checkFlags ? rawFailures.filter(item => !checkFlags.has(item.id)).slice(0, count) : rawFailures;

  const bugAnnotated = hasActiveAnnotation(db, 'bug', FILTER_ANNOTATIONS.bug);
  const rawBugs = reader.protectedBugs?.({ files, limit: bugAnnotated ? count + 6 : count })?.bugs ?? [];
  const bugFlags = bugAnnotated ? activeAnnotations(reader, 'bug', rawBugs.map(item => item.id), FILTER_ANNOTATIONS.bug) : null;
  const bugs = bugFlags ? rawBugs.filter(item => !bugFlags.has(item.id)).slice(0, count) : rawBugs;

  const lines = [...new Set([
    ...failures.map(memoryModules().formatBriefFailure),
    ...bugs.map(bug => '- Fixed issue ' + utf8Prefix(bug.title, 110) + ' | ' + utf8Prefix(bug.protections.map(item => item.command).join(', '), 140)),
  ])];
  const digestCap = small ? (lines.length < 2 ? 1 : 0) : Math.min(3, Math.max(0, 5 - lines.length));
  const digests = digestCap > 0 ? briefDigests(reader, files, digestCap) : [];
  const slotsLeft = 5 - lines.length - digests.length;
  const history = !small && digests.length < 3 && slotsLeft > 0 ? briefFileHistory(reader, db, files, brief, taskId, slotsLeft) : [];
  const markdown = briefSection('Related checks and fixes', [...lines, ...digests, ...history.map(item => item.line)], Math.min(small ? 530 : 1010, limit));
  const shown = new Set(markdown.split('\n'));
  return { markdown, exclude: history.filter(item => item.id && shown.has(item.line)).map(item => item.id) };
}

function briefTaskBoard(db, taskId) {
  if (!db?.prepare) return '';
  const excludeStale = hasTable(db, 'memory_annotations')
    ? " AND NOT EXISTS (SELECT 1 FROM memory_annotations a WHERE a.entity_type='task' AND a.entity_id=t.id"
      + " AND a.annotation_kind IN ('stale_waiting','settled_task') AND a.status='active')"
    : '';
  const active = db.prepare("SELECT id,seat,status,title,coalesce((SELECT r.allow_globs_json FROM runs r WHERE r.task_id=t.id AND r.ended_at IS NULL "
    + "ORDER BY r.started_at DESC,r.rowid DESC LIMIT 1),t.allow_globs_json) AS scope FROM tasks t "
    + "WHERE id<>? AND archived=0 AND status IN ('planned','queued','running','waiting','blocked','changes_requested','handed_back')"
    + excludeStale + ' ORDER BY updated_at DESC,id DESC LIMIT 12').all(taskId);
  if (!active.length) return '';
  const lines = active.map(({ id, seat, status, title, scope }) =>
    '- ' + id + ' | ' + (seat ?? 'unassigned') + ' | ' + status + ' | '
    + fitBriefItems(JSON.parse(scope), ', ', 110) + ' | ' + utf8Prefix(title.replace(/\s+/g, ' '), 125));
  return briefSection('Project tasks', lines, 1010);
}

function briefSearchAnnotations(reader, items) {
  const byKey = new Map();
  if (!items.length) return byKey;
  for (const type of ['change', 'bug', 'timeline']) {
    const ids = items.filter(item => item.entity_type === type).map(item => item.entity_id);
    if (!ids.length) continue;
    for (const [id, set] of activeAnnotations(reader, type, ids, [...FILTER_ANNOTATIONS[type], 'stale_path'])) byKey.set(type + ':' + id, set);
  }
  return byKey;
}

function briefFileHistory(reader, db, files, brief, taskId, limit) {
  const path = files.find(file => !/[*?]/.test(file));
  const changeAnnotated = path && hasActiveAnnotation(db, 'change', FILTER_ANNOTATIONS.change);
  const rawHistory = path ? reader.fileHistory?.({ path, limit: Math.min(3, limit) + (changeAnnotated ? 4 : 0), include_checks: false, include_bugs: false })?.entries ?? [] : [];
  const changeFlags = changeAnnotated ? activeAnnotations(reader, 'change', rawHistory.map(row => row.change_id), FILTER_ANNOTATIONS.change) : null;
  const history = (changeFlags ? rawHistory.filter(row => !changeFlags.has(row.change_id)) : rawHistory).slice(0, Math.min(3, limit));
  if (history.length) return history.map(row => ({ line: '- ' + path + ' | ' + utf8Prefix(row.commit_subject ?? row.change_kind, 120) }));
  if (limit < 4) return [];
  const query = brief.match(/[\p{L}\d_.-]{3,}/gu)?.slice(0, 2).join(' ');
  const searchAnnotated = hasTable(db, 'memory_annotations') && (hasActiveAnnotation(db, 'timeline', [...FILTER_ANNOTATIONS.timeline, 'stale_path'])
    || hasActiveAnnotation(db, 'bug', [...FILTER_ANNOTATIONS.bug, 'stale_path']) || hasActiveAnnotation(db, 'change', FILTER_ANNOTATIONS.change));
  const rawMatches = query ? reader.search?.({ query, kinds: ['change', 'bug', 'timeline'], limit: searchAnnotated ? 6 : 2 })?.items ?? [] : [];
  const flags = searchAnnotated ? briefSearchAnnotations(reader, rawMatches) : null;
  const filtered = rawMatches.filter(item => {
    if (item.task_id === taskId) return false;
    const set = flags?.get(item.entity_type + ':' + item.entity_id);
    return !set || !FILTER_ANNOTATIONS[item.entity_type]?.some(kind => set.has(kind));
  }).slice(0, 2);
  return filtered.map(item => {
    const stalePath = flags?.get(item.entity_type + ':' + item.entity_id)?.has('stale_path');
    return {
      line: '- ' + utf8Prefix(item.title, 120) + ' | ' + utf8Prefix(item.snippet, stalePath ? 100 : 120) + (stalePath ? STALE_PATH_HINT : ''),
      id: item.entity_type === 'timeline' ? item.entity_id : null,
    };
  });
}

function briefRecentRoleFindings(db, reader, { exclude = [], maxBytes = 800 } = {}) {
  if (!hasActiveAnnotation(db, 'timeline', ['duplicate_of', 'superseded', 'stale_path'])) {
    return reader.formatRecentRoleFindings({ exclude, maxBytes });
  }
  const heading = '## Recent role findings\n';
  const rows = db.prepare(`SELECT t.id,t.body,EXISTS(SELECT 1 FROM memory_annotations a WHERE a.entity_type='timeline' AND a.entity_id=t.id
      AND a.annotation_kind='stale_path' AND a.status='active') AS stale_path
    FROM timeline t WHERE t.kind='role_finding' AND length(trim(t.body))>0
      AND NOT EXISTS(SELECT 1 FROM memory_annotations a WHERE a.entity_type='timeline' AND a.entity_id=t.id
        AND a.annotation_kind IN ('duplicate_of','superseded') AND a.status='active')
    ORDER BY t.occurred_at DESC,t.seq DESC LIMIT 6`).all().filter(row => !exclude.includes(row.id)).slice(0, 2);
  if (!rows.length) return '';
  const perLine = Math.min(360, Math.floor((maxBytes - Buffer.byteLength(heading)) / rows.length) - 3);
  if (perLine < 8) return '';
  const hintBytes = Buffer.byteLength(STALE_PATH_HINT);
  return heading + rows.map(row => {
    const flat = row.body.replace(/\s+/g, ' ').trim();
    const withHint = row.stale_path && perLine > hintBytes + 8;
    return '- ' + clipText(flat, withHint ? perLine - hintBytes : perLine) + (withHint ? STALE_PATH_HINT : '');
  }).join('\n') + '\n';
}

function memoryRunInput(id, options, brief, head, startedAt) {
  return { run_id: id, task_id: options.taskId, parent_task_id: options.parentTaskId, depends_on: options.dependsOn,
    title: options.title, description: brief, brief_text: brief, role_type: options.role, task_kind: taskKind(options),
    seat: options.seat ?? null, agent: options.agent, requested_model: options.model, cwd: options.cwd, worktree_branch: head?.branch ?? null,
    base_commit: head?.commit ?? null, allow: options.allow, read_only: isReadOnly(options), small: !!options.small, started_at: startedAt };
}

function startMemoryRun({ options, brief, head, env, id, openMemory, fingerprint, leadId, notice = () => {} }) {
  let memory;
  try { memory = openMemory(options.cwd, { env, dispatch: true }); }
  catch { notice('memory_write_unavailable', 'open'); }
  const writeMemory = dispatchMemoryWriter(memory, notice);
  try {
    const row = memoryRunInput(id, options, brief.toString('utf8'), head, Date.now());
    const run = writeMemory('createRun', { ...row, ...(leadId && { lead_id: leadId, helper_pid: process.pid }) });
    const taskId = run?.task_id;
    const memoryRun = taskId || run?.spooled || run?.pending;
    const codeState = memoryRun ? fingerprint(options.cwd, env, memory?.gitRoot) : null;
    const memoryContext = run?.available === false ? '' : dispatchMemoryContext(memory, id, taskId, options, brief, notice, codeState);
    const memorySeat = options.seat ?? run?.seat ?? (taskId ? memory?.reader?.getEntry({ entity_type: 'task', entity_id: taskId })?.data?.seat : null);
    const recordRunFact = fact => writeMemory('run_fact', fact);
    return { memory, writeMemory, recordRunFact, taskId, memoryRun, memoryContext, codeState, memorySeat };
  } catch (error) {
    memory?.close?.();
    throw error;
  }
}

function memoryChange(before, after, dirtyBytes, changed, allow, outOfScope) {
  if (!changed?.length) return null;
  let files;
  try { files = diffStatsBetween(before, after, dirtyBytes, changed); }
  catch { files = changed.map(file_path => ({ file_path, op: 'U', lines_added: null, lines_deleted: null })); }
  return {
    change_kind: 'worker_diff', attribution_confidence: 'proven', out_of_scope_count: outOfScope.length,
    files: files.map(file => ({ ...file, in_scope: matches(allow, file.file_path) && (!file.old_path || matches(allow, file.old_path)) })),
  };
}

function memoryFinalInput(runId, taskId, report) {
  const { result, answer, reason, exitCode, needsDecision, codeState, startCodeState, measured, change, route, verdict, sessionId, refused, confirmed } = report;
  const body = result?.answer ?? answer;
  const bounded = utf8Prefix(body, 200 * 1024);
  const reports = result?.verification?.ran ?? [];
  const inferred = codeState != null && codeState !== startCodeState;
  const checks = reports.flatMap(row => typeof row?.command === 'string' && row.command.trim()
    ? [{ command: row.command, status: row.result, summary: row.note, code_fingerprint: codeState, code_fingerprint_inferred: inferred }] : []);
  const unverified = [...(result?.verification?.unverified ?? []),
    ...(body !== bounded ? ['The full legacy answer exceeded 200 KiB. It is retained in the role artifact.'] : []),
    ...(checks.length < reports.length ? ['A reported check had no command. The original report is in the role artifact.'] : [])];
  return { run_id: runId, task_id: taskId, exit_code: exitCode, reason, ended_at: Date.now(), needs_decision: needsDecision,
    answer_text: bounded, answer_source: result?.source ?? (answer ? 'final-text' : 'none'), findings: result?.findings,
    ...(report.detail && { end_detail: report.detail }), ...(reason === 'killed' && report.stoppedBy && { stopped_by: report.stoppedBy }),
    needs_decision_json: needsDecision ? result?.needsDecision : null,
    needs_approval: result?.needsApproval, refused, unverified, change,
    checks,
    provider_session_id: confirmed ? sessionId : null, observed_model: confirmed ? route.model : 'unreported',
    effort: confirmed ? route.effort : null, fast: confirmed ? route.fast : null, routing_verdict: confirmed ? verdict : null,
    active_ms: measured.activeMs, input_tokens: measured.inputTokens, cached_tokens: measured.cachedTokens, output_tokens: measured.outputTokens,
    total_output_tokens: measured.totalOutputTokens, reported_cost_usd: measured.reportedCostUsd };
}

function settleDetachedMemory(entry, reason, env, notice) {
  let memory;
  try {
    memory = openDispatchMemory(entry.cwd, { env, dispatch: true, existing: true });
    if (!memory.writer) return;
    const pending = queuedRunWrites(memory.dir, 'pending-writes', entry.id);
    if (pending.has('finalizeRun')) return;
    const record = memory.reader?.getEntry({ entity_type: 'run', entity_id: entry.id });
    if (record?.data?.ended_at != null) return;
    if (!record?.data && !pending.has('createRun')) {
      if (memory.reader && record?.available !== false) return;
      const archived = queuedRunWrites(memory.dir, 'recovery-writes', entry.id);
      if (archived.has('finalizeRun') || !entry.memoryAdmitted && !archived.has('createRun')) return;
    }
    // Preserve the order of a queued admission, routing or wait before the handback.
    const writer = pending.size ? memory.deferWrites() : memory.writer;
    const result = writer.finalizeRun({ run_id: entry.id, reason, ended_at: Date.now(), exit_code: entry.exitCode || 1 });
    if (result?.available === false) notice(result.spooled ? 'memory_write_spooled' : 'memory_write_unavailable', 'finalizeRun');
  } catch (error) {
    if (error.code !== 'memory.run_already_finalized') notice('memory_write_unavailable', 'finalizeRun');
  } finally { memory?.close?.(); }
}

function saveRoleHandback(binding, env, result) {
  const memory = openDispatchMemory(binding.cwd, { env, dispatch: true, existing: true });
  try {
    if (memory.dbPath !== binding.dbPath || !memory.writer) throw new Error('The role project record is unavailable.');
    const writer = memory.pendingRunWrites(binding.runId).size ? memory.deferWrites() : memory.writer;
    const saved = writer.saveRunHandback({ run_id: binding.runId, task_id: binding.taskId, answer: result.answer, calls: result.calls,
      needsDecision: result.needsDecision, needsApproval: result.needsApproval, findings: result.findings, verification: result.verification });
    if (saved?.available === false && !saved.spooled) throw new Error('The project could not retain the role handback.');
  } finally { memory.close(); }
}

module.exports = { openDispatchMemory, readCodeFingerprint, startMemoryRun, dispatchMemoryContext, recordDetachedControl,
  memoryChange, memoryFinalInput, saveRoleHandback, settleDetachedMemory, roleMemoryUnavailable, recordRoomMessage, roomTimelineInput, roomImages };
