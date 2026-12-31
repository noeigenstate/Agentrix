// The roles a local native lead starts in one turn are a batch (integration/role-tools.cjs start_role); the turn's end lists its
// members (lead-runs.cjs sealLeadBatch). Once listed, the end of a batch member waits here at most COALESCE_MS for the ends that come
// with it, so the lead can give an idle role its next task at once: the ends then go as one notice, in the order the lead gave them,
// naming the members still running, and the later ends wait anew. Ends of every member go at once. Only the wait lives
// here; whether a member ended, was told or was read comes from durable records: the end notices, the notice journal and the
// lead's signed run list (lead-runs.cjs leadBatch). After a restart each end not yet told comes back from its outbox and waits
// again, so a lost wait loses no wake. An end that comes while its turn still runs waits for the turn's end, never interrupting it.
// An end the lead must act on goes at once, with the batch's ends held so far: a decision, an approval or a refused operation (not in a
// discussion, below). So does a wait while a member waits before it can start and a member confirmed stuck (role-waits confirmedStuck). A batch the run list
// no longer describes, or one whose members are still unlisted SEAL_MS after its turn ended or UNSEALED_MS after its first end was
// held, lets its ends go one by one. While the pane has no session (its lead restarting) nothing is let go: the ends wait for it.
// A listed batch that holds no end yet is watched too (watch: at its turn's end, and once a restarted pane is bound again) while a
// member has not begun: main's own receipt read ends such a member as a failed start past the helper's start window (two minutes,
// dispatch-intake.cjs readRoleReceipt), well inside HOLD_MS, so the batch gets its one end and wakes the lead once whoever reported it.
// A receipt that cannot be read at a look keeps the watch, and a batch whose ends were let go early is watched anew for the rest.
// A local batch whose members all ended cleanly (exit, nothing to decide, approve or refuse, no file out of scope) and changed files in
// one folder runs the project's test script once before its last notice wakes the lead (runProjectCheck), its result at the notice's
// end: what each member's end was is kept across the batch's early notices (batchHistory). No check runs while the pane has another
// role running or a role of any conversation may change files in that folder (rolesBeside), and nothing waits for them: with one of
// another conversation the notice says at once that no check ran. One that began changing files while the check ran is named with the result, which is then not this
// batch's. The check stops its own process tree after AUTO_CHECK_MS; a check that is due and gives no result says why.
// The researchers of one discussion (discuss-tool.cjs) are a batch of their own (leadBatch `discussion`), and its answers are read together:
// no COALESCE_MS, no flush, no member waiting for room on the computer and no end that asks (a decision, an approval, a refused operation)
// lets an end go before the last; the one notice marks who asked (lead-runs.cjs roleEndText). Only a member that waits for a permission or
// is newly found stuck lets the ends held so far go at once; a stuck one is told once and waited for no longer. SEAL_MS and UNSEALED_MS limit only the wait
// for the list: past them the researchers known so far are the batch. One at work is waited for however long it takes, until its end,
// main's read of its receipt or the stuck check says otherwise; one whose receipt cannot be read for HOLD_MS is waited for no longer.
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { resolveDbPath, openMemoryDb } = require('../memory/db.cjs');

const CHECK_MS = 10_000;
// How long a listed batch's end waits for the ends that come with it before it wakes the lead.
const COALESCE_MS = 1500;
// How long a look waits for one read of the records. One with no answer by then counts as failed, and its late answer changes nothing.
const READ_MS = 10_000;
const SEAL_MS = 120_000;
const HOLD_MS = 5 * 60_000;
// The longest an end waits for a batch its turn never listed, whatever the turn file says: a turn's end can be lost (one the router
// refused, a cancel agy never answers) and the file then says the turn runs on. An unlisted batch holds an end no longer than a
// listed one does. Letting an end go while the turn really runs costs one more wake, never the turn: the single end's way waits
// behind it (Claude Code keeps the notice for its next turn, agy queues it, Codex steers it into the running turn).
const UNSEALED_MS = HOLD_MS;
const PASSED_LIMIT = 512;
// What a test run answers when its pane was discarded: the batch's notices are let go unsent.
const PANE_GONE = Symbol('pane gone');
const AUTO_CHECK_MS = 30_000;
const TASKKILL_MS = 5000;
const TAIL_BYTES = 600;

const count = list => Array.isArray(list) ? list.length : list?.count ?? 0;
const urgent = ({ event, result }) => event.needsDecision === true || count(event.refused) > 0
  || [result?.needsDecision, result?.needsApproval].some(list => Array.isArray(list) && list.length > 0);
