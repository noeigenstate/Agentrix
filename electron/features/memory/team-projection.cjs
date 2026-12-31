// The read side of team memory: which entries a reader may see, and the lines its brief carries. Visibility is decided
// here from the reader's run as recorded, so a brief, memory_search and memory_get cannot disagree and a caller cannot widen it.
//   owner     every entry, in the desktop's own list ({ lead: true, all: true }); no tool can ask for it.
//   lead      every entry that was not invalidated.
//   author    verified contracts, constraints, pitfalls and dead ends on the files it may change or its brief names;
//             drafts of its own task and of the tasks under the same parent.
//   reviewer  the same four kinds on the files the tasks under review changed; drafts proposed in those tasks.
//   member    verified decisions, contracts and constraints; pitfalls and dead ends on the paths its brief names.
// An invalidated entry reaches no model, and neither does a draft nobody settled for 14 days. A locked entry is the owner's: it
// leads every brief that may see it and no budget drops it. Any other entry reads as a fact only while the code holds its place.
const { bytes, getRow, hasTeamEntries, prefixBytes } = require('./db.cjs');
const { briefPaths, pathOf, scopesIntersect } = require('./path-scopes.cjs');
const { anchorsReverted, entryPlaces, openRunsByContract, placesOf, revertedCommits, runsHoldingOlder } = require('./team-evidence.cjs');

const REVIEW = /^(review|审查)$/i;
const LIVE = new Set(['verified', 'locked']);
const FACTS = new Set(['decision', 'contract', 'constraint']);
const RULES = new Set(['contract', 'constraint']);
const DRAFT_MS = 14 * 24 * 60 * 60 * 1000;
// The entries a role's brief carries beside the locked ones, the contracts and the constraints.
const BRIEF_PICKS = 3;
const BRIEF_ORDER = ['contract', 'constraint', 'decision', 'pitfall', 'dead_end'];
const UNVERIFIED = 'UNVERIFIED 待核实';
const LOCKED = 'LOCKED 已锁定';
const CHECK_FIRST = 'CHECK FIRST 先核对';
const TEAM_MEMORY_NOTE = 'Unmarked and LOCKED entries are facts. Check CHECK FIRST 先核对 and UNVERIFIED 待核实 ones in the code first. '
  + 'Propose new knowledge with propose_memory and never assume it is shared.';
// What a role is told about the two rules the program enforces at its handback, when its brief carries such an entry.
const CONTRACT_NOTE = ' A contract version is checked at handback: an outdated one is refused once.';
const CHECK_NOTE = ' Agentrix must see a "check:" command pass after your last edit; it sees only Claude and Codex roles.';
const json = value => { try { return JSON.parse(value) ?? []; } catch { return []; } };
const idList = (db, sql, ...values) => db.prepare(sql).all(...values).map(row => row.id);
const clip = (value, max) => bytes(value) <= max ? value : prefixBytes(value, Math.max(0, max - 3)).trimEnd() + '…';

// Who is reading, from the run the program bound: its role type and access decide the kind, its task and brief the scope.
function entryViewer(db, viewer) {
  if (viewer?.lead === true) return { kind: 'lead', all: viewer.all === true };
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
  if (viewer.all) return true;
  if (entry.state === 'draft' && entry.created_at < Date.now() - DRAFT_MS) return false;
  if (viewer.kind === 'lead') return entry.state !== 'invalidated';
  if (entry.state === 'draft') return entry.task_id != null && viewer.tasks.has(entry.task_id);
  if (!LIVE.has(entry.state)) return false;
  if (viewer.kind === 'member' && FACTS.has(entry.kind)) return true;
  return entry.kind !== 'decision' && json(entry.scope_paths_json).some(scope => viewer.scopes.some(other => scopesIntersect(scope, other)));
}

