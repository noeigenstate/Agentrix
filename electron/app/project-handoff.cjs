const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('../atomic-write.cjs');
const { ensureHandoff, handoffText, writeHandoff, boundedContext, CONTEXT_LIMIT,
  buildHandoffText, SWITCH_LIMIT } = require('../features/agents/handoff.cjs');
const { leadRunSnapshot, readLeadRoles } = require('../features/agents/lead-runs.cjs');
const { remember, roundsOf, forAgents } = require('../features/agents/project-memory.cjs');
const { scrubSkills } = require('../features/agents/skill-privacy.cjs');
const { ConversationLog, claudeConversation, codexConversation } = require('../conversation.cjs');
const { createMemoryInputRecovery } = require('./memory-input-recovery.cjs');
const { repositoryState } = require('./lead-switch-handoff.cjs');

const HANDOFF_READ_MS = 1000;
const LEAD_READ_MS = 200;
const CATCH_UP_TIMEOUT_MS = 8000;
const RECENT_TURN_LIMIT = 8;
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

const readIssue = value => value?.timedOut ? 'the record read timed out' : 'the record was unavailable';

function leadContext(context, stored) {
  const sections = context?.available ? [...context.sections] :
    ['Owner rules', 'Tasks', 'Open issues', 'Failed checks'].map(title => ({ title, unavailable: readIssue(context) }));
  if (stored?.recoveryIssue) sections.push({ title: 'Pending owner submissions', unavailable: stored.recoveryIssue, where: 'with memory_search' });
  return {
    sections,
    ...(context?.available && Array.isArray(context.periodSummaries) && { periodSummaries: context.periodSummaries }),
  };
}

async function runExtractCatchUp(memory, projectId, { timeoutMs = CATCH_UP_TIMEOUT_MS, project, cwd } = {}) {
  if (!projectId || typeof memory?.extractCatchUp !== 'function') {
    return { ran: false, skipped: true, reason: 'unavailable' };
  }
  let timer;
  try {
    const options = { timeoutMs, ...(project && { project }), ...(cwd && { cwd }) };
    const task = Promise.resolve().then(() => memory.extractCatchUp(projectId, options));
    task.catch(() => {});
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve({ ran: false, skipped: true, reason: 'timeout' }), timeoutMs);
      timer?.unref?.();
    });
    const result = await Promise.race([task, timeout]);
    return result && typeof result === 'object' ? result : { ran: false, skipped: true, reason: 'unknown' };
  } catch {
    return { ran: false, skipped: true, reason: 'error' };
  } finally {
    clearTimeout(timer);
  }
}

function leadRunsAtCommit(rows, calls, roleEnds) {
  return rows.map(run => {
    const call = calls?.get(run.run_id);
    return run.status !== 'ended' && (call?.done || roleEnds?.has(run.run_id))
      ? { ...run, status: 'ended', question: undefined } : run;
  });
}

function observeLeadTurns(cache, host, entries) {
  if (!host) return;
  let turns = cache.get(host);
  for (const entry of entries) {
    if (!entry.turn_id || !entry.provider_session_id || !entry.body || entry.metadata?.terminalId !== host.terminalId) continue;
    const owner = entry.kind === 'owner_ask' && entry.speaker_kind === 'owner';
    if (!owner && entry.kind !== 'orchestrator_reply') continue;
    if (!turns) { turns = new Map(); cache.set(host, turns); }
    const key = JSON.stringify([entry.speaker_agent, entry.provider_session_id, entry.turn_id]);
    const turn = turns.get(key) ?? { turnId: entry.turn_id, agent: entry.speaker_agent, sessionId: entry.provider_session_id,
      owners: new Map(), replies: new Map(), at: 0 };
    const messages = owner ? turn.owners : turn.replies, at = entry.occurred_at || Date.now();
    if (entry.provisional_id !== entry.id) messages.delete(entry.provisional_id);
    messages.set(entry.id, { body: entry.body, at });
    turn.at = Math.max(turn.at, at);
    turns.set(key, turn);
    if (turns.size > RECENT_TURN_LIMIT) {
      const [oldest] = [...turns].sort((a, b) => a[1].at - b[1].at);
      turns.delete(oldest[0]);
    }
  }
}

function cachedLeadRounds(cache, host, { agent, providerSessionId }) {
  const ordered = messages => [...messages.values()].sort((a, b) => a.at - b.at);
  return [...(cache.get(host)?.values() ?? [])]
    .filter(turn => turn.agent === agent && turn.sessionId === providerSessionId && turn.owners.size && turn.replies.size)
    .map(({ turnId, owners, replies }) => {
      const owner = ordered(owners);
      return { turnId, at: owner.at(-1).at, owners: owner.map(item => item.body), replies: ordered(replies).map(item => item.body) };
    });
}

