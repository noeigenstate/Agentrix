// The write gate of team memory. A role or the lead proposes an entry and it is stored as a draft, stamped with the author
// the program reads from the run. A proposal carries no state, layer, author or verification. Only promote() moves a draft
// into the team layer: on a passing check with the proof team-evidence.cjs names, a review by another model family, the lead's
// verdict when it settles drafts, or the owner's confirmation. The owner alone locks, unlocks, invalidates and brings back an
// entry that was dropped, and a locked entry yields to nothing but the owner.
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  FULL_COMMIT_ID, commitExists, getRow, insertRow, memoryError, projectPath, resolveCommitId, rowStatement, updateRow,
} = require('./db.cjs');
const { ENTRY_SHAPE } = require('./entry-shape.cjs');
const { scrubText } = require('../../shared/privacy-scrub.cjs');
const { differentFamilies } = require('../cli-adapters/manifests/families.cjs');
const {
  anchorFile, anchorsReverted, anchorTaskCommits, appendAnchor, checkProves, entriesOnCommit, hasPromotionProof, holdsLine, namedCheck, projectRoot,
} = require('./team-evidence.cjs');

const refuse = message => { throw memoryError('memory.invalid_input', 'Memory proposal refused: ' + message); };
const fail = (code, message) => { throw memoryError('memory.' + code, message); };
const PROGRAM_FIELDS = '. Agentrix sets state, layer, author and verification itself';

// Trimmed text without secrets, or null when it is empty or too long.
function textWithin(value, max) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed && [...trimmed].length <= max ? scrubText(trimmed, { secretsOnly: true }).text : null;
}
const cleanText = (value, max, name) => textWithin(value, max) ?? refuse(`${name} must be text of 1 to ${max} characters`);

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

// The anchor as stored and whether the program could verify it now: a check it observed (named by id or by the command it
// saw this run execute), a commit recorded here or present in Git, a file at that path under the role's checkout (one with a
// detail only when that file, there or in the project, holds the line), a recorded run. Anything else stays the proposer's
// claim, and so does a check the role only reported.
function anchorRow(db, { root, run_id: runId }, kind, { type, ref, detail }) {
  if (type === 'check') {
    const check = namedCheck(db, runId, ref);
    return { ref: check?.id ?? ref, proven: Number(checkProves(check, kind)) };
  }
  if (type === 'run') return { ref, proven: Number(Boolean(getRow(db, 'runs', ref))) };
  if (type === 'commit') {
    const sha = resolveCommitId(db, ref);
    const known = FULL_COMMIT_ID.test(sha) && (rowStatement(db, 'SELECT 1 FROM changes WHERE commit_sha=? LIMIT 1').get(sha) || commitExists(db, sha));
    return { ref: known ? sha : ref, proven: Number(Boolean(known)) };
  }
  const inCheckout = typeof root === 'string' && path.isAbsolute(root);
  if (detail) return { ref, proven: Number([inCheckout && root, projectRoot(db)].some(folder => holdsLine(folder, ref, detail))) };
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
    const row = { entry_id: entry.id, seq, anchor_type: anchor.type, detail: anchor.detail ?? null, ...anchorRow(db, author, draft.kind, anchor) };
    insertRow(db, 'team_entry_anchors', row);
  }
  insertRow(db, 'team_entry_events', { id: entry.id + ':proposed', entry_id: entry.id, from_state: null, to_state: 'draft',
    actor_kind: stamp.author_kind, evidence_kind: 'proposed', evidence_ref: stamp.author_run, occurred_at: context.at });
  return receipt(db, entry);
}

// The event is written first: the table refuses a state change that its latest event does not describe.
function moveEntry(db, context, entry, state, { actor, kind, ref, note }) {
  insertRow(db, 'team_entry_events', { id: `${context.id}:${entry.id}:${state}`, entry_id: entry.id, from_state: entry.state, to_state: state,
    actor_kind: actor, evidence_kind: kind, evidence_ref: ref ?? null, occurred_at: context.at, note: note ?? null });
  updateRow(db, 'team_entries', entry.id, { state, layer: state === 'verified' ? 'team' : entry.layer });
}

const livePeers = (db, entry) => rowStatement(db, "SELECT * FROM team_entries WHERE entry_key=? AND id<>? AND state IN ('verified','locked')")
  .all(entry.entry_key, entry.id);