// Whether an end wakes the lead before the rest of its batch: a discussion's never does.
const pressingIn = (batch, notice) => !batch?.discussion && urgent(notice);
const clean = notice => notice?.event.reason === 'exit' && !urgent(notice) && !(notice.event.outOfScopeCount > 0) && !count(notice.event.outOfScope);

// The last `limit` bytes of a check's output, whole characters only, without terminal control sequences.
function tailOf(text, limit = TAIL_BYTES) {
  const plain = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim();
  const bytes = Buffer.from(plain);
  if (bytes.length <= limit) return plain;
  let start = bytes.length - limit;
  while ((bytes[start] & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString('utf8');
}

// package.json's scripts.test, unless it is npm's placeholder that only fails.
async function testScript(cwd) {
  try {
    const script = JSON.parse(await fs.promises.readFile(path.join(cwd, 'package.json'), 'utf8'))?.scripts?.test;
    return typeof script === 'string' && script.trim() && !/no test specified/.test(script) ? script : null;
  } catch { return null; }
}

// Stops the check's own process tree by its process id, never by program name: taskkill from System32, never one found on PATH,
// within its limit, and the child itself when taskkill fails. A child that has exited is left alone: its id may be another's now.
function stopTree(child) {
  if (!child.pid) return;
  const kill = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); };
  if (process.platform !== 'win32') { try { process.kill(-child.pid, 'SIGKILL'); } catch { kill(); } return; }
  execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'],
    { windowsHide: true, timeout: TASKKILL_MS }, error => { if (error) kill(); });
}

// `npm test` in `cwd` once, stopped after timeoutMs or when `signal` aborts: { command, exitCode (null when stopped), ms, tail },
// or null without a test script.
async function runProjectCheck(cwd, { timeoutMs = AUTO_CHECK_MS, now = Date.now, env = process.env, signal } = {}) {
  if (!cwd || signal?.aborted || !await testScript(cwd) || signal?.aborted) return null;
  const started = now(), command = 'npm test';
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^AGENTRIX_/i.test(key)));
  return new Promise(resolve => {
    let output = '', stopped = null;
    // Windows starts npm's .cmd through its shell, given one command line.
    const windows = process.platform === 'win32';
    const child = spawn(windows ? command : 'npm', windows ? [] : ['test'], { cwd, env: childEnv, windowsHide: true,
      shell: windows, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] });
    const keep = chunk => { output = (output + chunk).slice(-8 * TAIL_BYTES); };
    child.stdout.on('data', keep); child.stderr.on('data', keep);
    const stop = note => { stopped ??= note; stopTree(child); };
    const timer = setTimeout(() => stop(`Stopped after ${Math.round(timeoutMs / 1000)} s.`), timeoutMs);
    timer.unref?.();
    const abort = () => stop('Stopped.');
    signal?.addEventListener('abort', abort, { once: true });
    const finish = (exitCode, note = '') => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve({ command, exitCode, ms: Math.max(0, now() - started), tail: tailOf(output + note) });
    };
    child.on('error', error => finish(null, `\n${error.message}`));
    child.on('close', code => finish(stopped ? null : code, stopped ? `\n${stopped}` : ''));
  });
}

const checkLine = ({ command, exitCode, ms, tail }) =>
  `[Agentrix] Auto-check (${command}, ${ms}ms): exit ${exitCode ?? 'none (stopped)'}${tail ? `\n${tailOf(tail)}` : ''}`;
// A check that was due and gave no result, in the words of any other (lead-runs.cjs AUTO_CHECK reads both back as Agentrix's own).
const noCheck = (reason, tail) => ({ command: `npm test, no result: ${reason}`, exitCode: null, ms: 0, tail });
const NAMED_ROLES = 3;
function roleNames(roles) {
  const names = roles.slice(0, NAMED_ROLES).map(role => role.seat + (role.own ? '' : ' of another conversation'));
  return names.join(', ') + (roles.length > NAMED_ROLES ? ` and ${roles.length - NAMED_ROLES} more` : '');
}

