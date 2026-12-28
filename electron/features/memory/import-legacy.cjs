const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile: execute } = require('node:child_process');
const { isDeepStrictEqual, promisify } = require('node:util');
const { createHash } = require('node:crypto');
const { processAlive, runLiveness } = require('../team/run-liveness.cjs');
const {
  FINAL_STATES, batchChangedPaths, checkpointMemoryWal, getRow, gitExecEnv, insertRow, isUnavailable,
  legacyIncidentInfo, projectPath, runInTx, timelineId, updateRow,
} = require('./db.cjs');
const { applySpoolOperation, registerLegacyReply, repairTimelineRounds, recordRunFact, runFactRow, runFactTypes } = require('./write.cjs');
const { MARKDOWN_VIEW, listLegacyFiles, readLegacyFile, readMarkdownEntries, generatedMemoryView, regularStamp } = require('./legacy-files.cjs');

const exec = promisify(execute);
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SESSION = /\bsession\s+([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/i;
const CONTROL = new Set(['intervention', 'stop', 'withdrawn', 'control-receipt']);
const RETIRED = new Set(['meeting', 'skip', 'consolidate']);
const ROLES_ENDED = new Set(['end', 'roundtable', 'review', 'investigate', 'core', 'ui-check', 'frontend', 'test', 'docs', 'small']);

const number = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const time = (...values) => values.find(value => number(value) != null && value !== 0) ?? null;
const string = (...values) => values.find(value => typeof value === 'string' && value.trim()) ?? null;
const object = row => row && typeof row === 'object' && !Array.isArray(row);
const fastBit = value => value === 'ultrafast' ? 1 : typeof value === 'boolean' ? Number(value) : null;
const hash = value => createHash('sha1').update(JSON.stringify(value)).digest('hex');
const json = value => JSON.stringify(value);
const body = value => typeof value === 'string' ? value : json(value ?? '');
const rawGitPath = value => value && !value.startsWith('/') && value.split('/').every(part => part && part !== '.' && part !== '..');

async function optionalRead(file) {
  if (!file) return '';
  try { return await fs.readFile(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

async function directoryOf(dir) {
  if (!dir) return [];
  try { return await fs.readdir(dir, { withFileTypes: true }); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function readLines(content, summary) {
  const rows = [];
  for (const line of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!object(row)) throw new Error('Invalid legacy row');
      rows.push(row);
    } catch { summary.malformed++; }
  }
  return rows;
}

async function readTeamSources(dir, files) {
  const sources = await Promise.all(files.map(file => readLegacyFile(dir, file)));
  for (const source of sources) {
    if (source.text === undefined) continue;
    if (source.kind === 'markdown') {
      source.lines = source.text.split(/\r?\n/).filter(line => line.trim()).length;
    } else {
      source.rows = readLines(source.text, source);
      source.entries = source.lines = source.rows.length + source.malformed;
    }
  }
  return sources;
}

const detachedFiles = entries => entries.filter(entry => entry.isFile() && entry.name.endsWith('.json'));

async function listDetachedFiles(teamDir) {
  if (!teamDir) return [];
  const dir = path.join(teamDir, 'detached');
  const entries = detachedFiles(await directoryOf(dir)).sort((left, right) => left.name.localeCompare(right.name));
  const files = await Promise.all(entries.map(async ({ name }) => {
    try {
      const stamp = regularStamp(await fs.lstat(path.join(dir, name), { bigint: true }));
      return stamp && { name, stamp };
    } catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
  }));
  return files.filter(Boolean);
}

async function detachedRows(teamDir, summary, files) {
  if (!teamDir) return [];
  const dir = path.join(teamDir, 'detached'), rows = [];
  for (const entry of files ?? detachedFiles(await directoryOf(dir))) {
    let text;
    try { text = await fs.readFile(path.join(dir, entry.name), 'utf8'); } catch (error) {
      if (error.code !== 'ENOENT') summary.unread.push(entry.name);
      continue;
    }
    try {
      const row = JSON.parse(text);
      if (!object(row) || row.id !== path.basename(entry.name, '.json') || !Array.isArray(row.argv)
        || (row.format != null && (row.format !== 'agentrix.detached-run' || row.version !== 2))) throw new Error('Invalid detached run');
      rows.push(row);
    } catch { summary.malformed++; }
  }
  return rows;
}

function receiptArgs(argv = []) {
  const flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    if (typeof argv[i] !== 'string' || !argv[i].startsWith('--')) continue;
    const match = /^(--[\w-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!match) continue;
    const [, flag, inline] = match;
    const next = inline ?? argv[i + 1];
    const takesValue = ['--seat', '--allow', '--role', '--title', '--model', '--agent', '--task-kind', '--branch', '--base-commit', '--cwd'].includes(flag);
    if (takesValue && typeof next === 'string' && (inline != null || !next.startsWith('--'))) {
      flags.set(flag, [...flags.get(flag) ?? [], next]);
      if (inline == null) i++;
    } else if (['--read-only', '--small'].includes(flag)) flags.set(flag, [true]);
  }
  return flags;
}

// A failed start can precede a real end. Only a settled receipt proves that it was the final outcome.
function detachedEnd(receipt, now) {
  if (!receipt || receipt.format != null && (receipt.format !== 'agentrix.detached-run' || receipt.version !== 2)) return null;
  const { id, ended, startFailed } = receipt;
  if (ended != null) {
    const at = number(ended.at) ?? time(receipt.endedAt);
    return ended.type === 'dispatch.ended' && ended.id === id && at != null ? { ...ended, at } : null;
  }
  if (startFailed != null) {
    if (receipt.settled !== true || !object(startFailed) || !string(startFailed.code, startFailed.message) || startFailed.id != null && startFailed.id !== id
      || startFailed.type != null && startFailed.type !== 'dispatch.start-failed') return null;
    return { at: time(receipt.endedAt, startFailed.at) ?? now, reason: startFailed.code === 'timeout' ? 'unconfirmed' : 'error',
      detail: string(startFailed.message), exitCode: number(receipt.exitCode) ?? number(startFailed.exitCode) ?? 1 };
  }
  return time(receipt.endedAt) == null || receipt.format && !receipt.settled ? null : { at: receipt.endedAt, reason: receipt.endReason };
}

function startedEvent(receipt) {
  const event = receipt?.started;
  return event?.type === 'dispatch.started' && event.id === receipt.id ? event : null;
}

function makeLegacyRun(journal, receipt, ended, now, agentHint) {
  const id = journal?.id ?? receipt.id, flags = receiptArgs(receipt?.argv);
  const flag = name => flags.get(name)?.at(-1);
  const started = startedEvent(receipt);
  const at = time(receipt?.createdAt, receipt?.startedAt, started?.at);
  const began = time(receipt?.startedAt, started?.at);
  const finished = ended?.at ?? time(journal?.time);
  const reason = string(ended?.reason, receipt?.endReason, journal?.reason);
  const status = finished != null || journal ? FINAL_STATES[reason] ?? 'handed_back' : started || receipt?.confirmedAt ? 'running' : 'queued';
  const origin = receipt ? 'legacy_detached' : 'legacy_journal';
  const title = string(journal?.title, flag('--title')) ?? 'unknown';
  const role = string(journal?.role, flag('--role')) ?? 'unknown';
  const agent = string(ended?.agent, started?.agent, journal?.agent, agentHint, flag('--agent')) ?? 'unknown';
  const model = string(ended?.model, started?.model, journal?.model) ?? 'unreported';
  const allow = json(flags.get('--allow') ?? []);
  const seat = string(flag('--seat')) ?? 'unknown';
  const taskId = 'legacy:jrn:' + id;
  const routing = ended?.routing ?? started?.routing ?? receipt?.routing;
  const verdict = typeof routing === 'string' ? routing : routing?.verdict;
  return {
    task: {
      id: taskId, title, description: '', role_type: role, seat, allow_globs_json: allow, read_only: flags.has('--read-only') ? 1 : 0,
      status, created_by: 'legacy', origin_source: origin, archived: 1, created_at: at, updated_at: finished ?? at ?? now,
    },
    run: {
      id, task_id: taskId, seat, role_type: role, task_kind: string(journal?.kind, flag('--task-kind')), agent,
      requested_model: string(flag('--model')), observed_model: model, effort: string(ended?.effort, started?.effort, routing?.effort),
      fast: fastBit(ended?.fast ?? started?.fast ?? routing?.fast), routing_verdict: ['ok', 'mismatch', 'unverified'].includes(verdict) ? verdict : null,
      provider_session_id: string(started?.session, journal?.session), cwd: string(receipt?.cwd, flag('--cwd')),
      worktree_branch: string(flag('--branch')), base_commit: string(flag('--base-commit')), allow_globs_json: allow,
      read_only: flags.has('--read-only') ? 1 : 0, small: flags.has('--small') ? 1 : 0, answer_source: 'none',
      started_at: began, confirmed_at: time(receipt?.confirmedAt, started?.at), ended_at: finished,
      end_reason: finished != null || journal ? reason ?? 'unknown' : null,
      end_detail: string(ended?.detail), stopped_by: ['owner', 'lead'].includes(ended?.stoppedBy) ? ended.stoppedBy : null,
      exit_code: Number.isSafeInteger(ended?.exitCode ?? receipt?.exitCode) ? (ended?.exitCode ?? receipt.exitCode) : null,
      refused_json: json(ended?.refused ?? receipt?.refused ?? []),
      needs_decision_json: receipt?.needsDecision == null ? null : json(receipt.needsDecision),
      active_ms: number(journal?.activeMs), input_tokens: number(journal?.inputTokens), cached_tokens: number(journal?.cachedTokens),
      output_tokens: number(journal?.outputTokens), total_output_tokens: number(journal?.totalOutputTokens), origin_source: origin,
    },
  };
}

function legacyRunEvent(db, task, run, from = null) {
  insertRow(db, 'task_events', {
    id: 'legacy:event:' + run.id + (from ? ':finish' : ''), task_id: task.id, run_id: run.id, from_status: from,
    to_status: task.status, realized_state: task.realized_state ?? 'unverified', actor_kind: 'legacy',
    evidence_kind: 'legacy_import', evidence_ref: run.id, occurred_at: run.ended_at ?? run.started_at,
  }, { duplicate: true });
}

const EMPTY = new Set([null, undefined, '', 'unknown', 'unreported', '[]']);
// A row made from a journal line alone holds 0 for a flag it never knew. Its end is recorded with the task's status, not here.
function fillUnknown(db, table, stored, row) {
  const values = Object.fromEntries(Object.entries(row).filter(([field, value]) => field !== 'ended_at' && !EMPTY.has(value)
    && (EMPTY.has(stored[field]) || ['read_only', 'small'].includes(field) && value > stored[field])));
  updateRow(db, table, stored.id, values);
  return { ...stored, ...values };
}

function completeImportedRun(db, existing, task, run, receipt, ended, teamDir) {
  const live = existing.origin_source === 'live';
  if (live && (existing.ended_at != null || !ended)) return existing;
  if (existing.ended_at == null && ended && (existing.helper_pid && processAlive(existing.helper_pid) !== false
    || receipt.helperPid && processAlive(receipt.helperPid) !== false
    || teamDir && runLiveness(path.join(teamDir, 'board'), existing.id) !== false)) return existing;
  if (existing.agent === 'unknown' && run.agent !== 'unknown') {
    updateRow(db, 'runs', existing.id, { agent: run.agent });
    existing = { ...existing, agent: run.agent };
  }
  if (receipt && existing.origin_source === 'legacy_journal') {
    existing = fillUnknown(db, 'runs', existing, run);
    fillUnknown(db, 'tasks', getRow(db, 'tasks', existing.task_id), task);
  }
  if (existing.ended_at != null || run.ended_at == null) return existing;
  const finishFields = ['ended_at', 'end_reason', 'end_detail', 'stopped_by', 'exit_code', 'active_ms', 'input_tokens', 'cached_tokens', 'output_tokens', 'total_output_tokens'];
  const values = Object.fromEntries(finishFields.filter(field => run[field] != null).map(field => [field, run[field]]));
  if (existing.provider_session_id == null && run.provider_session_id != null) values.provider_session_id = run.provider_session_id;
  if (run.observed_model !== 'unreported') values.observed_model = run.observed_model;
  if (live && existing.pending_handback_json && ended) {
    applySpoolOperation(db, 'finalizeRun', { id: 'receipt:' + run.id, at: run.ended_at, args: [{ run_id: run.id, ...values }] });
    return getRow(db, 'runs', run.id);
  }
  updateRow(db, 'runs', existing.id, values);
  const previous = getRow(db, 'tasks', existing.task_id);
  const active = previous && ['planned', 'queued', 'running', 'waiting', 'blocked'].includes(previous.status);
  if (active && (live || previous.archived)) {
    updateRow(db, 'tasks', previous.id, { status: task.status, updated_at: Math.max(previous.updated_at, task.updated_at) });
  }
  if (previous && (live || active && previous.archived)) legacyRunEvent(db, { ...previous, status: active ? task.status : previous.status }, run, previous.status);
  return { ...existing, ...values };
}

const isJournalEnd = row => ROLES_ENDED.has(row.type) && !!string(row.id) && (row.type === 'end' || Object.hasOwn(row, 'session'));
// A current-format receipt that has not ended belongs to a helper that records its own run, perhaps a moment after the
// receipt appears. It is live, not history: claiming it gave that run a legacy task. The import takes it once it ends.
function importRuns(db, journal, receipts, summary, now, teamDir) {
  const ends = new Map(), hints = new Map(), byRun = new Map(), bySession = new Map();
  for (const row of journal) {
    if (isJournalEnd(row)) ends.set(row.id, row);
    if (['skip', 'meeting'].includes(row.type) && string(row.id) && string(row.agent) && row.agent !== 'unknown') {
      const known = hints.get(row.id);
      hints.set(row.id, known === undefined || known === row.agent ? row.agent : null);
    }
  }
  const detached = new Map();
  for (const receipt of receipts) {
    const ended = detachedEnd(receipt, now);
    if (!ended && receipt.format === 'agentrix.detached-run' && !ends.has(receipt.id)
      && getRow(db, 'runs', receipt.id)?.origin_source !== 'legacy_journal') continue;
    detached.set(receipt.id, { receipt, ended });
  }
  summary.detached_matched = [...detached.keys()].filter(id => ends.has(id)).length;
  for (const id of new Set([...ends.keys(), ...detached.keys()])) {
    const end = ends.get(id), { receipt, ended } = detached.get(id) ?? {};
    const { task, run } = makeLegacyRun(end, receipt, ended, now, hints.get(id));
    let existing = getRow(db, 'runs', id);
    if (!existing) {
      summary.tasks += insertRow(db, 'tasks', task, { duplicate: true });
      summary.runs += insertRow(db, 'runs', run, { duplicate: true });
      legacyRunEvent(db, task, run);
      existing = run;
    } else existing = completeImportedRun(db, existing, task, run, receipt, ended, teamDir);
    byRun.set(id, existing);
    const session = existing.provider_session_id, when = time(end?.time, existing.ended_at);
    if (end && session && when != null) {
      const key = session.toLowerCase();
      if (!bySession.has(key)) bySession.set(key, []);
      bySession.get(key).push({ run: existing, when });
    }
  }
  return { byRun, bySession };
}

function legacyTimeline(db, summary, now, row) {
  const { kind = 'legacy_memory', speaker_kind = 'unknown', run, ...values } = row;
  const inserted = insertRow(db, 'timeline', {
    kind, speaker_kind, run_id: run?.id ?? null, task_id: run?.task_id ?? null, recorded_at: now,
    provenance: 'legacy_import', ...values,
  }, { duplicate: true });
  summary.timeline += inserted;
  return inserted;
}

function verifyTimeline(db, summary, now, row) {
  legacyTimeline(db, summary, now, row);
  return getRow(db, 'timeline', row.id) ? 'mapped' : 'missing';
}

function importControl(db, summary, now, row, run) {
  const message = row.messageId;
  const details = [row.type, message, row.status ?? null, row.reason ?? null, typeof row.text === 'string' ? row.text : null];
  const id = 'legacy:control:' + hash(message ? details : row);
  const owner = row.type === 'intervention' || row.type === 'stop';
  return verifyTimeline(db, summary, now, {
    id, run, kind: row.type === 'intervention' ? 'owner_intervention' : row.type === 'stop' ? 'owner_stop' : 'legacy_memory',
    speaker_kind: owner ? 'owner' : 'unknown', occurred_at: time(row.at, row.time),
    body: typeof row.text === 'string' ? row.text : json(row), metadata_json: json(row),
  });
}

function isIncident(row) {
  return row.type === 'finding' || row.type === 'incident' || ('cause' in row && 'fix' in row && !row.id);
}

function importIncident(db, summary, now, row) {
  const info = legacyIncidentInfo(row);
  if (!info.title) return 'retired';
  const id = 'legacy:bug:' + hash(row), at = time(row.time, row.at) ?? now;
  summary.bugs += insertRow(db, 'bugs', {
    id, title: info.title, description: json(row), found_by_kind: 'legacy',
    severity: ['critical', 'high', 'medium', 'low'].includes(row.severity) ? row.severity : 'unknown',
    status: info.fixed ? 'fixed' : 'open', attribution_evidence: 'legacy_journal_unverified', created_at: at, updated_at: at,
  }, { duplicate: true });
  insertRow(db, 'bug_events', {
    id, bug_id: id, event_kind: 'created', payload_json: json(row), actor_kind: 'legacy', occurred_at: at,
  }, { duplicate: true });
  return getRow(db, 'bugs', id) && getRow(db, 'bug_events', id) ? 'mapped' : 'missing';
}

function importJournalRow(db, summary, now, links, row) {
  if (RETIRED.has(row.type)) return 'retired';
  if (runFactTypes.includes(row.type)) {
    const projected = runFactRow(row);
    if (!projected) return 'malformed';
    summary.run_facts += recordRunFact(db, row).added;
    const stored = getRow(db, 'run_facts', projected.id);
    return stored && isDeepStrictEqual(JSON.parse(stored.fact_json), row) ? 'mapped' : 'missing';
  }
  if (isIncident(row)) return importIncident(db, summary, now, row);
  const outcome = verifyTimeline(db, summary, now, {
    id: 'legacy:jrn-entry:' + hash(row), run: links.byRun.get(row.id), occurred_at: time(row.time, row.at), title: string(row.title, row.type),
    body: json(row),
  });
  return isJournalEnd(row) && !getRow(db, 'runs', row.id) ? 'missing' : outcome;
}

function importMemoryRow(db, summary, now, links, accumulated, row) {
  if (row.v !== undefined && row.v !== 1 || typeof row.text !== 'string' && !object(row.text)) return 'malformed';
  const at = time(row.at);
  let run = typeof row.runId === 'string' ? links.byRun.get(row.runId) ?? getRow(db, 'runs', row.runId) : null;
  if (CONTROL.has(row.source)) return importControl(db, summary, now, { ...row, ...(object(row.text) ? row.text : {}), id: row.runId, type: row.source }, run);
  const finding = row.source === 'findings' || row.source === 'legacy-findings';
  const session = row.source === 'legacy-markdown' ? SESSION.exec(row.title ?? '')?.[1] : null;
  let joined = false;
  if (!run && session && at != null) {
    const hits = (links.bySession.get(session.toLowerCase()) ?? []).filter(candidate => Math.abs(candidate.when - at) <= 300_000);
    if (hits.length === 1) { run = hits[0].run; joined = true; }
  }
  const known = finding && run;
  if (known && run.origin_source !== 'live') {
    if (!accumulated.has(run.id)) accumulated.set(run.id, new Set(JSON.parse(run.findings_json || '[]')));
    accumulated.get(run.id).add(body(row.text));
  }
  return verifyTimeline(db, summary, now, {
    id: 'legacy:mem:' + hash(row), run, kind: finding ? 'role_finding' : 'legacy_memory', speaker_kind: known ? 'role' : 'unknown',
    speaker_seat: known ? run.seat : null, speaker_agent: known ? run.agent : null, speaker_model: known ? run.observed_model : null,
    provider_session_id: session ?? run?.provider_session_id ?? null, title: string(row.title), body: body(row.text),
    occurred_at: at, provenance: joined ? 'legacy_session_join' : 'legacy_import', metadata_json: json({ source: row.source ?? null }),
  });
}

const viewProof = 'legacy.markdown_view';
const markdownKey = (source, title, text) => hash([source, string(title), text]);

function verifyGeneratedView(db, file, memory, now) {
  if (file.name !== 'memory.md' || !file.text.startsWith(MARKDOWN_VIEW)) return false;
  const active = memory.find(source => source.name === 'memory.jsonl');
  const view = generatedMemoryView(active?.rows ?? [], active?.lines ?? 0);
  if (view.text === file.text && !active?.missing) {
    file.entries = file.mapped = view.entries;
    mark(db, viewProof, { sha256: file.sha256, entries: view.entries }, now);
    return true;
  }
  const previous = db.prepare('SELECT value FROM meta WHERE key=?').get(viewProof);
  const proof = previous && JSON.parse(previous.value);
  if (proof?.sha256 === file.sha256) {
    file.entries = file.mapped = proof.entries;
    return true;
  }
  if (!memory.length) return false;
  file.entries = file.missing = 1;
  return true;
}

function importMarkdown(db, sources, memory, importRow, now) {
  const files = sources.filter(file => file.kind === 'markdown' && file.text !== undefined);
  if (!files.length) return;
  const stored = db.prepare("SELECT title,body,json_extract(metadata_json,'$.source') AS source FROM timeline WHERE kind='legacy_memory' "
    + "AND id LIKE 'legacy:mem:%' AND json_extract(metadata_json,'$.source') IN ('legacy-markdown','legacy-preface')").all();
  // Older importers picked different timestamps from identical headings. The heading and body retain the original text.
  const mapped = new Set(stored.map(row => markdownKey(row.source, row.title, row.body)));
  for (const file of files) {
    if (verifyGeneratedView(db, file, memory, now)) continue;
    const rows = readMarkdownEntries(file.text);
    file.entries = rows.length;
    for (const row of rows) {
      const key = markdownKey(row.source, row.title, row.text);
      const result = mapped.has(key) ? 'mapped' : importRow(row);
      file[result]++;
      if (result === 'mapped') mapped.add(key);
    }
  }
}

function importTeamSources(db, summary, now, sources, receipts, teamDir) {
  const journal = sources.filter(file => file.kind === 'journal'), memory = sources.filter(file => file.kind === 'memory');
  const links = importRuns(db, journal.flatMap(file => file.rows ?? []), receipts, summary, now, teamDir);
  const accumulated = new Map();
  const importRow = row => importMemoryRow(db, summary, now, links, accumulated, row);
  for (const file of journal) for (const row of file.rows ?? []) file[importJournalRow(db, summary, now, links, row)]++;
  for (const file of memory) for (const row of file.rows ?? []) file[importRow(row)]++;
  importMarkdown(db, sources, memory, importRow, now);
  for (const [id, findings] of accumulated) updateRow(db, 'runs', id, { findings_json: json([...findings]) });
  for (const file of sources) {
    summary.skipped += file.retired;
    summary.malformed += file.malformed;
    summary.unprojected += file.missing;
  }
}

function archiveChecks(db, summary, now, round, rawId, at) {
  for (const [index, value] of (Array.isArray(round.checks) ? round.checks : []).entries()) {
    const command = typeof value === 'string' ? string(value.replace(/（失败）$/, '')) : string(value?.command);
    if (!command) { summary.unprojected++; continue; }
    const status = typeof value === 'string' ? (value.endsWith('（失败）') ? 'fail' : 'pass') : value.status ?? value.result;
    if (!['pass', 'fail', 'skipped', 'error', 'running'].includes(status)) { summary.unprojected++; continue; }
    summary.checks += insertRow(db, 'checks', {
      id: rawId + ':check:' + hash([index, value]), command, source: 'legacy', status, summary: typeof value === 'string' ? value : string(value.summary),
      recorded_at: at ?? now,
    }, { duplicate: true });
  }
}

function archiveFiles(db, summary, now, round, id, at, archiveRoot, indexed) {
  const files = (Array.isArray(round.files) ? round.files : []).map(file => {
    if (typeof file !== 'string') return null;
    return projectPath(path.isAbsolute(file) && archiveRoot ? path.relative(archiveRoot, file) : file);
  }).filter(Boolean);
  if (!files.length) return;
  summary.changes += insertRow(db, 'changes', {
    id, change_kind: 'legacy_round_files', attribution_confidence: 'unknown', seat: 'unknown', model: 'unknown', recorded_at: at ?? now,
  }, { duplicate: true });
  for (const file of new Set(files)) {
    const inserted = insertRow(db, 'change_files', { change_id: id, file_path: file, op: 'U' }, { duplicate: true });
    summary.change_files += inserted;
    if (inserted) indexed.add(id);
  }
}

function importArchive(db, summary, now, rows, archiveRoot, indexed) {
  const touched = [];
  for (const round of rows) {
    const key = string(round.key);
    const id = 'legacy:round:' + (key ?? hash(round)), at = time(round.at);
    const session = string(round.session);
    const files = Array.isArray(round.files) ? round.files.filter(file => typeof file === 'string') : [];
    const versions = {
      ask: { speaker_kind: 'unknown', agent: null, text: round.ask },
      reply: { speaker_kind: 'orchestrator', agent: string(round.agent), text: round.reply },
    };
    for (const [part, row] of Object.entries(versions)) {
      if (typeof row.text !== 'string' || !row.text.length) continue;
      const entryId = id + ':' + part + ':' + hash(row.text);
      if (part === 'reply' && timelineId(db, entryId) !== entryId) continue;
      const inserted = legacyTimeline(db, summary, now, {
        id: entryId, kind: 'legacy_round', speaker_kind: row.speaker_kind, speaker_agent: row.agent,
        speaker_model: part === 'reply' ? 'unreported' : null, provider_session_id: session, occurred_at: at,
        body: row.text, files_json: json(files), metadata_json: json({ key, part, possiblyTruncatedAt4000: row.text.length === 4000 }),
      });
      if (inserted) {
        if (part === 'reply') registerLegacyReply(db, entryId, key);
        if (key || session) touched.push({ key, session });
      }
    }
    if (![round.ask, round.reply].some(value => typeof value === 'string' && value.length)) {
      legacyTimeline(db, summary, now, { id: id + ':raw:' + hash(round), kind: 'legacy_round', occurred_at: at, body: json(round) });
    }
    archiveFiles(db, summary, now, round, id + ':files', at, archiveRoot, indexed);
    archiveChecks(db, summary, now, round, id, at);
  }
  if (touched.length) repairTimelineRounds(db, touched);
}

async function gitOutput(execFile, cwd, args) {
  const opts = { cwd, encoding: 'buffer', windowsHide: true, maxBuffer: 128 * 1024 * 1024, env: gitExecEnv() };
  const value = await (execFile.length >= 4 ? promisify(execFile) : execFile)('git', args, opts);
  const output = value?.stdout ?? value;
  if (Buffer.isBuffer(output)) {
    const decoded = output.toString('utf8');
    if (!Buffer.from(decoded).equals(output)) throw new Error('Git history contains a non-UTF-8 path or subject');
    return decoded;
  }
  if (typeof output !== 'string') throw new Error('Git did not return text');
  return output;
}

function legacyGitPath(file) {
  if (!rawGitPath(file)) throw new Error('Git emitted an invalid history path');
  return file;
}

function parseGitLog(text) {
  const tokens = text.split('\0'), commits = [];
  let commit;
  for (let i = 0; i < tokens.length;) {
    const token = tokens[i++];
    if (!token) continue;
    if (SHA.test(token) && tokens[i - 2] === '') {
      const [parents, when, subject] = tokens.slice(i, i + 3);
      const at = Number(when) * 1000;
      if (!/^\d+$/.test(when) || !Number.isSafeInteger(at) || subject == null) throw new Error('Git emitted an invalid commit header');
      commit = { sha: token, parent: parents.split(' ')[0] || null, at, subject, files: new Map() };
      commits.push(commit);
      i += 3;
      continue;
    }
    const raw = /^:[0-7]{6} [0-7]{6} [0-9a-f]+ [0-9a-f]+ ([ACDMRTU])\d*$/.exec(token.replace(/^\r?\n/, ''));
    if (commit && raw) {
      const type = raw[1], from = legacyGitPath(tokens[i++]);
      const move = type === 'R' || type === 'C';
      const file = move ? legacyGitPath(tokens[i++]) : from;
      commit.files.set(file, { op: type === 'T' ? 'M' : type, old_path: move ? from : null, lines_added: null, lines_deleted: null });
      continue;
    }
    const stat = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(token.replace(/^\r?\n/, ''));
    if (!commit || !stat) throw new Error('Git emitted an unrecognized history record');
    if (!stat[3]) legacyGitPath(tokens[i++]);
    const name = legacyGitPath(stat[3] || tokens[i++]);
    const detail = commit.files.get(name);
    if (!detail) throw new Error('Git change statistics have no matching operation');
    detail.lines_added = stat[1] === '-' ? null : number(Number(stat[1]));
    detail.lines_deleted = stat[2] === '-' ? null : number(Number(stat[2]));
  }
  return commits;
}

async function gitHistory(execFile, repoRoot, previous) {
  if (!repoRoot) return { commits: [], head: null };
  let head;
  try { head = (await gitOutput(execFile, repoRoot, ['rev-parse', '--verify', 'HEAD'])).trim(); } catch (error) {
    const stderr = String(error.stderr ?? '');
    if (stderr.includes('Needed a single revision') || stderr.includes('unknown revision')) return { commits: [], head: null };
    throw error;
  }
  if (!SHA.test(head)) throw new Error('Git HEAD is not a full object ID');
  if (previous === head) return { commits: [], head };
  const args = [
    'log', '--topo-order', '--reverse', '--diff-merges=first-parent', '--raw', '--numstat', '-M', '-C', '-z', '--no-abbrev',
    '--full-diff', '--no-relative', '--no-ext-diff', '--no-textconv',
    '--no-show-signature', '--no-color', '--format=%x00%x00%H%x00%P%x00%ct%x00%s', head,
  ];
  if (previous && SHA.test(previous)) {
    const commit = await gitOutput(execFile, repoRoot, ['rev-parse', '--verify', previous + '^{commit}']).catch(() => '');
    if (commit.trim() === previous) args.push('^' + previous);
  }
  return { commits: parseGitLog(await gitOutput(execFile, repoRoot, [...args, '--'])), head };
}

function importGit(db, summary, history, indexed) {
  const existing = db.prepare("SELECT id FROM changes WHERE commit_sha=? AND change_kind IN ('commit','legacy_commit') ORDER BY change_kind='commit' DESC LIMIT 1");
  for (const commit of history.commits) {
    const known = existing.get(commit.sha), id = known?.id ?? 'legacy:git:' + commit.sha;
    const inserted = known ? 0 : insertRow(db, 'changes', {
      id, change_kind: 'legacy_commit', seat: 'unknown', model: 'unknown', commit_sha: commit.sha, parent_sha: commit.parent,
      commit_subject: commit.subject, attribution_confidence: 'unknown', committed_at: commit.at, recorded_at: commit.at,
    }, { duplicate: true });
    summary.git_commits += inserted;
    summary.changes += inserted;
    for (const [file, details] of commit.files) {
      const written = insertRow(db, 'change_files', { change_id: id, file_path: file, ...details }, { duplicate: true });
      summary.change_files += written;
      if (written) indexed.add(id);
    }
  }
}

function mark(db, key, value, at) {
  db.prepare('INSERT INTO meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at')
    .run(key, json(value), at);
}

async function importLegacyProject(db, { teamDir, teamFiles, detachedFiles, archiveFile, repoRoot, archiveRoot = repoRoot, execFile = exec, watermark = true } = {}) {
  const start = performance.now(), now = Date.now();
  const summary = {
    tasks: 0, runs: 0, bugs: 0, timeline: 0, changes: 0, change_files: 0, checks: 0, git_commits: 0,
    detached_matched: 0, skipped: 0, malformed: 0, unread: [], unprojected: 0, run_facts: 0, files: [], took_ms: 0,
  };
  if (isUnavailable(db)) return { ...summary, available: false, reason: db?.reason ?? 'memory_db_unavailable' };
  if (!teamDir && !archiveFile && !repoRoot) return summary;
  const previous = db.prepare("SELECT value FROM meta WHERE key='legacy.git_head'").get()?.value;
  const [sources, receipts, archive, git] = await Promise.all([
    (teamFiles ? Promise.resolve(teamFiles) : listLegacyFiles(teamDir)).then(files => readTeamSources(teamDir, files)),
    detachedRows(teamDir, summary, detachedFiles), optionalRead(archiveFile), gitHistory(execFile, repoRoot, previous ? JSON.parse(previous) : null),
  ]);
  const rounds = readLines(archive, summary);
  runInTx(db, () => {
    importTeamSources(db, summary, now, sources, receipts, teamDir);
    batchChangedPaths(db, indexed => {
      importArchive(db, summary, now, rounds, archiveRoot, indexed);
      importGit(db, summary, git, indexed);
    });
    if (git.head) mark(db, 'legacy.git_head', git.head, now);
    if (watermark) mark(db, 'legacy.watermark', {
      journal: sources.filter(file => file.kind === 'journal').reduce((count, file) => count + (file.rows?.length ?? 0), 0),
      memory: sources.filter(file => file.kind === 'memory').reduce((count, file) => count + (file.rows?.length ?? 0), 0),
      detached: receipts.length, rounds: rounds.length,
      skipped: summary.skipped, malformed: summary.malformed, unprojected: summary.unprojected,
    }, now);
  });
  checkpointMemoryWal(db);
  return { ...summary, files: sources.map(({ rows, text, ...file }) => file), took_ms: performance.now() - start };
}

module.exports = { importLegacyProject, listDetachedFiles, detachedEnd };