// Why a live version of its key keeps an entry from becoming the team's fact: the owner locked that one, or it is newer.
function heldBack(db, entry) {
  const peers = livePeers(db, entry);
  if (peers.some(peer => peer.state === 'locked')) return 'entry_locked';
  return peers.some(peer => peer.version > entry.version) ? 'newer_version_live' : null;
}

// A promoted draft replaces the verified entry of the same key and a lower version. A draft older than the live version
// is superseded at once and never becomes the team's fact. A locked version is the owner's: evidence leaves its newer
// version a draft, and only the owner's confirmation that names the replacement (replaceLocked) supersedes it. The
// replacement takes the lock. The promoted entry is then tied to the commits recorded for its task.
function promote(db, context, entry, evidence, replaceLocked = false) {
  const peers = livePeers(db, entry), newer = peers.find(peer => peer.version > entry.version);
  if (newer) return moveEntry(db, context, entry, 'superseded', { actor: evidence.actor, kind: 'superseded', ref: newer.id });
  const locked = peers.find(peer => peer.state === 'locked');
  if (locked && !replaceLocked) return;
  moveEntry(db, context, entry, 'verified', evidence);
  anchorTaskCommits(db, entry);
  for (const older of peers.filter(peer => peer.state === 'verified')) {
    moveEntry(db, context, older, 'superseded', { actor: evidence.actor, kind: 'superseded', ref: entry.id });
  }
  if (!locked) return;
  moveEntry(db, context, locked, 'superseded', { actor: 'owner', kind: 'owner_replace', ref: evidence.ref, note: 'replaced by ' + entry.id });
  moveEntry(db, context, { ...entry, state: 'verified', layer: 'team' }, 'locked', { actor: 'owner', kind: 'owner_lock', ref: evidence.ref });
}

// Called in the transaction that records a task as verified. A passing check or CI promotes the task's drafts that hold the
// proof hasPromotionProof names; a passing review promotes those a different model family wrote. Every other draft stays a draft.
// Which family a model belongs to is the CLI adapters' knowledge: this module only asks whether two authors differ.
function promoteTaskEntries(db, context, taskId, { kind, ref, actor }) {
  const drafts = rowStatement(db, "SELECT * FROM team_entries WHERE task_id=? AND state='draft' ORDER BY version,rowid").all(taskId);
  if (!drafts.length) return;
  const review = kind === 'review_pass' ? getRow(db, 'runs', ref) : null, reviewer = review && { agent: review.agent, model: review.observed_model };
  const passes = review ? entry => differentFamilies({ agent: entry.author_agent, model: entry.author_model }, reviewer) : entry => hasPromotionProof(db, entry);
  for (const entry of drafts.filter(passes)) promote(db, context, entry, { actor, kind: review ? 'review_pass' : 'check_pass', ref });
}

// The owner's proof names the action it was made for: a proof of one action opens no other.
const OWNER_PROOF = /^ipc:memory:entry-(confirm|lock|unlock|invalidate|restore):[^\s]+$/;
function entryOwnerEvidence(proof, action = 'confirm') {
  const evidence = proof?.evidence;
  if (proof?.kind !== 'owner' || typeof evidence !== 'string' || OWNER_PROOF.exec(evidence)?.[1] !== action) {
    fail('owner_confirmation_required', 'Only a verified owner action may confirm, lock, unlock, invalidate or restore a memory entry');
  }
  return evidence;
}

function confirmEntry(db, context, proof, input) {
  const evidence = entryOwnerEvidence(proof);
  const done = rowStatement(db, "SELECT entry_id FROM team_entry_events WHERE evidence_kind='owner_confirm' AND evidence_ref=?").get(evidence);
  const entry = getRow(db, 'team_entries', done?.entry_id ?? input?.entry_id) ?? fail('unknown_record', 'Unknown memory entry');
  if (!done) {
    if (entry.state !== 'draft') fail('entry_not_draft', 'Only a draft is confirmed');
    const locked = livePeers(db, entry).find(peer => peer.state === 'locked' && peer.version < entry.version);
    // Replacing what the owner locked is its own decision: the confirmation must say so, and until then nothing changes.
    if (locked && input.replace_locked !== true) {
      return { available: false, reason: 'entry_locked', locked: { entry_id: locked.id, key: locked.entry_key, version: locked.version, title: locked.title } };
    }
    promote(db, context, entry, { actor: 'owner', kind: 'owner_confirm', ref: evidence }, true);
  }
  return { available: true, ...receipt(db, getRow(db, 'team_entries', entry.id)) };
}

