// What the Engineering Manager itself changed on a task, turn by turn: the files its edit tools reported, and what its commands and commits changed, found by
// comparing the project before and after the turn. Kept in one private file per project, the edited files as they arrive. What members of other tasks changed,
// the Researcher's edit tools reported and the owner saved in the app is taken out of a comparison. What the owner changed in an editor outside the app, and
// the Researcher by commands, while the manager ran commands cannot be told from the manager's own and is listed as its. `partial` says what may be missing.
const { execFile } = require('node:child_process');
const { webcrypto } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { writeFileAtomic } = require('../atomic-write.cjs');
const { globRegExp } = require('../boundaries.cjs');
const { retryFileOperation } = require('../file-retry.cjs');
const { openMemoryDb, resolveDbPath } = require('../features/memory/db.cjs');
const { gitEnvironment } = require('../project-git.cjs');
const { positionOf, positionPanes } = require('../shared/positions.mjs');

const exec = promisify(execFile);
const FORMAT = 'agentrix.turn-files';
// What one comparison may cost: Git's time and answer, the changed files it follows, and how many and how much it reads of those already changed before. Of the
// others the size and the time of the last writing are compared.
const GIT_MS = 15_000, GIT_BYTES = 16 * 1024 * 1024, MOST_FILES = 20_000, READ_FILES = 5000, FILE_BYTES = 8 * 1024 * 1024, ALL_BYTES = 64 * 1024 * 1024;
// A project where Git took too long twice in a row is not compared for this long.
const REST_MS = 60_000;
const LOOK_AGAIN_MS = 60_000, KEPT_THEIRS = 500, OLD_ROWS = 5000;
const RUN_ID = /\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi;
const areNames = list => Array.isArray(list) && list.every(name => typeof name === 'string');
const validTurn = turn => typeof turn?.id === 'string' && [turn.at, turn.end, turn.task].every(Number.isFinite) && [turn.edits, turn.seen, turn.others].every(areNames);
const overlaps = (one, other) => one.at <= other.end && other.at <= one.end;
const ours = file => file !== '.agentrix' && !file.startsWith('.agentrix/');