const DRAFT_LINES = 3, DRAFT_TITLE = 80;
// The team memory drafts the runs `ids` left in the records of `cwd`, for the end of the notice that hands their work to the lead:
// at most three lines, the last with the count of the others and the tool that settles them. Empty when there are none or the
// records cannot be read. It only adds to a notice that goes anyway and never wakes the lead itself.
function draftLines(cwd, ids) {
  let db;
  try {
    if (!cwd || !ids.length) return '';
    db = openMemoryDb(resolveDbPath(cwd, { fromFiles: true }).dbPath, { readOnly: true, waitForLock: false });
    if (!db.available) return '';
    const rows = db.prepare(`SELECT id,kind,title FROM team_entries WHERE state='draft' AND author_run IN (${ids.map(() => '?')}) ORDER BY rowid`).all(...ids);
    const lines = rows.slice(0, DRAFT_LINES).map(({ id, kind, title }) => {
      const name = [...title.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replaceAll('[Agentrix]', 'Agentrix')];
      return `Draft ${id} · ${kind} · ${name.length > DRAFT_TITLE ? name.slice(0, DRAFT_TITLE - 1).join('') + '…' : name.join('')}`;
    });
    const more = rows.length - lines.length;
    return lines.join('\n') + (lines.length ? `${more ? ` · and ${more} more` : ''} · settle with settle_memory` : '');
  } catch { return ''; } finally { db?.close?.(); }
}

function once(release) {
  let called = false;
  return release && (replay => { if (!called) { called = true; release(replay); } });
}

// How many files a run changed by the end in its receipt, or null when that end does not say: it could not look, or it crashed.
function changedCount(end) {
  const { state, count: files } = end?.scope ?? {};
  return ['ok', 'changed', 'out-of-scope'].includes(state) && Number.isSafeInteger(files) && files >= 0 ? files : null;
}

// The end a member's receipt holds when the app never heard it: its own, or a start that failed before it had one.
function receiptEnd(id, receipt) {
  const end = receipt?.ended;
  if (end?.agent || end?.reason === 'restart-interrupted') {
    return { type: 'dispatch-end', id, reason: end.reason, exitCode: end.exitCode ?? null, ...(end.stoppedBy && { stoppedBy: end.stoppedBy }),
      startedAt: receipt.startedAt, endedAt: receipt.endedAt ?? end.at, filesChangedCount: changedCount(end),
      ...((end.needsDecision === true || receipt.needsDecision === true) && { needsDecision: true }),
      ...(count(end.refused) + count(receipt.refused) > 0 && { refused: end.refused ?? receipt.refused }) };
  }
  if (receipt?.settled === true || receipt?.startFailed) {
    return { type: 'dispatch-end', id, reason: receipt.startFailed?.code === 'timeout' ? 'unconfirmed' : 'error', exitCode: receipt.exitCode ?? null };
  }
}

// The line a notice let go early ends with: the members still running, and those confirmed stuck.
function runningNote(running, stuck) {
  if (!running.length) return null;
  const names = running.map(({ id }) => {
    const found = stuck.get(id);
    return found ? `${id} (stuck: ${found.reason}${found.background ? ', only a background command still runs' : ''})` : id;
  });
  return `[Agentrix] Still running in this batch: ${names.join(', ')}. Their ends come in a later notice.`;
}

// What became of the work of a run the owner ended to have it carried on (event.carriedOn, dispatch-intake.cjs), or nothing. It is worded as
// a wait's notice, which lead-runs.cjs isNoticeText reads back as Agentrix's own.
const carriedLine = ({ id, carriedOn }) => carriedOn && `[Agentrix] Role wait ${id}: `
  + (carriedOn.runId ? `the owner ended it and its work was carried on in run ${carriedOn.runId}, whose end follows.`
    : 'the owner wanted its work carried on, but it ended and was not carried on.');
const noteOf = (notices, ...lines) => [...notices.map(({ event }) => carriedLine(event)), ...lines].filter(Boolean).join('\n\n');

