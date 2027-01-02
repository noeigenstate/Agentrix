const { leadRunFile } = require('../features/agents/lead-runs.cjs');
const { ownerDecisionsOf } = require('./owner-decisions.cjs');
const { createCloseRoles } = require('./close-roles.cjs');
const { closeWindowForQuit } = require('./process-lifecycle.cjs');
const { projectTerminalIds } = require('./public-state.cjs');
const { positionOf } = require('../shared/positions.mjs');
const { adapterOf: defaultAdapterOf, legacyRestoreAgent: defaultLegacyRestoreAgent, support } = require('../features/cli-adapters/registry.cjs');

// A pane is the owner's own shell or a native conversation. A shell reports only where its prompt is; every CLI typed
// in it runs untracked, as in any other terminal.
const TERMINAL_EXIT_TIMEOUT_MS = 5000;
const HISTORY_LENGTH = 1024 * 1024;
const RESTARTING = new WeakMap();
// By the panes of a project being removed: what tells its removal that a pane's conversation closed and its files go.
const LEAVING = new WeakMap();
function createCloseGuards({ app, dialog, getWindow, sessions, findProject, allowEditorClose, t, setQuitting, ending = null, openRoles = async () => 0,
  leaveWaiting = () => null, allowTeamClose = async () => true }) {
  const liveTerminalCount = () => [...sessions.values()].filter(s => s.status !== 'exited').length;
  // What closing the chosen panes ends: the CLIs their conversations run, by their own names, and whatever else runs there.
  const labelOf = item => defaultAdapterOf(item.agent ?? item.nativeSpec?.agent)?.manifest.label;
  const ended = live => {
    const labels = [...new Set(live.map(labelOf).filter(Boolean))];
    return labels.length ? t('所选终端内的 {agents} 和其他运行中的命令会被结束。项目文件会保留。', { agents: labels.join(t('、')) })
      : t('所选终端内运行中的命令会被结束。项目文件会保留。');
  };
  const rolesStop = count => t('{count} 个角色正在做任务，会一起停掉，做了一半的改动会留在文件里。', { count });
  // Why removing a project asks, in one sentence: what still runs in it, its conversations that go for good, or both.
  const removalReason = (live, roles, conversations) => {
    if (!live.length && !conversations) return rolesStop(roles);
    const names = [...new Set(live.map(item => labelOf(item) ?? t('命令行窗口'))), ...(roles ? [t('{count} 个角色', { count: roles })] : [])].join(t('、'));
    if (!names) return t('它的 Antigravity 对话会被永久删除，无法恢复。');
    return conversations ? t('还在运行的会停下：{names}；它的 Antigravity 对话也会被永久删除，无法恢复。', { names }) : t('还在运行的会停下：{names}。', { names });
  };
  // deletesConversations(): whether the removal deletes Antigravity conversations, looked at as the question would open. They cannot be brought back, so they are a reason to ask.
  // unsent(): what the owner wrote there that nobody has yet, as the question names it (application-ipc.cjs): a reason of its own.
  async function confirmTerminalClose(id, verb, all = false, deletesConversations = () => false, unsent = () => []) {
    const project = findProject(id);
    const selected = () => all ? [...sessions.values()].filter(item => item.projectId === project.id) : [sessions.get(id)].filter(Boolean);
    const chosen = selected(), live = chosen.filter(item => item.status !== 'exited'), count = live.length;
    // Closing ends the roles the panes' conversations have at work, a restart keeps them.
    const roles = verb === '重启' ? 0 : await openRoles(all ? projectTerminalIds(project) : [id]);
    const words = await unsent(), conversations = deletesConversations(), removing = verb === '移除', ends = count || roles || conversations;
    if (!ends && !words.length) return true;
    const lost = words.length && t('还没发出的内容会一起丢失：{items}。', { items: words.join(t('、')) });
    const result = await dialog.showMessageBox(getWindow(), {
      type: 'question', title: t(`${verb}${all ? '项目' : '终端'}`),
      message: removing ? t('移除项目“{name}”？', { name: project.name }) : t('{verb}“{name}”的 {count} 个终端？', { verb: t(verb), name: project.name, count: count || 1 }),
      detail: (removing ? [t('项目文件会保留，以后可以重新添加。'), ends && removalReason(live, roles, conversations), lost]
        : [count && ended(live), roles && rolesStop(roles), lost]).filter(Boolean).join('\n'),
      buttons: [t('取消'), t(`确认${verb}`)], defaultId: 0, cancelId: 0,
    });
    // A restored or restarted session can take the same pane while the dialog is open.
    return result.response === 1 && selected().every(item => chosen.includes(item));
  }

  // What ends with the app besides its terminals and roles, a sentence each. `ending` is given only where every process does.
  async function endingNotes() {
    if (!ending) return [];
    const programs = await ending.list();
    const names = new Set(programs.filter(program => program.hasWindow).map(({ name, pid }) => name.replace(/\.exe$/i, '') || `PID ${pid}`));
    return [
      names.size && t('这些从 Kapelo 里启动的窗口程序会一起关闭：{names}。', { names: [...names].join(t('、')) }),
      (ending.installing() || programs.some(program => program.installing)) && t('正在安装或更新命令行工具，继续会中断它，之后可能要重新安装。'),
    ].filter(Boolean);
  }

  let quitRequest;
  function requestQuit() {
    if (quitRequest) return quitRequest;
    const clear = () => { if (quitRequest === pending) quitRequest = null; };
    const pending = confirmQuit(clear).finally(clear);
    return quitRequest = pending;
  }

  async function confirmQuit(clearPending) {
    if (!await allowEditorClose() || !await allowTeamClose()) return false;
    const notes = await endingNotes(), count = liveTerminalCount(), roles = ending?.roles();
    if (roles) notes.unshift(t('{count} 个角色正在做任务，退出会终止它们，做了一半的改动会留在文件里。', { count: roles }));
    if (!count && !notes.length) return closeForQuit(clearPending);
    // The messages no CLI has taken are on the disk before the question, so it can say what becomes of them (router.cjs leaveWaiting). Alone they are no reason to ask.
    const waiting = leaveWaiting();
    let leaves = false;
    try {
      if (waiting?.count) notes.unshift(waiting.saved ? t('{count} 条消息还没送达，会作为未发送留在对话里，下次打开可以取回或再发。', { count: waiting.count })
        : t('{count} 条消息还没送达，也没能保存到磁盘，退出后会丢失。', { count: waiting.count }));
      const result = await dialog.showMessageBox(getWindow(), {
        type: 'question', message: count ? t('退出并关闭 {count} 个终端？', { count }) : t('退出 Kapelo？'),
        detail: [...notes, t('运行中的任务会被结束。若要让任务继续，请最小化窗口或关闭到系统托盘。')].join('\n'),
        buttons: [t('继续运行'), t('退出应用')], defaultId: 0, cancelId: 0,
      });
      leaves = result.response === 1 && await closeForQuit(clearPending);
      return leaves;
    } finally { if (!leaves) waiting?.release(); }
  }

  async function closeForQuit(clearPending) {
    setQuitting(true);
    try {
      const closed = await closeWindowForQuit(getWindow(), () => { setQuitting(false); clearPending(); });
      if (!closed) { setQuitting(false); return false; }
    } catch (error) {
      setQuitting(false);
      throw error;
    }
    app.quit();
    return true;
  }
  return { confirmTerminalClose, requestQuit, liveTerminalCount, endingNotes };
}

