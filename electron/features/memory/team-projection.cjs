// The read side of team memory: which entries a reader may see, and the lines its brief carries. Visibility is decided
// here from the reader's run as recorded, so a brief, memory_search and memory_get cannot disagree and a caller cannot widen it.
//   lead      every entry.
//   author    verified contracts, constraints, pitfalls and dead ends on the files it may change or its brief names;
//             drafts of its own task and of the tasks under the same parent.
//   reviewer  the same four kinds on the files the tasks under review changed; drafts proposed in those tasks.
//   member    verified decisions, contracts and constraints; pitfalls and dead ends on the paths its brief names.
const { bytes, getRow, hasTeamEntries, prefixBytes } = require('./db.cjs');
const { briefPaths, pathOf, scopesIntersect } = require('./path-scopes.cjs');

const REVIEW = /^(review|审查)$/i;
const LIVE = new Set(['verified', 'locked']);
const FACTS = new Set(['decision', 'contract', 'constraint']);
const BRIEF_ORDER = ['contract', 'constraint', 'decision', 'pitfall', 'dead_end'];
const UNVERIFIED = 'UNVERIFIED 待核实';
const TEAM_MEMORY_NOTE = 'Verified entries are facts to follow. An UNVERIFIED 待核实 entry is another role\'s guess: check it before relying on it. '
  + 'Propose new knowledge with propose_memory and never assume it is shared.';
const json = value => { try { return JSON.parse(value) ?? []; } catch { return []; } };
const idList = (db, sql, ...values) => db.prepare(sql).all(...values).map(row => row.id);
const clip = (value, max) => bytes(value) <= max ? value : prefixBytes(value, Math.max(0, max - 3)).trimEnd() + '…';

// Who is reading, from the run the program bound: its role type and access decide the kind, its task and brief the scope.
function entryViewer(db, viewer) {
  if (viewer?.lead === true) return { kind: 'lead' };
  const run = typeof viewer?.runId === 'string' ? getRow(db, 'runs', viewer.runId) : null;
  if (!run || viewer.taskId != null && viewer.taskId !== run.task_id) return null;
  const task = getRow(db, 'tasks', run.task_id), named = briefPaths(run.brief_text ?? task.description);
  if (REVIEW.test(run.role_type)) return reviewScope(db, task);
  if (run.read_only) return { kind: 'member', tasks: new Set(), scopes: named };
  const siblings = task.parent_task_id ? idList(db, 'SELECT id FROM tasks WHERE parent_task_id=?', task.parent_task_id) : [];
  return { kind: 'author', tasks: new Set([task.id, ...siblings]), scopes: [...json(run.allow_globs_json).map(pathOf).filter(Boolean), ...named] };
}

// A review covers its own task and the tasks it is linked to the way review evidence is: a dependency either way or its parent.
function reviewScope(db, task) {
  const linked = idList(db, 'SELECT depends_on_task_id AS id FROM task_deps WHERE task_id=? UNION SELECT task_id FROM task_deps WHERE depends_on_task_id=?',
    task.id, task.id);
  const tasks = [...new Set([task.id, ...linked, ...(task.parent_task_id ? [task.parent_task_id] : [])])], list = JSON.stringify(tasks);
  const changed = db.prepare('SELECT f.file_path AS id FROM change_files f JOIN changes h ON h.id=f.change_id WHERE h.task_id IN (SELECT value FROM json_each(?))'
    + ' UNION SELECT f.file_path FROM change_files f JOIN change_tasks l ON l.change_id=f.change_id WHERE l.task_id IN (SELECT value FROM json_each(?))')
    .all(list, list).map(row => pathOf(row.id)).filter(Boolean);
  return { kind: 'reviewer', tasks: new Set(tasks), scopes: changed };
}