// place: the project's folder, the time each call of Git has and what runs it, { cwd, ms, run }.
async function git({ cwd, ms, run }, ...args) {
  return (await run('git', args, { cwd, env: gitEnvironment(), windowsHide: true, timeout: ms, maxBuffer: GIT_BYTES })).stdout;
}
async function gitNames(place, command, ...args) {
  const names = (await git(place, command, '--name-only', '-z', '--no-renames', '--relative', ...args, '--', '.')).split('\0').map(name => name.trimStart());
  return new Set(names.filter(name => name && ours(name)));
}
// Newer Git ends the status (128) where a link stands in place of a submodule, unless it is told not to look inside submodules.
async function changeList(place) {
  const list = (...options) => git(place, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', ...options, '--', '.');
  return list().catch(error => { if (error.code === 128) return list('--ignore-submodules=dirty'); throw error; });
}
// The commit the project stands at, and its files that differ from it, by name: whether Git follows the file.
async function look(place) {
  const at = Date.now(), [status, prefix, head] = await Promise.all([
    changeList(place), git(place, 'rev-parse', '--show-prefix'),
    git(place, 'rev-parse', '-q', '--verify', 'HEAD').catch(error => { if (error.code === 1) return ''; throw error; })]);
  const inside = prefix.trim(), entries = status.split('\0').filter(entry => entry && !entry.endsWith('/'));
  if (entries.length > MOST_FILES) throw new Error('Too many changed files to compare.');
  return { at, head: head.trim(), dirty: new Map(entries.map(entry => [entry.slice(3 + inside.length), !entry.startsWith('??')]).filter(([file]) => ours(file))) };
}
// By file, its size and time of writing, and a digest where it was read; null where it cannot be told.
async function contents(cwd, files) {
  const known = new Map();
  let left = ALL_BYTES, reads = READ_FILES;
  for (const file of files) {
    let holds = null;
    try {
      const name = path.join(cwd, file), stat = await fsp.stat(name);
      if (stat.isFile()) holds = { stamp: `${stat.size} ${stat.mtimeMs}` };
      if (holds && reads > 0 && stat.size <= Math.min(FILE_BYTES, left)) {
        reads--;
        left -= stat.size;
        holds.digest = Buffer.from(await webcrypto.subtle.digest('SHA-256', await fsp.readFile(name))).toString('hex');
      }
    } catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) holds = { stamp: 'gone', digest: 'gone' }; }
    known.set(file, holds);
  }
  return known;
}
const differ = (was, is) => was.digest && is.digest ? was.digest !== is.digest : was.stamp !== is.stamp;
// A file that only now differs because it was ignored before, or because the commit under it changed, was not written since.
async function writtenSince(cwd, file, at) {
  try {
    const { mtimeMs, ctimeMs, birthtimeMs } = await fsp.stat(path.join(cwd, file));
    return Math.max(mtimeMs, ctimeMs, birthtimeMs) >= at;
  } catch (error) { return ['ENOENT', 'ENOTDIR'].includes(error.code); }
}
// The files that hold something else than `before`. Where the commit moved, only commits made since count: another branch or a pull brings changes nobody made now.
async function changedSince(place, before) {
  const { cwd } = place, after = await look(place), holds = await contents(cwd, before.holds.keys()), moved = after.head !== before.head, changed = [];
  const made = moved ? await gitNames(place, 'log', `--since=@${Math.floor(before.at / 1000)}`, '--no-merges', '--no-show-signature', '--format=',
    before.head ? `${before.head}..${after.head}` : after.head) : new Set();
  const differs = moved && before.head ? await gitNames(place, 'diff', before.head) : null;
  for (const file of new Set([...before.holds.keys(), ...after.dirty.keys(), ...made])) {
    const was = before.holds.get(file), is = holds.get(file), dirty = after.dirty.has(file);
    if (was !== undefined ? was && is && differ(was, is) && (dirty || !moved || made.has(file))
      : (!differs || after.dirty.get(file) === false || differs.has(file)) && (!dirty || await writtenSince(cwd, file, before.at))) changed.push(file);
  }
  return changed;
}

// The turns of the manager's pane that the project's own record has edited files of, from before this file was kept, each with the notices that came since the end of
// the turn before it (`came`) and of the two before (`lately`). Null while the record cannot be read.
function recordedTurns(project, userData, pane, from, until) {
  const place = resolveDbPath(project.path, { userData, fromFiles: true });
  const db = place && openMemoryDb(place.dbPath, { readOnly: true, waitForLock: false });
  if (!db?.available) return db?.reason === 'memory_db_missing' ? [] : null;
  try {
    const files = Map.groupBy(db.prepare(`SELECT c.id, f.file_path AS file FROM changes c JOIN change_files f ON f.change_id=c.id
      WHERE c.change_kind='lead_edit' AND c.id LIKE 'native:%:files' AND c.recorded_at BETWEEN ? AND ?`).all(from, until), ({ id }) => id.replace(/files$/, 'reply'));
    if (!files.size) return [];
    const rows = db.prepare(`SELECT id, kind, occurred_at AS at, CASE WHEN kind='system_notice' THEN body END AS text FROM timeline
      WHERE kind IN ('orchestrator_reply','system_notice') AND occurred_at BETWEEN ? AND ? AND json_extract(metadata_json,'$.terminalId')=?
      ORDER BY occurred_at DESC, seq DESC LIMIT ?`).all(from, until, pane, OLD_ROWS).reverse();
    const turns = [];
    let came = [], earlier = [], start = from;
    for (const { id, kind, at, text } of rows) {
      if (kind === 'system_notice') { came.push(text); continue; }
      if (files.has(id)) turns.push({ id, at: start, end: at, edits: files.get(id).map(({ file }) => file), came: came.join('\n'), lately: [...earlier, ...came].join('\n') });
      [earlier, came, start] = [came, [], at];
    }
    return turns;
  } finally { db.close(); }
}

