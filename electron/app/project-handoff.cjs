const path = require('node:path');
const os = require('node:os');
const { ensureHandoff, handoffText, writeHandoff, boundedContext, CONTEXT_LIMIT } = require('../features/agents/handoff.cjs');
const { remember, roundsOf } = require('../features/agents/project-memory.cjs');
const { scrubSkills } = require('../features/agents/skill-privacy.cjs');
const { ConversationLog, claudeConversation, codexConversation } = require('../conversation.cjs');

function createProjectHandoff({ app, getStore, sessions, memory, report }) {
  const handoffFile = terminalId => path.join(app.getPath('userData'), 'handoff', `${terminalId}.md`);
  const memoryDir = () => path.join(app.getPath('userData'), 'memory');
  const folderName = (project, cwd) => project.kind === 'ssh' ? `ssh://${project.ssh?.host}${cwd}` : cwd;
  const sessionCwd = (project, s) => s.nativeSpec?.cwd || s.agentCwd || getStore().findTerminal(s.terminalId)?.record.restore?.cwd || project.path;
  const memoryFolder = (project, s) => folderName(project, sessionCwd(project, s));
  const pending = new Map();

  const readContext = (project, cwd, data) => memory?.openProjectMemory(project, 'handoff', data, cwd, folderName(project, cwd)).catch(() => undefined);
  async function writeProjectHandoff(file, cwd, options, project = { kind: 'local', path: cwd }) {
    const previous = pending.get(file);
    if (previous?.cwd === cwd) return previous.task;
    ensureHandoff(file);
    const task = Promise.resolve(previous?.task).catch(() => {}).then(() => writeHandoff(file, cwd, {
      ...options, memoryDir: memoryDir(), readContext: data => readContext(project, cwd, data),
    })).finally(() => { if (pending.get(file)?.task === task) pending.delete(file); });
    pending.set(file, { cwd, task });
    return task;
  }

  async function refreshHandoff(project, terminalId, cwd, remote, current = () => true) {
    if (project.kind !== 'ssh') return writeProjectHandoff(handoffFile(terminalId), cwd, undefined, project);
    if (!remote?.request) return false;
    const context = await readContext(project, cwd, { folderLabel: cwd, maxBytes: CONTEXT_LIMIT });
    const text = context?.empty === false ? boundedContext(context.markdown) : await handoffText(memoryDir(), folderName(project, cwd), cwd, false);
    if (!current()) return false;
    await remote.request('write-handoff', { text: text || '' });
    return !!text;
  }

  function recordMemoryRound(project, cwd, { entries, change, legacy, completed }) {
    const folder = folderName(project, cwd);
    memory?.record(project, cwd, { entries, change }, folder);
    if (legacy) void remember(memoryDir(), folder, [legacy]).catch(() => report?.('legacy_memory_write_failed'));
    if (legacy || completed) memory?.sync(project, cwd);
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
  return { handoffFile, memoryDir, memoryFolder, scrubProjectSkills, sshHandoff, writeHandoff: writeProjectHandoff, refreshHandoff, recordMemoryRound };
}

module.exports = { createProjectHandoff };
