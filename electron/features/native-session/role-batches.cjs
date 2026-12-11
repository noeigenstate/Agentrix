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
const CHECK_MS = 10_000;
const SEAL_MS = 120_000;
const HOLD_MS = 5 * 60_000;
// The longest an end waits for a batch its turn never listed, whatever the turn file says: a turn's end can be lost (one the router
// refused, a cancel agy never answers) and the file then says the turn runs on. An unlisted batch holds an end no longer than a
// listed one does. Letting an end go while the turn really runs costs one more wake, never the turn: the single end's way waits
// behind it (Claude Code keeps the notice for its next turn, agy queues it, Codex steers it into the running turn).
const UNSEALED_MS = HOLD_MS;
const PASSED_LIMIT = 512;

const count = list => Array.isArray(list) ? list.length : list?.count ?? 0;
const urgent = ({ event, result }) => event.needsDecision === true || count(event.refused) > 0
  || [result?.needsDecision, result?.needsApproval].some(list => Array.isArray(list) && list.length > 0);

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

// deps: readBatch(bootstrap, runId), told(terminalId, runId), readReceipt(cwd, runId), readResult(terminalId, project, runId),
// stuck(terminalId, runId) (the pane's stuck check for a running member, or nothing), bootstrapOf(terminalId) (nothing while the pane
// has no session), turnOf(terminalId) (the id of the lead's running turn, or nothing), now() and every(check, ms), which returns a
// stop function. send(terminalId, notice) delivers one end alone, or
// `{ project, batch, members, note }`.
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
    const fresh = !entry;
    if (fresh) entries.set(batch.id, entry = { id: batch.id, terminalId: s.terminalId, since: deps.now(), held: new Map() });
    entry.held.set(id, { ...notice, release: once(notice.release) });
    await (urgent(entry.held.get(id)) ? letGo(entry, batch) : settle(entry, batch));
    // The first wait of a batch looks at once for a member waiting to start or ended unheard.
    if (fresh && !entry.released) await check(entry);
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

  // The periodic look while ends wait: a member that waits to start, or one whose end the app never heard but its receipt holds.
  async function check(entry) {
    if (panes.get(entry.terminalId)?.get(entry.id) !== entry) return entry.stop?.();
    const bootstrap = deps.bootstrapOf(entry.terminalId);
    if (!bootstrap) return;
    const batch = await deps.readBatch(bootstrap, entry.held.keys().next().value).catch(() => null);
    const project = entry.held.values().next().value.project;
    let pressing = false;
    for (const member of batch?.members ?? []) {
      if (finished(entry, member) || !member.cwd) continue;
      const receipt = await Promise.resolve(deps.readReceipt?.(member.cwd, member.id)).catch(() => null);
      if (receipt?.waiting) return letGo(entry, batch);
      const event = receiptEnd(member.id, receipt);
      if (!event || entry.released) continue;
      const result = await Promise.resolve(deps.readResult?.(entry.terminalId, project, member.id)).catch(() => null) ?? null;
      entry.held.set(member.id, { project, event, result });
      pressing ||= urgent({ event, result });
    }
    if (panes.get(entry.terminalId)?.get(entry.id) !== entry) return;
    await (pressing ? letGo(entry, batch) : settle(entry, batch));
  }

  // Sends the held ends, in the lead's order, and forgets the wait: the batch's later ends wait anew. Each goes without the handback
  // read when it was held, so its sending reads it again and checks it belongs to the lead's current conversation as a lone end does.
  function letGo(entry, batch, alone = false, note = null) {
    if (entry.released) return;
    if (!deps.bootstrapOf(entry.terminalId)) {
      entry.stop ??= deps.every(() => check(entry).catch(deps.report), CHECK_MS);
      return;
    }
    entry.released = true;
    entry.stop?.();
    pane(entry.terminalId).delete(entry.id);
    if (!panes.get(entry.terminalId).size) panes.delete(entry.terminalId);
    const order = batch?.members?.map(member => member.id) ?? [];
    const rank = notice => (order.indexOf(notice.event.id) + 1 || Infinity);
    const notices = [...entry.held.values()].sort((a, b) => rank(a) - rank(b)).map(notice => ({ ...notice, result: undefined }));
    const seen = passed.get(entry.terminalId) ?? passed.set(entry.terminalId, new Set()).get(entry.terminalId);
    for (const notice of notices) {
      seen.add(notice.event.id);
      if (seen.size > PASSED_LIMIT) seen.delete(seen.values().next().value);
    }
    if (alone || notices.length === 1) {
      return Promise.all(notices.map((notice, index) => send(entry.terminalId, { ...notice, alone: true, ...(note && !index && { note }) })));
    }
    return send(entry.terminalId, { project: notices[0].project, batch: entry.id, members: notices, ...(note && { note }),
      release: replay => { for (const notice of notices) notice.release?.(replay); } });
  }

  return {
    hold,
    // The turn of `batchId` has ended and its members are listed: a wait for them looks now.
    sealed(terminalId, batchId) {
      const entry = panes.get(terminalId)?.get(batchId);
      return entry && check(entry).catch(deps.report);
    },
    // Lets every wait of the pane go now, naming the members still running.
    flush(terminalId) {
      return Promise.all([...panes.get(terminalId)?.values() ?? []].map(entry => {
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

module.exports = { createRoleBatches, HOLD_MS, UNSEALED_MS };
