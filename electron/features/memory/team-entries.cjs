// The write gate of team memory. A role or the lead proposes an entry and it is stored as a draft, stamped with the author
// the program reads from the run. A proposal carries no state, layer, author or verification. Only promote() moves a draft
// into the team layer: on a passing check with a proven anchor, a review by another model family, or the owner's confirmation.
const fs = require('node:fs');
const path = require('node:path');
const {
  FULL_COMMIT_ID, commitExists, getRow, insertRow, memoryError, projectPath, resolveCommitId, rowStatement, updateRow,
} = require('./db.cjs');
const { ENTRY_SHAPE } = require('./entry-shape.cjs');
const { scrubText } = require('../../shared/privacy-scrub.cjs');
const manifests = require('../cli-adapters/manifests/worker.cjs');

const refuse = message => { throw memoryError('memory.invalid_input', 'Memory proposal refused: ' + message); };
const fail = (code, message) => { throw memoryError('memory.' + code, message); };
const PROGRAM_FIELDS = '. Agentrix sets state, layer, author and verification itself';

function cleanText(value, max, name) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || [...trimmed].length > max) refuse(`${name} must be text of 1 to ${max} characters`);
  return scrubText(trimmed, { secretsOnly: true }).text;
}

function read(value, spec, name) {
  if (value === undefined) return spec.optional ? (spec.list ? [] : undefined) : refuse(name + ' is required');
  if (spec.text) return cleanText(value, spec.text, name);
  if (spec.glob) return projectPath(cleanText(value, spec.glob, name)) ?? refuse(name + ' must be a repository-relative path or glob');
  if (spec.one) return spec.one.includes(value) ? value : refuse(`${name} must be one of ${spec.one.join(', ')}`);
  if (spec.object) return readObject(value, spec.object, name);
  if (!Array.isArray(value) || value.length < spec.min || value.length > spec.max) refuse(`${name} must be a list of ${spec.min} to ${spec.max} items`);
  return value.map((item, index) => read(item, spec.list, `${name}[${index}]`));
}

function readObject(value, fields, name, hint = '') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse(name + ' must be an object');
  const extra = Object.keys(value).find(key => !Object.hasOwn(fields, key));
  if (extra !== undefined) refuse(`unknown key "${extra}" in ${name}; allowed: ${Object.keys(fields).join(', ')}${hint}`);
  return Object.fromEntries(Object.entries(fields).map(([key, spec]) => [key, read(value[key], spec, key)]).filter(([, item]) => item !== undefined));
}

function entryKey(value) {
  const key = value.toLowerCase().replace(/[\s_]+/g, '-');
  return /^[a-z0-9][a-z0-9.-]{1,79}$/.test(key) ? key : refuse('key must be 2 to 80 characters of a-z, 0-9, "." and "-"');
}

const anchorFile = ref => projectPath(/^(.+?)(?::\d+(?:-\d+)?)?$/.exec(ref)[1]);

// What a proposal says, checked without the database: the kind, its own fields and nothing else. Only the lead names a task.
function checkProposal(author, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) refuse('expected an object');
  const { kind, ...rest } = input, kinds = Object.keys(ENTRY_SHAPE.kinds);
  if (!kinds.includes(kind)) refuse(`unknown kind "${kind}"; use ${kinds.join(', ')}`);
  const shape = { ...ENTRY_SHAPE.common, ...ENTRY_SHAPE.kinds[kind], ...(author?.kind === 'orchestrator' && ENTRY_SHAPE.lead) };
  const { title, key, paths: named, anchors, task_id = null, ...fields } = readObject(rest, shape, 'a ' + kind, PROGRAM_FIELDS);
  if (/[\r\n]/.test(title)) refuse('title must be one line');
  // A contract applies where it is provided and consumed when it names no other paths.
  const paths = kind === 'contract' && !named.length ? [...fields.provider_paths, ...fields.consumer_paths] : named;
  if (!paths.length && kind !== 'decision') refuse(`paths is required for a ${kind}: name the repository paths or globs it applies to`);
  const pathless = anchors.find(anchor => anchor.type === 'file' && !anchorFile(anchor.ref));
  if (pathless) refuse(`a file anchor is a repository path with an optional :line or :line-line (${pathless.ref})`);
  return { kind, title, key: key === undefined ? null : entryKey(key), fields, paths: [...new Set(paths)], anchors, task_id };
}

const reported = model => typeof model === 'string' && model !== '' && model !== 'unreported' && model !== 'unknown';