const entryReason = value => cleanText(value, 600, 'reason');
const lastEvent = (db, id) => rowStatement(db, 'SELECT evidence_kind AS kind,evidence_ref AS ref FROM team_entry_events WHERE entry_id=? ORDER BY seq DESC LIMIT 1').get(id);
// A double the lead joined to another entry comes back like a dropped one; one replaced by a newer version of itself does not.
const joined = (db, entry) => entry.state === 'superseded' && lastEvent(db, entry.id).kind === 'lead_same';
// What the owner confirmed or brought back stands until the owner drops it: no verdict of the lead undoes it.
const ownerKept = (db, entry) => entry.state === 'verified'
  && !!rowStatement(db, "SELECT 1 FROM team_entry_events WHERE entry_id=? AND evidence_kind IN ('owner_confirm','owner_restore')").get(entry.id);
const OWNER_MOVES = {
  lock: { from: ['verified'], to: 'locked', kind: 'owner_lock', refusal: () => ['entry_not_verified', 'Only a verified entry is locked'] },
  unlock: { from: ['locked'], to: 'verified', kind: 'owner_unlock', refusal: () => ['entry_not_locked', 'Only a locked entry is unlocked'] },
  invalidate: { from: ['draft', 'verified', 'superseded'], to: 'invalidated', kind: 'owner_invalidate',
    refusal: state => state === 'locked' ? ['entry_locked', 'A locked entry is unlocked before it is invalidated']
      : ['entry_invalidated', 'The entry is already invalidated'] },
  restore: { from: ['invalidated'], to: 'verified', kind: 'owner_restore', refusal: () => ['entry_not_invalidated', 'Only an invalidated entry is restored'] },
};

// The owner's lock, unlock, invalidation and restore: one event with the proof of the IPC call, and for an invalidation its
// reason. A restored entry becomes a fact again by the rules of a promotion, so its key never has two live versions.
function ownerMove(action) {
  const { from, to, kind, refusal } = OWNER_MOVES[action];
  return (db, context, proof, input) => {
    const evidence = entryOwnerEvidence(proof, action), note = action === 'invalidate' ? entryReason(input?.reason) : null;
    const done = rowStatement(db, 'SELECT entry_id FROM team_entry_events WHERE evidence_kind=? AND evidence_ref=?').get(kind, evidence);
    const entry = getRow(db, 'team_entries', done?.entry_id ?? input?.entry_id) ?? fail('unknown_record', 'Unknown memory entry');
    if (!done) {
      if (!from.includes(entry.state) && !(action === 'restore' && joined(db, entry))) fail(...refusal(entry.state));
      if (action === 'restore' && heldBack(db, entry)) fail('another_version_live', 'Another version of this entry is live');
      (action === 'restore' ? promote(db, context, entry, { actor: 'owner', kind, ref: evidence })
        : moveEntry(db, context, entry, to, { actor: 'owner', kind, ref: evidence, note }));
    }
    return { available: true, ...receipt(db, getRow(db, 'team_entries', entry.id)) };
  };
}

// What the lead settles, checked before anything is written or queued: a call that cannot be read is refused whole, an item by
// itself with its reason. Drops come first and doubles last: a dropped version does not meet the one kept instead of it, and an
// entry can be the same as one kept in the same call. The line of a place is looked for here, once: a queued keep replayed
// later still says what was found when the lead settled it.
const VERDICTS = ['drop', 'keep', 'same_as'];
function checkSettlement(db, input) {
  const { by, items } = input ?? {};
  const invalid = message => fail('invalid_input', 'Settling refused: ' + message);
  const who = { terminal_id: textWithin(by?.terminal_id, 400), session_id: textWithin(by?.session_id, 400) };
  if (!who.terminal_id || !who.session_id) invalid('by names the terminal and the session');
  if (!Array.isArray(items) || items.length < 1 || items.length > 200) invalid('items must be a list of 1 to 200 items');
  if (items.some(item => typeof item?.id !== 'string' || !item.id)) invalid('every item names the id of an entry');
  const seen = new Set(), refused = [], checked = [];
  for (const { id, verdict, into, reason, place } of items) {
    const item = { id, verdict, into, reason: textWithin(reason, 600), ...(verdict === 'keep' && place != null && { place: settledPlace(place) }) };
    const problem = seen.has(id) ? 'repeated_id' : itemProblem(db, item, reason);
    seen.add(id);
    if (problem) refused.push({ id, reason: problem });
    else checked.push(item);
  }
  return { by: who, refused, items: VERDICTS.flatMap(verdict => checked.filter(item => item.verdict === verdict)) };
}

