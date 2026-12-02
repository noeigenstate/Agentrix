const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('../../atomic-write.cjs');
const { adoptLeadRuns, isNoticeText, leadRunFile, noticeBody, noticeTag, readLeadRoles, readLeadRolesSync, roleAnswerRead, roleEndText,
  roleWaitText } = require('../agents/lead-runs.cjs');
const { runId } = require('../team/inbox.cjs');

const QUIET_MS = 300;
const RECEIPT_MS = 30000;
const TEXT_LIMIT = 1800; // Fits the command hook's full prompt, as well as the HTTP hook.
const TAG_LENGTH = noticeTag('0'.repeat(36)).length + 1;
const TYPED_LIMIT = TEXT_LIMIT - TAG_LENGTH;
const watchName = (name, platform) => platform === 'win32' ? name.toLowerCase() : name;
const threadOf = s => s.cliProviderId || s.claudeSessionId;
// The CLI may wrap what was typed (Claude Code puts a long paste inside <pasted_content>), so a batch's echo is known by
// the tag it starts with, at any time. A batch typed before tags existed is known by its unwrapped text close to its typing.
const tagged = (notice, body) => body.includes(noticeTag(notice.id));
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

function ready(s, now) {
  const { cliState: cli, conversation, gate, roleNoticeScreen: frame, submissions } = s;
  return cli?.sessionId === s.sessionId && cli.state === 'idle' && cli.phase === 'ready' && !cli.queue
    && frame?.sessionId === s.sessionId && frame.inputPresent && !frame.busy && !frame.dialog && !frame.menu && !frame.queueShown && !frame.draft
    && !s.roleNoticeComposerBlocked && !s.needsInput && !s.pending && !s.completionWork?.reading
    && !gate?.open && !gate?.held?.length && !submissions?.hasText && !submissions?.characters && !submissions?.history && !submissions?.pasting
    && !conversation?.queue?.length && !s.promptQueue?.list().some(item => item.state === 'queued')
    && now - Math.max(s.roleNoticeKeyAt || 0, s.roleNoticeOutputAt || 0) >= QUIET_MS;
}

// A helper that crashed never settles its detached receipt, while the run board has already ended the run (from the
// authenticated dispatch end, or from the helper process going missing). That end is the one the lead is told.
function boardEnd(s, id, receipt) {
  if (receipt?.settled || receipt?.ended) return receipt;
  const call = s.calls?.byId?.(`dispatch:${id}`);
  if (!call?.done) return receipt;
  const ended = call.failure ? { reason: call.failure.reason, exitCode: call.failure.exitCode ?? null } : { reason: 'exit', exitCode: 0 };
  return { ...receipt, id, ended };
}