// The author is the run the role is bound to, or the lead as the caller identified it. A proposal names neither.
function authorOf(db, author, taskId) {
  if (author?.kind === 'orchestrator') {
    if (taskId != null && !getRow(db, 'tasks', taskId)) refuse('task_id names no recorded task');
    return { author_kind: 'orchestrator', author_seat: 'orchestrator', author_agent: author.agent ?? null, author_model: author.model ?? null,
      author_run: null, provider_session_id: null, task_id: taskId };
  }
  if (author?.kind !== 'role') fail('entry_author_forbidden', 'Only a role or the lead proposes memory');
  const run = getRow(db, 'runs', author.run_id);
  if (!run) throw memoryError('task_missing', 'Memory proposal refused: this role has no recorded task yet');
  if (run.task_id !== author.task_id) fail('unbound_task', 'Memory proposal refused: a role proposes memory only for its own bound task');
  return { author_kind: 'role', author_seat: run.seat, author_agent: run.agent,
    author_model: reported(run.observed_model) ? run.observed_model : run.requested_model,
    author_run: run.id, provider_session_id: run.provider_session_id, task_id: run.task_id };
}

function refuseEntryAnchors(db, anchors) {
  const named = rowStatement(db, 'SELECT 1 FROM team_entries WHERE id=? OR entry_key=? LIMIT 1');
  for (const { type, ref } of anchors) {
    // A file is named by its path, so only the other anchor types can spell an entry's key (with or without its version).
    const key = type === 'file' ? null : /^(.+?)(?:[ @]v\d+)?$/.exec(ref.toLowerCase())[1];
    if (named.get(ref, key)) refuse(`an anchor cannot cite another memory entry (${ref}); cite a commit, check, file or run`);
  }
}

// The anchor as stored and whether the program could verify it now: a check that passed, a commit recorded here or present
// in Git, a file at that path under the role's checkout, a recorded run. Anything else stays the proposer's claim.
function anchorRow(db, root, { type, ref }) {
  if (type === 'check') return { ref, proven: Number(getRow(db, 'checks', ref)?.status === 'pass') };
  if (type === 'run') return { ref, proven: Number(Boolean(getRow(db, 'runs', ref))) };
  if (type === 'commit') {
    const sha = resolveCommitId(db, ref);
    const known = FULL_COMMIT_ID.test(sha) && (rowStatement(db, 'SELECT 1 FROM changes WHERE commit_sha=? LIMIT 1').get(sha) || commitExists(db, sha));
    return { ref: known ? sha : ref, proven: Number(Boolean(known)) };
  }
  const inCheckout = typeof root === 'string' && path.isAbsolute(root);
  return { ref, proven: Number(Boolean(inCheckout && fs.statSync(path.join(root, anchorFile(ref)), { throwIfNoEntry: false })?.isFile())) };
}

function receipt(db, entry) {
  const { proven, total } = rowStatement(db, 'SELECT coalesce(sum(proven),0) AS proven,count(*) AS total FROM team_entry_anchors WHERE entry_id=?').get(entry.id);
  return { entry_id: entry.id, key: entry.entry_key, version: entry.version, state: entry.state, layer: entry.layer, task_id: entry.task_id,
    anchors: { proven, unproven: total - proven } };
}

// author: { kind: 'role', run_id, task_id, root } from the role's binding, or { kind: 'orchestrator', agent, model, root } for the lead.
function proposeEntry(db, context, author, input) {
  const draft = checkProposal(author, input), stamp = authorOf(db, author, draft.task_id);
  const stored = getRow(db, 'team_entries', context.id);
  if (stored) return receipt(db, stored);
  refuseEntryAnchors(db, draft.anchors);
  const latest = draft.key && rowStatement(db, 'SELECT kind,version FROM team_entries WHERE entry_key=? ORDER BY version DESC LIMIT 1').get(draft.key);
  if (latest && latest.kind !== draft.kind) refuse(`key "${draft.key}" already names a ${latest.kind}; a new version keeps the kind`);
  const entry = {
    id: context.id, entry_key: draft.key ?? draft.kind.replace('_', '-') + '-' + context.id.replaceAll('-', '').slice(0, 10),
    version: (latest?.version ?? 0) + 1, kind: draft.kind, layer: stamp.task_id ? 'task' : 'team', state: 'draft', title: draft.title,
    fields_json: JSON.stringify(draft.fields), scope_paths_json: JSON.stringify(draft.paths), ...stamp, created_at: context.at,
  };
  insertRow(db, 'team_entries', entry);
  for (const [seq, anchor] of draft.anchors.entries()) {
    insertRow(db, 'team_entry_anchors', { entry_id: entry.id, seq, anchor_type: anchor.type, detail: anchor.detail ?? null, ...anchorRow(db, author.root, anchor) });
  }
  insertRow(db, 'team_entry_events', { id: entry.id + ':proposed', entry_id: entry.id, from_state: null, to_state: 'draft',
    actor_kind: stamp.author_kind, evidence_kind: 'proposed', evidence_ref: stamp.author_run, occurred_at: context.at });
  return receipt(db, entry);
}