// The panes a startup restore opens, in the order it opens them.
function restorable(store) {
  if (!store.settings.restoreSessions || process.env.AGENTRIX_DATA_DIR && process.env.AGENTRIX_TEST_RESTORE !== '1') return [];
  return store.projects.flatMap(project => [project, ...(project.terminals || [])].filter(record => record.restore === null || record.restore?.terminal));
}

// The startup restores still to come, by pane. A window's own start that fails early waits for its pane's restore
// instead of reporting a failure that restore is about to mend.
function createStartupRestores(store) {
  const waiting = new Map(), covered = new Set();
  for (const { id } of restorable(store)) {
    covered.add(id);
    let done;
    waiting.set(id, { promise: new Promise(resolve => { done = resolve; }), done });
  }
  const settle = id => { waiting.get(id)?.done(); waiting.delete(id); };
  return {
    pending: id => waiting.get(id)?.promise,
    // Whether this start of the app opens the pane, or has.
    covers: id => covered.has(id),
    settle,
    // Settles every pane no restore will come for.
    only(ids) { for (const id of [...waiting.keys()]) if (!ids.includes(id)) settle(id); },
  };
}

function restoreTerminals({ store, restorePlans, startupErrors, startTerminal, broadcast, isQuitting, startupRestores }) {
  const terminals = restorable(store);
  startupRestores?.only(terminals.map(record => record.id));
  terminals.forEach((record, index) => {
    if (record.restore === null || record.restore.codex) restorePlans.set(record.id, { codex: record.restore?.codex === true, cwd: record.restore?.cwd });
    const timer = setTimeout(() => {
      // The restore has entered the router, or will not come: either way nothing waits for it any longer.
      try {
        if (isQuitting() || !store.settings.restoreSessions || !store.findTerminal(record.id) || record.restore?.terminal === false) return;
        try { startTerminal(record.id); } catch (error) { restorePlans.delete(record.id); startupErrors.set(record.id, error.message); broadcast(); }
      } finally { startupRestores?.settle(record.id); }
    }, index * 300);
    timer.unref?.();
  });
}

const startupWait = ms => new Promise(resolve => setTimeout(resolve, ms));

// A restored local pane waits for the first looks at Claude Code and Codex, at most three seconds.
function firstLooksSettled(deps, wait = startupWait) { return Promise.race([Promise.all([deps.claudeFirst, deps.codexFirst]), wait(3000)]); }

function remoteFor(deps, id) {
  const project = deps.findProject(id);
  const channel = session => session.remoteConnection || session.terminal;
  const session = channel(deps.sessions.get(id) || {})?.connected ? deps.sessions.get(id) : [...deps.sessions.values()].find(item => item.projectId === project.id && channel(item)?.connected);
  if (project.kind !== 'ssh' || !session || channel(session).closed) throw new Error('请先启动终端，连接 SSH 服务器。');
  return channel(session);
}

