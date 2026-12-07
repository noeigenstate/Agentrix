const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('../../atomic-write.cjs');
const { adoptLeadRuns, isNoticeText, watchedLeadRunFile, noticeBody, noticeTag, readLeadRoles, readLeadRolesSync, roleAnswerRead, roleEndText,
  roleWaitText } = require('../agents/lead-runs.cjs');
const { runId } = require('../team/inbox.cjs');

const KEY_QUIET_MS = 300;
const RECEIPT_MS = 30000;
// A notice held this long is shown on the lead's published state, with the reason it waits.
const HOLD_SHOWN_MS = 120000;
const TEXT_LIMIT = 1800; // Fits the command hook's full prompt, as well as the HTTP hook.
const TAG_LENGTH = noticeTag('0'.repeat(36)).length + 1;
const TYPED_LIMIT = TEXT_LIMIT - TAG_LENGTH;
const watchName = (name, platform) => platform === 'win32' ? name.toLowerCase() : name;
const threadOf = s => s.cliProviderId || s.claudeSessionId;
// The CLI may wrap what was typed (Claude Code puts a long paste inside <pasted_content>), so a batch's echo is known by
// the tag it starts with, at any time. A batch typed before tags existed is known by its unwrapped text close to its typing.
const tagged = (notice, body) => body.includes(noticeTag(notice.id));
const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ANY_TAG = new RegExp(noticeTag('\0').split('\0').map(escaped).join('[\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12}'), 'i');
// A prompt that carries a typed batch: its tag anywhere (inside a paste block, or absorbed into one turn with the owner's
// own words), or, typed before tags existed, nothing but notices. Such a prompt is no owner turn.
const isRoleNoticePrompt = text => typeof text === 'string' && (ANY_TAG.test(text) || isNoticeText(text));
// Claude Code took a typed batch: its prompt hook, its transcript record, or the enqueue it writes while a turn runs.
const received = notice => !!(notice.hook || notice.record || notice.queue);
const terminalNoticeId = id => typeof id === 'string' && /^[\w-]{1,100}$/.test(id);
const noticeKey = ({ id, kind, sequence }) => kind === 'waiting' ? `${id}:wait:${sequence}` : kind === 'system' ? `${id}:system` : `${id}:end`;
// A system notice is one line of plain text that fits a prompt on its own.
const systemNotice = ({ key, text } = {}) => typeof key === 'string' && /^[\w:.-]{1,160}$/.test(key) && typeof text === 'string' && !!text.trim()
  && text.length < TYPED_LIMIT && !/[\u0000-\u001f\u007f]/.test(text);

// A run keeps the signed entry it was first seen with (`lead`), so a restarted conversation's new manifest can take it over.
function mergeRoles(runs, trusted, { thread, since }) {
  const known = new Set(runs.map(run => run.id));
  return [...runs, ...trusted.filter(run => !known.has(run.id) && runId(run.id) && path.isAbsolute(run.cwd ?? '') && !(run.calledAt < since))
    .map(lead => ({ id: lead.id, cwd: lead.cwd, thread, lead }))];
}

// Why a notice cannot be typed into this running lead now, or null. Claude Code queues what is typed while it works and
// takes it into the turn or runs it next, so a working turn or a queue holds nothing back: only a lead not running yet,
// a screen not yet seen, a dialog or menu that keys would answer, and the owner's own unsent words do. `typed`: the
// input's draft is a batch this lead was typed (typedDraft), which is no owner's words.
function holdReason(s, now, typed = false) {
  const { cliState: cli, gate, roleNoticeScreen: frame, submissions } = s;
  if (s.status === 'starting' || cli?.sessionId !== s.sessionId || !['ready', 'working'].includes(cli.phase)) return 'not-running';
  if (frame?.sessionId !== s.sessionId || s.pending) return 'screen';
  if (!frame.inputPresent || frame.dialog || frame.menu || s.needsInput) return 'dialog';
  const typing = frame.draft && !typed || s.roleNoticeComposerBlocked || gate?.open || gate?.held?.length || submissions?.hasText
    || submissions?.characters || submissions?.history || submissions?.pasting || now - (s.roleNoticeKeyAt || 0) < KEY_QUIET_MS;
  return typing ? 'owner-text' : null;
}

