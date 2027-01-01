// What counts as proof for team memory, read from the evidence rows and never from a model's word.
//   A check is proof only when the program observed it (a command it saw a role run, or GitHub CI); one a role reported
//   in finish_role is a claim. A file or run anchor says where an entry came from and proves nothing about it.
//   A commit is tied to an entry by the program: each commit recorded for the entry's task becomes an anchor, and an
//   entry whose commit anchors were all reverted no longer describes the code.
//   A contract has a version: the program records which version a run was shown and compares it at handback.
//   A constraint with a check command is held by an observed pass of that command on the code that was handed back.
//   A place is a proven file anchor whose detail is one line of that file. Whether the file still holds it is read each time.
const { isUtf8 } = require('node:buffer');
const fs = require('node:fs');
const path = require('node:path');
const { getRow, hasRunFacts, insertRow, isSelfMemoryPath: isInside, projectPath, rowStatement } = require('./db.cjs');
const { commandKey, pathOf, scopesIntersect } = require('./path-scopes.cjs');

const OBSERVED = new Set(['tool_observation', 'ci_github']);
const LIVE = "('verified','locked')";
const json = value => { try { return JSON.parse(value) ?? []; } catch { return []; } };

// The commits recorded for a task: its own, those linked to it and those that committed the diffs of its runs.
function taskCommits(db, taskId) {
  return rowStatement(db, `SELECT DISTINCT c.commit_sha AS sha FROM changes c
    LEFT JOIN change_tasks ct ON ct.change_id=c.id
    LEFT JOIN change_links l ON l.commit_change_id=c.id AND l.link_kind='commits' AND l.confidence='proven'
    LEFT JOIN changes edited ON edited.id=l.target_change_id
    WHERE c.commit_sha IS NOT NULL AND c.change_kind IN ('commit','legacy_commit') AND ? IN (c.task_id,ct.task_id,edited.task_id)
    ORDER BY c.recorded_at,c.rowid`).all(taskId).map(row => row.sha);
}

// Whether a name in a run's changed-files fact is the number of its files (runScopeFiles).
const isNumber = name => /^\.agentrix\/changed-files\/\d+\/\*$/.test(name);

// The files a run changed in a checkout it shares, as the check gate counts them. A tree snapshot cannot name the author, so
// each file that changed during the run inside its own allow globs (every one when it has none) is taken as its change; a
// read-only run changed none of its own. Over-attribution only asks for one more check run, the safe side. Past 300 files
// or 48 KiB (a run fact holds 64 KiB) the run's globs stand in for them, then a name that holds their number, and after it
// those that still fit. app/task-files.cjs reads the number and the names. The * in it makes version 1.7.5 drop it as a glob.
function runScopeFiles(run, changed) {
  if (run.read_only || !Array.isArray(changed)) return [];
  const allow = json(run.allow_globs_json).map(pathOf).filter(Boolean);
  const files = changed.map(pathOf).filter(file => file && (!allow.length || allow.some(scope => scopesIntersect(scope, file))));
  let bytes = Buffer.byteLength(JSON.stringify(files));
  if (files.length <= 300 && bytes <= 48 * 1024) return files;
  const scopes = allow.length ? allow : ['**'], wide = [...scopes, `.agentrix/changed-files/${files.length}/*`];
  if (wide.length > 300) return scopes;
  bytes = Buffer.byteLength(JSON.stringify(wide));
  for (const file of files) {
    bytes += Buffer.byteLength(JSON.stringify(file)) + 1;
    if (wide.length === 300 || bytes > 48 * 1024) break;
    wide.push(file);
  }
  return wide;
}

// A task's changed files: those of its recorded changes and those its runs changed in a shared checkout (changed-files facts).
function taskFiles(db, taskId) {
  const changes = rowStatement(db, `SELECT DISTINCT f.file_path AS file FROM change_files f JOIN changes c ON c.id=f.change_id
    LEFT JOIN change_tasks ct ON ct.change_id=c.id WHERE ? IN (c.task_id,ct.task_id)`).all(taskId).map(row => row.file);
  const runs = hasRunFacts(db) ? rowStatement(db, `SELECT f.fact_json FROM run_facts f JOIN runs r ON r.id=f.run_id
    WHERE r.task_id=? AND f.type='changed-files'`).all(taskId).flatMap(row => json(row.fact_json).files ?? []) : [];
  return [...new Set([...changes, ...runs].map(pathOf).filter(Boolean))];
}