// New local terminals use the chosen shell: Bash by default on macOS, the login shell's kind on Linux,
// PowerShell or Command Prompt on Windows.
// Recheck macOS and Linux shells when a terminal starts, so one installed meanwhile is used.
function localShell(deps, shellCache, fresh = false) {
  const process = deps.process || globalThis.process;
  if (!['darwin', 'linux'].includes(process.platform)) return { kind: deps.store.settings.shell === 'cmd' ? 'cmd' : 'powershell', file: null };
  if (fresh || shellCache.current?.choice !== deps.store.settings.shell) {
    const choose = process.platform === 'darwin' ? deps.macShell : deps.linuxShell;
    shellCache.current = { ...choose(deps.store.settings.shell), choice: deps.store.settings.shell };
  }
  return shellCache.current;
}

// A switch the last run left pending goes on. Without one, a conversation saved on another CLI than the one the owner chose as lead
// (while the pane was not running) is resumed where it was and then moved to the seat with a handoff, like any seat change. A lead
// nobody chose moves none: the conversation goes on with its own program (`savedLeads`).
function reconcileSavedLead(deps, id, project, saved) {
  if (saved?.pendingLeadSwitch) return void deps.nativeSessions?.reconcileRestored?.(id, saved.pendingLeadSwitch, saved.threadId)?.catch(deps.report);
  if (movesToLead(deps, id, project, saved)) void deps.nativeSessions?.reconcileLead?.(project.id, new Set([id]))?.catch(deps.report);
}
function movesToLead(deps, id, project, saved) {
  // The Researcher runs on a seat of its own.
  const pane = positionOf(project, id) === 'researcher' ? [id] : [];
  const seats = (saved?.nativeTransport || saved?.threadId) && deps.routing?.seatsInfo?.(project?.id, ...pane), seat = seats?.leadAgent;
  return !!seat && !seats.savedLeads?.[id] && seat !== (saved.agent || deps.legacyRestoreAgent);
}
// Whether a turn that was cut off is continued here. The notice of the app's end (carry-on.cjs) does that where there is one, but for a conversation that
// moves to another lead: the notice goes only to the one that was cut off.
const isContinued = (deps, id, project, saved) => saved?.interrupted === true
  && (!deps.carryOn?.hasNotice(id) || !!saved.pendingLeadSwitch || movesToLead(deps, id, project, saved));

function startSaved(deps, id, project, saved) {
  const agent = saved.agent || deps.legacyRestoreAgent;
  terminalStartPath(deps, project, id);
  deps.restorePlans.delete(id);
  if (!deps.nativeSessions) throw new Error(deps.adapterOf(agent)?.nativePolicy?.restoreWithoutNative || deps.t('原生会话暂不可用，请重启 Kapelo。'));
  return deps.nativeSessions.start(id, { agent, resume: !!saved.threadId, ...(saved.pendingLeadSwitch && { restoring: true }) });
}

// A position's pane opened by main as its card would be: in its saved conversation, or a new one where it has none. A turn that was cut off is
// not carried on. The reason of a start that failed stands on the card; one that was called off, by a stop or with its pane, has none.
async function openConversation(deps, id) {
  const { project, record: { restore: saved } } = deps.store.findTerminal(id);
  try {
    if (!saved?.threadId) return void await deps.startPosition(project.id, id);
    await startSaved(deps, id, project, saved);
    reconcileSavedLead(deps, id, project, saved);
  } catch (error) {
    if (deps.quitting || !deps.store.findTerminal(id) || error?.message === 'session_closed') return;
    deps.startupErrors.set(id, errorReason(deps, error));
    deps.broadcast();
  }
}

function restoreTerminal(deps, id) {
  // The owner quit, the app closed too long ago, or Setup closed it (carry-on.cjs): the turn it cut off waits for the owner, at every later start too.
  if (deps.goesOn?.(id) === false && deps.store.findTerminal(id)?.record.restore?.interrupted) deps.store.setRestore(id, { interrupted: false });
  const found = deps.store.findTerminal(id), saved = found?.record.restore;
  const agent = saved?.agent || deps.legacyRestoreAgent, nativePolicy = deps.adapterOf(agent)?.nativePolicy;
  // Only the terminal opened by startup may carry on the interrupted conversation. The network check and the provider's
  // turn check can both outlast a change of settings or conversation.
  if (found?.project.kind === 'ssh') {
    // A cancelled sign-in waits for the owner, without a second prompt from the scheduled restore.
    if (deps.nativeSessions?.startupBlocked?.(id)) return void deps.restorePlans.delete(id);
    const threadId = saved?.threadId;
    const allowContinue = threadId && isContinued(deps, id, found.project, saved) && deps.store.settings?.restoreSessions === true
      ? () => deps.store.settings.restoreSessions === true && deps.store.findTerminal(id)?.record.restore?.threadId === threadId : undefined;
    return void deps.startTerminal(id, { allowContinue });
  }
  // A saved conversation (an older terminal one included) reopens as a native session; anything else was a plain shell.
  if (saved?.codex || saved?.nativeTransport) {
    const interrupted = isContinued(deps, id, found.project, saved);
    return startSaved(deps, id, found.project, saved).catch(error => {
      deps.startupErrors.set(id, errorReason(deps, error)); deps.broadcast();
    }).then(async opened => {
      if (!opened) return opened;
      if (nativePolicy?.canContinueInterrupted && saved.threadId && interrupted) {
        try { await deps.nativeSessions.continueInterrupted(id, opened.runtimeSessionId, () => deps.store.setRestore(id, { interrupted: false })); }
        catch (error) { deps.report(error); }
      }
      reconcileSavedLead(deps, id, found.project, saved);
      return opened;
    });
  }
  deps.startTerminal(id);
  reconcileSavedLead(deps, id, found?.project, saved);
}