// deps: readBatch(bootstrap, runId), told(terminalId, runId), readReceipt(cwd, runId, bootstrap), readResult(terminalId, project, runId, binding),
// stuck(terminalId, runId) (what is confirmed stuck of a running member, or nothing), bootstrapOf(terminalId) (nothing while the pane
// has no session), turnOf(terminalId) (the id of the lead's running turn, or nothing), now() and every(check, ms), which returns a
// stop function. Optional runBatchCheck(cwd, members, signal) gives { command, exitCode, ms, tail } or null (runProjectCheck), raced
// against autoCheckMs; `signal` aborts when the race is lost or the pane is discarded, and the check stops then. Optional
// rolesBeside(terminalId, project, cwd, finishedIds) lists the pane's other roles and those of any conversation in the check's folder,
// each { id, seat, own (the pane's), done, writes (may change files there) }; hasTests(cwd) says whether a check there has anything to
// run, and coalesceMs replaces COALESCE_MS. send(terminalId, notice) delivers one end alone, or `{ project, batch, members, note }`.
function createRoleBatches(deps, send) {
  // checks: the abort controllers of each pane's checks still running; buckets: shared timers by poll interval.
  // lanes: the end of each folder's last test run, so that two never run there at once.
  const panes = new Map(), passed = new Map(), batchHistory = new Map(), checks = new Map(), buckets = new Map();
  const lanes = new Map();
  // The ends of each pane let go whose notice is not handed over yet: an end of their own that comes meanwhile is in that notice.
  const leaving = new Map();
  const coalesceMs = deps.coalesceMs ?? COALESCE_MS, batchPollMs = Math.min(CHECK_MS, Math.max(100, coalesceMs));
  const historyKey = entry => `${entry.terminalId}\n${entry.id}`;
  // Keep this map until discard so a lookup can tell whether its pane was closed while it read the batch.
  const pane = id => panes.get(id) ?? panes.set(id, new Map()).get(id);
  const finished = (entry, member) => member.read || member.gone || member.lost || entry.held.has(member.id)
    || passed.get(entry.terminalId)?.has(member.id) || deps.told(entry.terminalId, member.id);

  // True when the end now waits for its batch or went alone with a line of its own; false when it goes on alone.
  async function hold(s, notice) {
    const id = notice.event.id, note = noteOf([notice]);
    const alone = async () => {
      if (!note && leaving.get(s.terminalId)?.has(id)) { notice.release?.(true); return true; }
      if (note) await send(s.terminalId, { ...notice, result: undefined, alone: true, note });
      return !!note;
    };
    if (passed.get(s.terminalId)?.has(id)) return alone();
    const entries = pane(s.terminalId);
    let batch = await deps.readBatch(s.bootstrapFile, id).catch(() => null);
    if (panes.get(s.terminalId) !== entries) { notice.release?.(false); return true; }
    if (!batch || passed.get(s.terminalId)?.has(id)) return alone();
    let entry = entries.get(batch.id);
    if (!entry) entries.set(batch.id, entry = { id: batch.id, terminalId: s.terminalId, held: new Map() });
    const first = !entry.held.size;
    entry.since ??= deps.now();
    batch = listed(entry, batch);
    // Two reports of one end can each hold completion. Free both when the one notice settles.
    const prior = entry.held.get(id)?.release;
    const release = prior && notice.release ? replay => { prior(replay); notice.release(replay); } : prior ?? notice.release;
    entry.held.set(id, { ...notice, release: once(release) });
    if (pressingIn(batch, notice)) {
      // Recovery may replay the urgent end first even though the remaining receipts are already on disk.
      if (batch.members?.some(member => !finished(entry, member))) {
        entry.batch = batch;
        await check(entry);
      } else await letGo(entry, batch);
      return true;
    }
    await settle(entry, batch);
    // The first wait of a batch looks at once for a member waiting to start or ended unheard.
    if (first && !entry.released) await check(entry);
    return true;
  }

  // `batch` as its ends wait for it: past the wait for its list, a discussion is the researchers known so far.
  function listed(entry, batch) {
    if (!batch || batch.members) return batch;
    if (deps.turnOf?.(entry.terminalId) !== (batch.turn ?? batch.id)) entry.over ??= deps.now();
    entry.overdue ||= deps.now() - entry.over > SEAL_MS || deps.now() - entry.since >= UNSEALED_MS;
    return entry.overdue && batch.discussion ? { ...batch, members: batch.discussion } : batch;
  }

  function settle(entry, batch, members = batch?.members) {
    entry.batch = batch;
    if (!batch || !batch.members && entry.overdue) return letGo(entry, batch, true);
    if (members) {
      const running = members.filter(member => !finished(entry, member));
      if (!running.length) return letGo(entry, batch);
      const stuck = new Map(running.flatMap(member => { const found = deps.stuck?.(entry.terminalId, member.id); return found ? [[member.id, found]] : []; }));
      const due = batch.discussion ? discussionDue(entry, running, stuck) : stuck.size || deps.now() - entry.since >= coalesceMs;
      if (due) return letGo(entry, batch, false, runningNote(running, stuck), stuck);
    }
    poll(entry, batch.members && !batch.discussion ? batchPollMs : CHECK_MS);
  }

  // Whether a discussion's ends go before its last: with a member newly found stuck, or with none left worth the wait.
  function discussionDue(entry, running, stuck) {
    const told = batchHistory.get(historyKey(entry));
    return [...stuck.keys()].some(id => !told?.get(id)?.stuck)
      || running.every(({ id }) => stuck.has(id) || deps.now() - entry.unread?.get(id) >= HOLD_MS);
  }

  // Calls `tick` every `ms` on the one timer all ticks of that interval share. Returns what ends it.
  function repeat(tick, ms) {
    let bucket = buckets.get(ms);
    if (!bucket) {
      bucket = { ticks: new Set(), stop: null };
      bucket.stop = deps.every(() => Promise.all([...bucket.ticks].map(call => call())), ms);
      buckets.set(ms, bucket);
    }
    bucket.ticks.add(tick);
    return () => {
      if (!bucket.ticks.delete(tick) || bucket.ticks.size) return;
      buckets.delete(ms);
      bucket.stop?.();
    };
  }

  function unpoll(entry) {
    entry.stopPoll?.();
    entry.every = entry.stopPoll = undefined;
  }

  // Looks at the entry every `ms`; moves it when its interval changes. A tick during a look asks for no other: with a read that
  // never answers each look would bring the next, and whoever waits for the look would wait on.
  function poll(entry, ms = entry.every ?? CHECK_MS) {
    if (entry.every === ms) return;
    unpoll(entry);
    entry.every = ms;
    entry.stopPoll = repeat(() => (entry.checking ?? check(entry)).catch(deps.report), ms);
  }

  // The answer of a look's `reading`, or `failed` once READ_MS passed or the wait is over.
  function answerOf(entry, reading, failed) {
    const { promise, resolve, reject } = Promise.withResolvers(), since = deps.now();
    const stop = repeat(() => { if (deps.now() - since >= READ_MS) entry.giveUp(); }, batchPollMs);
    entry.giveUp = () => { stop(); resolve(failed); };
    Promise.resolve(reading).then(resolve, reject).finally(stop);
    return promise;
  }

  // One look of a wait at a time: a call while one runs asks for one more look after it and shares its end, so a slow receipt
  // read never piles up looks from the turn's end, a flush and the first hold.
  function check(entry) {
    if (entry.checking) { entry.again = true; return entry.checking; }
    entry.checking = (async () => {
      try { do { entry.again = false; await look(entry); } while (entry.again); }
      finally { entry.checking = null; }
    })();
    return entry.checking;
  }

  // The periodic look while ends wait or a member has not begun: a member that waits to start, one whose end the app never heard but
  // its receipt holds, and one its helper never began, which the read given the pane's bootstrap ends (dispatch-intake.cjs readRoleReceipt).
  async function look(entry) {
    if (panes.get(entry.terminalId)?.get(entry.id) !== entry) return unpoll(entry);
    const bootstrap = deps.bootstrapOf(entry.terminalId);
    if (!bootstrap) {
      entry.awaySince ??= deps.now();
      if (deps.now() - entry.awaySince < HOLD_MS) return poll(entry);
      // Stop polling an absent pane. Its next binding will rebuild the watch and replay these ends.
      forget(entry);
      for (const end of entry.held.values()) {
        deps.park?.(entry.terminalId, { ...end, result: undefined, release: undefined });
        end.release?.(true);
      }
      return;
    }
    entry.awaySince = null;
    // A receipt belongs to the conversation whose signed list we read, even if the pane changes before the result arrives.
    const binding = deps.bindingOf?.(entry.terminalId);
    const batch = listed(entry, await answerOf(entry, deps.readBatch(bootstrap, entry.member ?? entry.held.keys().next().value).catch(() => null), null));
    if (entry.released) return;
    const project = entry.project ?? entry.held.values().next().value.project;
    let pressing = false, unbegun = false, members = batch?.members;
    for (const member of members ?? []) {
      if (finished(entry, member) || !member.cwd) continue;
      // Nothing (undefined) when it could not be read now; null when it has none.
      const asked = deps.now();
      const receipt = deps.readReceipt
        ? await answerOf(entry, Promise.resolve(deps.readReceipt(member.cwd, member.id, bootstrap)).catch(() => undefined)) : null;
      if (entry.released) return;
      if (finished(entry, member)) continue;
      if (receipt?.waiting && entry.held.size && !(batch.discussion && receipt.waiting.kind === 'resources')) return letGo(entry, batch);
      if (receipt) entry.unread?.delete(member.id);
      else if (entry.held.size && !entry.unread?.has(member.id)) (entry.unread ??= new Map()).set(member.id, asked);
      const event = receiptEnd(member.id, receipt);
      // A member not known to have begun keeps the watch, its receipt unread included: only a begun one ends through the app.
      unbegun ||= !event && receipt !== null && !receipt?.admitted && !receipt?.started;
      if (!event) continue;
      const result = await answerOf(entry, Promise.resolve(deps.readResult?.(entry.terminalId, project, member.id, binding)).catch(() => null), null) ?? null;
      if (entry.released) return;
      // A receipt cannot settle which conversation owns a pending signed end. The inbox will release it. No answer leaves that open too.
      const deferred = await answerOf(entry, deps.awaitingVerification?.(entry.terminalId, member.id), true);
      if (entry.released) return;
      if (finished(entry, member)) continue;
      if (deferred) {
        // A researcher the owner ended to have its work carried on: the run that carries it on joins the discussion.
        if (batch.discussion) continue;
        // Leave it out of this notice only. The whole batch still needs its end before a project check.
        members = members.filter(other => other !== member);
        continue;
      }
      entry.since ??= deps.now();
      entry.held.set(member.id, { project, event, result, binding });
      pressing ||= pressingIn(batch, { event, result });
    }
    if (panes.get(entry.terminalId)?.get(entry.id) !== entry) return;
    // An end the lead must act on that waited for the pane's session goes now that it has one.
    pressing ||= [...entry.held.values()].some(notice => pressingIn(batch, notice));
    // A watch that holds nothing goes on only while a member has not begun, for HOLD_MS at most: past the start window main's read
    // ends a member never begun, and a member that began ends through the app.
    if (!entry.held.size) {
      entry.watched ??= deps.now();
      if (!unbegun || deps.now() - entry.watched >= HOLD_MS) return forget(entry);
      return poll(entry);
    }
    await (pressing ? letGo(entry, batch) : settle(entry, batch, members));
  }

  function endWait(entry) {
    entry.released = true;
    unpoll(entry);
    entry.giveUp?.();
  }

  // Ends a wait: a later end of its batch waits anew.
  function forget(entry) {
    endWait(entry);
    const entries = panes.get(entry.terminalId);
    if (entries?.get(entry.id) === entry) entries.delete(entry.id);
  }

  // Sends the held ends, in the lead's order, and forgets the wait: the batch's later ends wait anew. Each goes without the handback
  // read when it was held, so its sending reads it again and checks it belongs to the lead's current conversation as a lone end does.
  function letGo(entry, batch, alone = false, note = null, stuck = null) {
    if (entry.released) return;
    if (!entry.held.size) return forget(entry);
    const entries = panes.get(entry.terminalId);
    // A wait kept for the pane's session goes later (flush, or the next look) with the batch it was let go with.
    entry.batch = batch ?? entry.batch;
    if (!deps.bootstrapOf(entry.terminalId)) return poll(entry);
    // A flush reads held ends one at a time. Even an urgent end can go with its siblings if all of them have already arrived.
    const missing = batch?.members?.filter(member => !finished(entry, member));
    if (missing?.length && missing.every(member => deps.pending?.(entry.terminalId, member.id))) return poll(entry);
    forget(entry);
    const project = entry.project ?? entry.held.values().next().value.project;
    const order = batch?.members?.map(member => member.id) ?? [];
    const rank = notice => (order.indexOf(notice.event.id) + 1 || Infinity);
    const notices = [...entry.held.values()].sort((a, b) => rank(a) - rank(b)).map(notice => ({ ...notice, batch: entry.id, result: undefined }));
    const seen = passed.get(entry.terminalId) ?? passed.set(entry.terminalId, new Set()).get(entry.terminalId);
    const going = leaving.get(entry.terminalId) ?? leaving.set(entry.terminalId, new Set()).get(entry.terminalId);
    for (const notice of notices) {
      seen.add(notice.event.id);
      going.add(notice.event.id);
      // The host now owns the notice. If it lets go without delivery, the receipt can rebuild the batch.
      notice.onUndelivered = () => seen.delete(notice.event.id);
      if (seen.size > PASSED_LIMIT) seen.delete(seen.values().next().value);
    }
    // Only the notice that ends the whole batch may earn its check.
    const history = alone ? null : remember(entry, batch, stuck), whole = !missing?.length;
    if (history && whole) batchHistory.delete(historyKey(entry));
    const checked = history && whole ? autoCheck(entry.terminalId, project, batch, history) : Promise.resolve(null);
    const sending = checked.then(check => {
      // Even without a check, the pane can be reused before this callback runs.
      if (check === PANE_GONE || panes.get(entry.terminalId) !== entries) {
        for (const notice of notices) notice.release?.(false);
        return null;
      }
      const last = [note, check && checkLine(check)];
      const noted = (ends, lines) => ({ note: noteOf(ends, ...lines) || undefined });
      // Keep the batch identity on an early lone end so a rejected input can rejoin the later arrivals.
      return alone || notices.length === 1 && order.length < 2
        ? Promise.all(notices.map((notice, index) => send(entry.terminalId, { ...notice, alone: true, ...noted([notice], index ? [] : last) })))
        : send(entry.terminalId, { project: notices[0].project, batch: entry.id, order, members: notices, ...noted(notices, last),
          release: replay => { for (const notice of notices) notice.release?.(replay); } });
    }).finally(() => { for (const notice of notices) going.delete(notice.event.id); });
    // A member left running may never begin, and then only main's look ends it: the rest of the batch is watched anew.
    const rest = missing?.[0];
    return rest ? Promise.all([sending, watchRest(entry, project, rest.id)]) : sending;
  }

  // Keeps what each end of `batch` let go now was, beside those of its earlier notices: the members' ends by id, or null unlisted.
  // A member told as stuck is kept as that until its end.
  function remember(entry, batch, stuck) {
    if (!batch?.members) return null;
    const key = historyKey(entry), ends = batchHistory.get(key) ?? new Map();
    batchHistory.delete(key);
    batchHistory.set(key, ends);
    if (batchHistory.size > PASSED_LIMIT) batchHistory.delete(batchHistory.keys().next().value);
    for (const id of stuck?.keys() ?? []) ends.set(id, { stuck: true });
    for (const notice of entry.held.values()) {
      const cwd = batch.members.find(member => member.id === notice.event.id)?.cwd;
      ends.set(notice.event.id, { clean: clean(notice), changed: notice.event.filesChangedCount > 0, cwd });
    }
    return ends;
  }

  // The check a whole batch that ended cleanly earns (see the top), or null.
  async function autoCheck(terminalId, project, batch, history) {
    if (!deps.runBatchCheck || !project || project.kind === 'ssh' || !batch?.members?.length) return null;
    const ends = batch.members.map(member => history.get(member.id));
    if (!ends.every(end => end?.clean)) return null;
    const changed = batch.members.filter((member, index) => ends[index].changed);
    if (!changed.length || !changed[0].cwd || changed.some(member => member.cwd !== changed[0].cwd)) return null;
    const { cwd } = changed[0], ids = batch.members.map(member => member.id);
    return runTests(terminalId, cwd, changed, () => deps.rolesBeside?.(terminalId, project, cwd, ids) ?? []);
  }

  // One test run in its folder's turn. `roles` reads who else is at work there: before the run, and again once it has ended.
  function inLane(cwd, changed, signal, roles) {
    const working = () => roles().filter(role => !role.done && (role.own || role.writes));
    const folder = path.resolve(cwd), key = process.platform === 'win32' ? folder.toLowerCase() : folder, prior = lanes.get(key);
    const run = (async () => {
      if (prior && !working().length) await prior;
      if (signal.aborted) return null;
      const before = roles(), busy = working();
      if (busy.length) {
        // The lead knows its own roles are at work: only others' are news to it.
        const others = busy.filter(role => !role.own);
        if (!others.length || deps.hasTests && !await deps.hasTests(cwd)) return null;
        return noCheck(`still at work here: ${roleNames(others)}`, 'Run the tests yourself once they have ended.');
      }
      const result = await deps.runBatchCheck(cwd, changed, signal);
      const begun = roles().filter(role => role.writes && !before.some(({ id }) => id === role.id));
      return result && begun.length
        ? { ...result, command: `${result.command}, not this round's result: files here were being changed meanwhile by ${roleNames(begun)}` } : result;
    })();
    // A run given up at once leaves the one before it running, so the next still waits for both.
    const lane = Promise.allSettled([prior, run]).then(() => { if (lanes.get(key) === lane) lanes.delete(key); });
    lanes.set(key, lane);
    return run;
  }

  // The project's tests in `cwd`: { command, exitCode, ms, tail }, or null without a test script. A run that throws or outlives its
  // limit, the wait for another run in that folder included, says so (noCheck).
  async function runTests(terminalId, cwd, changed, roles) {
    let timer;
    const limit = new Promise(resolve => {
      timer = setTimeout(resolve, deps.autoCheckMs ?? AUTO_CHECK_MS + 5_000, noCheck('it did not end in time'));
      timer.unref?.();
    });
    const controller = new AbortController(), running = checks.get(terminalId) ?? checks.set(terminalId, new Set()).get(terminalId);
    const stopped = new Promise(resolve => controller.signal.addEventListener('abort', () => resolve(null), { once: true }));
    running.add(controller);
    try {
      const result = await Promise.race([Promise.resolve().then(() => inLane(cwd, changed, controller.signal, roles)), limit, stopped]);
      // Only a discarded pane aborts the signal before the cleanup below does.
      if (controller.signal.aborted) return PANE_GONE;
      return result;
    } catch (error) { deps.report?.(error); return controller.signal.aborted ? PANE_GONE : noCheck('it could not run'); }
    finally {
      // A check that lost the race to its limit is stopped; one that ended has already let its signal go.
      clearTimeout(timer); controller.abort();
      running.delete(controller);
      if (!running.size && checks.get(terminalId) === running) checks.delete(terminalId);
    }
  }

  function watchRest(entry, project, member) {
    if (panes.get(entry.terminalId)?.has(entry.id)) return;
    const next = { id: entry.id, terminalId: entry.terminalId, project, member, held: new Map() };
    pane(entry.terminalId).set(entry.id, next);
    return check(next).catch(deps.report);
  }

  return {
    hold,
    // The turn `turnId` has ended and its members are listed: the waits for them look now, its discussions' too.
    sealed(terminalId, turnId) {
      const waits = [...panes.get(terminalId)?.values() ?? []].filter(entry => entry.id === turnId || entry.batch?.turn === turnId);
      return Promise.all(waits.map(entry => check(entry).catch(deps.report)));
    },
    // Watches the listed batch of `memberId` while it holds no end, for the pane's `project`.
    async watch(terminalId, project, memberId, refresh = false) {
      const bootstrap = deps.bootstrapOf(terminalId);
      if (!project || !bootstrap) return;
      const entries = pane(terminalId);
      const batch = await deps.readBatch(bootstrap, memberId).catch(() => null);
      if (panes.get(terminalId) !== entries || !batch?.members) return;
      if (entries.has(batch.id)) return refresh ? check(entries.get(batch.id)).catch(deps.report) : undefined;
      const entry = { id: batch.id, terminalId, project, member: memberId, held: new Map() };
      entries.set(batch.id, entry);
      await check(entry).catch(deps.report);
    },
    // Lets every wait of the pane that holds an end go now, naming the members still running. A watch that holds none keeps
    // watching: only its look ends a member that never begins. A discussion's wait only looks: nothing but its own rules splits it.
    // So does a wait whose records are being read now: the ends that read finds go with it.
    flush(terminalId) {
      return Promise.all([...panes.get(terminalId)?.values() ?? []].filter(entry => entry.held.size).map(entry => {
        if (entry.checking || entry.batch?.discussion) return check(entry).catch(deps.report);
        const running = entry.batch?.members?.filter(member => !finished(entry, member)) ?? [];
        return letGo(entry, entry.batch, !entry.batch?.members, runningNote(running, new Map()));
      }));
    },
    has(terminalId) {
      return Boolean(panes.get(terminalId)?.size);
    },
    discard(terminalId) {
      for (const entry of panes.get(terminalId)?.values() ?? []) {
        endWait(entry);
        for (const notice of entry.held.values()) notice.release?.(false);
      }
      for (const controller of checks.get(terminalId) ?? []) controller.abort();
      checks.delete(terminalId);
      panes.delete(terminalId);
      passed.delete(terminalId);
      leaving.delete(terminalId);
      for (const key of batchHistory.keys()) if (key.startsWith(`${terminalId}\n`)) batchHistory.delete(key);
    },
    close() {
      for (const terminalId of new Set([...panes.keys(), ...checks.keys()])) this.discard(terminalId);
      for (const bucket of [...buckets.values()]) bucket.stop?.();
      buckets.clear();
    },
  };
}

module.exports = { createRoleBatches, draftLines, runProjectCheck, testScript, noCheck, changedCount, COALESCE_MS, HOLD_MS, UNSEALED_MS, AUTO_CHECK_MS };