// The code state the program read when a run handed back, and the one of a task's latest handback.
function handbackState(db, runId) {
  if (!runId || !hasRunFacts(db)) return null;
  const fact = rowStatement(db, "SELECT fact_json FROM run_facts WHERE run_id=? AND type='handback-state' ORDER BY occurred_at DESC,rowid DESC LIMIT 1").get(runId);
  return fact ? JSON.parse(fact.fact_json).codeState : null;
}
const lastHandback = (db, taskId) => rowStatement(db, 'SELECT id FROM runs WHERE task_id=? AND ended_at IS NOT NULL ORDER BY ended_at DESC,rowid DESC LIMIT 1')
  .get(taskId)?.id;

// The check a role names by its id or by the exact command the program saw that run execute, newest first.
function namedCheck(db, runId, ref) {
  const exact = getRow(db, 'checks', ref);
  if (exact || !runId) return exact;
  const key = commandKey(ref);
  return rowStatement(db, "SELECT * FROM checks WHERE run_id=? AND source='tool_observation' ORDER BY recorded_at DESC,rowid DESC").all(runId)
    .find(check => commandKey(check.command) === key);
}

// An observed pass proves an entry; for a dead end the observed failure is the proof.
const checkProves = (check, kind) => Boolean(check) && OBSERVED.has(check.source)
  && (check.status === 'pass' || kind === 'dead_end' && ['fail', 'error'].includes(check.status));

// A passing check promotes a draft only on one of two proofs: a commit it cites that is recorded for its task, or an observed
// check that passed on the code handed back (for CI, on a commit of the task). A dead end needs only its observed check.
function hasPromotionProof(db, entry) {
  const anchors = rowStatement(db, 'SELECT anchor_type AS type,ref FROM team_entry_anchors WHERE entry_id=? AND proven=1').all(entry.id);
  const commits = new Set(taskCommits(db, entry.task_id));
  if (anchors.some(anchor => anchor.type === 'commit' && commits.has(anchor.ref))) return true;
  const state = handbackState(db, lastHandback(db, entry.task_id));
  return anchors.filter(anchor => anchor.type === 'check').some(anchor => {
    const check = getRow(db, 'checks', anchor.ref);
    if (!checkProves(check, entry.kind)) return false;
    if (entry.kind === 'dead_end') return true;
    return check.source === 'ci_github' ? commits.has(check.commit_sha) : Boolean(state) && check.code_fingerprint === state;
  });
}

const PLACE_BYTES = 1024 ** 2;
const anchorFile = ref => projectPath(/^(.+?)(?::\d+(?:-\d+)?)?$/.exec(ref)[1]);

// The checkout a database belongs to, by where it lies: beside the files, in the repository's own Git folder, or in the Git
// folder of a submodule, whose config names its checkout. null for an SSH project, whose files are on the other computer.
function projectRoot(db) {
  const folder = path.dirname(db.dbPath ?? ''), parent = path.dirname(folder);
  if (path.basename(folder) === '.agentrix') return parent;
  if (path.basename(folder) !== 'agentrix') return null;
  if (path.basename(parent) === '.git') return path.dirname(parent);
  try {
    const tree = /^\s*worktree\s*=\s*(.+?)\s*$/m.exec(fs.readFileSync(path.join(parent, 'config'), 'utf8'));
    return tree && path.resolve(parent, tree[1]);
  } catch { return null; }
}

// The lines of a text file inside root, without their indentation (an anchor's detail is stored trimmed). null for a file that
// is gone, reached through a link that leaves root, larger than PLACE_BYTES or not UTF-8 text.
function linesOf(root, file) {
  try {
    const base = fs.realpathSync.native(root), target = fs.realpathSync.native(path.join(base, file)), info = fs.statSync(target);
    if (!isInside(target, base) || !info.isFile() || info.size > PLACE_BYTES) return null;
    const content = fs.readFileSync(target);
    return content.includes(0) || !isUtf8(content) ? null : new Set(content.toString('utf8').split(/\r\n|[\r\n]/).map(line => line.trim()));
  } catch { return null; }
}
const holdsLine = (root, ref, line) => Boolean(root && linesOf(root, anchorFile(ref))?.has(line.trim()));