function settledPlace({ file, line_text: line }) {
  const place = { file: projectPath(textWithin(file, 300)), line_text: textWithin(line, 300) };
  return place.file && place.line_text && !/[\r\n]/.test(place.line_text) ? place : null;
}

function itemProblem(db, { id, verdict, into, reason, place }, givenReason) {
  if (!VERDICTS.includes(verdict)) return 'unknown_verdict';
  if (givenReason != null && !reason && verdict !== 'drop') return 'invalid_reason';
  if (verdict === 'drop') return reason ? null : 'reason_required';
  if (verdict === 'same_as') return typeof into !== 'string' || !into ? 'into_required' : into === id ? 'into_itself' : null;
  if (place === undefined) return null;
  if (!place) return 'invalid_place';
  return holdsLine(projectRoot(db), place.file, place.line_text) ? null : 'place_not_found';
}

// One verdict of the lead: the state the entry has after it, or why it is refused. A verdict that already stands writes nothing.
const SETTLE = {
  keep(db, context, entry, { reason, place }, by) {
    if (entry.state === 'draft') {
      const held = heldBack(db, entry);
      if (held) return { reason: held };
      promote(db, context, entry, { actor: 'orchestrator', kind: 'lead_keep', ref: by, note: reason });
    } else if (entry.state !== 'verified') return { reason: 'entry_' + entry.state };
    if (place) appendAnchor(db, entry.id, 'file', place.file, place.line_text);
    return { state: 'verified' };
  },
  drop(db, context, entry, { reason }, by) {
    if (entry.state === 'superseded') return { reason: 'entry_superseded' };
    if (entry.state !== 'invalidated') moveEntry(db, context, entry, 'invalidated', { actor: 'orchestrator', kind: 'lead_drop', ref: by, note: reason });
    return { state: 'invalidated' };
  },
  same_as(db, context, entry, { into, reason }) {
    if (joined(db, entry) && lastEvent(db, entry.id).ref === into) return { state: 'superseded' };
    if (!['draft', 'verified'].includes(entry.state)) return { reason: 'entry_' + entry.state };
    if (!['verified', 'locked'].includes(getRow(db, 'team_entries', into)?.state)) return { reason: 'into_not_live' };
    moveEntry(db, context, entry, 'superseded', { actor: 'orchestrator', kind: 'lead_same', ref: into, note: reason });
    return { state: 'superseded' };
  },
};

// Settles items checkSettlement let through. A refusal is an answer, never an error: a replayed one must not stay in the queue.
function settleEntries(db, context, { by, items }) {
  const settled = [], refused = [], ref = `lead:${by.terminal_id}:${by.session_id}`;
  for (const item of items) {
    const entry = getRow(db, 'team_entries', item.id);
    const { state, reason } = !entry ? { reason: 'unknown_record' } : entry.state === 'locked' ? { reason: 'entry_locked' }
      : item.verdict !== 'keep' && ownerKept(db, entry) ? { reason: 'owner_kept' }
      : SETTLE[item.verdict](db, context, entry, item, ref);
    if (state) settled.push({ id: item.id, state });
    else refused.push({ id: item.id, reason });
  }
  return { settled, refused };
}

// Called in the transaction that records a proven revert. A verified entry whose commits are now all reverted describes
// code that is gone and is invalidated. A locked entry is never changed here: the owner reads its anchor_reverted flag.
function revertEntries(db, context, sha, revertSha) {
  for (const entry of entriesOnCommit(db, sha)) {
    if (anchorsReverted(db, entry.id)) moveEntry(db, context, entry, 'invalidated', { actor: 'system', kind: 'reverted', ref: revertSha });
  }
}

const oneLine = value => [...String(value).replace(/\s+/g, ' ').trim()];
const deadEndId = (taskId, item) => 'de' + createHash('sha256')
  .update(JSON.stringify([taskId, item.tried.toLowerCase(), Array.isArray(item.paths) ? [...item.paths].sort() : []])).digest('hex').slice(0, 30);