function visibleRows(db, viewer) {
  const reader = hasTeamEntries(db) ? entryViewer(db, viewer) : null;
  if (!reader) return { kind: null, rows: [] };
  const rows = db.prepare('SELECT e.*,(SELECT v.evidence_kind FROM team_entry_events v WHERE v.entry_id=e.id AND v.to_state=e.state'
    + ' ORDER BY v.seq DESC LIMIT 1) AS state_evidence,(SELECT v.occurred_at FROM team_entry_events v WHERE v.entry_id=e.id'
    + " AND v.to_state='verified' ORDER BY v.seq DESC LIMIT 1) AS kept_at FROM team_entries e ORDER BY e.created_at DESC,e.rowid DESC").all();
  return { kind: reader.kind, rows: rows.filter(row => sees(reader, row)) };
}

// What the evidence says about a live entry now, computed at read time: every commit it is tied to was reverted, or (for
// the owner's list) roles still running hold an older version of this contract.
function flagsOf(db, row, history, batch = null, anchors = null) {
  if (!LIVE.has(row.state)) return { flags: [] };
  const holding = history && row.kind === 'contract' ? runsHoldingOlder(db, row, batch?.openContracts) : [];
  let reverted;
  if (batch && anchors) {
    const commits = anchors.filter(anchor => anchor.type === 'commit' && anchor.proven);
    reverted = commits.length > 0 && commits.every(anchor => batch.reverted.has(anchor.ref));
  } else {
    reverted = anchorsReverted(db, row.id);
  }
  return { flags: [...(reverted ? ['anchor_reverted'] : []), ...(holding.length ? ['contract_outdated'] : [])],
    ...(holding.length && { outdated_runs: holding }) };
}

