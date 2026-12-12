// The roles a local native lead starts in one turn are a batch that wakes it once (integration/role-tools.cjs start_role); the
// turn's end lists its members (lead-runs.cjs sealLeadBatch). The end of a batch member waits here until every member has ended,
// been told or been read, and the ends then go to the lead as one notice, in the order the lead gave them. Only the wait lives
// here; whether a member ended, was told or was read comes from durable records: the end notices, the notice journal and the
// lead's signed run list (lead-runs.cjs leadBatch). After a restart each end not yet told comes back from its outbox and waits
// again, so a lost wait loses no wake. An end that comes while its turn still runs waits for the turn's end, never interrupting it.
// An end the lead must act on goes at once, with the batch's ends held so far: a decision, an approval or a refused operation. So
// does a wait while a member waits before it can start, a member the pane's own check finds stuck (member-stuck.cjs), and a wait
// held HOLD_MS: that notice names the members still running, and their ends wait anew under the same rules. A batch the run list
// no longer describes, or one whose members are still unlisted SEAL_MS after its turn ended or UNSEALED_MS after its first end was
// held, lets its ends go one by one. While the pane has no session (its lead restarting) nothing is let go: the ends wait for it.
// A listed batch that holds no end yet is watched too (watch: at its turn's end, and once a restarted pane is bound again) while a
// member has not begun: main's own receipt read ends such a member as a failed start past the helper's start window (two minutes,
// dispatch-intake.cjs readRoleReceipt), well inside HOLD_MS, so the batch gets its one end and wakes the lead once whoever reported it.
// A receipt that cannot be read at a look keeps the watch, and a batch whose ends were let go early is watched anew for the rest.
// A local batch whose members all ended cleanly (exit, nothing to decide, approve or refuse, no file out of scope) and changed files in
// one folder runs the project's test script once before it wakes the lead (runProjectCheck), its result at the notice's end. The
// check stops its own process tree after AUTO_CHECK_MS; a check that fails, hangs or has no script still wakes the lead.
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const CHECK_MS = 10_000;
const SEAL_MS = 120_000;
const HOLD_MS = 5 * 60_000;
// The longest an end waits for a batch its turn never listed, whatever the turn file says: a turn's end can be lost (one the router
// refused, a cancel agy never answers) and the file then says the turn runs on. An unlisted batch holds an end no longer than a
// listed one does. Letting an end go while the turn really runs costs one more wake, never the turn: the single end's way waits
// behind it (Claude Code keeps the notice for its next turn, agy queues it, Codex steers it into the running turn).
const UNSEALED_MS = HOLD_MS;
const PASSED_LIMIT = 512;
const AUTO_CHECK_MS = 30_000;
const TAIL_BYTES = 600;

const count = list => Array.isArray(list) ? list.length : list?.count ?? 0;
const urgent = ({ event, result }) => event.needsDecision === true || count(event.refused) > 0
  || [result?.needsDecision, result?.needsApproval].some(list => Array.isArray(list) && list.length > 0);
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
function testScript(cwd) {
  try {
    const script = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'))?.scripts?.test;
    return typeof script === 'string' && script.trim() && !/no test specified/.test(script) ? script : null;
  } catch { return null; }
}

// Stops the check's own process tree by its process id, never by program name.
function stopTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => {});
  else try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
}

// `npm test` in `cwd` once, stopped after timeoutMs: { command, exitCode (null when stopped), ms, tail }, or null without a test script.
function runProjectCheck(cwd, { timeoutMs = AUTO_CHECK_MS, now = Date.now, env = process.env } = {}) {
  if (!cwd || !testScript(cwd)) return Promise.resolve(null);
  const started = now(), command = 'npm test';
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^AGENTRIX_/i.test(key)));
  return new Promise(resolve => {
    let output = '', timedOut = false;
    // Windows starts npm's .cmd through its shell, given one command line.
    const windows = process.platform === 'win32';
    const child = spawn(windows ? command : 'npm', windows ? [] : ['test'], { cwd, env: childEnv, windowsHide: true,
      shell: windows, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] });
    const keep = chunk => { output = (output + chunk).slice(-8 * TAIL_BYTES); };
    child.stdout.on('data', keep); child.stderr.on('data', keep);
    const timer = setTimeout(() => { timedOut = true; stopTree(child); }, timeoutMs);
    timer.unref?.();
    const finish = (exitCode, note = '') => {
      clearTimeout(timer);
      resolve({ command, exitCode, ms: Math.max(0, now() - started), tail: tailOf(output + note) });
    };
    child.on('error', error => finish(null, `\n${error.message}`));
    child.on('close', code => finish(timedOut ? null : code, timedOut ? `\nStopped after ${Math.round(timeoutMs / 1000)} s.` : ''));
  });
}