function localDirectory(fs, folder) {
  try { return fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory(); }
  catch (error) { if (error.code !== 'ENOTDIR') throw error; return false; }
}

function terminalStartPath(deps, project, id) {
  const plan = deps.restorePlans.get(id);
  const saved = deps.store.findTerminal(id)?.record.restore?.cwd;
  const startPath = plan?.cwd || saved || project.path;
  if (project.kind === 'ssh' || startPath === project.path || localDirectory(deps.fs, startPath)) return startPath;
  // With the project folder gone too (its drive is not connected), the conversation's own folder may come back with it.
  if (!localDirectory(deps.fs, project.path)) return startPath;
  if (plan) delete plan.cwd;
  deps.store.setRestore(id, { cwd: null });
  return project.path;
}

function assertTerminalAvailable(deps) {
  if (deps.quitting) throw new Error(translateOf(deps)('没有启动成功。'));
}

function startTerminal(deps, shellCache, id, { allowContinue } = {}) {
  assertTerminalAvailable(deps);
  const process = deps.process || globalThis.process;
  const project = deps.findProject(id);
  deps.closeRoles?.release(id);
  const old = deps.sessions.get(id);
  if (old && old.status !== 'exited' || deps.sshViewOpening?.(id)) return;
  if (old) disposeTerminal(deps, id, { preserveCalls: true });
  if (!['win32', 'darwin', 'linux'].includes(process.platform)) throw new Error('此版本的终端集成面向 Windows 10/11、macOS 和 Linux。');
  if (project.kind !== 'ssh' && !localDirectory(deps.fs, project.path)) throw new Error('项目目录不存在，请重新添加。');
  const sessionId = deps.randomUUID(), sessionKey = deps.randomUUID();
  const startPath = terminalStartPath(deps, project, id);
  // Local terminals use the shell chosen in settings; SSH projects always run Bash on the server.
  const shell = project.kind === 'ssh' ? { kind: 'bash', file: null } : localShell(deps, shellCache, true), shellKind = shell.kind;
  const bootstrapFile = project.kind !== 'ssh' ? deps.path.join(deps.runtimeDir, `${id}.json`) : null;
  const env = deps.createTerminalEnvironment(deps.withoutAppImage(process.env), bootstrapFile || '');
  const size = { cols: 90, rows: project.kind === 'ssh' ? 24 : 22 }; // RemoteConnection opens its PTY at 90 by 24.
  let spawned;
  try {
    if (bootstrapFile) deps.writeBootstrap({ file: bootstrapFile, eventServer: deps.eventServer, projectId: id, projectPath: startPath, sessionKey,
      ...deps.teamFolders?.open(project) });
    spawned = spawnTerminal(deps, { project, shell, id, sessionKey, startPath, env, process, size });
  } catch (error) {
    cleanupTerminalFiles(deps, { bootstrapFile, sessionId });
    throw error;
  }
  const s = {
    terminal: spawned.terminal, terminalId: id, projectId: project.id, sessionId, sessionKey, bootstrapFile, shellKind,
    status: 'starting', ready: false, cliActive: false, codexAvailable: null, seq: 0, chunks: [], dropped: 0, startupDeadlines: [], bytes: 0, pending: '', flushTimer: null, error: null,
    // sizes: where each size starts in the output, counted from before the last trimmed characters (electron/features/terminal/ipc.cjs).
    size, sizes: [{ at: 0, ...size }], trimmed: 0,
    // Command Prompt reports its prompts through markers in its output instead of the event pipe.
    prompts: shellKind === 'cmd' ? new deps.PromptMarkers() : null,
    codexOnPath: shellKind === 'cmd' ? deps.onPath('codex', spawned.env) : null,
  };
  bindTerminalInput(deps, s);
  deps.sessions.set(id, s);
  bindTerminalEvents(deps, s, project, spawned.env);
  // An SSH pane goes on to the Agentrix view, which leaves the owner's own terminal a terminal (electron/features/ssh/view.cjs).
  if (project.kind === 'ssh') deps.enterSshView?.(id, s, deps.store.findTerminal(id)?.record.ownerShell === true, allowContinue);
}

// The most bytes the server's side writes in one go (Worker.input in integration/remote-worker.py). It drops more without a word, and
// ends the terminal over much more.
const REMOTE_INPUT_BYTES = 1024 * 1024;