function loadEntryBatch(db, rows, history) {
  const idsJson = JSON.stringify(rows.map(row => row.id));
  const anchorsByEntry = new Map(), eventsByEntry = new Map(), tasksById = new Map();
  const commitShas = new Set();
  for (const row of db.prepare('SELECT * FROM team_entry_anchors WHERE entry_id IN (SELECT value FROM json_each(?)) ORDER BY entry_id, seq').all(idsJson)) {
    const anchor = { type: row.anchor_type, ref: row.ref, detail: row.detail, proven: row.proven === 1, origin: row.origin ?? 'proposal' };
    let list = anchorsByEntry.get(row.entry_id);
    if (!list) { list = []; anchorsByEntry.set(row.entry_id, list); }
    list.push(anchor);
    if (anchor.type === 'commit' && anchor.proven) commitShas.add(anchor.ref);
  }
  if (history) {
    for (const row of db.prepare('SELECT * FROM team_entry_events WHERE entry_id IN (SELECT value FROM json_each(?)) ORDER BY entry_id, seq').all(idsJson)) {
      let list = eventsByEntry.get(row.entry_id);
      if (!list) { list = []; eventsByEntry.set(row.entry_id, list); }
      list.push(row);
    }
  }
  const taskIds = [...new Set(rows.map(row => row.task_id).filter(Boolean))];
  if (taskIds.length) {
    for (const task of db.prepare('SELECT id,title FROM tasks WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(taskIds))) {
      tasksById.set(task.id, task);
    }
  }
  const needsContracts = history && rows.some(row => LIVE.has(row.state) && row.kind === 'contract');
  return {
    anchorsByEntry, eventsByEntry, tasksById, places: placesOf(db, anchorsByEntry),
    reverted: commitShas.size ? revertedCommits(db, commitShas) : new Set(),
    openContracts: needsContracts ? openRunsByContract(db) : [],
  };
}

function entryOf(db, row, history, batch = null) {
  // An anchor without an origin and an event without a note come from a file this release has not opened for writing yet.
  const anchors = batch ? (batch.anchorsByEntry.get(row.id) ?? [])
    : db.prepare('SELECT * FROM team_entry_anchors WHERE entry_id=? ORDER BY seq').all(row.id)
      .map(({ anchor_type: type, ref, detail, proven, origin = 'proposal' }) => ({ type, ref, detail, proven: proven === 1, origin }));
  const events = history
    ? (batch ? (batch.eventsByEntry.get(row.id) ?? []) : db.prepare('SELECT * FROM team_entry_events WHERE entry_id=? ORDER BY seq').all(row.id))
    : [];
  // The task is named beside its id: an id alone tells an owner nothing.
  const task = row.task_id
    ? (batch ? (batch.tasksById.get(row.task_id) ?? null) : db.prepare('SELECT id,title FROM tasks WHERE id=?').get(row.task_id))
    : null;
  return {
    id: row.id, key: row.entry_key, version: row.version, kind: row.kind, layer: row.layer, state: row.state, state_evidence: row.state_evidence,
    task_id: row.task_id, ...(task && { task: { id: task.id, title: task.title } }), title: row.title,
    fields: json(row.fields_json), paths: json(row.scope_paths_json),
    author: { kind: row.author_kind, seat: row.author_seat, agent: row.author_agent, model: row.author_model, run_id: row.author_run },
    created_at: row.created_at, anchors, place: (batch?.places ?? placesOf(db, new Map([[row.id, anchors]]))).get(row.id) ?? 'none',
    ...flagsOf(db, row, history, batch, anchors),
    ...(history && { events: events.map(({ from_state, to_state, actor_kind, evidence_kind, evidence_ref, occurred_at, note = null }) =>
      ({ from_state, to_state, actor_kind, evidence_kind, evidence_ref, occurred_at, note })) }),
  };
}

// The entries this reader may see, newest first. viewer: { lead: true }, or { runId, taskId } of a role's bound run. With
// `countDrafts` the drafts are only counted, so they take no place of a settled entry.
function teamEntries(db, viewer, { history = false, limit = 200, countDrafts = false } = {}) {
  const { kind, rows: visible } = visibleRows(db, viewer);
  const rows = countDrafts ? visible.filter(row => row.state !== 'draft') : visible;
  const page = rows.slice(0, limit);
  const batch = page.length ? loadEntryBatch(db, page, history) : null;
  return { viewer: kind, entries: page.map(row => entryOf(db, row, history, batch)), has_more: rows.length > limit,
    ...(countDrafts && { drafts: visible.length - rows.length }) };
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
  // How the rule is held: by the program, on an observed pass of the command, or by a review or the owner.
  constraint: ({ rule, check }) => rule + (check ? ` | check: ${check.command}` : ' | gate: review or owner'),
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
  const state = entry.state === 'draft' ? 'draft' : entry.state + (entry.state_evidence ? ' by ' + entry.state_evidence : '')
    + (entry.flags.includes('anchor_reverted') ? ', its commits were reverted' : '');
  const mark = entry.state === 'draft' ? UNVERIFIED : entry.state === 'locked' ? LOCKED : entry.place === 'valid' ? '' : CHECK_FIRST;
  const head = '- ' + (mark && mark + ' ') + entryName(entry);
  const tail = `  (${state}; ${authorText(entry.author)}; ${clip(anchorText(entry.anchors), 160)})`;
  const room = maxBytes - bytes(head) - bytes(tail) - bytes(' — ');
  const body = withFields && room >= 16 ? ' — ' + clip(fieldText[entry.kind](entry.fields).replace(/\s+/g, ' '), room) : '';
  return head + body + tail;
}

// The entries a role's brief carries of those that are neither locked nor a contract or constraint: kept ones before drafts, and
// of each those whose place is valid first, then the newest. Files are read a page of entries at a time and only until enough are valid.
function briefPicks(db, kept, drafts) {
  const picks = [], PAGE = 12;
  for (const [rows, at] of [[kept, 'kept_at'], [drafts, 'created_at']]) {
    const newest = rows.toSorted((a, b) => b[at] - a[at]), valid = [], others = [];
    for (let from = 0; from < newest.length && picks.length + valid.length < BRIEF_PICKS; from += PAGE) {
      const page = newest.slice(from, from + PAGE), places = entryPlaces(db, page.map(row => row.id));
      for (const row of page) (places.get(row.id) === 'valid' ? valid : others).push(row);
    }
    picks.push(...[...valid, ...others].slice(0, BRIEF_PICKS - picks.length));
  }
  return picks;
}

// Whole lines within room and how many of them are kept; a line that says how many were left out stands for the rest.
// countAlone lists that line even when no entry fits, for a section that already shows locked entries. lineAt makes a line
// only when it may fit, so an entry left out has no file read for it.
function fitLines(count, lineAt, room, countAlone) {
  const more = left => `- (${left} more: memory_search with kinds ["entry"])`, lines = [];
  let used = 0;
  while (lines.length < count) {
    const line = lineAt(lines.length), size = bytes(line) + 1;
    if (used + size > room) break;
    lines.push(line);
    used += size;
  }
  if (lines.length === count) return { lines, kept: count };
  const reserve = bytes(more(count)) + 1;
  while (lines.length && used + reserve > room) used -= bytes(lines.pop()) + 1;
  const kept = lines.length;
  return { lines: kept || countAlone && reserve <= room ? [...lines, more(count - kept)] : [], kept };
}

// The owner's locked entries, never left out: in full while they fit the section, otherwise each by key and title with
// where to read it. They are listed even when that alone exceeds the section's share.
function lockedLines(locked, room, itemBytes) {
  const full = locked.map(entry => entryLine(entry, itemBytes));
  if (full.reduce((sum, line) => sum + bytes(line) + 1, 0) <= room) return full;
  return locked.map(entry => `- ${LOCKED} ${entryName(entry)}  (locked by the owner; read it with memory_get entity_type entry, entity_id ${entry.id})`);
}

// The "## Team memory" section of a brief or a lead's context within maxBytes: locked entries first and always, then the
// verified contracts and constraints. A role reads at most three more entries (briefPicks), the lead every verified decision,
// pitfalls and dead ends by title, and how many drafts wait to be settled. The section closes with the sentence that tells a
// model how to treat them. delivered names the contract versions a role's section carries, for the record of what that run was
// shown; locked is the part of the section that never yields, for a brief that has room for nothing else.
function teamBrief(db, viewer, { maxBytes = 1000, itemBytes = 420 } = {}) {
  const { kind, rows } = visibleRows(db, viewer), heading = '## Team memory\n', role = kind !== 'lead';
  const live = rows.filter(row => LIVE.has(row.state)).sort((a, b) => BRIEF_ORDER.indexOf(a.kind) - BRIEF_ORDER.indexOf(b.kind));
  const drafts = rows.filter(row => row.state === 'draft'), locked = live.filter(row => row.state === 'locked');
  const kept = live.filter(row => row.state !== 'locked'), rules = kept.filter(row => RULES.has(row.kind));
  const others = role ? [...rules, ...briefPicks(db, kept.filter(row => !RULES.has(row.kind)), drafts)] : kept;
  const waiting = !role && drafts.length ? [`- ${drafts.length} draft${drafts.length > 1 ? 's' : ''} not settled yet: memory_search with kinds ["entry"], status "draft"`] : [];
  const note = TEAM_MEMORY_NOTE + (role && live.some(row => row.kind === 'contract') ? CONTRACT_NOTE : '')
    + (role && live.some(row => row.kind === 'constraint' && json(row.fields_json).check) ? CHECK_NOTE : '');
  const sizeOf = lines => lines.reduce((sum, line) => sum + bytes(line) + 1, 0);
  // A line is no longer than the section can hold beside the line that counts the rest, so a small share still lists one.
  const room = maxBytes - bytes(heading) - bytes(note), lineBytes = Math.min(itemBytes, Math.max(120, room - 64));
  const pinned = lockedLines(locked.map(row => entryOf(db, row, false)), room, lineBytes), lockedBytes = sizeOf(pinned);
  const lineAt = index => entryLine(entryOf(db, others[index], false), lineBytes, role || FACTS.has(others[index].kind));
  const fitted = fitLines(others.length, lineAt, room - lockedBytes - sizeOf(waiting), pinned.length > 0);
  const lines = [...pinned, ...fitted.lines, ...waiting];
  const versions = list => role ? list.filter(row => row.kind === 'contract' && LIVE.has(row.state)).map(row => ({ key: row.entry_key, version: row.version })) : [];
  const markdown = lines.length ? heading + lines.join('\n') + '\n' + note : '';
  return { lines, note, total: pinned.length + others.length + waiting.length, delivered: versions([...locked, ...others.slice(0, fitted.kept)]),
    locked: { lines: pinned, delivered: versions(locked) }, lockedBytes, markdown };
}

module.exports = { teamEntries, teamBrief, visibleEntryIds, visibleEntry };