// The place of each entry now: 'valid' while the project's file holds the line, 'changed' when it does not or cannot be read,
// 'none' without a place. The newest one counts. anchorsOf: entry id -> its anchors in order. Each file is read once.
function placesOf(db, anchorsOf) {
  const places = new Map(), wanted = new Map();
  for (const [id, anchors] of anchorsOf) {
    const place = anchors.findLast(anchor => anchor.type === 'file' && anchor.proven && anchor.detail);
    places.set(id, place ? 'changed' : 'none');
    if (!place) continue;
    const file = anchorFile(place.ref);
    wanted.set(file, [...wanted.get(file) ?? [], [id, place.detail.trim()]]);
  }
  const root = wanted.size ? projectRoot(db) : null;
  if (root) for (const [file, list] of wanted) {
    const lines = linesOf(root, file);
    for (const [id, line] of list) if (lines?.has(line)) places.set(id, 'valid');
  }
  return places;
}

function entryPlaces(db, ids) {
  const anchorsOf = new Map(ids.map(id => [id, []]));
  const rows = rowStatement(db, `SELECT entry_id,anchor_type AS type,ref,detail,proven FROM team_entry_anchors
    WHERE anchor_type='file' AND entry_id IN (SELECT value FROM json_each(?)) ORDER BY entry_id,seq`).all(JSON.stringify(ids));
  for (const row of rows) anchorsOf.get(row.entry_id).push(row);
  return placesOf(db, anchorsOf);
}

function appendAnchor(db, entryId, type, ref, detail) {
  // A file can prove an entry with another line than before; every other anchor is named by its ref alone.
  const held = rowStatement(db, `SELECT 1 FROM team_entry_anchors WHERE entry_id=? AND anchor_type=? AND ref=? AND proven=1
    AND (anchor_type<>'file' OR detail=?)`).get(entryId, type, ref, detail);
  if (held) return;
  const { seq } = rowStatement(db, 'SELECT coalesce(max(seq),-1)+1 AS seq FROM team_entry_anchors WHERE entry_id=?').get(entryId);
  insertRow(db, 'team_entry_anchors', { entry_id: entryId, seq, anchor_type: type, ref, detail, proven: 1, origin: 'program' });
}

// The program's own anchors: every commit recorded for the entry's task.
function anchorTaskCommits(db, entry) {
  if (!entry.task_id) return;
  for (const sha of taskCommits(db, entry.task_id)) appendAnchor(db, entry.id, 'commit', sha, 'recorded for the task');
}

// A commit recorded for a task after its entries were promoted is anchored to them then.
function anchorCommitToEntries(db, changeId) {
  const entries = rowStatement(db, `SELECT e.* FROM team_entries e WHERE e.state IN ${LIVE} AND e.task_id IN (
    SELECT c.task_id FROM changes c WHERE c.id=?1 UNION SELECT ct.task_id FROM change_tasks ct WHERE ct.change_id=?1
    UNION SELECT edited.task_id FROM change_links l JOIN changes edited ON edited.id=l.target_change_id
      WHERE l.commit_change_id=?1 AND l.link_kind='commits' AND l.confidence='proven')`).all(changeId);
  for (const entry of entries) anchorTaskCommits(db, entry);
}

// At handback the program resolves the checks a run's drafts only named: a claimed check anchor that spells a command the
// program saw that run execute gains a proven anchor to the observed check. The claimed anchor itself is never changed.
function resolveCheckAnchors(db, runId) {
  const claims = rowStatement(db, `SELECT a.entry_id,a.ref,e.kind FROM team_entry_anchors a JOIN team_entries e ON e.id=a.entry_id
    WHERE e.author_run=? AND e.state='draft' AND a.anchor_type='check' AND a.proven=0 ORDER BY a.entry_id,a.seq`).all(runId);
  for (const claim of claims) {
    const check = namedCheck(db, runId, claim.ref);
    if (checkProves(check, claim.kind)) appendAnchor(db, claim.entry_id, 'check', check.id, 'observed ' + check.status + ': ' + check.command);
  }
}

