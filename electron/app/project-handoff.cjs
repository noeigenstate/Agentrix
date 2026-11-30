const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('../atomic-write.cjs');
const { ensureHandoff, handoffText, writeHandoff, boundedContext, CONTEXT_LIMIT,
  leadHandoffPrompt, formatLiveSwitchSummary, buildHandoffText, leadNoteProblem, SWITCH_LIMIT } = require('../features/agents/handoff.cjs');
const { leadRunSnapshot } = require('../features/agents/lead-runs.cjs');
const { remember, roundsOf, forAgents } = require('../features/agents/project-memory.cjs');
const { scrubSkills } = require('../features/agents/skill-privacy.cjs');
const { ConversationLog, claudeConversation, codexConversation } = require('../conversation.cjs');
const { createMemoryInputRecovery } = require('./memory-input-recovery.cjs');
const { createLeadNotes, repositoryState } = require('./lead-switch-handoff.cjs');

const HANDOFF_READ_MS = 1000;
const LEAD_READ_MS = 10000;
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const leadFileName = new RegExp(`^([a-z0-9_-]{1,100})-${UUID}\\.md(?:\\.${UUID}\\.tmp)?$`, 'i');

async function boundedRead(read, limit = HANDOFF_READ_MS) {
  let timer;
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), limit); });
    return await Promise.race([Promise.resolve().then(read), timeout]);
  } catch { return undefined; }
  finally { clearTimeout(timer); }
}

function leadContext(context, stored) {
  const issue = value => value?.timedOut ? 'the record read timed out' : 'the record was unavailable';
  const sections = context?.available ? [...context.sections] :
    ['Owner rules', 'Tasks', 'Open issues', 'Failed checks'].map(title => ({ title, unavailable: issue(context) }));
  if (stored?.available) sections.push({ title: 'Recent conversation', head: '## Recent conversation\n', total: stored.replyTotal, cap: 6 * 1024,
    maxItemBytes: 1200, items: stored.replies.map(reply => '### Orchestrator\n' + reply.split(/\r?\n/).map(line => '> ' + line).join('\n') + '\n') });
  else for (const title of ["Owner's latest messages", 'Recent conversation']) sections.push({ title, unavailable: issue(stored) });
  if (stored?.recoveryIssue) sections.push({ title: 'Pending owner submissions', unavailable: stored.recoveryIssue, where: 'with memory_search' });
  return { header: context?.header, sections };
}

function leadRunsAtCommit(rows, calls) {
  return rows.map(run => {
    const call = calls?.get(run.run_id);
    return call?.done ? { ...run, status: 'ended', question: undefined } : run;
  });
}