function noticeFor(run, receipt) {
  const { id } = run;
  if (run.finished) return null;
  if (receipt?.settled || receipt?.ended || run.end && !run.lost) {
    if (roleAnswerRead(run)) return { id, kind: 'finished', read: true };
    const reason = receipt?.ended?.reason ?? run.reason;
    const exitCode = receipt?.ended?.exitCode ?? receipt?.exitCode;
    return { id, kind: 'finished', text: roleEndText({ id, reason: typeof reason === 'string' && /^[a-z][a-z-]{0,30}$/.test(reason) ? reason : 'unknown',
      exitCode: Number.isInteger(exitCode) ? exitCode : null }) };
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
    return data?.nativeNotices?.includes(noticeKey(key)) || data?.notices.some(notice => (notice.hook || notice.record) &&
      notice.roles?.some(role => noticeKey(role) === noticeKey(key)));
  }
  function markRoleNotice(id, key) {
    const data = journal(id);
    if (data && !hasRoleNotice(id, key, data)) save(id, { ...data, nativeNotices: [...(data.nativeNotices ?? []), noticeKey(key)].slice(-512) });
  }
  // A terminal the owner opened is never typed into, even with Claude Code running in it.
  const eligible = (s, project) => !!threadOf(s) && project.kind !== 'ssh' && !deps.quitting
    && deps.store?.findTerminal?.(s.terminalId)?.record.ownerShell !== true
    && deps.sessions.get(s.terminalId) === s && s.cliActive && s.agent === 'claude' && s.status !== 'exited'
    && !s.nativeStructured && !s.agentCommand && deps.routing?.seatsInfo(project.id)?.conductor === true;
  const canSend = (s, project) => eligible(s, project) && !s.switchPreviousHost && s.status !== 'starting'
    && !deps.nativeSessions?.awaitingLeadInput?.(s.terminalId, s.nativeRuntimeSessionId)
    && (deps.nativeSessions?.switchState?.(s.terminalId)?.phase ?? 'stable') === 'stable' && ready(s, now());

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

  async function observeRoles(s, thread, data) {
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
      return noticeFor({ ...run.lead, ...observed.get(run.id), ...run }, boardEnd(s, run.id, receipt));
    }));
    return { runs, candidates: candidates.filter(Boolean) };
  }

  async function scan(s, project) {
    if (!eligible(s, project)) return settleCompletion(s, () => true, true);
    const id = s.terminalId, thread = threadOf(s), data = journal(id);
    if (!data) return;
    const checking = new Set(completionHolds.get(s)?.keys());
    const current = () => eligible(s, project) && threadOf(s) === thread;
    const { runs, candidates } = await observeRoles(s, thread, data);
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
    if (!canSend(s, project)) return;
    const pending = latest.notices.find(notice => notice.thread === thread && !notice.hook && !notice.record);
    if (pending) {
      if (pending.pty === s.sessionId && now() - pending.at < RECEIPT_MS || !s.claudeTranscript || !s.activityMonitor) return;
      await s.activityMonitor.poll();
      // A restart can occur after the PTY accepted the write but before main recorded its prompt hook.
      // Give transcript replay the first chance to confirm it. An unreadable or partial tail proves nothing.
      if (!current() || !canSend(s, project) || !s.roleNoticeTranscriptRead || s.claudeTranscript?.workHistory?.uncertain) return;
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
    if (!selected.length) return;
    const noticeId = randomUUID(), text = [noticeTag(noticeId), ...selected.map(notice => notice.text)].join(' ');
    const notice = { id: noticeId, thread, pty: s.sessionId, at: now(), text, roles: selected.map(({ text, ...key }) => key) };
    save(id, { ...latest, notices: [...latest.notices, notice] });
    s.approval?.invalidate();
    // This input has its own durable receipt and must not take the owner's keyboard path.
    if (s.hooks?.channel === 'http') s.roleNoticeHookUntil = notice.at + RECEIPT_MS;
    s.terminal.write(`\x1b[200~${text}\x1b[201~\r`);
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
      if (channel === 'hook') s.roleNoticeHookUntil = 0;
      const proof = { id: notice.id, at: notice.at };
      if (notice[channel]) return proof;
      const roles = new Map(notice.roles.map(role => [role.id, role]));
      const runs = data.runs.map(run => {
        const role = roles.get(run.id);
        return !role ? run : { ...run, ...(role.kind === 'finished' ? { finished: true } : { waiting: role.sequence }) };
      });
      const notices = data.notices.map(item => item === notice ? { ...item, [channel]: key, observedAt: item.observedAt ?? at } : item);
      const system = data.system?.filter(item => roles.get(item.key)?.kind !== 'system');
      save(id, { ...data, runs, notices, ...(system && { system }) });
      if (notice.pty === s.sessionId) settleCompletion(s, id => roles.get(id)?.kind === 'finished', false);
      syncWatch(s);
      return proof;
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
    if (data.notices.some(notice => notice.thread === thread && !notice.hook && !notice.record)) return true;
    return !!data.system?.some(item => !hasRoleNotice(id, { id: item.key, kind: 'system' }, data));
  }
  function clearWatchTimer(entry) {
    if (!entry?.timer) return;
    clearInterval(entry.timer);
    entry.timer = null;
  }
  function attachLeadRunWatch(s, entry) {
    const file = s.bootstrapFile && leadRunFile(s.bootstrapFile, s.terminalId);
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
  return { pollTerminalRoles, holdTerminalRoleCompletion, terminalRolePrompt, roleNoticeSender, watchTerminalRoles,
    stopTerminalRoleWatch, discardTerminalRoleNotices, checkpointTerminalRoles, recoverTerminalRoles, hasRoleNotice, markRoleNotice,
    enqueueTerminalNotice };
}

module.exports = { createTerminalRoleNotices };