// The event is written first: the table refuses a state change that its latest event does not describe.
function moveEntry(db, context, entry, state, { actor, kind, ref }) {
  insertRow(db, 'team_entry_events', { id: `${context.id}:${entry.id}:${state}`, entry_id: entry.id, from_state: entry.state, to_state: state,
    actor_kind: actor, evidence_kind: kind, evidence_ref: ref ?? null, occurred_at: context.at });
  updateRow(db, 'team_entries', entry.id, { state, layer: state === 'verified' ? 'team' : entry.layer });
}

// A promoted draft replaces the verified entry of the same key and a lower version. A draft older than the verified
// version is superseded at once and never becomes the team's fact.
function promote(db, context, entry, evidence) {
  const peers = rowStatement(db, "SELECT * FROM team_entries WHERE entry_key=? AND id<>? AND state IN ('verified','locked')").all(entry.entry_key, entry.id);
  const newer = peers.find(peer => peer.version > entry.version);
  if (newer) return moveEntry(db, context, entry, 'superseded', { actor: evidence.actor, kind: 'superseded', ref: newer.id });
  moveEntry(db, context, entry, 'verified', evidence);
  for (const older of peers.filter(peer => peer.state === 'verified')) {
    moveEntry(db, context, older, 'superseded', { actor: evidence.actor, kind: 'superseded', ref: entry.id });
  }
}

// A model's family is the CLI whose manifest names it. The last manifest matches every model, so a model only it matches
// counts as the agent that ran it. Null when neither is known: such an author is never taken for another family.
function familyOf(agent, model) {
  const specific = manifests.slice(0, -1);
  if (reported(model)) {
    const name = model.toLowerCase(), prefix = specific.map(({ models }) => models.prefix).find(lead => lead && name.startsWith(lead));
    const named = specific.find(({ models }) => models.match.test(prefix ? name.slice(prefix.length) : name));
    if (named) return named.id;
  }
  return manifests.some(({ id }) => id === agent) ? agent : null;
}

// Called in the transaction that records a task as verified. A passing check promotes the task's drafts that hold a proven
// anchor; a passing review promotes those a different model family wrote. Every other draft stays a draft.
function promoteTaskEntries(db, context, taskId, { kind, ref, actor }) {
  const drafts = rowStatement(db, "SELECT * FROM team_entries WHERE task_id=? AND state='draft' ORDER BY version,rowid").all(taskId);
  if (!drafts.length) return;
  const review = kind === 'review_pass' ? getRow(db, 'runs', ref) : null, reviewer = review && familyOf(review.agent, review.observed_model);
  const proven = rowStatement(db, 'SELECT 1 FROM team_entry_anchors WHERE entry_id=? AND proven=1 LIMIT 1');
  const passes = review ? entry => { const family = familyOf(entry.author_agent, entry.author_model); return Boolean(family && reviewer && family !== reviewer); }
    : entry => Boolean(proven.get(entry.id));
  for (const entry of drafts.filter(passes)) promote(db, context, entry, { actor, kind: review ? 'review_pass' : 'check_pass', ref });
}

function entryOwnerEvidence(proof) {
  const evidence = proof?.evidence;
  if (proof?.kind !== 'owner' || typeof evidence !== 'string' || !/^ipc:memory:entry-confirm:[^\s]+$/.test(evidence)) {
    fail('owner_confirmation_required', 'Only a verified owner confirmation may promote a memory entry');
  }
  return evidence;
}

function confirmEntry(db, context, proof, input) {
  const evidence = entryOwnerEvidence(proof);
  const done = rowStatement(db, "SELECT entry_id FROM team_entry_events WHERE evidence_kind='owner_confirm' AND evidence_ref=?").get(evidence);
  const entry = getRow(db, 'team_entries', done?.entry_id ?? input?.entry_id) ?? fail('unknown_record', 'Unknown memory entry');
  if (!done) {
    if (entry.state !== 'draft') fail('entry_not_draft', 'Only a draft is confirmed');
    promote(db, context, entry, { actor: 'owner', kind: 'owner_confirm', ref: evidence });
  }
  return { available: true, ...receipt(db, getRow(db, 'team_entries', entry.id)) };
}

module.exports = { checkProposal, entryOwnerEvidence, proposeEntry, confirmEntry, promoteTaskEntries };