function leadRounds(stored, observed) {
  const pairs = new Map((stored?.rounds ?? []).map(round => [round.turnId, round]));
  let total = stored?.roundTotal ?? 0;
  for (const round of observed) {
    const saved = pairs.get(round.turnId);
    if (!saved) total++;
    if (!saved || saved.owners.length < round.owners.length || saved.replies.length < round.replies.length) pairs.set(round.turnId, round);
  }
  return { rounds: [...pairs.values()].sort((a, b) => b.at - a.at), roundTotal: total };
}

function createProjectHandoff({ app, getStore, sessions, memory, report, flushTerminal, readRoleReceipt, execGit, roleNoticeSender,
  leadReadMs = LEAD_READ_MS, catchUpTimeoutMs = CATCH_UP_TIMEOUT_MS, onCatchUpRefreshed }) {
  const handoffFile = terminalId => path.join(app.getPath('userData'), 'handoff', `${terminalId}.md`);
  const leadFolder = () => path.join(app.getPath('userData'), 'handoff', 'lead-switch');
  const memoryDir = () => path.join(app.getPath('userData'), 'memory');
  const folderName = (project, cwd) => project.kind === 'ssh' ? `ssh://${project.ssh?.host}${cwd}` : cwd;
  const sessionCwd = (project, s) => s.nativeSpec?.cwd || s.agentCwd || getStore().findTerminal(s.terminalId)?.record.restore?.cwd || project.path;
  const memoryFolder = (project, s) => folderName(project, sessionCwd(project, s));
  const pending = new Map(), catchUpPending = new Map();
  const lastReply = new WeakMap(), inputWrites = new WeakMap(), recentTurns = new WeakMap();
  let recoverInput;

  function startCatchUp(project, cwd) {
    const projectId = project?.id;
    if (!projectId || typeof memory?.extractCatchUp !== 'function') {
      return Promise.resolve({ ran: false, skipped: true, reason: 'unavailable' });
    }
    if (catchUpPending.has(projectId)) return catchUpPending.get(projectId);
    const task = runExtractCatchUp(memory, projectId, { timeoutMs: catchUpTimeoutMs, project, cwd }).finally(() => {
      if (catchUpPending.get(projectId) === task) catchUpPending.delete(projectId);
    });
    catchUpPending.set(projectId, task);
    return task;
  }

  function cleanLeadFiles(remove) {
    const folder = leadFolder();
    try {
      if (!fs.lstatSync(path.dirname(folder)).isDirectory() || !fs.lstatSync(folder).isDirectory()) return;
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const pane = entry.isFile() && leadFileName.exec(entry.name)?.[1];
        if (!pane || !remove(pane, entry.name)) continue;
        try { fs.rmSync(path.join(folder, entry.name), { force: true }); }
        catch (error) { report?.(error); }
      }
    } catch (error) { if (error.code !== 'ENOENT') report?.(error); }
  }
  const removeLeadHandoffs = id => cleanLeadFiles(pane => pane === id);
  const sweepLeadHandoffs = (live = new Set(getStore().projects.flatMap(project => [project.id, ...(project.terminals || []).map(record => record.id)]))) =>
    cleanLeadFiles(pane => !live.has(pane));
  function reserveLeadHandoff(terminalId) {
    const file = path.join(leadFolder(), `${terminalId}-${randomUUID()}.md`);
    const name = path.basename(file);
    return { file, discard: () => fs.rmSync(file, { force: true }),
      keep: () => cleanLeadFiles((pane, entry) => pane === terminalId && entry !== name && entry.endsWith('.md')) };
  }

  const readMemory = (project, cwd, op, data, ms) => boundedRead(() => memory?.openProjectMemory(project, op, data, cwd, folderName(project, cwd)), ms);
  const readContext = (project, cwd, data) => readMemory(project, cwd, 'handoff', data);
  async function writeProjectHandoff(file, cwd, options, project = { kind: 'local', path: cwd }) {
    const previous = pending.get(file);
    if (previous?.cwd === cwd) return previous.task;
    ensureHandoff(file, true);
    const current = () => pending.get(file)?.task === task;
    const task = Promise.resolve().then(() => writeHandoff(file, cwd, {
      ...options, memoryDir: memoryDir(), readContext: data => readContext(project, cwd, data), roleNoticeSender,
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
    if (project.kind !== 'ssh') observeLeadTurns(recentTurns, host, entries);
    if (inputLookup && memory) {
      recoverInput ||= createMemoryInputRecovery(app.getPath('userData'));
      const write = recoverInput(cwd, project.kind === 'ssh' ? folder : undefined, entries[0], inputLookup)
        .then(entry => {
          if (!entry) return;
          if (project.kind !== 'ssh') observeLeadTurns(recentTurns, host, [entry]);
          memory.record(project, cwd, { entries: [entry], change }, folder);
        });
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
    return [session.spec.providerSessionId, session.record?.turnRevision, host.activityInputAt, lastReply.get(host)].join('\n');
  }
  async function readOwnerActivity(session, source, current, read) {
    const { project, host } = source;
    const { terminalId, cwd, agent, providerSessionId } = session.spec;
    // Read saved rounds before optional project context can occupy the worker. The poll below can add newer pairs.
    const stored = read(() => memory?.openProjectMemory(project, 'lead-handoff',
      { terminalId, agent, providerSessionId, replyId: lastReply.get(host) }, cwd, folderName(project, cwd)));
    if (!host.nativeStructured) await read(async () => {
      await host.activityMonitor?.poll();
      if (current()) flushTerminal?.(project, host);
    });
    if (!current()) return null;
    const revision = ownerActivityRevision(session, host);
    const writes = inputWrites.get(host);
    const recovered = writes?.size ? await read(() => Promise.allSettled([...writes])) : [];
    const recoveryIssue = recovered?.timedOut ? 'input recovery timed out'
      : recovered?.some(item => item.status === 'rejected') ? 'a pending input could not be recovered' : null;
    return { ...await stored, revision, recoveryIssue };
  }
  async function prepareHandoff(session, target, { current, handoffFile, roleEnds }) {
    const source = switchSource(session);
    if (!source || !current()) return null;
    const { terminalId, cwd, agent: fromAgent } = session.spec;
    const { project, host } = source;
    const catchUp = startCatchUp(project, cwd);
    const deadline = performance.now() + leadReadMs;
    const read = fn => performance.now() >= deadline ? { timedOut: true } : boundedRead(fn, Math.ceil(deadline - performance.now()));
    const binding = { terminalId, sessionKey: host.sessionKey };
    const readLeadContext = () => memory?.openProjectMemory(project, 'handoff',
      { folderLabel: cwd, structured: true, leadSwitch: true }, cwd, folderName(project, cwd));
    const [stored, repo, context, runs, roomRoles] = await Promise.all([
      readOwnerActivity(session, source, current, read),
      repositoryState(cwd, execGit, read),
      read(readLeadContext),
      read(() => leadRunSnapshot(host.bootstrapFile, { ...binding, calls: host.calls?.calls, readReceipt: readRoleReceipt })),
      read(() => readLeadRoles(host.bootstrapFile, binding)),
    ]);
    if (!current()) return null;
    const isCurrent = () => current() && ownerActivityRevision(session, host) === stored?.revision;
    const calls = () => host.calls?.calls;
    let latestContext = context, written;
    void catchUp.then(async res => {
      if (!res?.ran || written || !isCurrent()) return;
      const refreshed = await boundedRead(readLeadContext, leadReadMs);
      if (!written && isCurrent() && refreshed?.available) {
        latestContext = refreshed;
        onCatchUpRefreshed?.(refreshed);
      }
    }).catch(() => {});
    const save = (details, beforeReplace) => {
      const text = buildHandoffText(leadContext(latestContext, stored), details, { limit: SWITCH_LIMIT - Buffer.byteLength(forAgents('')) });
      return writeFileAtomic(handoffFile, forAgents(text), beforeReplace);
    };
    const write = () => {
      if (!isCurrent()) return false;
      const { rounds, roundTotal } = leadRounds(stored, cachedLeadRounds(recentTurns, host, session.spec));
      const readFailure = stored?.available ? null : readIssue(stored);
      const details = { ...stored, terminalId, fromAgent, fromModel: host.agentSettings?.model || session.spec.model,
        fromSessionId: session.spec.providerSessionId, toAgent: target.agent, toModel: target.model,
        activeRuns: Array.isArray(runs) ? leadRunsAtCommit(runs, calls(), roleEnds?.()) : null,
        repo, rounds, roundTotal, conversationIssue: rounds.length ? null : readFailure, earlierIssue: readFailure };
      if (!save(details, isCurrent)) return false;
      written = details;
      return true;
    };
    const mergeRoleEnds = () => {
      if (!written?.activeRuns) return;
      const activeRuns = leadRunsAtCommit(written.activeRuns, calls(), roleEnds?.());
      if (activeRuns.every((run, index) => run === written.activeRuns[index])) return;
      try { save({ ...written, activeRuns }); }
      catch (error) { report?.(error); }
    };
    return { handoffFile, isCurrent, write, mergeRoleEnds, roomRunIds: () => Array.isArray(roomRoles) ? roomRoles.map(run => run.id) : [] };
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
    prepareHandoff, reserveLeadHandoff, removeLeadHandoffs, sweepLeadHandoffs };
}

module.exports = { createProjectHandoff, leadContext, runExtractCatchUp, CATCH_UP_TIMEOUT_MS };