function createProjectHandoff({ app, getStore, sessions, memory, report, getNativeSessions = () => null, flushTerminal, readRoleReceipt, execGit, noteTimeoutMs,
  leadReadMs = LEAD_READ_MS }) {
  const handoffFile = terminalId => path.join(app.getPath('userData'), 'handoff', `${terminalId}.md`);
  const leadFolder = () => path.join(app.getPath('userData'), 'handoff', 'lead-switch');
  const memoryDir = () => path.join(app.getPath('userData'), 'memory');
  const folderName = (project, cwd) => project.kind === 'ssh' ? `ssh://${project.ssh?.host}${cwd}` : cwd;
  const sessionCwd = (project, s) => s.nativeSpec?.cwd || s.agentCwd || getStore().findTerminal(s.terminalId)?.record.restore?.cwd || project.path;
  const memoryFolder = (project, s) => folderName(project, sessionCwd(project, s));
  const pending = new Map();
  const leadNotes = createLeadNotes({ getNativeSessions, noteTimeoutMs });
  const lastReply = new WeakMap(), inputWrites = new WeakMap();
  let recoverInput;

  function cleanLeadFiles(remove) {
    const folder = leadFolder();
    try {
      if (!fs.lstatSync(path.dirname(folder)).isDirectory() || !fs.lstatSync(folder).isDirectory()) return;
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const pane = entry.isFile() && leadFileName.exec(entry.name)?.[1];
        if (!pane || !remove(pane)) continue;
        try { fs.rmSync(path.join(folder, entry.name), { force: true }); }
        catch (error) { report?.(error); }
      }
    } catch (error) { if (error.code !== 'ENOENT') report?.(error); }
  }
  const removeLeadHandoffs = id => cleanLeadFiles(pane => pane === id);
  const sweepLeadHandoffs = (live = new Set(getStore().projects.flatMap(project => [project.id, ...(project.terminals || []).map(record => record.id)]))) =>
    cleanLeadFiles(pane => !live.has(pane));

  const readMemory = (project, cwd, op, data, ms) => boundedRead(() => memory?.openProjectMemory(project, op, data, cwd, folderName(project, cwd)), ms);
  const readContext = (project, cwd, data) => readMemory(project, cwd, 'handoff', data);
  async function writeProjectHandoff(file, cwd, options, project = { kind: 'local', path: cwd }) {
    const previous = pending.get(file);
    if (previous?.cwd === cwd) return previous.task;
    ensureHandoff(file, true);
    const current = () => pending.get(file)?.task === task;
    const task = Promise.resolve().then(() => writeHandoff(file, cwd, {
      ...options, memoryDir: memoryDir(), readContext: data => readContext(project, cwd, data),
      current,
    })).finally(() => { if (current()) pending.delete(file); });
    pending.set(file, { cwd, task });
    return task;
  }

  async function refreshHandoff(project, terminalId, cwd, remote, current = () => true) {
    if (project.kind !== 'ssh') return writeProjectHandoff(handoffFile(terminalId), cwd, undefined, project);
    if (!remote?.request) return false;
    const context = await readContext(project, cwd, { folderLabel: cwd, maxBytes: CONTEXT_LIMIT });
    let text = '';
    if (context?.empty === false) text = boundedContext(context.markdown);
    else if (!context?.timedOut) text = await handoffText(memoryDir(), folderName(project, cwd), cwd, false);
    if (!current()) return false;
    await remote.request('write-handoff', { text: text || '' });
    return !!text;
  }

  function recordMemoryRound(project, cwd, { entries, change, legacy, completed, inputLookup }) {
    const folder = folderName(project, cwd);
    const active = sessions?.get(entries[0]?.metadata?.terminalId), host = active?.switchPreviousHost || active;
    leadNotes.observeRound(entries);
    if (inputLookup && memory) {
      recoverInput ||= createMemoryInputRecovery(app.getPath('userData'));
      const write = recoverInput(cwd, project.kind === 'ssh' ? folder : undefined, entries[0], inputLookup)
        .then(entry => { if (entry) memory.record(project, cwd, { entries: [entry], change }, folder); });
      if (!host) return write;
      if (!inputWrites.has(host)) inputWrites.set(host, new Set());
      const writes = inputWrites.get(host);
      writes.add(write);
      return write.finally(() => writes.delete(write));
    }
    memory?.record(project, cwd, { entries, change }, folder);
    const reply = entries.find(entry => entry.kind === 'orchestrator_reply');
    if (host && reply) lastReply.set(host, reply.id);
    if (legacy) void remember(memoryDir(), folder, [legacy]).catch(() => report?.('legacy_memory_write_failed'));
    if (legacy || completed) memory?.sync(project, cwd);
  }
  recordMemoryRound.recoversInputs = !!memory;

  function switchSource(session) {
    const { terminalId } = session.spec;
    const active = sessions.get(terminalId), host = active?.switchPreviousHost || active;
    const project = getStore().findTerminal(terminalId)?.project;
    return host && project && project.kind !== 'ssh' ? { host, project } : null;
  }
  function ownerActivityRevision(session, host) {
    return [session.spec.providerSessionId, session.record?.turnRevision, host.activityInputAt, lastReply.get(host), inputWrites.get(host)?.size].join('\n');
  }
  async function readOwnerActivity(session, source, current, { flush = false } = {}) {
    const { project, host } = source;
    if (!host.nativeStructured) await boundedRead(async () => {
      await host.activityMonitor?.poll();
      if (flush && current()) flushTerminal?.(project, host);
    }, 3000);
    // Native round completion posts its write in a microtask.
    await Promise.resolve();
    if (!current()) return null;
    const recovered = await boundedRead(() => Promise.allSettled([...(inputWrites.get(host) ?? [])]), leadReadMs);
    const { terminalId, cwd, agent, providerSessionId } = session.spec, revision = ownerActivityRevision(session, host);
    const stored = await readMemory(project, cwd, 'lead-handoff', { terminalId, agent, providerSessionId, replyId: lastReply.get(host) }, leadReadMs);
    const recoveryIssue = recovered?.timedOut ? 'input recovery timed out'
      : recovered?.some(item => item.status === 'rejected') ? 'a pending input could not be recovered' : null;
    return { ...stored, revision, recoveryIssue };
  }
  async function writeLeadHandoff(session, target, source, { current, note, owner }) {
    const { terminalId, cwd, agent: fromAgent, providerSessionId: fromSessionId } = session.spec;
    const { project, host } = source;
    const [repo, context, stored] = await Promise.all([
      repositoryState(cwd, execGit),
      readMemory(project, cwd, 'handoff', { folderLabel: cwd, maxBytes: CONTEXT_LIMIT, structured: true, leadSwitch: true }, leadReadMs),
      owner,
    ]);
    if (!current()) return null;
    let ownerSnapshot = stored;
    const details = { fromAgent, fromModel: host.agentSettings?.model || session.spec.model, fromSessionId, toAgent: target.agent, toModel: target.model,
      ...note, repo };
    const file = path.join(leadFolder(), `${terminalId}-${randomUUID()}.md`);
    const refresh = async (stillCurrent = current) => {
      const [activeRuns, latestOwner] = await Promise.all([
        !host.bootstrapFile || fs.existsSync(host.bootstrapFile)
          ? leadRunSnapshot(host.bootstrapFile, { terminalId, sessionKey: host.sessionKey, calls: host.calls?.calls, readReceipt: readRoleReceipt })
          : details.activeRuns ?? [],
        ownerSnapshot?.revision === ownerActivityRevision(session, host) ? ownerSnapshot : readOwnerActivity(session, source, stillCurrent),
      ]);
      return requireFresh => {
        if (!stillCurrent() || requireFresh && latestOwner?.revision !== ownerActivityRevision(session, host)) return false;
        const previous = details.activeRuns, unchangedOwner = ownerSnapshot === latestOwner;
        ownerSnapshot = latestOwner;
        details.activeRuns = leadRunsAtCommit(activeRuns, host.calls?.calls);
        if (unchangedOwner && previous && JSON.stringify(previous) === JSON.stringify(details.activeRuns) && fs.existsSync(file)) return true;
        details.at = Date.now();
        const base = leadContext(context, latestOwner);
        const ownerDetails = { ownerMessages: latestOwner?.ownerMessages ?? [], ownerMessageTotal: latestOwner?.ownerMessageTotal,
          lastReplySaved: latestOwner?.replySaved !== false && latestOwner?.available === true };
        const text = buildHandoffText(base, { ...details, ...ownerDetails }, { limit: SWITCH_LIMIT - Buffer.byteLength(forAgents('')) });
        return writeFileAtomic(file, forAgents(text), stillCurrent);
      };
    };
    if (!(await refresh())()) return null;
    return { handoffFile: file, switchSummary: formatLiveSwitchSummary(details), fromModel: details.fromModel,
      handoffIncomplete: !note.note || !!note.noteIncompleteReason, refresh };
  }
  async function prepareHandoff(session, target, options = {}) {
    const { current = () => true, incompleteReason } = options, source = switchSource(session);
    if (!source || !current()) return null;
    if (incompleteReason) return writeLeadHandoff(session, target, source, { current,
      note: { noteMissingReason: incompleteReason }, owner: readOwnerActivity(session, source, current, { flush: true }) });
    await readOwnerActivity(session, source, current, { flush: true });
    const language = getStore().settings?.language;
    const prompt = leadHandoffPrompt({ toAgent: target.agent, toModel: target.model, language });
    const requested = await leadNotes.request(session, source.host, prompt, { ...options, current });
    if (!requested.collect || !current()) return null;
    return { async collect({ allowPartial, current }) {
      const owner = await readOwnerActivity(session, source, current, { flush: !allowPartial });
      const note = requested.collect(allowPartial);
      if (note.note && !note.noteIncompleteReason) note.noteIncompleteReason = leadNoteProblem(note.note, language);
      return writeLeadHandoff(session, target, source, { current, note, owner });
    } };
  }
  // Skills the agents write into a project are committed and pushed: whatever personal data got into them (this
  // computer's home folder and user name, the SSH hosts, addresses, keys, contacts) is replaced as soon as a round ends.
  async function scrubProjectSkills(project) {
    const changed = await scrubSkills(path.join(project.path, 'skills'), { homes: [os.homedir()], users: [os.userInfo().username],
      hosts: getStore().projects.filter(item => item.kind === 'ssh' && item.ssh?.host).map(item => item.ssh.host) });
    if (changed.length) console.log(`Agentrix scrubbed personal data from ${changed.length} skill file(s) in ${project.name}.`);
    return changed;
  }
  // Over SSH the conversations lie on that computer: its worker sends the folder's latest ones (compacted), which join
  // the memory kept here, and the handoff made from the memory is written back there for the CLI that starts, at the
  // path its startup note names (integration/remote-worker.py).
  async function sshHandoff(project, s) {
    if (!s.terminal?.request) return;
    const cwd = sessionCwd(project, s), folder = folderName(project, cwd);
    const history = await s.terminal.request('history', {}).catch(() => null), rounds = [];
    for (const [agent, read] of [['codex', codexConversation], ['claude', claudeConversation]]) {
      for (const session of Array.isArray(history?.[agent]) ? history[agent] : []) {
        const log = new ConversationLog(() => {}, 2000, { pictures: false });
        for (const record of Array.isArray(session.records) ? session.records : []) { try { read(log, record, cwd); } catch { } }
        rounds.push(...roundsOf(log.list, agent, String(session.id || '')));
      }
    }
    await remember(memoryDir(), folder, rounds);
    const current = () => sessions.get(s.terminalId) === s;
    if (current()) await refreshHandoff(project, s.terminalId, cwd, s.terminal, current);
  }
  return { handoffFile, memoryDir, memoryFolder, scrubProjectSkills, sshHandoff, writeHandoff: writeProjectHandoff, refreshHandoff, recordMemoryRound,
    prepareHandoff, prepareFallbackHandoff: prepareHandoff, removeLeadHandoffs, sweepLeadHandoffs,
    observeLeadHandoffEvent: leadNotes.observeEvent, observeLeadTerminalActivity: leadNotes.observeTerminal, leadTerminalExited: leadNotes.terminalExited };
}

module.exports = { createProjectHandoff };