function sees(viewer, entry) {
  if (viewer.kind === 'lead') return true;
  if (entry.state === 'draft') return entry.task_id != null && viewer.tasks.has(entry.task_id);
  if (!LIVE.has(entry.state)) return false;
  if (viewer.kind === 'member' && FACTS.has(entry.kind)) return true;
  return entry.kind !== 'decision' && json(entry.scope_paths_json).some(scope => viewer.scopes.some(other => scopesIntersect(scope, other)));
}

function visibleRows(db, viewer) {
  const reader = hasTeamEntries(db) ? entryViewer(db, viewer) : null;
  if (!reader) return { kind: null, rows: [] };
  const rows = db.prepare('SELECT e.*,(SELECT v.evidence_kind FROM team_entry_events v WHERE v.entry_id=e.id AND v.to_state=e.state'
    + ' ORDER BY v.seq DESC LIMIT 1) AS state_evidence FROM team_entries e ORDER BY e.created_at DESC,e.rowid DESC').all();
  return { kind: reader.kind, rows: rows.filter(row => sees(reader, row)) };
}

function entryOf(db, row, history) {
  const anchors = db.prepare('SELECT anchor_type AS type,ref,detail,proven FROM team_entry_anchors WHERE entry_id=? ORDER BY seq').all(row.id);
  return {
    id: row.id, key: row.entry_key, version: row.version, kind: row.kind, layer: row.layer, state: row.state, state_evidence: row.state_evidence,
    task_id: row.task_id, title: row.title, fields: json(row.fields_json), paths: json(row.scope_paths_json),
    author: { kind: row.author_kind, seat: row.author_seat, agent: row.author_agent, model: row.author_model, run_id: row.author_run },
    created_at: row.created_at, anchors: anchors.map(anchor => ({ ...anchor, proven: anchor.proven === 1 })),
    ...(history && { events: db.prepare('SELECT from_state,to_state,actor_kind,evidence_kind,evidence_ref,occurred_at FROM team_entry_events'
      + ' WHERE entry_id=? ORDER BY seq').all(row.id) }),
  };
}

// The entries this reader may see, newest first. viewer: { lead: true }, or { runId, taskId } of a role's bound run.
function teamEntries(db, viewer, { history = false, limit = 200 } = {}) {
  const { kind, rows } = visibleRows(db, viewer);
  return { viewer: kind, entries: rows.slice(0, limit).map(row => entryOf(db, row, history)), has_more: rows.length > limit };
}

const visibleEntryIds = (db, viewer) => visibleRows(db, viewer).rows.map(row => row.id);

function visibleEntry(db, viewer, id) {
  const row = visibleRows(db, viewer).rows.find(item => item.id === id);
  return row ? entryOf(db, row, true) : null;
}

const fieldText = {
  decision: ({ statement, reason, alternatives = [] }) => `${statement} Because: ${reason}`
    + (alternatives.length ? ' Rejected: ' + alternatives.map(item => `${item.option} (${item.rejected_because})`).join('; ') : ''),
  contract: ({ subject, terms = [], provider_paths: provider = [], consumer_paths: consumer = [] }) => `${subject}: ${terms.join('; ')}`
    + ` | provided by ${provider.join(', ')}` + (consumer.length ? ` | consumed by ${consumer.join(', ')}` : ''),
  constraint: ({ rule, check }) => rule + (check ? ` | check: ${check.command}` : ''),
  pitfall: ({ symptom, cause, avoid }) => `${symptom} Cause: ${cause} Avoid: ${avoid}`,
  dead_end: ({ tried, failed_because: failed, constraint }) => `Tried: ${tried} Failed because: ${failed} So: ${constraint}`,
};
const anchorName = ({ type, ref }) => type + ' ' + (type === 'commit' ? ref.slice(0, 10) : clip(ref, 48));

// What the program verified is listed apart from what the proposer only claimed.
function anchorText(anchors) {
  const proven = anchors.filter(anchor => anchor.proven).map(anchorName), claimed = anchors.filter(anchor => !anchor.proven).map(anchorName);
  if (!anchors.length) return 'no anchors';
  return [proven.length && 'proven: ' + proven.join(', '), claimed.length && 'claimed: ' + claimed.join(', ')].filter(Boolean).join('; ');
}