// host: the app shell (main.cjs), read on every call. Nothing here makes a turn or the page wait, and nothing throws into them.
function createTurnFiles(host, { folder, userData, now = Date.now, gitMs = () => GIT_MS, runGit = exec }) {
  // states, by project: its turns, and up to when the project's record still has to be asked for earlier ones (`before`, null once it was).
  // A kept turn stands once for each of its tasks. `lost`: nothing says which of several its files belong to. `partial`: its commands were not compared,
  // as long as it runs, for good where it was cut off or Git gave no answer.
  // looks: by turn, the project at its start. written: by turn, what is kept of it. theirs: by project, what the Researcher edited and the owner saved, and when.
  // slow: by project, how often in a row Git took too long.
  const states = new Map(), looks = new WeakMap(), written = new WeakMap(), theirs = new Map(), slow = new Map(), resting = new Map(), asked = new Map(), pending = new Set();
  const fileOf = projectId => path.join(folder, `turns-${projectId}.json`);
  const tasksOf = projectId => host.letters.timedTasks(projectId);
  const guarded = work => (...args) => { try { return work(...args); } catch (error) { host.report(error); } };
  function background(work) {
    const running = work.catch(host.report).finally(() => pending.delete(running));
    pending.add(running);
  }

  function load(projectId) {
    if (states.has(projectId)) return states.get(projectId);
    let saved = null;
    try { saved = JSON.parse(retryFileOperation(() => fs.readFileSync(fileOf(projectId), 'utf8'), { read: true })); }
    catch (error) {
      if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
      if (error.code !== 'ENOENT') host.report(error);
    }
    const valid = saved?.format === FORMAT && saved.version === 1 && Array.isArray(saved.turns);
    const state = valid ? { before: saved.before ?? null, turns: saved.turns.filter(validTurn) } : { before: now(), turns: [] };
    states.set(projectId, state);
    return state;
  }
  // A turn goes with its task, once the letters no longer keep that.
  function save(projectId, state, flush = true) {
    const kept = new Set(tasksOf(projectId).map(({ no }) => no));
    state.turns = state.turns.filter(({ task }) => kept.has(task));
    writeFileAtomic(fileOf(projectId), JSON.stringify({ format: FORMAT, version: 1, ...state }), undefined, { flush });
    host.broadcast();
  }
  // What is kept of a turn, in the place of what was kept of it before.
  function keep(projectId, turn, entries, flush) {
    const state = load(projectId), earlier = written.get(turn) ?? [], told = entries.filter(({ edits, seen, partial }) => partial || edits.length || seen.length);
    if (!earlier.length && !told.length) return;
    written.set(turn, told);
    state.turns = [...state.turns.filter(entry => !earlier.includes(entry)), ...told];
    save(projectId, state, flush);
  }

  function inProject(project, cwd, file) {
    const relative = path.relative(project.path, path.resolve(cwd, file)), name = relative.split(path.sep).join('/');
    return name && !path.isAbsolute(relative) && name.split('/')[0] !== '..' && ours(name) ? [name] : [];
  }
  // The tasks a text names: by its letters, and by the members its notices speak of.
  const lettersIn = (project, text) => host.letters.tasksIn(project.id, text);
  function noticesIn(project, text) {
    const runs = text.split('\n').filter(line => line.startsWith('[Agentrix] ')).flatMap(line => line.match(RUN_ID) ?? []);
    return runs.map(id => host.managerWork.taskOfRun(project, id)).filter(task => task !== null);
  }
  // The tasks a turn was on: those that what opened it names, of several only the ones under way; where that names none, the only one under way then.
  // Between several nothing is guessed: the turn is lost to each of them.
  function tasksFor(project, text, at) {
    const letters = lettersIn(project, text), open = host.letters.underWayAt(project.id, at), named = [...new Set([...letters, ...noticesIn(project, text)])];
    const live = named.filter(task => letters.includes(task) || open.includes(task));
    return { tasks: live.length ? live : named.length ? named : open, lost: !named.length && open.length > 1 };
  }
  // Of an old turn no record says what opened it, only what came before its end. A letter did; a member's news may have come for the turn before.
  function oldTasksFor(project, { came, lately, at }) {
    const letters = lettersIn(project, came);
    if (letters.length) return { tasks: letters, lost: false };
    const found = tasksFor(project, came, at), lasts = [...lettersIn(project, lately), ...noticesIn(project, lately)];
    const tasks = [...new Set([...found.tasks, ...lasts])];
    return { tasks, lost: found.lost || tasks.length > found.tasks.length };
  }
  const entriesFor = ({ id, at }, end, { tasks, lost }, edits, partial) =>
    tasks.map(task => ({ id, at, end, task, edits, seen: [], others: [], ...(lost && { lost }), ...(partial && { partial }) }));
  const editsOf = (project, spec, turn) => [...turn.files.keys()].flatMap(file => inProject(project, spec.cwd, file));
  function entriesOf(project, spec, turn, end, partial) {
    if (!tasksOf(project.id).length) return [];
    return entriesFor(turn, end, tasksFor(project, turn.inputs.values().next().value?.text ?? '', turn.at), editsOf(project, spec, turn), partial);
  }

  function readOld(project) {
    const state = load(project.id), tasks = tasksOf(project.id);
    if (state.before === null || !tasks.length || now() - (asked.get(project.id) ?? -Infinity) < LOOK_AGAIN_MS) return;
    asked.set(project.id, now());
    setImmediate(guarded(() => {
      if (states.get(project.id) !== state || state.before === null) return;
      const old = recordedTurns(project, userData, positionPanes(project).manager, Math.min(...tasks.map(({ at }) => at)), state.before);
      if (!old) return;
      for (const turn of old) {
        const edits = turn.edits.flatMap(file => inProject(project, project.path, file));
        // What its commands changed was not compared then.
        if (edits.length) state.turns.push(...entriesFor(turn, turn.end, oldTasksFor(project, turn), edits, true));
      }
      state.before = null;
      save(project.id, state);
    }));
  }

  function note(projectId, theirsNow) {
    const all = [...theirs.get(projectId) ?? [], theirsNow].slice(-KEPT_THEIRS), state = load(projectId);
    theirs.set(projectId, all);
    let changed = false;
    for (const turn of state.turns.filter(turn => overlaps(turn, theirsNow))) {
      const seen = turn.seen.filter(file => !theirsNow.files.includes(file));
      changed ||= seen.length < turn.seen.length;
      turn.seen = seen;
    }
    if (changed) save(projectId, state);
  }

  // What a look at the project gives, null where there was none: the next turn tries again, but for a Git that is too slow again and again.
  async function attempt(project, work) {
    try {
      const found = await work({ cwd: project.path, ms: gitMs(), run: runGit });
      slow.delete(project.id);
      return found;
    } catch (error) {
      slow.set(project.id, error.killed ? (slow.get(project.id) ?? 0) + 1 : 0);
      if (slow.get(project.id) < 2) return null;
      resting.set(project.id, now() + REST_MS);
      host.diagnosticLog?.record({ event: 'turn_files_rest', terminalId: positionPanes(project)?.manager,
        reason: 'Git took too long twice in a row: what commands change is not compared for a minute.' });
      return null;
    }
  }
  const begin = project => attempt(project, async place => {
    const before = await look(place);
    return { ...before, holds: await contents(place.cwd, before.dirty.keys()) };
  });
  async function compare(project, turn, entries, looking) {
    const before = await looking, seen = before && await attempt(project, place => changedSince(place, before));
    if (!seen || !states.has(project.id)) return;
    // Until the second look was done, whatever others changed is in it.
    const end = now(), runs = host.managerWork.runsDuring(project, turn.at, end);
    const notOurs = new Set((theirs.get(project.id) ?? []).filter(other => overlaps({ at: turn.at, end }, other)).flatMap(({ files }) => files));
    for (const entry of entries) {
      Object.assign(entry, { end, seen: seen.filter(file => !notOurs.has(file) && !entry.edits.includes(file)),
        others: runs.filter(({ task }) => entry.lost || task !== entry.task).map(({ id }) => id) });
      delete entry.partial;
    }
    keep(project.id, turn, entries);
  }

  return {
    // `turn` is the same object at both ends (terminal-events/shell-events.cjs): its id, when it began, its inputs in order, its edited files, and whether anything else ran.
    // worked: one of the last two has changed.
    began: guarded((spec, turn) => {
      const project = host.findProject(spec.projectId);
      if (positionOf(project, spec.terminalId) !== 'manager' || !tasksOf(project.id).length || now() < (resting.get(project.id) ?? 0)) return;
      const looking = begin(project);
      looks.set(turn, looking);
      background(looking);
    }),
    worked: guarded((spec, turn) => {
      const project = host.findProject(spec.projectId);
      if (positionOf(project, spec.terminalId) === 'manager') keep(project.id, turn, entriesOf(project, spec, turn, now(), true), false);
    }),
    ended: guarded((spec, turn, end) => {
      const project = host.findProject(spec.projectId), position = positionOf(project, spec.terminalId);
      if (!position) return;
      if (position === 'researcher') {
        const files = editsOf(project, spec, turn);
        if (files.length) note(project.id, { at: turn.at, end, files });
        return;
      }
      const entries = entriesOf(project, spec, turn, end, !!turn.acted), looking = turn.acted && looks.get(turn);
      if (looking && entries.length) background(compare(project, turn, entries, looking));
      keep(project.id, turn, entries);
    }),
    // The manager's own files of a task, and whether some may be missing. changedBy(runId): what a member run changed, { files, scopes }, or null while that is
    // not known. What a run with too many files for names may have changed, by its scopes, is held back too.
    of(project, no, changedBy) {
      guarded(readOld)(project);
      const own = [];
      let partial = false;
      for (const turn of (states.get(project.id)?.turns ?? []).filter(({ task }) => task === no)) {
        const members = turn.seen.length ? turn.others.map(changedBy) : [], known = members.filter(member => member !== null);
        const named = new Set(known.flatMap(({ files }) => files)), scopes = known.flatMap(member => member.scopes).flatMap(scope => [scope, `${scope}/**`]).map(globRegExp);
        const left = turn.seen.filter(file => !named.has(file)), seen = known.length < members.length ? [] : left.filter(file => !scopes.some(scope => scope.test(file)));
        const files = [...turn.edits, ...seen];
        partial ||= !!turn.partial || seen.length < left.length || !!turn.lost && files.length > 0;
        if (!turn.lost) own.push(...files);
      }
      return { files: own, partial };
    },
    // What the owner saves in the app's own editor, heard where the page's requests are answered (features/files/ipc.cjs).
    hearSaves: handle => (name, run) => handle(name, name !== 'project:save-file' ? run : async (projectId, file, ...rest) => {
      const at = now(), saved = await run(projectId, file, ...rest);
      guarded(() => { if (positionPanes(host.findProject(projectId))) note(projectId, { at, end: now(), files: [file] }); })();
      return saved;
    }),
    remove(projectId) {
      for (const known of [states, theirs, slow, resting, asked]) known.delete(projectId);
      retryFileOperation(() => fs.rmSync(fileOf(projectId), { force: true }));
    },
    // Once no comparison is under way.
    async settled() { while (pending.size) await Promise.all(pending); },
  };
}

module.exports = { createTurnFiles };
