const { isLocalCommand, isTerminalResponse } = require('../../terminal-input.cjs');
const { approvalStamp } = require('./approval-guard.cjs');
const { registerLeadFastSettings } = require('./lead-fast-settings.cjs');

// terminal:screenFacts: what the renderer reads off a Claude terminal's screen, exactly these booleans, the PTY session
// and a frame revision (C-4); no text.
const SCREEN_FLAGS = ['inputPresent', 'busy', 'dialog', 'menu', 'queueShown', 'draft'];
const validFacts = facts => !!facts && typeof facts === 'object' && !Array.isArray(facts) && Object.keys(facts).length === SCREEN_FLAGS.length + 2
  && typeof facts.sessionId === 'string' && facts.sessionId.length <= 200 && Number.isSafeInteger(facts.revision) && facts.revision >= 0
  && SCREEN_FLAGS.every(name => typeof facts[name] === 'boolean');
const validComposerFacts = facts => !!facts && typeof facts === 'object' && Object.keys(facts).length === 2
  && typeof facts.sessionId === 'string' && typeof facts.composerBlocked === 'boolean';

// nativeHost: whether a native session holds the terminal or is starting on it, its PTY already gone.
function registerTerminalIpc({
  handle, listen, findProject, getSession, hasSession, nativeHost = () => false, startTerminal, addTerminal, removeTerminal,
  confirmTerminalClose, confirmProjectRestart, forgetRestorePlan, disposeTerminal, restartPane, clearStartupError, broadcast, getProjectById, acknowledgeProject, expectCompletion,
  scheduleState, applyActivity, pollAfterSubmission, send, getActiveTerminal, setActiveTerminal, setActiveFileTree, fastSettings,
  now = () => Date.now(), platform = process.platform,
}) {
  if (fastSettings) registerLeadFastSettings({ handle, getSession, findProject, now, ...fastSettings });
  handle('terminal:start', id => startTerminal(id));
  // start: the owner's 新建终端并分屏 (a shell at once, saved as the owner's own terminal, which never becomes a
  // conversation pane); false: a pane the orchestrator's CLI starts in. The project's first pane is always a conversation pane.
  handle('terminal:add', (id, start = true) => {
    if (typeof start !== 'boolean') throw new Error('无效的终端启动选项。');
    const project = findProject(id);
    const primary = !hasSession(project.id) && !project.terminals?.length;
    const terminalId = primary ? project.id : addTerminal(project.id, { ownerShell: start });
    try {
      if (start) startTerminal(terminalId); else broadcast();
      return terminalId;
    } catch (error) { if (!primary) removeTerminal(terminalId); throw error; }
  });
  handle('terminal:close', async id => {
    if (!await confirmTerminalClose(id, '关闭')) return false;
    forgetRestorePlan(id); disposeTerminal(id); removeTerminal(id); clearStartupError(id); broadcast(); return true;
  });
  // One pane's restart, also each pane of 重启当前项目: its dispatched calls are kept.
  const restart = restartPane || (id => { forgetRestorePlan(id); disposeTerminal(id, { preserveCalls: true }); startTerminal(id); });
  handle('terminal:restart', async id => {
    if (!await confirmTerminalClose(id, '重启')) return false;
    await restart(id); return true;
  });
  // 重启当前项目 (any pane names its project): every pane that runs, in place. A pane never started stays the conversation it is.
  const projectPanes = id => {
    const project = findProject(id);
    return [project.id, ...(project.terminals || []).map(item => item.id)].filter(pane => hasSession(pane));
  };
  handle('terminal:restartProject', async id => {
    if (!await confirmProjectRestart(id, projectPanes(id))) return false;
    await Promise.all(projectPanes(id).map(pane => restart(pane))); return true;
  });
  handle('terminal:attach', id => {
    findProject(id);
    const s = getSession(id);
    if (!s || s.nativeStructured) return { sessionId: null, seq: 0, data: '' };
    // A renderer attaching again (a reload) counts its screen-fact revisions from the start, for this PTY session only.
    s.roleNoticeScreen = null;
    s.cliStateMeta?.screenAttached?.();
    s.flush();
    return { sessionId: s.sessionId, seq: s.seq, data: s.chunks.join(''), ...(s.approval ? { approval: approvalStamp(s) } : {}) };
  });
  // Neither local TUI nor SSH exposes a response channel that atomically targets its pending native request.
  // Keep this endpoint closed for old renderers too: no supplied epoch/request ID or key can authorize a PTY write.
  handle('terminal:approval', () => ({ mode: 'terminal-only', reason: 'native-request-identity-unavailable' }));
  // answer: keys that answer the CLI itself while it signs in (a code from the browser, an API key, Enter, Escape). They
  // reach it as typed, but are never a prompt: no round starts, nothing is queued and the text is shown nowhere.
  function writeTerminal(id, data, answer = false) {
    if (typeof data !== 'string' || data.length > 1024 * 1024) return;
    const s = getSession(id), response = isTerminalResponse(data);
    // A native session has no PTY to write to. The terminal view it replaced can still report focus or answer a query
    // on its way out (ConPTY turns focus reports on): those replies have nobody to reach. Keys typed there are refused.
    if (s ? s.nativeStructured : nativeHost(id)) {
      if (response) return;
      throw new Error('请使用原生会话输入框。');
    }
    if (!s) return;
    if (!response) { s.approval?.invalidate(); s.roleNoticeKeyAt = now(); }
    if (s.status === 'exited') return;
    // Native Codex reports accepted user items itself. Raw TUI answers (including secret free text)
    // must never become guessed prompts, queued messages or completion notifications.
    if (answer === true) { s.gate.input(data); return; }
    if (s.native) {
      if (!s.nativeInputRequests?.size) s.draftSubmissions?.write(data);
      s.gate.input(data); return;
    }
    const submitted = s.submissions.write(data);
    // A line of unknown text (arrows, then Enter) is as often a choice in a menu (Codex's update prompt, a /model
    // picker) as a prompt recalled from history: the agent's own records report a round it really starts.
    const prompts = s.submissions.sent.filter(text => text && !isLocalCommand(text));
    const at = now();
    if (submitted && s.cliActive) for (const text of prompts) s.promptQueue.submit(text, s.codexActivity === 'working', at);
    // Sending a new prompt means the last result has been read: clear the unviewed state before the next round.
    if (submitted && getProjectById(s.projectId)?.unread) { acknowledgeProject(s.projectId); scheduleState(); }
    if (prompts.length && s.cliActive) {
      expectCompletion(s.projectId);
      s.activityConfirmedInputAt ??= s.activityInputAt || 0;
      s.codexActivity = 'working'; s.activityInputAt = at;
      scheduleState();
    }
    // Escape on its own interrupts a working Claude Code turn. It runs no hook then, writes nothing to its transcript
    // and only puts the prompt back in its input, so this key is the only sign the round has ended. While Claude asks
    // something (a permission or a question), Escape only answers it and the round may go on.
    if (data === '\x1b' && s.cliActive && s.agent === 'claude' && s.codexActivity === 'working' && !s.needsInput) {
      const project = getProjectById(s.projectId);
      if (project) applyActivity(project, s, { threadId: s.claudeSessionId, turnId: null, state: 'interrupted', updatedAt: now() });
    }
    // Claude runs no hook once its permission prompt is answered, so the key that answers it ends the waiting notice:
    // Enter, a number or Escape, typed in the terminal. Otherwise the notice
    // (and the reading view's switch to the terminal) would last until the round ends.
    else if (s.needsInput && s.cliActive && s.agent === 'claude' && /^(?:\r|\x1b|[1-9])$/.test(data)) { s.needsInput = null; scheduleState(); }
    if (!s.cliActive && !response) {
      const wasReady = s.ready && !s.inputDirty;
      s.inputDirty = true; if (data.includes('\r') || data.includes('\n')) s.ready = false;
      if (wasReady) scheduleState();
    }
    s.gate.input(data);
    if (submitted && s.cliActive) pollAfterSubmission(s, () => getSession(id) === s);
  }
  listen('terminal:write', writeTerminal);
  listen('terminal:resize', (id, cols, rows) => {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 500 || rows > 250) return;
    const s = getSession(id);
    s?.approval?.invalidate();
    if (s && s.status !== 'exited') s.terminal.resize(cols, rows);
  });
  handle('terminal:paste', (id, text, sessionId) => {
    const session = getSession(id);
    if (!session || session.sessionId !== sessionId || ['starting', 'exited'].includes(session.status)) throw new Error('终端已变化或尚未就绪，请复制文字后手动粘贴。');
    if (typeof text !== 'string' || text.length > 1024 * 1024) throw new Error('无效的文字。');
    session.roleNoticeKeyAt = now();
    // Codex on Windows takes a pasted line break as Enter, even inside a bracketed paste, and drops a bare "\n" after
    // Chinese text; Alt+Enter is its new line.
    const lineBreak = platform === 'win32' && session.cliActive && session.agent === 'codex' ? '\x1b\r' : null;
    send('terminal:paste', { id, sessionId, text, lineBreak });
  });
  // Facts for the session the renderer drew, on change only; the Claude session machine decides what they mean.
  listen('terminal:screenFacts', (id, facts) => {
    const s = getSession(id);
    if (!s || s.nativeStructured || s.agent !== 'claude' || s.sessionId !== facts?.sessionId) return;
    if (validComposerFacts(facts)) { s.roleNoticeComposerBlocked = facts.composerBlocked; return; }
    if (!s.cliActive || !validFacts(facts) || facts.revision <= (s.roleNoticeScreen?.revision ?? -1)) return;
    s.roleNoticeScreen = facts;
    s.cliStateMeta?.screenFacts?.(facts);
  });
  listen('terminal:focus', (id, focused) => { if (hasSession(id) && focused) { setActiveTerminal(id); setActiveFileTree(null); } else if (getActiveTerminal() === id) setActiveTerminal(null); });
  return { write: writeTerminal };
}

module.exports = { registerTerminalIpc };