// A batch typed into this PTY and not received yet whose words no key has joined: the owner's own words wait for it.
const typedPending = (s, notice) => !!notice && notice.pty === s.sessionId && !received(notice) && (s.roleNoticeKeyAt || 0) < notice.at;
// The notice fields of a Claude Code lead's published state; claude-activity.cjs carries them on every publish.
const noticeState = s => ({ ...(s.roleNoticeHeld ? { noticeHeld: s.roleNoticeHeld } : {}), ...(s.roleNoticeSending ? { noticeSending: true } : {}) });
// The input's draft is that batch: Claude Code drew a draft after the batch was typed, and no key reached the terminal since.
const typedDraft = (s, notice) => typedPending(s, notice) && s.roleNoticeScreen?.sessionId === s.sessionId && !!s.roleNoticeScreen.draft
  && Number.isSafeInteger(notice.screen) && s.roleNoticeScreen.revision > notice.screen;

// A helper that crashed never settles its detached receipt, while the run board has already ended the run (from the
// authenticated dispatch end, or from the helper process going missing). That end is the one the lead is told.
function boardEnd(s, id, receipt) {
  if (receipt?.settled || receipt?.ended) return receipt;
  const call = s.calls?.byId?.(`dispatch:${id}`);
  if (!call?.done) return receipt;
  const ended = call.failure ? { reason: call.failure.reason, exitCode: call.failure.exitCode ?? null } : { reason: 'exit', exitCode: 0 };
  return { ...receipt, id, ended };
}

function noticeFor(run, receipt, result) {
  const { id } = run;
  if (run.finished) return null;
  if (result?.state === 'ended' || receipt?.settled || receipt?.ended || run.end && !run.lost) {
    if (roleAnswerRead(run)) return { id, kind: 'finished', read: true };
    const reason = result?.reason ?? receipt?.ended?.reason ?? run.reason;
    const exitCode = receipt?.ended?.exitCode ?? receipt?.exitCode;
    return { id, kind: 'finished', text: roleEndText({ id, reason: typeof reason === 'string' && /^[a-z][a-z-]{0,30}$/.test(reason) ? reason : 'unknown',
      stoppedBy: result?.stoppedBy ?? receipt?.ended?.stoppedBy, exitCode: Number.isInteger(exitCode) ? exitCode : null }, result, TYPED_LIMIT - 1) };
  }
  if (receipt === null || run.lost) return { id, kind: 'finished', text: roleEndText({ id, reason: 'lost' }) };
  const sequence = receipt?.ownerWaitSequence;
  if (receipt?.ownerWait && Number.isSafeInteger(sequence) && sequence > (run.waiting || 0)) return { id, kind: 'waiting', sequence,
    text: roleWaitText(run) };
  return null;
}