// A commit is reverted when a proven revert of it stands, that is, the reverting commit was not reverted in turn.
function isReverted(db, sha, depth = 0, cache = null) {
  if (depth > 8) return false;
  const key = cache ? `${depth}\0${sha}` : null;
  if (cache?.results.has(key)) return cache.results.get(key);
  let reverts = cache?.edges.get(sha);
  if (!reverts) {
    reverts = rowStatement(db, `SELECT r.commit_sha AS sha FROM change_links l JOIN changes t ON t.id=l.target_change_id JOIN changes r ON r.id=l.commit_change_id
      WHERE l.link_kind='reverts' AND l.confidence='proven' AND t.commit_sha=?`).all(sha).map(row => row.sha);
    cache?.edges.set(sha, reverts);
  }
  const result = reverts.some(next => !isReverted(db, next, depth + 1, cache));
  cache?.results.set(key, result);
  return result;
}

// Reverted status computed with depth-aware memoization for batched entry projections, matching per-SHA evaluation.
function revertedCommits(db, shas) {
  const cache = { edges: new Map(), results: new Map() }, reverted = new Set();
  for (const sha of shas) if (isReverted(db, sha, 0, cache)) reverted.add(sha);
  return reverted;
}

// True when the entry is tied to commits and every one of them is reverted.
function anchorsReverted(db, entryId) {
  const commits = rowStatement(db, "SELECT ref FROM team_entry_anchors WHERE entry_id=? AND anchor_type='commit' AND proven=1").all(entryId);
  return commits.length > 0 && commits.every(row => isReverted(db, row.ref));
}

const entriesOnCommit = (db, sha) => rowStatement(db, `SELECT e.* FROM team_entries e WHERE e.state='verified' AND EXISTS (
  SELECT 1 FROM team_entry_anchors a WHERE a.entry_id=e.id AND a.anchor_type='commit' AND a.proven=1 AND a.ref=?)`).all(sha);

// The live constraints that name a check command and apply to one of the files, with that command.
function checkedConstraints(db, files) {
  return rowStatement(db, `SELECT id,entry_key,version,fields_json,scope_paths_json FROM team_entries WHERE kind='constraint' AND state IN ${LIVE}`).all()
    .map(row => ({ id: row.id, key: row.entry_key, version: row.version, command: json(row.fields_json).check?.command, scopes: json(row.scope_paths_json) }))
    .filter(rule => rule.command && rule.scopes.some(scope => files.some(file => scopesIntersect(scope, file))));
}

// True when a live constraint names this command as its check, however its words are spaced or its paths spelled.
function isConstraintCheck(db, command) {
  const key = commandKey(command);
  return checkedConstraints(db, ['**']).some(rule => commandKey(rule.command) === key);
}

function observedPass(db, command, state) {
  if (!state) return false;
  const key = commandKey(command);
  return rowStatement(db, "SELECT command FROM checks WHERE source='tool_observation' AND status='pass' AND code_fingerprint=?").all(state)
    .some(check => commandKey(check.command) === key);
}

// The constraints a task's changed files fall under whose check the program did not see pass on the code last handed back.
function missingConstraintChecks(db, taskId) {
  const files = taskFiles(db, taskId);
  if (!files.length) return [];
  const state = handbackState(db, lastHandback(db, taskId));
  return checkedConstraints(db, files).filter(rule => !observedPass(db, rule.command, state)).map(({ scopes, ...rule }) => rule);
}

// What is still owed, and who can give it: the program takes no report for it and sees only the commands of the roles it
// can watch, so the text never sends a role it cannot watch back to run the command again.
const missingChecksText = missing => 'No observed passing run on the handed-back code of: '
  + missing.map(rule => `"${rule.command}" (constraint ${rule.key} v${rule.version})`).join('; ')
  + '. Agentrix takes no report for this and sees only the commands of Claude and Codex roles. Such a role runs each command on this code: the '
  + 'author after its last edit, handing back again, or another role the lead starts for it. Otherwise the owner accepts the task.';