// false: the shell's side did not take it. A connection to a server says so of what it sends, and takes nothing before it is ready.
function writeShell(terminal, data) {
  if (!terminal.send) return terminal.write(data) !== false;
  const bytes = Buffer.from(data);
  return bytes.length <= REMOTE_INPUT_BYTES && terminal.connected && !terminal.exited
    && terminal.send({ op: 'input', data: bytes.toString('base64') });
}

function bindTerminalInput(deps, s) {
  const { terminal, terminalId: id } = s;
  s.gate = new deps.InputGate(data => {
    if (deps.sessions.get(id) !== s || s.status === 'exited') return false;
    try { return writeShell(terminal, data); }
    catch (error) {
      deps.diagnosticLog?.record({ event: 'terminal_write_failed', terminalId: id, code: error.code, reason: error.message });
      throw error;
    }
  }, { hasView: () => !!s.replyView, report: deps.report });
}

// Keeps the newest reads that fit. A dropped read stays as an empty string until half the list is dropped: taking each off
// the front moves the whole list, which held main for seconds behind a million small reads. Deadlines keep their reads' index.
function trimHistory(s) {
  while (s.bytes > HISTORY_LENGTH && s.dropped < s.chunks.length - 1) {
    const { length } = s.chunks[s.dropped];
    s.bytes -= length; s.trimmed += length;
    s.chunks[s.dropped++] = '';
  }
  if (s.dropped * 2 <= s.chunks.length) return;
  s.chunks.splice(0, s.dropped);
  s.startupDeadlines?.splice(0, s.dropped);
  s.dropped = 0;
}

function killTerminal(deps, terminal) {
  try { terminal.kill(); }
  catch (cause) { deps.report?.(new Error('没能结束终端。', { cause })); }
}

function bindTerminalEvents(deps, s, project, env) {
  const { terminal, terminalId: id, sessionId, sessionKey } = s;
  // A local shell replaces the pane's earlier conversation. An SSH shell may still reopen its saved one.
  const local = project.kind !== 'ssh';
  if (local) deps.restorePlans.delete(id);
  deps.store.setRestore(id, { terminal: true, ...(!deps.restorePlans.has(id) && { codex: false }), ...(local && { nativeTransport: null }) });
  deps.startupErrors.delete(id);
  // Every packet of an ended shell says so. ended: the one its views are told with, also when there is no output left.
  const flush = ended => {
    clearTimeout(s.flushTimer); s.flushTimer = null;
    if (!s.pending && !ended) return;
    const seq = ++s.seq;
    deps.send('terminal:data', { id, sessionId, seq, data: s.pending, replyView: s.replyView, needsAck: s.gate.ackSeq === seq,
      ...(s.status === 'exited' && { exited: true }) });
    s.pending = '';
  };
  s.flush = flush;
  terminal.onData(data => {
    if (deps.sessions.get(id) !== s) return;
    if (s.prompts) for (const cwd of s.prompts.write(data)) {
      deps.onEvent({ projectId: id, sessionKey, type: 'shell-prompt', sequence: (s.lastShellEventSequence || 0) + 1, cwd, codexAvailable: s.codexOnPath,
        codexHome: env.CODEX_HOME || deps.path.join(deps.os.homedir(), '.codex') });
    }
    const deadline = s.gate.output(data, s.seq + 1);
    s.startupDeadlines?.push(deadline);
    s.chunks.push(data); s.bytes += data.length; s.pending += data;
    trimHistory(s);
    if (s.pending.length > 65536) flush();
    else if (!s.flushTimer) s.flushTimer = setTimeout(flush, 16);
  });
  terminal.on?.('error', () => {
    if (deps.sessions.get(id) !== s || s.terminalFaulted) return;
    s.terminalFaulted = true; s.error = deps.t('终端连接已断开。');
    killTerminal(deps, terminal);
  });
  terminal.onExit(({ exitCode }) => {
    if (deps.sessions.get(id) !== s) return;
    // The end comes first and for good: a window that cannot be told changes nothing of it.
    s.status = 'exited'; s.ready = false;
    s.gate.dispose();
    try { flush(true); }
    catch (error) { deps.report?.(error); }
    finally {
      deps.restorePlans.delete(id);
      if (terminal.error || exitCode) s.error = terminal.error || deps.t('终端已退出（代码 {code}）。', { code: exitCode });
      if (!deps.quitting && !exitCode) deps.store.setRestore(id, { terminal: false, codex: false });
      cleanupTerminalFiles(deps, s);
      deps.broadcast();
    }
  });
  deps.captureBranch(project);
  deps.broadcast();
}