const checkLine = ({ command, exitCode, ms, tail }) =>
  `[Agentrix] Auto-check (${command}, ${ms}ms): exit ${exitCode ?? 'none (stopped)'}${tail ? `\n${tailOf(tail)}` : ''}`;

function once(release) {
  let called = false;
  return release && (replay => { if (!called) { called = true; release(replay); } });
}

// The end a member's receipt holds when the app never heard it: its own, or a start that failed before it had one.
function receiptEnd(id, receipt) {
  const end = receipt?.ended;
  if (end?.agent) {
    return { type: 'dispatch-end', id, reason: end.reason, exitCode: end.exitCode ?? null, ...(end.stoppedBy && { stoppedBy: end.stoppedBy }),
      ...((end.needsDecision === true || receipt.needsDecision === true) && { needsDecision: true }),
      ...(count(end.refused) + count(receipt.refused) > 0 && { refused: end.refused ?? receipt.refused }) };
  }
  if (receipt?.settled === true || receipt?.startFailed) {
    return { type: 'dispatch-end', id, reason: receipt.startFailed?.code === 'timeout' ? 'unconfirmed' : 'error', exitCode: receipt.exitCode ?? null };
  }
}

// The line a notice let go early ends with: the members still running, and those the pane found stuck.
function runningNote(running, stuck) {
  if (!running.length) return null;
  const names = running.map(member => stuck.has(member.id) ? `${member.id} (stuck: ${stuck.get(member.id).reason})` : member.id);
  return `[Agentrix] Still running in this batch: ${names.join(', ')}. Their ends come in a later notice.`;
}