const entryName = entry => `[${entry.kind} ${entry.key} v${entry.version}] ${entry.title}`;
const authorText = ({ seat, kind, model }) => `by ${seat ?? kind}/${model ?? 'model unknown'}`;

// One line: [kind key vN] title — fields  (state; by seat/model; anchors). A long line loses field text, never its provenance.
function entryLine(entry, maxBytes, withFields = true) {
  const state = entry.state === 'draft' ? 'draft' : entry.state + (entry.state_evidence ? ' by ' + entry.state_evidence : '');
  const head = '- ' + (entry.state === 'draft' ? UNVERIFIED + ' ' : '') + entryName(entry);
  const tail = `  (${state}; ${authorText(entry.author)}; ${clip(anchorText(entry.anchors), 160)})`;
  const room = maxBytes - bytes(head) - bytes(tail) - bytes(' — ');
  const body = withFields && room >= 16 ? ' — ' + clip(fieldText[entry.kind](entry.fields).replace(/\s+/g, ' '), room) : '';
  return head + body + tail;
}

// The lead reads verified decisions, contracts and constraints in full, pitfalls and dead ends by title, and for each task
// the drafts that still wait for evidence.
function leadLines(db, entries, itemBytes) {
  const live = entries.filter(entry => LIVE.has(entry.state)), waiting = new Map();
  for (const entry of entries.filter(item => item.state === 'draft')) waiting.set(entry.task_id, [...waiting.get(entry.task_id) ?? [], entry]);
  const drafts = [...waiting].map(([taskId, list]) => {
    const where = taskId ? `task ${taskId} (${clip(getRow(db, 'tasks', taskId)?.title ?? 'unknown', 80)})` : 'project level, the owner confirms';
    return clip(`- ${UNVERIFIED} ${where}: ${list.length} awaiting verification: ${list.map(entryName).join('; ')}`, itemBytes);
  });
  return [...live.filter(entry => FACTS.has(entry.kind)).map(entry => entryLine(entry, itemBytes)),
    ...live.filter(entry => !FACTS.has(entry.kind)).map(entry => entryLine(entry, itemBytes, false)), ...drafts];
}

// Whole lines within room; a line that says how many were left out stands for the ones that did not fit.
function fitLines(all, room) {
  const more = count => `- (${count} more: memory_search with kinds ["entry"])`, sizes = all.map(line => bytes(line) + 1);
  if (sizes.reduce((sum, size) => sum + size, 0) <= room) return all;
  const reserve = bytes(more(all.length)) + 1;
  let used = 0, count = 0;
  while (count < all.length && used + sizes[count] + reserve <= room) used += sizes[count++];
  return count ? [...all.slice(0, count), more(all.length - count)] : [];
}

// The "## Team memory" section of a brief or a lead's context within maxBytes: verified entries first, drafts last, so
// the drafts yield first. The section closes with the sentence that tells a model how to treat both.
function teamBrief(db, viewer, { maxBytes = 1000, itemBytes = 420 } = {}) {
  const { viewer: kind, entries } = teamEntries(db, viewer), heading = '## Team memory\n';
  const rank = entry => (entry.state === 'draft' ? BRIEF_ORDER.length : 0) + BRIEF_ORDER.indexOf(entry.kind);
  const shown = entries.filter(entry => entry.state === 'draft' || LIVE.has(entry.state)).sort((a, b) => rank(a) - rank(b));
  const all = kind === 'lead' ? leadLines(db, shown, itemBytes) : shown.map(entry => entryLine(entry, itemBytes));
  const lines = fitLines(all, maxBytes - bytes(heading) - bytes(TEAM_MEMORY_NOTE));
  return { lines, note: TEAM_MEMORY_NOTE, total: all.length, markdown: lines.length ? heading + lines.join('\n') + '\n' + TEAM_MEMORY_NOTE : '' };
}

module.exports = { teamEntries, teamBrief, visibleEntryIds, visibleEntry };