// A command or tool that was refused says how this computer is set up, not what the code does. A dead end is only that when
// every part of its reason names the refusal or what the refused step left undone.
const REFUSED_STEP = [
  /自动审批.*(?:拒绝|拦截|拦下|阻止|blocked by policy)/, /(?:命令|操作).*(?:策略|审批).{0,4}(?:拒绝|拦截|阻止)/,
  /\bblocked by (?:the |a )?(?:[\w-]+ ){0,3}policy\b/i, /\bpermission (?:was )?denied by the (?:[\w-]+ ){0,2}tool\b/i,
  /\b(?:command|tool|tool call) (?:was |is )?(?:refused|denied|rejected|blocked) by (?:the )?(?:[\w-]+ ){0,3}(?:policy|hook|tool|approval|reviewer)\b/i,
];
const LEFT_UNDONE = [
  /^(?:但|所以|因此)?.{0,12}(?:未|没有|没)(?:能)?(?:执行|删除|创建|建|运行|启动|给出|指出)/, /(?:目录|文件|数据|夹具).{0,8}(?:仍在|仍存在|保留|还在)/,
  /\b(?:nothing|command|it) (?:was |did )?(?:not |never )?(?:ran|run|executed|deleted|removed)\b/i,
  /\b(?:folder|directory|files?) (?:is|are|was|were) (?:still there|left|kept)\b/i,
];
function onlyRefusedStep(reason) {
  const parts = reason.split(/[。；;，,\n]|\.(?=\s|$)/).map(part => part.trim()).filter(Boolean);
  const refusal = part => REFUSED_STEP.some(pattern => pattern.test(part));
  return parts.some(refusal) && parts.every(part => refusal(part) || LEFT_UNDONE.some(pattern => pattern.test(part)));
}

const approachKey = (tried, paths) => JSON.stringify([oneLine(tried).join('').toLowerCase(), [...paths].sort()]);
// The approaches already on record with the task each was stated in, the given task's own first.
function knownApproaches(db, taskId) {
  const known = new Map();
  for (const row of rowStatement(db, "SELECT entry_key,task_id,fields_json,scope_paths_json FROM team_entries WHERE kind='dead_end'").all()) {
    const key = approachKey(JSON.parse(row.fields_json).tried, JSON.parse(row.scope_paths_json));
    if (!known.has(key) || row.task_id === taskId) known.set(key, row);
  }
  return known;
}

// The dead ends a role stated at handback, stored as drafts of its task under its name. The same approach on the same
// paths is one entry however often it is handed in: again in its own task it is passed over (a replayed handback), in another
// task it is reported. So is one the gate refuses or that is only a refused command. None of these is stored.
function storeDeadEnds(db, context, run, items) {
  const refused = [], known = Array.isArray(items) && items.length ? knownApproaches(db, run.task_id) : null;
  for (const item of known ? items.slice(0, 10) : []) {
    const shown = item && typeof item === 'object' ? item : {};
    const tried = oneLine(shown.tried ?? '');
    const input = { kind: 'dead_end', title: tried.slice(0, 160).join(''), tried: shown.tried, failed_because: shown.failedBecause,
      constraint: shown.constraint, paths: shown.paths, anchors: [{ type: 'run', ref: run.id }, ...(shown.check ? [{ type: 'check', ref: shown.check }] : []),
        ...(Array.isArray(shown.anchors) ? shown.anchors : [])] };
    try {
      const { fields, paths } = checkProposal(null, input), key = approachKey(fields.tried, paths), repeated = known.get(key);
      if (onlyRefusedStep(fields.failed_because)) refuse('only a refused command or tool, nothing about the code: ' + tried.slice(0, 80).join(''));
      if (repeated && repeated.task_id !== run.task_id) refuse('it repeats ' + repeated.entry_key);
      if (repeated) continue;
      proposeEntry(db, { id: deadEndId(run.task_id, { tried: tried.join(''), paths: shown.paths }), at: context.at },
        { kind: 'role', run_id: run.id, task_id: run.task_id, root: run.cwd }, input);
      known.set(key, { task_id: run.task_id });
    } catch (error) {
      if (error.code !== 'memory.invalid_input') throw error;
      refused.push(error.message.replace('Memory proposal refused', 'A dead end was not stored'));
    }
  }
  return refused;
}

module.exports = {
  checkProposal, checkSettlement, entryOwnerEvidence, entryReason, proposeEntry, confirmEntry, promoteTaskEntries, revertEntries, settleEntries, storeDeadEnds,
  lockEntry: ownerMove('lock'), unlockEntry: ownerMove('unlock'), invalidateEntry: ownerMove('invalidate'), restoreEntry: ownerMove('restore'),
};