function cleanupTerminalFiles(deps, s, closePane = false) {
  const { fs, path, report } = deps;
  const retry = deps.retryFileOperation || (operation => operation());
  const remove = operation => {
    try { retry(operation); }
    catch (error) { if (error.code !== 'ENOENT') report(error); }
  };
  for (const bootstrap of [s.bootstrapFile, ...(s.switchBootstrapFiles || [])].filter(Boolean)) {
    const folder = path.dirname(bootstrap), base = path.basename(bootstrap);
    const env = base.replace(/\.json$/i, '') + '-claude-env.sh';
    let entries;
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); }
    catch (error) {
      if (error.code !== 'ENOENT') {
        report(error);
        remove(() => deps.removeBootstrap(bootstrap));
      }
      continue;
    }
    for (const entry of entries) {
      // Bootstrap sidecars share the exact JSON basename.
      const { name } = entry;
      if (!entry.isDirectory() && (name === base || name.startsWith(base + '.') || name === env)) remove(() => fs.rmSync(path.join(folder, name), { force: true }));
    }
  }
  const manifest = s.bootstrapFile && closePane && leadRunFile(s.bootstrapFile, s.terminalId);
  if (manifest) remove(() => fs.rmSync(manifest, { force: true }));
}

function disposeTerminal(deps, id, { preserveNative = false, preserveSwitch = false, preserveCalls = false, discardStaged = false, project } = {}) {
  const s = deps.sessions.get(id);
  // The owner closes the pane: the roles it has at work end with it. Every other way here keeps them, or quits.
  const closing = !preserveNative && !preserveSwitch && !preserveCalls, roles = closing && !deps.quitting ? deps.closeRoles?.take(id, { project }) : null;
  if (!closing && !deps.quitting) deps.closeRoles?.keep(id);
  deps.sessions.delete(id);
  deps.nativeSpecs.delete(id);
  if (preserveCalls && !preserveSwitch) (s?.calls || deps.AgentCalls.forTerminal(deps.sessions, id))?.endSession();
  const leaving = LEAVING.get(deps.sessions)?.get(id);
  if (!preserveNative && !preserveSwitch) {
    const forget = () => {
      const closed = deps.nativeSessions?.forget(id);
      leaving?.closing(closed);
      return closed?.catch(deps.report);
    };
    if (roles) roles.forget(forget); else void forget();
  }
  if (!preserveSwitch && !preserveCalls) {
    // An explicit close cancels a pending restart even if the primary already carried an earlier close flag.
    RESTARTING.get(deps.sessions)?.delete(id);
    deps.rooms?.forgetTerminal?.(id);
    deps.roomHost?.forgetTerminal?.(id);
    deps.forgetRoleNotices?.(id);
    ownerDecisionsOf(deps.sessions)?.clear(id, { forget: true });
    deps.discardRoleEnds?.(id);
    deps.ciWatch?.cancelTerminal(id);
    if (!preserveNative && !deps.quitting) deps.removeLeadHandoffs?.(id);
    deps.disposeDispatchInbox(id);
    (s?.calls || deps.AgentCalls.forTerminal(deps.sessions, id))?.dispose();
  }
  if (!s) return;
  if (!preserveSwitch) {
    deps.forgetModeNote?.(id);
    deps.routing.endSession(s.projectId, s.skillSessionId); s.skillSessionId = null;
    deps.routing.endSession(s.projectId, s.sessionId);
  }
  clearTimeout(s.flushTimer);
  s.gate.dispose();
  if (!preserveSwitch) { s.promptQueue?.reset(); s.completionWork?.reset(); }
  if (!s.nativeStructured) killTerminal(deps, s.terminal);
  if (preserveSwitch && !discardStaged) return;
  const clean = () => { leaving?.cleaning(); cleanupTerminalFiles(deps, s, !preserveSwitch && !preserveCalls); };
  if (roles) roles.clean(clean); else clean();
}