function createTerminalRoleNotices(deps) {
  const now = deps.now || Date.now, platform = deps.platform ?? process.platform;
  const journals = new Map(), scans = new WeakMap(), watches = new WeakMap();
  const completionHolds = new WeakMap();
  const directory = () => deps.directory ?? deps.app.getPath('userData');
  const folder = () => path.join(directory(), 'terminal-role-notices');
  const fileOf = id => path.join(folder(), id + '.json');
  const records = new Map();
  let loadedRecords = false;
  const bindingOf = s => ({ thread: threadOf(s), bootstrap: s.bootstrapFile, since: s.roleNoticeThreadSince || 0 });
  const indexRecords = data => {
    for (const { thread, record } of data.notices) {
      if (!record) continue;
      if (!records.has(thread)) records.set(thread, new Set());
      records.get(thread).add('u:' + record);
    }
  };
  function journal(id) {
    if (!terminalNoticeId(id)) return null;
    if (!journals.has(id)) {
      let data = { version: 1, runs: [], notices: [] };
      try {
        data = JSON.parse(fs.readFileSync(fileOf(id), 'utf8'));
        if (data.version !== 1 || !Array.isArray(data.runs) || !Array.isArray(data.notices)) throw new Error('Invalid terminal role notices');
      } catch (error) {
        if (error.code !== 'ENOENT') {
          journals.set(id, null);
          deps.report(error);
          return null;
        }
      }
      journals.set(id, data);
      indexRecords(data);
    }
    return journals.get(id);
  }
  function save(id, next) {
    writeFileAtomic(fileOf(id), JSON.stringify(next), undefined, { flush: true });
    journals.set(id, next);
    indexRecords(next);
  }
  function hasRoleNotice(id, key, data = journal(id)) {
    return data?.nativeNotices?.includes(noticeKey(key)) || data?.notices.some(notice => received(notice) &&
      notice.roles?.some(role => noticeKey(role) === noticeKey(key)));
  }
  function markRoleNotice(id, key) {
    const data = journal(id);
    if (data && !hasRoleNotice(id, key, data)) save(id, { ...data, nativeNotices: [...(data.nativeNotices ?? []), noticeKey(key)].slice(-512) });
    if (data && key.kind === 'finished') void deps.settleRoleDelivery?.(id, key.id);
  }
  // A terminal the owner opened is never typed into, even with Claude Code running in it.
  const eligible = (s, project) => !!threadOf(s) && project.kind !== 'ssh' && !deps.quitting
    && deps.store?.findTerminal?.(s.terminalId)?.record.ownerShell !== true
    && deps.sessions.get(s.terminalId) === s && s.cliActive && s.agent === 'claude' && s.status !== 'exited'
    && !s.nativeStructured && !s.agentCommand && deps.routing?.seatsInfo(project.id)?.conductor === true;
  const switching = s => !!s.switchPreviousHost || !!deps.nativeSessions?.awaitingLeadInput?.(s.terminalId, s.nativeRuntimeSessionId)
    || (deps.nativeSessions?.switchState?.(s.terminalId)?.phase ?? 'stable') !== 'stable';
  const holdOf = (s, pending) => switching(s) ? 'switching' : holdReason(s, now(), typedDraft(s, pending));
  // The notice fields of the lead's published state change: a new revision, so every pane takes the new state.
  function republish(s) {
    if (s.cliState?.sessionId !== s.sessionId) return;
    const { noticeHeld, noticeSending, ...published } = s.cliState;
    s.cliStateRevision = Math.max(s.cliStateRevision || 0, published.revision || 0) + 1;
    s.cliState = { ...published, revision: s.cliStateRevision, ...noticeState(s) };
    deps.broadcast?.();
  }
  // A held notice shows on the lead's published state once it has waited HOLD_SHOWN_MS, with the reason it waits.
  function showHold(s, reason) {
    const since = reason ? s.roleNoticeHold?.since ?? now() : null;
    s.roleNoticeHold = reason ? { since, reason } : null;
    const shown = reason && now() - since >= HOLD_SHOWN_MS ? s.roleNoticeHold : null;
    if (shown?.since === s.roleNoticeHeld?.since && shown?.reason === s.roleNoticeHeld?.reason) return;
    s.roleNoticeHeld = shown;
    republish(s);
  }
  // While a typed batch is on its way into the lead, its published state says so: a draft the owner's message meets in
  // the input then is that batch, which is sent by itself, never the owner's words to send or clear.
  function showSending(s, sending) {
    if (!!s.roleNoticeSending === sending) return;
    s.roleNoticeSending = sending;
    republish(s);
  }
  const type = (s, data) => s.terminal.write(data);
  // Claude Code takes a paste in its own time: it first reads a line that names a file as a possible picture, and an
  // Enter that arrives meanwhile is lost, leaving the batch in the input. So Enter goes by itself once Claude Code has
  // drawn the batch there, and again if the batch is still there a receipt's wait later; the batch is never typed twice
  // into one input. Returns whether the batch still waits; false hands it to the retry below.
  function enterTyped(s, id, notice) {
    if (notice.pty !== s.sessionId) return false;
    const waiting = now() - (notice.entered ?? notice.at) < RECEIPT_MS;
    if (notice.entered && waiting) return true;
    if (!typedDraft(s, notice) || holdOf(s, notice)) return waiting;
    const latest = journal(id);
    if (!latest?.notices.some(item => item.id === notice.id)) return true;
    save(id, { ...latest, notices: latest.notices.map(item => item.id === notice.id ? { ...item, entered: now() } : item) });
    type(s, '\r');
    return true;
  }

  function holdTerminalRoleCompletion(s, project, id, release) {
    if (!eligible(s, project)) return release();
    if (!completionHolds.has(s)) completionHolds.set(s, new Map());
    completionHolds.get(s).set(id, release);
    syncWatch(s, project);
  }
  function settleCompletion(s, matches, replay) {
    const held = completionHolds.get(s);
    for (const [id, release] of held ?? []) {
      if (!matches(id)) continue;
      held.delete(id);
      release(replay);
    }
    if (held && !held.size) syncWatch(s);
  }

  async function observeRoles(s, thread, data, project) {
    const read = deps.readLeadRoles ?? readLeadRoles;
    const trusted = await read(s.bootstrapFile, { terminalId: s.terminalId, sessionKey: s.sessionKey });
    const observed = new Map(trusted.map(run => [run.id, run]));
    const runs = mergeRoles(data.runs, trusted, bindingOf(s));
    const open = runs.filter(run => run.thread === thread && !run.finished);
    // This conversation was told about these runs under an earlier manifest: the current one takes them over first, so the
    // lead can read every run it is told about.
    const carried = open.filter(run => run.lead && !observed.has(run.id)).map(run => run.lead);
    if (carried.length) await (deps.adoptLeadRuns ?? adoptLeadRuns)(s.bootstrapFile, carried);
    const candidates = await Promise.all(open.map(async run => {
      let receipt;
      try { receipt = await deps.readRoleReceipt(run.cwd, run.id); } catch { /* An unreadable receipt can become readable again. */ }
      const role = { ...run.lead, ...observed.get(run.id), ...run }, end = boardEnd(s, run.id, receipt);
      const result = (end?.settled || end?.ended || role.end || end === null) && !roleAnswerRead(role)
        ? await deps.readLeadHandback?.(s, project, run.id, role) : null;
      return noticeFor(role, end, result);
    }));
    return { runs, candidates: candidates.filter(Boolean) };
  }

  async function scan(s, project) {
    if (!eligible(s, project)) {
      showHold(s, null);
      showSending(s, false);
      return settleCompletion(s, () => true, true);
    }
    const id = s.terminalId, thread = threadOf(s), data = journal(id);
    if (!data) return;
    const checking = new Set(completionHolds.get(s)?.keys());
    const current = () => eligible(s, project) && threadOf(s) === thread;
    const { runs, candidates } = await observeRoles(s, thread, data, project);
    if (!current()) return;
    // A hook may have confirmed a prior input while the receipt reads were running.
    let latest = journal(id);
    // A result the lead already read counts as told: it is never typed, and its held completion is released below.
    const read = new Set(candidates.filter(notice => notice.read).map(notice => notice.id));
    if (runs.length !== data.runs.length || read.size) {
      const added = [...latest.runs, ...runs.slice(data.runs.length)];
      latest = { ...latest, runs: added.map(run => run.thread === thread && read.has(run.id) ? { ...run, finished: true } : run) };
      save(id, latest);
    }
    settleCompletion(s, id => checking.has(id) && !latest.runs.some(run => run.id === id && run.thread === thread && !run.finished), true);
    const pending = latest.notices.find(notice => notice.thread === thread && !received(notice)), hold = holdOf(s, pending);
    showSending(s, typedPending(s, pending));
    if (pending) {
      // A batch typed and not yet received is no held notice: it waits for its receipt, then is retried.
      showHold(s, null);
      if (enterTyped(s, id, pending) || hold || !s.claudeTranscript || !s.activityMonitor) return;
      await s.activityMonitor.poll();
      // A restart can occur after the PTY accepted the write but before main recorded its prompt hook.
      // Give transcript replay the first chance to confirm it. An unreadable or partial tail proves nothing.
      if (!current() || holdOf(s, pending) || !s.roleNoticeTranscriptRead || s.claudeTranscript?.workHistory?.uncertain) return;
      latest = journal(id);
      if (!latest.notices.includes(pending)) return;
      latest = { ...latest, notices: latest.notices.filter(notice => notice !== pending) };
    }
    const byId = new Map(latest.runs.map(run => [run.id, run])), selected = [];
    let length = 0;
    const systems = (latest.system ?? []).map(({ key, text }) => ({ id: key, kind: 'system', text }));
    for (const { text, ...key } of [...candidates.filter(notice => !notice.read), ...systems]) {
      const run = byId.get(key.id);
      if (key.kind !== 'system' && (!run || run.finished || key.kind === 'waiting' && key.sequence <= (run.waiting || 0))) continue;
      if (hasRoleNotice(id, key, latest)) {
        if (key.kind === 'finished') settleCompletion(s, runId => runId === key.id, true);
        continue;
      }
      if (length + text.length + 1 > TYPED_LIMIT) break;
      length += text.length + 1;
      selected.push({ ...key, text });
    }
    showHold(s, selected.length ? hold : null);
    if (hold || !selected.length) return;
    const noticeId = randomUUID(), text = [noticeTag(noticeId), ...selected.map(notice => notice.text)].join(' ');
    // `screen`: the frame the input was clear in, so a later frame's draft is this batch; Enter follows it (enterTyped).
    const notice = { id: noticeId, thread, pty: s.sessionId, at: now(), screen: s.roleNoticeScreen.revision, text,
      roles: selected.map(({ text, ...key }) => key) };
    save(id, { ...latest, notices: [...latest.notices, notice] });
    s.approval?.invalidate();
    type(s, `\x1b[200~${text}\x1b[201~`);
    showSending(s, true);
  }

  function pollTerminalRoles(s, project) {
    syncWatch(s, project);
    if (!scans.has(s)) scans.set(s, scan(s, project).catch(error => {
      settleCompletion(s, () => true, true);
      deps.report(error);
    }).finally(() => {
      scans.delete(s);
      syncWatch(s, project);
    }));
    return scans.get(s);
  }

  function terminalRolePrompt(s, thread, body, at, channel, key) {
    if (!key || !terminalNoticeId(s.terminalId)) return false;
    try {
      const id = s.terminalId, data = journal(id);
      if (!data) return false;
      const notice = data.notices.find(item => item.thread === thread && (item[channel] === key || !item[channel] && (tagged(item, body)
        || item.text === noticeBody(body) && at >= item.at - 500 && at <= item.at + RECEIPT_MS && (!item.observedAt || Math.abs(at - item.observedAt) <= 1000))));
      if (!notice) return false;
      const proof = { id: notice.id, at: notice.at };
      if (notice[channel]) return proof;
      const roles = new Map(notice.roles.map(role => [role.id, role]));
      const runs = data.runs.map(run => {
        const role = roles.get(run.id);
        return !role ? run : { ...run, ...(role.kind === 'finished' ? { finished: true } : { waiting: role.sequence }) };
      });
      // The batch keeps the CI results it told, so a queue Claude Code clears before taking it can hand them back.
      const told = data.system?.filter(item => roles.get(item.key)?.kind === 'system') ?? [];
      const notices = data.notices.map(item => item !== notice ? item
        : { ...item, [channel]: key, observedAt: item.observedAt ?? at, ...(told.length && { told: [...(item.told ?? []), ...told] }) });
      const system = data.system?.filter(item => roles.get(item.key)?.kind !== 'system');
      save(id, { ...data, runs, notices, ...(system && { system }) });
      if (notice.pty === s.sessionId) {
        settleCompletion(s, id => roles.get(id)?.kind === 'finished', false);
        showSending(s, false);
      }
      syncWatch(s);
      return proof;
    } catch (error) { deps.report(error); return false; }
  }

  // Claude Code cleared or dropped a queued batch before taking it into a turn (claude-activity.cjs reads the queue
  // operation). Received only by that enqueue, the batch never reached the lead: its record goes, its role ends, waits
  // and CI results are due again, and the next poll types them once in a new batch. A batch a prompt hook or transcript
  // record took stays told.
  function terminalRoleDropped(s, thread, key) {
    return untellQueued(s, thread, key, (data, notice) => data.notices.filter(item => item !== notice));
  }

  // The owner pressed Up and Claude Code put a queued batch back into its input box (a popOne). Received only by that
  // enqueue, it is not received any more: its record stays, so the owner sending it is its receipt as usual, and while it
  // sits in the input the owner's unsent words hold every typing. Once the input is clear, the next poll finds the batch
  // still not received and types its role ends, waits and CI results once in a new batch.
  function terminalRolePulled(s, thread, key) {
    return untellQueued(s, thread, key, (data, notice) => {
      const { queue, observedAt, told, ...pulled } = notice;
      return data.notices.map(item => item === notice ? pulled : item);
    });
  }

  // A batch received only by the enqueue `key` told nothing: its role ends, waits and CI results are due again, and
  // `notices` says what becomes of its record.
  function untellQueued(s, thread, key, notices) {
    if (!key || !terminalNoticeId(s.terminalId)) return false;
    try {
      const id = s.terminalId, data = journal(id);
      const notice = data?.notices.find(item => item.thread === thread && item.queue === key && !item.hook && !item.record);
      if (!notice) return false;
      const roles = new Map(notice.roles.map(role => [role.id, role]));
      const runs = data.runs.map(run => {
        const role = roles.get(run.id);
        if (!role || role.kind === 'system') return run;
        const { finished, waiting, ...rest } = run;
        if (role.kind === 'finished') return { ...rest, ...(waiting != null && { waiting }) };
        const before = Math.min(waiting ?? 0, role.sequence - 1);
        return { ...rest, ...(finished && { finished }), ...(before > 0 && { waiting: before }) };
      });
      const system = [...(data.system ?? []), ...(notice.told ?? [])].slice(-32);
      save(id, { ...data, runs, notices: notices(data, notice), ...(system.length && { system }) });
      syncWatch(s);
      return true;
    } catch (error) { deps.report(error); return false; }
  }

  function roleNoticeSender(thread, entry) {
    if (entry.role !== 'user' || !thread) return entry;
    if (!loadedRecords) {
      try {
        for (const file of fs.readdirSync(folder())) {
          if (file.endsWith('.json')) {
            try { journal(file.slice(0, -5)); } catch (error) { deps.report(error); }
          }
        }
      } catch (error) {
        // A fresh profile has no notice records until the first one is saved.
        if (error.code !== 'ENOENT') { deps.report(error); return entry; }
      }
      loadedRecords = true;
    }
    // A record typed before notices were tagged, or one whose echo was never matched, is known by its text alone.
    const system = records.get(thread)?.has(entry.id) || isNoticeText(entry.text);
    return system ? { ...entry, sender: { kind: 'system' }, internal: true } : entry;
  }

  // Queues a system notice (a CI watch result) for this pane's Claude Code lead. The role notice scan types it in once the
  // prompt is clear, and its durable record keeps it single across retries and restarts.
  function enqueueTerminalNotice(s, project, notice) {
    if (!systemNotice(notice) || !eligible(s, project)) return false;
    try {
      const id = s.terminalId, data = journal(id), key = { id: notice.key, kind: 'system' };
      if (!data) return false;
      if (hasRoleNotice(id, key, data) || data.system?.some(item => item.key === notice.key)) return true;
      save(id, { ...data, system: [...(data.system ?? []), { key: notice.key, text: notice.text }].slice(-32) });
    } catch (error) { deps.report(error); return false; }
    void pollTerminalRoles(s, project);
    return true;
  }

  const isLive = s => {
    const current = deps.sessions.get(s.terminalId);
    return !deps.quitting && s.status !== 'exited' && (current === s || current?.switchPreviousHost === s);
  };
  function needsPoll(s, project) {
    if (!eligible(s, project)) return false;
    if ((completionHolds.get(s)?.size ?? 0) > 0 || (s.calls?.openDispatch?.()?.count ?? 0) > 0) return true;
    const id = s.terminalId, thread = threadOf(s), data = journal(id);
    if (!data) return false;
    if (data.runs.some(run => run.thread === thread && !run.finished && !hasRoleNotice(id, { id: run.id, kind: 'finished' }, data))) return true;
    if (data.notices.some(notice => notice.thread === thread && !received(notice))) return true;
    return !!data.system?.some(item => !hasRoleNotice(id, { id: item.key, kind: 'system' }, data));
  }
  function clearWatchTimer(entry) {
    if (!entry?.timer) return;
    clearInterval(entry.timer);
    entry.timer = null;
  }
  function attachLeadRunWatch(s, entry) {
    const file = s.bootstrapFile && watchedLeadRunFile(s.bootstrapFile, s.terminalId);
    if (entry.watchedFile === file && entry.fsWatcher) return;
    entry.fsWatcher?.close();
    entry.fsWatcher = null;
    entry.watchedFile = file;
    const dir = file && path.dirname(file), base = file && path.basename(file);
    if (!dir || !fs.existsSync(dir)) return;
    let target = dir;
    try { target = fs.realpathSync.native(dir); } catch {}
    try {
      const handle = fs.watch(target, { persistent: false }, (_type, name) => {
        if (name && watchName(String(name), platform) !== watchName(base, platform)) return;
        if (!isLive(s)) { stopTerminalRoleWatch(s); return; }
        void pollTerminalRoles(s, entry.project);
      });
      handle.on?.('error', () => {
        handle.close();
        if (entry.fsWatcher === handle) entry.fsWatcher = null;
      });
      entry.fsWatcher = handle;
    } catch { entry.fsWatcher = null; }
  }
  function syncWatch(s, project) {
    const entry = watches.get(s);
    if (!entry) return;
    if (project) entry.project = project;
    if (!isLive(s)) { stopTerminalRoleWatch(s); return; }
    if (!needsPoll(s, entry.project)) { clearWatchTimer(entry); return; }
    if (entry.timer) return;
    const timer = setInterval(() => {
      if (!isLive(s)) { stopTerminalRoleWatch(s); return; }
      void pollTerminalRoles(s, entry.project);
    }, 1000);
    timer.unref?.();
    entry.timer = timer;
  }
  function stopTerminalRoleWatch(s) {
    const entry = watches.get(s);
    if (!entry) return;
    clearWatchTimer(entry);
    entry.fsWatcher?.close();
    watches.delete(s);
  }
  function watchTerminalRoles(s, project) {
    if (project.kind === 'ssh' || !deps.readRoleReceipt || !s.bootstrapFile) return;
    try {
      const data = journal(s.terminalId), binding = bindingOf(s);
      if (!data) return;
      if (data.binding?.bootstrap !== binding.bootstrap || data.binding?.thread !== binding.thread) {
        save(s.terminalId, { ...data, binding });
      }
    } catch (error) { deps.report(error); }
    let entry = watches.get(s);
    if (!entry) {
      entry = { project, timer: null, fsWatcher: null, watchedFile: null };
      watches.set(s, entry);
    } else {
      entry.project = project;
    }
    attachLeadRunWatch(s, entry);
    void pollTerminalRoles(s, project);
  }
  function checkpoint(id, binding, sessionKey) {
    if (!binding?.bootstrap || !binding.thread) return;
    const data = journal(id);
    if (!data) return;
    const trusted = readLeadRolesSync(binding.bootstrap, { terminalId: id, sessionKey, recovery: sessionKey === undefined });
    const runs = mergeRoles(data.runs, trusted, binding);
    if (runs.length !== data.runs.length) save(id, { ...data, runs });
  }
  function checkpointTerminalRoles() {
    for (const current of deps.sessions.values()) {
      const s = current.switchPreviousHost || current;
      if (s.nativeStructured || s.agent !== 'claude' || !s.cliActive) continue;
      try { checkpoint(s.terminalId, bindingOf(s), s.sessionKey); } catch (error) { deps.report(error); }
    }
  }
  function recoverTerminalRoleRuns(id, thread) {
    try {
      const binding = journal(id)?.binding;
      if (!binding?.bootstrap || binding.thread !== thread) return;
      const [folder, file, extra] = path.relative(directory(), binding.bootstrap).split(path.sep);
      if (!extra && /^runtime-[a-z\d]+$/i.test(folder) && file?.endsWith('.json')) checkpoint(id, binding);
    } catch (error) { deps.report(error); }
  }
  function recoverTerminalRoles(projects) {
    for (const project of projects) {
      if (project.kind === 'ssh') continue;
      for (const record of [project, ...(project.terminals || [])]) {
        if (record.restore?.threadId && record.restore.agent === 'claude') recoverTerminalRoleRuns(record.id, record.restore.threadId);
      }
    }
  }
  function discardTerminalRoleNotices(id) {
    if (deps.quitting || !terminalNoticeId(id)) return;
    try {
      const data = journal(id), notices = data?.notices.filter(notice => notice.record);
      if (notices?.length) save(id, { version: 1, runs: [], notices });
      else { journals.delete(id); fs.rmSync(fileOf(id), { force: true }); }
    } catch (error) { deps.report(error); }
  }
  return { pollTerminalRoles, holdTerminalRoleCompletion, terminalRolePrompt, terminalRoleDropped, terminalRolePulled, roleNoticeSender, watchTerminalRoles,
    stopTerminalRoleWatch, discardTerminalRoleNotices, checkpointTerminalRoles, recoverTerminalRoles, hasRoleNotice, markRoleNotice,
    enqueueTerminalNotice };
}

module.exports = { createTerminalRoleNotices, isRoleNoticePrompt, noticeState };
