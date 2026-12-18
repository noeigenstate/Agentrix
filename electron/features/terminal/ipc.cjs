const { isTerminalResponse, snapshotCursorDeadlines } = require('../../terminal-input.cjs');

function matches(s, view) {
  return s && !s.nativeStructured && typeof view?.sessionId === 'string' && view.sessionId === s.sessionId
    && typeof view.viewId === 'string' && view.viewId.length > 0 && view.viewId.length <= 64;
}

function detachViews(s, page, viewId) {
  if (!s.views) return;
  for (const [id, entry] of s.views) {
    if (entry.page === page && (!viewId || viewId === id)) s.views.delete(id);
  }
  if (!s.replyView || s.views.has(s.replyView)) return;
  s.replyView = s.views.keys().next().value;
  if (!s.replyView) return s.gate.disconnect();
  // A successor answers packets flushed from here on. Pending reads and older waits stay with the PTY.
  s.views.get(s.replyView).replyAfter = s.seq;
}

function detachTerminalViews(sessions, page) {
  for (const s of sessions.values()) if (!s.nativeStructured) detachViews(s, page);
}

function registerTerminalViews({ handle, listen, findProject, getSession, getPage }) {
  const connected = (s, view) => {
    const entry = matches(s, view) && s.views?.get(view.viewId);
    if (entry && entry.page === getPage()) return entry;
  };
  handle('terminal:attach', (id, view) => {
    findProject(id);
    const s = getSession(id);
    // Without a view this only reads the session's output: it joins nothing, so it answers and holds nothing.
    if (view === undefined && s && !s.nativeStructured) {
      s.flush();
      return { sessionId: s.sessionId, seq: s.seq, data: s.chunks.join('') };
    }
    if (!matches(s, view) || (s.views?.has(view.viewId) && !connected(s, view))) return { sessionId: null, seq: 0, data: '' };
    s.flush();
    // The map survives the last detach. Creating it spends the session's only chance to answer startup output.
    const first = !s.views, data = s.chunks.join('');
    if (first) s.views = new Map();
    s.replyView ??= view.viewId;
    if (!s.views.has(view.viewId)) {
      const opening = first ? snapshotCursorDeadlines(data, s.chunks, s.startupDeadlines) : null;
      s.startupDeadlines = null;
      s.views.set(view.viewId, { page: getPage(), replyAfter: s.seq, opening });
    }
    return { sessionId: s.sessionId, seq: s.seq, data, first };
  });
  listen('terminal:parsed', (id, view) => {
    const entry = connected(getSession(id), view);
    if (entry) entry.opening = null;
  });
  listen('terminal:detach', (id, view) => {
    const s = getSession(id);
    if (matches(s, view)) detachViews(s, getPage(), view.viewId);
  });
  const responder = (s, view, seq) => {
    const entry = connected(s, view);
    if (entry && s.status !== 'exited' && s.replyView === view.viewId && Number.isSafeInteger(seq) && seq <= s.seq) return entry;
  };
  listen('terminal:packet-parsed', (id, view, seq) => {
    const s = getSession(id), entry = responder(s, view, seq);
    if (entry && seq > entry.replyAfter) s.gate.parsed(seq);
  });
  return (s, reply, data) => {
    const entry = responder(s, reply, reply.seq);
    if (!entry) return;
    if (reply.seq > entry.replyAfter) s.gate.input(data, reply);
    else if (entry.opening && reply.seq === entry.replyAfter) s.gate.input(data, reply, entry.opening);
  };
}

// A pane's plain shell. nativeHost: whether a native session holds the pane or is starting on it, its PTY already gone.
function registerTerminalIpc({
  handle, listen, findProject, getSession, hasSession, nativeHost = () => false, startTerminal, addTerminal, removeTerminal,
  confirmTerminalClose, confirmProjectRestart, forgetRestorePlan, disposeTerminal, restartPane, clearStartupError, broadcast,
  scheduleState, send, getActiveTerminal, setActiveTerminal, setActiveFileTree, getPage = () => undefined,
}) {
  handle('terminal:start', id => startTerminal(id));
  // start: the owner's 新建终端并分屏 (a shell at once, saved as the owner's own terminal, which never becomes a
  // conversation pane); false: a pane the orchestrator's CLI starts in. The project's first pane is always a conversation pane.
  handle('terminal:add', (id, start = true) => {
    if (typeof start !== 'boolean') throw new Error('无效的终端启动选项。');
    startTerminal?.assertAvailable?.();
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
    try { forgetRestorePlan(id); disposeTerminal(id); removeTerminal(id); clearStartupError(id); return true; }
    finally { broadcast(); } // A failed save can restore the pane record, but its shell has already stopped.
  });
  // One pane's restart, also each pane of 重启当前项目: its dispatched calls are kept.
  const restart = restartPane || (id => { forgetRestorePlan(id); disposeTerminal(id, { preserveCalls: true }); startTerminal(id); });
  handle('terminal:restart', async id => {
    if (!await confirmTerminalClose(id, '重启')) return false;
    await restart(id); return true;
  });
  // A split can open or a new session can take the same pane while the owner confirms 重启当前项目.
  handle('terminal:restartProject', async id => {
    const project = findProject(id);
    const panes = [project, ...(project.terminals || [])].map(({ id }) => ({ id, session: getSession(id) })).filter(pane => pane.session);
    if (!await confirmProjectRestart(id, panes.map(pane => pane.id))) return false;
    await Promise.all(panes.map(({ id, session }) => getSession(id) === session && restart(id))); return true;
  });
  const sendReply = registerTerminalViews({ handle, listen, findProject, getSession, getPage });
  // What the owner types in a shell reaches it as typed; whatever runs there is the owner's, never a tracked round.
  function writeTerminal(id, data, reply) {
    if (typeof data !== 'string' || data.length > 1024 * 1024) return;
    const s = getSession(id), response = isTerminalResponse(data);
    if (reply !== undefined && (!reply || !data || !response)) return;
    // A native session has no PTY to write to. The terminal view it replaced can still report focus or answer a query
    // on its way out (ConPTY turns focus reports on): those replies have nobody to reach. Keys typed there are refused.
    if (s ? s.nativeStructured : nativeHost(id)) {
      if (response) return;
      throw new Error('请使用原生会话输入框。');
    }
    if (!s || s.status === 'exited') return;
    if (reply) return sendReply(s, reply, data);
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

module.exports = { registerTerminalIpc, detachTerminalViews };