function spawnTerminal(deps, { project, shell, id, sessionKey, startPath, env, process, size }) {
  const shellKind = shell.kind;
  // zsh and Bash learn where to report from their environment (integration/zsh-integration.zsh and
  // bash-integration.bash); Bash reports through integration/agent-event.cjs run by this executable as Node.
  const local = project.kind !== 'ssh' && ['zsh', 'bash'].includes(shellKind);
  const integration = local && { folder: deps.zshStartup, socket: deps.eventServer.address, projectId: id, sessionKey, node: process.execPath,
    helper: deps.path.join(deps.integrationDir, 'agent-event.cjs'), startDir: startPath,
    loginFiles: process.platform === 'darwin' && shellKind === 'bash',
    // Every glibc since 2.35 has C.UTF-8; a Linux desktop session normally sets LANG itself.
    locale: process.platform === 'darwin' ? deps.terminalLocale(deps.app.getPreferredSystemLanguages()) : 'C.UTF-8' };
  if (local) env = shellKind === 'zsh' ? deps.zshEnvironment(env, integration) : deps.shellEnvironment(env, integration);
  const terminalOptions = { name: 'xterm-256color', ...size, cwd: startPath, env,
    ...(!['zsh', 'bash'].includes(shellKind) ? { useConpty: true, useConptyDll: true } : {}) };
  const terminal = project.kind === 'ssh' ? new deps.RemoteConnection({ ...project, id }, {
    integrationDir: deps.integrationDir, auth: deps.sshAuth, sessionKey, onEvent: deps.onEvent, codingPath: startPath, askpassPath: deps.prepareAskpass(),
    onControl: (message, connection) => deps.controlTunnels?.receive(message, connection),
    onReady: info => { deps.remoteBranch(project.id, info.branch); },
  }) : shellKind === 'zsh' ? deps.pty.spawn(shell.file, ['-l', '-i'], terminalOptions)
    : shellKind === 'bash' ? deps.pty.spawn(shell.file, deps.bashArguments(deps.integrationDir), terminalOptions)
    : shellKind === 'cmd' ? deps.pty.spawn(deps.cmdPath, ['/D', '/Q', '/K', deps.path.join(deps.integrationDir, 'bootstrap.cmd')], terminalOptions)
    : deps.pty.spawn(deps.powershellPath, ['-NoLogo', '-NoProfile', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', deps.path.join(deps.integrationDir, 'bootstrap.ps1')], terminalOptions);
  return { terminal, env };
}

function translateOf(host) {
  return host.t || (text => text);
}

// The pane's reason for a start that failed: main's sentence, never a bare code such as rpc_timeout.
function errorReason(host, error) {
  const message = typeof error?.message === 'string' ? error.message.trim() : '';
  return message && !/^[a-z][a-z0-9_.-]*$/i.test(message) ? message : translateOf(host)('没有启动成功。');
}

function waitTerminalExit(sessions, timeoutMs) {
  const targets = sessions.filter(s => s && !s.nativeStructured && s.status !== 'exited' && typeof s.terminal?.onExit === 'function');
  if (!targets.length) return { wait: () => Promise.resolve(), dispose() {} };
  const waits = targets.map(session => {
    const { promise, resolve } = Promise.withResolvers();
    let listener, timer;
    const done = () => {
      clearTimeout(timer);
      if (typeof listener === 'function') listener();
      else listener?.dispose?.();
      listener = null;
      resolve();
    };
    listener = session.terminal.onExit(done);
    return {
      wait() { timer = setTimeout(done, timeoutMs); timer.unref?.(); return promise; },
      dispose: done,
    };
  });
  return { wait: () => Promise.all(waits.map(item => item.wait())), dispose: () => waits.forEach(item => item.dispose()) };
}

// The native conversation a pane holds, to reopen after a restart. A plain shell has none. A restart keeps what a quit would:
// the thread the restore record holds, which the router saves only once the CLI has the conversation (an SSH Codex thread at
// its first live turn). A new conversation with no message yet has no saved thread and restarts as a new conversation.
function captureConversation(host, s, record) {
  if (record?.ownerShell === true || !s?.nativeStructured) return null;
  const adapter = (host.adapterOf || defaultAdapterOf)(s.agent);
  if (!adapter) return null;
  const saved = record?.restore;
  const threadId = (saved?.agent || host.legacyRestoreAgent || defaultLegacyRestoreAgent) === s.agent ? saved?.threadId || null : null;
  const cwd = s.nativeSpec?.cwd || s.agentCwd || saved?.cwd || null;
  return { agent: s.agent, adapter, threadId, cwd };
}

async function cleanupFailedRestart(host, id, error) {
  host.restorePlans?.delete(id);
  const hasNative = !!host.nativeSessions?.forget;
  host.disposeTerminal(id, hasNative ? { preserveNative: true, preserveCalls: true } : { preserveCalls: true });
  if (hasNative) {
    try { await host.nativeSessions.forget(id); }
    catch (closeError) { host.report?.(closeError); }
  }
  if (host.store.findTerminal(id)) host.startupErrors?.set(id, errorReason(host, error));
  host.broadcast?.();
  return false;
}

// The conversation a restart goes back to, kept in the pane's restore record.
function keepConversation(host, id, { agent, threadId, cwd }, more) {
  if (threadId || cwd) host.store.setRestore(id, { agent, ...(threadId && { threadId }), ...(cwd && { cwd }), ...more });
}

async function reopenConversation(host, id, conversation) {
  const { agent, adapter, threadId, cwd } = conversation;
  if (!support(adapter.manifest, 'native').ok) throw new Error(translateOf(host)('没有启动成功。'));
  if (!host.nativeSessions) throw new Error(adapter.nativePolicy?.restoreWithoutNative || translateOf(host)('原生会话暂不可用，请重启 Kapelo。'));
  keepConversation(host, id, conversation);
  const launch = threadId || cwd ? { resume: Boolean(threadId), ...(threadId && { providerSessionId: threadId }), ...(cwd && { cwd }) } : null;
  await host.nativeSessions.start(id, { agent, resume: Boolean(threadId), ...(launch && { launch }) });
  host.broadcast?.();
  return true;
}

async function runPaneRestart(host, id, isCurrent, { terminalExitTimeoutMs = TERMINAL_EXIT_TIMEOUT_MS } = {}) {
  const project = host.findProject(id);
  const record = host.store.findTerminal(id)?.record;
  const s = host.sessions.get(id);
  // A new conversation can be live before its first message updates the primary's restore record.
  const wasClosed = record?.primaryTerminalClosed;
  if (host.quitting || !record || wasClosed && (!s || s.status === 'exited')) return false;
  const conversation = captureConversation(host, s, record);
  const exitWait = waitTerminalExit([s], terminalExitTimeoutMs);
  host.restorePlans?.delete(id);
  host.startupErrors?.delete(id);
  const hasNative = !!host.nativeSessions?.forget;
  host.disposeTerminal(id, hasNative ? { preserveNative: true, preserveCalls: true } : { preserveCalls: true });
  if (hasNative) {
    try { await host.nativeSessions.forget(id); }
    catch (error) { host.report?.(error); }
  }
  await exitWait.wait();
  const current = host.sessions.get(id), pane = host.store.findTerminal(id)?.record;
  if (host.quitting || !isCurrent() || !pane || !wasClosed && pane.primaryTerminalClosed || current && current !== s) {
    host.broadcast?.();
    return false;
  }
  try {
    // An SSH pane reopens as it opens: its terminal, the look at the server's network, then the view on the conversation kept
    // here, which waits for the owner (a restart the owner asked for carries no interrupted turn on).
    if (conversation && project.kind === 'ssh') keepConversation(host, id, conversation, { interrupted: false });
    else if (conversation) return await reopenConversation(host, id, conversation);
    host.startTerminal(id);
    return true;
  } catch (error) { return cleanupFailedRestart(host, id, error); }
}

function restartPane(host, id, options) {
  let inflight = RESTARTING.get(host.sessions);
  if (!inflight) { inflight = new Map(); RESTARTING.set(host.sessions, inflight); }
  const current = inflight.get(id);
  if (current) return current;
  const isCurrent = () => inflight.get(id) === task;
  const task = runPaneRestart(host, id, isCurrent, options).finally(() => { if (isCurrent()) inflight.delete(id); });
  inflight.set(id, task);
  return task;
}

// Settles once all that a project's panes run has ended: their shells, their conversations and the roles these dispatched. Asked before the
// panes are disposed, while they still tell what that is. Rejects when something did not end.
async function projectEnded(deps, project, { pollMs = 1000, giveUpMs = 300_000 } = {}) {
  const ids = projectTerminalIds(project), panes = new Map(), leaving = LEAVING.get(deps.sessions) ?? new Map();
  LEAVING.set(deps.sessions, leaving);
  // A second look at the panes' roles, over what is copied here: the one that stops them forgets a pane as it closes.
  const roles = deps.loadDispatch && createCloseRoles(Object.create(deps, { sessions: { value: panes }, store: { value: { findTerminal: () => ({ project }) } } }));
  const waits = ids.flatMap(id => {
    const s = deps.sessions.get(id), board = s?.calls || deps.AgentCalls.forTerminal(deps.sessions, id);
    const closed = Promise.withResolvers(), cleaned = Promise.withResolvers();
    const pane = { terminalId: id, sessionKey: s?.sessionKey, calls: board && { local: board.local, calls: new Map(board.calls) } };
    // The lead's list of its runs goes with the pane's files, and what it started last is only there.
    const look = () => {
      panes.set(id, { ...pane, bootstrapFile: s?.bootstrapFile });
      roles?.keep(id);
      panes.set(id, pane);
    };
    look();
    leaving.set(id, { closing: closed.resolve, cleaning() { look(); cleaned.resolve(); } });
    const shell = s && !s.nativeStructured && s.status !== 'exited' && s.terminal?.onExit;
    return [closed.promise, s && cleaned.promise, shell && new Promise(resolve => { s.terminal.onExit(resolve); })];
  });
  await Promise.all(waits);
  for (const id of ids) leaving.delete(id);
  for (const until = Date.now() + giveUpMs; await roles?.running(ids);) {
    if (deps.quitting || Date.now() >= until) throw new Error('A role of the removed project is still running.');
    await startupWait(pollMs);
  }
}

// Everything that waits for a project's end asks in the same turn as its panes go, and shares the one answer.
function sharedEnd(deps) {
  let asked = null;
  return (project, options) => {
    if (asked?.project !== project) {
      const mine = asked = { project, ended: projectEnded(deps, project, options) };
      queueMicrotask(() => { if (asked === mine) asked = null; });
    }
    return asked.ended;
  };
}

function createTerminalLifecycle(deps) {
  const shellCache = { current: null };
  return {
    firstLooksSettled: firstLooksSettled.bind(null, deps),
    remoteFor: remoteFor.bind(null, deps),
    localShell: localShell.bind(null, deps, shellCache),
    restoreTerminal: restoreTerminal.bind(null, deps),
    openConversation: openConversation.bind(null, deps),
    startTerminal: Object.assign(startTerminal.bind(null, deps, shellCache), { assertAvailable: assertTerminalAvailable.bind(null, deps) }),
    disposeTerminal: disposeTerminal.bind(null, deps),
    cleanupTerminalFiles: cleanupTerminalFiles.bind(null, deps),
    restartPane: restartPane.bind(null, deps),
    projectEnded: sharedEnd(deps),
    ...(deps.loadDispatch && { closeRoles: createCloseRoles(deps) }),
  };
}

module.exports = { ...require('./abnormal-exit.cjs'), createCloseGuards, createTerminalLifecycle, createStartupRestores, restoreTerminals, restartPane };