// The live version of each contract, by key.
function liveContracts(db) {
  const rows = rowStatement(db, `SELECT id,entry_key,version,state,title,fields_json,scope_paths_json FROM team_entries WHERE kind='contract' AND state IN ${LIVE}`).all();
  return new Map(rows.map(row => [row.entry_key, { id: row.id, key: row.entry_key, version: row.version, state: row.state, title: row.title,
    fields: json(row.fields_json), scopes: json(row.scope_paths_json) }]));
}

// The contract versions a run holds: for each key, the one the program last delivered to it in a brief or a refresh.
function deliveredContracts(db, runId) {
  const held = new Map();
  if (!hasRunFacts(db)) return held;
  const facts = rowStatement(db, "SELECT fact_json FROM run_facts WHERE run_id=? AND type='contracts-delivered' ORDER BY occurred_at,rowid").all(runId);
  for (const { fact_json: fact } of facts) for (const { key, version } of JSON.parse(fact).contracts) held.set(key, version);
  return held;
}

// What changed under a run: every contract it holds whose live version differs, and every live contract on a file it
// changed that it was never shown. version 0 is no live version (the contract was superseded away, reverted or invalidated).
function outdatedContracts(db, runId, changedFiles = [], also = new Map()) {
  const live = liveContracts(db), held = new Map([...deliveredContracts(db, runId), ...also]), run = getRow(db, 'runs', runId);
  // A checkout is shared: of the files that differ, only those inside the run's own scope count as its changes.
  const allow = run && !run.read_only ? json(run.allow_globs_json).map(pathOf).filter(Boolean) : [];
  const files = changedFiles.map(pathOf).filter(file => file && allow.some(scope => scopesIntersect(scope, file)));
  const touched = [...live.values()].filter(contract => !held.has(contract.key)
    && contract.scopes.some(scope => files.some(file => scopesIntersect(scope, file))));
  const stale = [...held].filter(([key, version]) => (live.get(key)?.version ?? 0) !== version)
    .map(([key, version]) => ({ key, held: version, current: live.get(key) ?? null }));
  return [...stale, ...touched.map(contract => ({ key: contract.key, held: 0, current: contract }))];
}

// Open runs with their latest delivered contract versions, loaded once for batched contract checks.
function openRunsByContract(db) {
  if (!hasRunFacts(db)) return [];
  const open = rowStatement(db, `SELECT r.id,r.seat FROM runs r WHERE r.ended_at IS NULL AND EXISTS (
    SELECT 1 FROM run_facts f WHERE f.run_id=r.id AND f.type='contracts-delivered')`).all();
  if (!open.length) return [];
  const byRun = new Map(open.map(run => [run.id, { run_id: run.id, seat: run.seat, held: new Map() }]));
  const facts = rowStatement(db, "SELECT run_id,fact_json FROM run_facts WHERE type='contracts-delivered' AND run_id IN (SELECT value FROM json_each(?)) ORDER BY occurred_at,rowid")
    .all(JSON.stringify(open.map(run => run.id)));
  for (const { run_id: runId, fact_json: fact } of facts) {
    const held = byRun.get(runId)?.held;
    if (held) for (const { key, version } of JSON.parse(fact).contracts) held.set(key, version);
  }
  return [...byRun.values()];
}

// The runs still open that hold an older version of a live contract.
function runsHoldingOlder(db, contract, preloaded = null) {
  if (!hasRunFacts(db)) return [];
  const runs = preloaded ?? openRunsByContract(db);
  return runs.map(run => ({ run_id: run.run_id, seat: run.seat, version: run.held.get(contract.entry_key) }))
    .filter(run => run.version !== undefined && run.version !== contract.version);
}

module.exports = {
  anchorCommitToEntries, anchorFile, anchorsReverted, anchorTaskCommits, appendAnchor, checkProves, entriesOnCommit, entryPlaces, handbackState,
  hasPromotionProof, holdsLine, isConstraintCheck, isNumber,
  missingChecksText, missingConstraintChecks, namedCheck, openRunsByContract, outdatedContracts, placesOf, projectRoot, resolveCheckAnchors,
  revertedCommits, runScopeFiles, runsHoldingOlder,
};