// deps: readBatch(bootstrap, runId), told(terminalId, runId), readReceipt(cwd, runId, bootstrap), readResult(terminalId, project, runId),
// stuck(terminalId, runId) (the pane's stuck check for a running member, or nothing), bootstrapOf(terminalId) (nothing while the pane
// has no session), turnOf(terminalId) (the id of the lead's running turn, or nothing), now() and every(check, ms), which returns a
// stop function. Optional runBatchCheck(cwd, members) gives { command, exitCode, ms, tail } or null (runProjectCheck), raced against
// autoCheckMs. send(terminalId, notice) delivers one end alone, or `{ project, batch, members, note }`.
function createRoleBatches(deps, send) {
  const panes = new Map(), passed = new Map();
  const pane = id => panes.get(id) ?? panes.set(id, new Map()).get(id);
  const finished = (entry, member) => member.read || member.gone || member.lost || entry.held.has(member.id)
    || passed.get(entry.terminalId)?.has(member.id) || deps.told(entry.terminalId, member.id);

  // True when the end now waits for its batch; false when it goes on alone.
  async function hold(s, notice) {
    const id = notice.event.id;
    if (passed.get(s.terminalId)?.has(id)) return false;
    const batch = await deps.readBatch(s.bootstrapFile, id).catch(() => null);
    if (!batch) return false;
    const entries = pane(s.terminalId);
    let entry = entries.get(batch.id);
    if (!entry) entries.set(batch.id, entry = { id: batch.id, terminalId: s.terminalId, held: new Map() });
    const first = !entry.held.size;
    entry.since ??= deps.now();
    entry.held.set(id, { ...notice, release: once(notice.release) });
    await (urgent(entry.held.get(id)) ? letGo(entry, batch) : settle(entry, batch));
    // The first wait of a batch looks at once for a member waiting to start or ended unheard.
    if (first && !entry.released) await check(entry);
    return true;
  }

  function settle(entry, batch) {
    entry.batch = batch;
    if (!batch?.members && deps.turnOf?.(entry.terminalId) !== batch?.id) entry.over ??= deps.now();
    if (!batch || !batch.members && (deps.now() - entry.over > SEAL_MS || deps.now() - entry.since >= UNSEALED_MS)) return letGo(entry, batch, true);
    if (batch.members) {
      const running = batch.members.filter(member => !finished(entry, member));
      if (!running.length) return letGo(entry, batch);
      const stuck = new Map(running.flatMap(member => { const found = deps.stuck?.(entry.terminalId, member.id); return found ? [[member.id, found]] : []; }));
      if (stuck.size || deps.now() - entry.since >= HOLD_MS) return letGo(entry, batch, false, runningNote(running, stuck));
    }
    entry.stop ??= deps.every(() => check(entry).catch(deps.report), CHECK_MS);
  }

  // The periodic look while ends wait or a member has not begun: a member that waits to start, one whose end the app never heard but
  // its receipt holds, and one its helper never began, which the read given the pane's bootstrap ends (dispatch-intake.cjs readRoleReceipt).
  async function check(entry) {
    if (panes.get(entry.terminalId)?.get(entry.id) !== entry) return entry.stop?.();
    const bootstrap = deps.bootstrapOf(entry.terminalId);
    if (!bootstrap) return;
    const batch = await deps.readBatch(bootstrap, entry.member ?? entry.held.keys().next().value).catch(() => null);
    const project = entry.project ?? entry.held.values().next().value.project;
    let pressing = false, unbegun = false;
    for (const member of batch?.members ?? []) {
      if (finished(entry, member) || !member.cwd) continue;
      // Nothing (undefined) when it could not be read now; null when it has none.
      const receipt = deps.readReceipt ? await Promise.resolve(deps.readReceipt(member.cwd, member.id, bootstrap)).catch(() => undefined) : null;
      if (receipt?.waiting && entry.held.size) return letGo(entry, batch);
      const event = receiptEnd(member.id, receipt);
      // A member not known to have begun keeps the watch, its receipt unread included: only a begun one ends through the app.
      unbegun ||= !event && receipt !== null && !receipt?.admitted && !receipt?.started;
      if (!event || entry.released) continue;
      const result = await Promise.resolve(deps.readResult?.(entry.terminalId, project, member.id)).catch(() => null) ?? null;
      entry.since ??= deps.now();
      entry.held.set(member.id, { project, event, result });
      pressing ||= urgent({ event, result });
    }
    if (panes.get(entry.terminalId)?.get(entry.id) !== entry) return;
    // An end the lead must act on that waited for the pane's session goes now that it has one.
    pressing ||= [...entry.held.values()].some(urgent);
    // A watch that holds nothing goes on only while a member has not begun, for HOLD_MS at most: past the start window main's read
    // ends a member never begun, and a member that began ends through the app.
    if (!entry.held.size) {
      entry.watched ??= deps.now();
      if (!unbegun || deps.now() - entry.watched >= HOLD_MS) return forget(entry);
      entry.stop ??= deps.every(() => check(entry).catch(deps.report), CHECK_MS);
      return;
    }
    await (pressing ? letGo(entry, batch) : settle(entry, batch));
  }

  // Ends a wait: a later end of its batch waits anew.
  function forget(entry) {
    entry.released = true;
    entry.stop?.();
    const entries = panes.get(entry.terminalId);
    if (entries?.get(entry.id) === entry) entries.delete(entry.id);
    if (entries && !entries.size) panes.delete(entry.terminalId);
  }

  // Sends the held ends, in the lead's order, and forgets the wait: the batch's later ends wait anew. Each goes without the handback
  // read when it was held, so its sending reads it again and checks it belongs to the lead's current conversation as a lone end does.
  function letGo(entry, batch, alone = false, note = null) {
    if (entry.released) return;
    if (!entry.held.size) return forget(entry);
    // A wait kept for the pane's session goes later (flush, or the next look) with the batch it was let go with.
    entry.batch = batch ?? entry.batch;
    if (!deps.bootstrapOf(entry.terminalId)) {
      entry.stop ??= deps.every(() => check(entry).catch(deps.report), CHECK_MS);
      return;
    }
    forget(entry);
    const project = entry.project ?? entry.held.values().next().value.project;
    const order = batch?.members?.map(member => member.id) ?? [];
    const rank = notice => (order.indexOf(notice.event.id) + 1 || Infinity);
    const notices = [...entry.held.values()].sort((a, b) => rank(a) - rank(b)).map(notice => ({ ...notice, result: undefined }));
    const seen = passed.get(entry.terminalId) ?? passed.set(entry.terminalId, new Set()).get(entry.terminalId);
    for (const notice of notices) {
      seen.add(notice.event.id);
      if (seen.size > PASSED_LIMIT) seen.delete(seen.values().next().value);
    }
    const checked = alone || note ? Promise.resolve(null) : autoCheck(project, batch, [...entry.held.values()]);
    const sending = checked.then(check => {
      const last = [note, check].filter(Boolean).join('\n\n') || null;
      return alone || notices.length === 1
        ? Promise.all(notices.map((notice, index) => send(entry.terminalId, { ...notice, alone: true, ...(last && !index && { note: last }) })))
        : send(entry.terminalId, { project: notices[0].project, batch: entry.id, members: notices, ...(last && { note: last }),
          release: replay => { for (const notice of notices) notice.release?.(replay); } });
    });
    // A member left running may never begin, and then only main's look ends it: the rest of the batch is watched anew.
    const rest = batch?.members?.find(member => !finished(entry, member));
    return rest ? Promise.all([sending, watchRest(entry, project, rest.id)]) : sending;
  }

  // The check line a whole batch that ended cleanly earns (see the top), or null. A check that fails or outlives its limit is none.
  async function autoCheck(project, batch, held) {
    if (!deps.runBatchCheck || !project || project.kind === 'ssh' || !batch?.members?.length) return null;
    const ends = batch.members.map(member => held.find(notice => notice.event.id === member.id));
    if (!ends.every(clean)) return null;
    const changed = batch.members.filter((member, index) => ends[index].event.filesChangedCount > 0);
    if (!changed.length || !changed[0].cwd || changed.some(member => member.cwd !== changed[0].cwd)) return null;
    let timer;
    const limit = new Promise(resolve => { timer = setTimeout(resolve, deps.autoCheckMs ?? AUTO_CHECK_MS + 5_000, null); timer.unref?.(); });
    try {
      const result = await Promise.race([Promise.resolve().then(() => deps.runBatchCheck(changed[0].cwd, changed)), limit]);
      return result ? checkLine(result) : null;
    } catch (error) { deps.report?.(error); return null; }
    finally { clearTimeout(timer); }
  }

  function watchRest(entry, project, member) {
    if (panes.get(entry.terminalId)?.has(entry.id)) return;
    const next = { id: entry.id, terminalId: entry.terminalId, project, member, held: new Map() };
    pane(entry.terminalId).set(entry.id, next);
    return check(next).catch(deps.report);
  }

  return {
    hold,
    // The turn of `batchId` has ended and its members are listed: a wait for them looks now.
    sealed(terminalId, batchId) {
      const entry = panes.get(terminalId)?.get(batchId);
      return entry && check(entry).catch(deps.report);
    },
    // Watches the listed batch of `memberId` while it holds no end, for the pane's `project`.
    async watch(terminalId, project, memberId) {
      const bootstrap = deps.bootstrapOf(terminalId);
      const batch = project && bootstrap ? await deps.readBatch(bootstrap, memberId).catch(() => null) : null;
      if (!batch?.members || panes.get(terminalId)?.has(batch.id)) return;
      const entry = { id: batch.id, terminalId, project, member: memberId, held: new Map() };
      pane(terminalId).set(batch.id, entry);
      await check(entry).catch(deps.report);
    },
    // Lets every wait of the pane that holds an end go now, naming the members still running. A watch that holds none keeps
    // watching: only its look ends a member that never begins.
    flush(terminalId) {
      return Promise.all([...panes.get(terminalId)?.values() ?? []].filter(entry => entry.held.size).map(entry => {
        const running = entry.batch?.members?.filter(member => !finished(entry, member)) ?? [];
        return letGo(entry, entry.batch, !entry.batch?.members, runningNote(running, new Map()));
      }));
    },
    discard(terminalId) {
      for (const entry of panes.get(terminalId)?.values() ?? []) {
        entry.released = true;
        entry.stop?.();
        for (const notice of entry.held.values()) notice.release?.(false);
      }
      panes.delete(terminalId);
      passed.delete(terminalId);
    },
  };
}

module.exports = { createRoleBatches, runProjectCheck, HOLD_MS, UNSEALED_MS, AUTO_CHECK_MS };
