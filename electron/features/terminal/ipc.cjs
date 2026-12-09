const { isTerminalResponse } = require('../../terminal-input.cjs');

// A pane's plain shell. nativeHost: whether a native session holds the pane or is starting on it, its PTY already gone.
function registerTerminalIpc({
  handle, listen, findProject, getSession, hasSession, nativeHost = () => false, startTerminal, addTerminal, removeTerminal,
  confirmTerminalClose, confirmProjectRestart, forgetRestorePlan, disposeTerminal, restartPane, clearStartupError, broadcast,
  scheduleState, send, getActiveTerminal, setActiveTerminal, setActiveFileTree,
}) {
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
    s.flush();
    return { sessionId: s.sessionId, seq: s.seq, data: s.chunks.join('') };
  });
  // What the owner types in a shell reaches it as typed; whatever runs there is the owner's, never a tracked round.
  function writeTerminal(id, data) {
    if (typeof data !== 'string' || data.length > 1024 * 1024) return;
    const s = getSession(id), response = isTerminalResponse(data);
    // A native session has no PTY to write to. The terminal view it replaced can still report focus or answer a query
    // on its way out (ConPTY turns focus reports on): those replies have nobody to reach. Keys typed there are refused.
    if (s ? s.nativeStructured : nativeHost(id)) {
      if (response) return;
      throw new Error('请使用原生会话输入框。');
    }
    if (!s || s.status === 'exited') return;
    if (!response) {
      const wasReady = s.ready && !s.inputDirty;
      // Keys typed at a prompt, or before the shell reported at all, wait in its line until a line end, Ctrl+C or Ctrl+U: a prompt
      // reported meanwhile finds that line still open (shell-events.cjs). Keys typed while a command runs are the command's.
      if (/[\r\n\x03\x15]$/.test(data)) s.lineOpen = false;
      else if (s.ready || s.status === 'starting') s.lineOpen = true;
      s.inputDirty = s.ownerTyped = true; if (data.includes('\r') || data.includes('\n')) s.ready = false;
      if (wasReady) scheduleState();
    }
    s.gate.input(data);
  }
  listen('terminal:write', writeTerminal);
  listen('terminal:resize', (id, cols, rows) => {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 500 || rows > 250) return;
    const s = getSession(id);
    if (s && s.status !== 'exited') s.terminal.resize(cols, rows);
  });
  handle('terminal:paste', (id, text, sessionId) => {
    const session = getSession(id);
    if (!session || session.sessionId !== sessionId || ['starting', 'exited'].includes(session.status)) throw new Error('终端已变化或尚未就绪，请复制文字后手动粘贴。');
    if (typeof text !== 'string' || text.length > 1024 * 1024) throw new Error('无效的文字。');
    send('terminal:paste', { id, sessionId, text, lineBreak: null });
  });
  listen('terminal:focus', (id, focused) => { if (hasSession(id) && focused) { setActiveTerminal(id); setActiveFileTree(null); } else if (getActiveTerminal() === id) setActiveTerminal(null); });
}

module.exports = { registerTerminalIpc };
