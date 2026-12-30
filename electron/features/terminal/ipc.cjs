const { isTerminalResponse, snapshotCursorDeadlines } = require('../../terminal-input.cjs');

const MAX_TEXT = 1024 * 1024;
// How long a text may hold the keys typed after it, from the moment main hears of it: the only such limit, whatever it waits for.
const PASTE_WAIT_MS = 2000;
// Sizes kept at one place of the history, where nothing was printed between them.
const SIZES_AT_ONCE = 32;
const PASTE_START = '\x1b[200~', PASTE_END = '\x1b[201~';

function validTerminalInput(data) {
  if (typeof data !== 'string') return false;
  if (data.length <= MAX_TEXT) return true;
  // xterm adds these markers after terminal:paste has accepted the text.
  return data.length <= MAX_TEXT + PASTE_START.length + PASTE_END.length && data.startsWith(PASTE_START) && data.endsWith(PASTE_END);
}

const NOT_READY = '终端已变化或尚未就绪，请复制文字后手动粘贴。';
const pasteFailed = () => new Error(NOT_READY);

// The SSH channel can take keys before the first prompt, but never before its ready packet.
function acceptsInput({ status, terminal }) {
  return status !== 'exited' && (!terminal?.send || terminal.connected && !terminal.closed && !terminal.exited);
}

class PasteTooLong extends Error {
  constructor(s) {
    super(s.terminal?.send ? '粘贴的文字太长，SSH 一次最多能发送 1 MB，请分段手动粘贴。'
      : '粘贴的文字太长，终端一次最多能接收 1048576 个字符，请分段手动粘贴。');
  }
}

function checkText(s, text) {
  if (typeof text !== 'string') throw new Error('无效的文字。');
  if (text.length > MAX_TEXT) throw new PasteTooLong(s);
}

// One text, pasted or dictated, on its way to the shell. Only a view knows whether the program wants paste markers, so one view
// writes it, but the gate keeps its place among the keys of every view from now until it ends. promise: fulfilled once the shell
// has taken the text, rejected when it is over without that, whatever the cause.
// text: undefined while view still reads it, '' when it read none. taken: view has written it, and it may still wait in the gate.
function addPaste(s, pasteId, view, text, send) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const place = s.gate.reserve(PASTE_WAIT_MS, (written, error = pasteFailed()) => {
    s.pastes.delete(pasteId);
    s.heldPastes?.delete(pasteId);
    if (written) return resolve();
    if (paste.text !== '') paste.warn?.(error);
    reject(error);
  });
  const fail = error => s.gate.drop(place, error);
  // To the answering view. A text the window could not be told of is over: no later view may write what its owner was told had failed.
  const deliver = () => {
    paste.view = s.replyView;
    try {
      // A buffered read may already have changed the paste mode, including when another view takes over.
      s.flush();
      send({ sessionId: s.sessionId, text: paste.text, lineBreak: null, replyView: paste.view, pasteId });
    } catch (error) { fail(error); }
  };
  const paste = { view, text, taken: false, place, fail, deliver };
  (s.pastes ??= new Map()).set(pasteId, paste);
  return { paste, promise };
}

// The text of this number while it can still be written. The clock decides, also when a busy main has not run its timer yet.
function livePaste(s, pasteId) {
  s.gate.advance();
  return s.pastes?.get(pasteId);
}

// The reader hears the failure in the answer to hold. Until a receipt arrives, the session keeps just the warning,
// even across a gap between views. Only a successor needs a push.
function keepPasteWarnings(s, id, send) {
  const warnings = s.pasteWarnings = new Map();
  s.terminal?.onExit?.(() => {
    s.heldPastes?.clear();
    if (!s.views.size) warnings.clear();
  });
  s.tellWarnings = () => {
    if (!s.replyView && s.status === 'exited') { s.heldPastes?.clear(); return warnings.clear(); }
    for (const [pasteId, notice] of warnings) {
      if (notice.reading || s.views.has(notice.replyView)) continue;
      notice.replyView = s.replyView;
      if (!s.replyView) continue;
      try { send('terminal:paste', { id, sessionId: s.sessionId, pasteId, replyView: s.replyView, error: notice.error, text: '', lineBreak: null }); }
      catch { } // The warning still belongs to this session.
    }
  };
}

// View paste numbers grow monotonically per view (`viewId:N`); tracking the latest number keeps ended numbers spent in O(1) space.
function pasteSeq(viewId, pasteId) {
  if (!pasteId.startsWith(viewId + ':')) return null;
  const suffix = pasteId.slice(viewId.length + 1);
  if (!/^[1-9]\d*$/.test(suffix)) return null;
  const seq = Number(suffix);
  return Number.isSafeInteger(seq) ? seq : null;
}

function registerPaste({ handle, getSession, send, connected }) {
  let lastPaste = 0;
  const add = (id, s, pasteId, view, text) => addPaste(s, pasteId, view, text, packet => send('terminal:paste', { id, ...packet }));
  // Dictation. The request ends when its text reaches the shell, or fails once no view or session is left to write it or its time is up.
  handle('terminal:paste', (id, text, sessionId) => {
    const s = getSession(id);
    if (!s || s.sessionId !== sessionId || s.status === 'starting' || !acceptsInput(s)) throw pasteFailed();
    checkText(s, text);
    if (!text || !s.replyView) throw pasteFailed();
    const { paste, promise } = add(id, s, ++lastPaste, s.replyView, text);
    paste.deliver();
    return promise;
  });
  // A view is about to read a text to paste, numbered by the view; a number is good for one text, also once that is over.
  // true: the text is written. false: it is not, and never will be. Length and read errors carry their own messages.
  handle('terminal:hold', (id, view, pasteId) => {
    const s = getSession(id), entry = connected(s, view);
    if (!entry) return false;
    if (s.status !== 'exited') s.gate.advance(); // A number used again also ends what is out of time.
    else s.heldPastes?.clear();
    if (typeof pasteId !== 'string' || !pasteId || pasteId.length > 128 || s.heldPastes?.has(pasteId)) return false;
    const seq = pasteSeq(view.viewId, pasteId);
    if (seq !== null && seq <= (entry.lastPaste ?? 0)) return false;
    const warn = (error, reading) => {
      const replyView = s.views.get(view.viewId) === entry ? view.viewId : undefined;
      if (replyView && view.pasteErrors !== true) return;
      s.pasteWarnings.set(pasteId, { replyView, reading, error: error instanceof PasteTooLong ? error.message : NOT_READY });
      s.tellWarnings();
    };
    if (seq !== null) entry.lastPaste = seq;
    if (!acceptsInput(s)) { warn(); return false; }
    const { paste, promise } = add(id, s, pasteId, view.viewId);
    if (s.pastes.has(pasteId)) (s.heldPastes ??= new Set()).add(pasteId);
    paste.warn = error => warn(error, s.replyView || paste.text !== undefined ? undefined : paste.reading);
    return promise.then(() => true, error => {
      if (error instanceof PasteTooLong) throw error;
      // Only the reader can explain a local clipboard error.
      if (paste.readError) throw new Error(paste.readError);
      return false;
    });
  });
}

// The sizes the kept history was printed at, each from its place there on. What was trimmed away counts as the first one's.
function historySizes(s) {
  const first = s.sizes.findLastIndex(mark => mark.at <= s.trimmed);
  return s.sizes.slice(first).map((mark, index) => ({ ...mark, at: index && mark.at - s.trimmed }));
}

const sameSize = (a, b) => a.cols === b.cols && a.rows === b.rows;

// From here on the terminal has this size. Sizes with nothing printed between them all stay, in order: a terminal made smaller
// and larger again has lost the rows below its cursor, and a view drawing the history must lose them too. Of too many at one
// place, those that take the most away and the last stand for all.
function markSize(s, size) {
  s.size = size;
  s.sizes = historySizes(s); s.trimmed = 0;
  if (!sameSize(s.sizes.at(-1), size)) s.sizes.push({ at: s.bytes, ...size });
  const here = s.sizes.filter(mark => mark.at === s.bytes);
  if (here.length <= SIZES_AT_ONCE) return;
  const least = side => here.reduce((least, mark) => (mark[side] < least[side] ? mark : least));
  const kept = [least('rows'), least('cols'), here.at(-1)];
  s.sizes = s.sizes.filter(mark => mark.at < s.bytes || kept.includes(mark)).filter((mark, index, marks) => !index || !sameSize(mark, marks[index - 1]));
}

// Tells every view the size the terminal has. It comes in the order of the output and takes a number of it: a snapshot names the last it holds.
const tellSize = (s, id, send, extra) => send('terminal:size', { id, sessionId: s.sessionId, seq: ++s.seq, ...s.size, ...extra });

// Output waits in main for up to 16 ms. Both calls send it first: a view then reads its paste mode, or draws it at the old
// size, before the paste or the new size takes effect. false: not this session's shell, for a sync one that has ended, no size a
// shell takes, or a text whose place has ended.
// Every size taken is told to all views, the same one again too: one that missed it catches up. An ended shell has no PTY left, but its
// views go on alike.
function registerTerminalSync({ handle, getSession, send }) {
  const shellOf = id => { const s = getSession(id); return s && !s.nativeStructured ? s : null; };
  handle('terminal:sync', (id, sessionId, pasteId, text) => {
    const s = shellOf(id);
    if (!s || s.status === 'exited' || sessionId !== s.sessionId) return false;
    const paste = pasteId !== undefined && livePaste(s, pasteId);
    if (pasteId !== undefined) {
      if (!paste) return false;
      try { checkText(s, text); }
      catch (error) { if (error instanceof PasteTooLong) paste.fail(error); throw error; }
      paste.text = text;
    }
    s.flush();
    if (!paste) return true;
    if (!text) paste.fail();
    // Its view has left while it read the text: the answering one writes it.
    else if (!s.views.has(paste.view)) paste.deliver();
    return true;
  });
  handle('terminal:resize', (id, cols, rows, sessionId) => {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 500 || rows > 250) return false;
    const s = shellOf(id);
    if (!s || (sessionId !== undefined && sessionId !== s.sessionId)) return false;
    s.flush();
    // A size the terminal already has is told again and leaves the PTY alone: a resize makes a shell draw its prompt anew.
    if (s.status !== 'exited' && !sameSize(s.size, { cols, rows })) s.terminal.resize(cols, rows);
    markSize(s, { cols, rows });
    tellSize(s, id, send);
    return true;
  });
}

function matches(s, view) {
  return s && !s.nativeStructured && typeof view?.sessionId === 'string' && view.sessionId === s.sessionId
    && typeof view.viewId === 'string' && view.viewId.length > 0 && view.viewId.length <= 64;
}

function detachViews(s, page, viewId, reading) {
  if (!s.views) return;
  const { size } = s.views;
  for (const [id, entry] of s.views) if (entry.page === page && (!viewId || viewId === id)) s.views.delete(id);
  if (viewId && size === s.views.size) return;
  if (s.replyView && !s.views.has(s.replyView)) {
    s.replyView = s.views.keys().next().value;
    // A successor answers packets flushed from here on. Pending reads and older waits stay with the PTY.
    if (s.replyView) s.views.get(s.replyView).replyAfter = s.seq;
    // Text waiting behind a cursor question is written now.
    else s.gate.disconnect();
  }
  // An ordinary close can still tell us the clipboard was empty. A lost page cannot.
  if (!viewId) for (const notice of s.pasteWarnings.values()) {
    if (notice.reading?.page === page) notice.reading = undefined;
  }
  s.tellWarnings();
  for (const paste of s.pastes?.values() ?? []) {
    if (!viewId && paste.reading?.page === page) paste.reading = undefined;
    if (reading && paste.view === viewId && paste.text === undefined && !paste.taken) paste.reading = { page, viewId };
    // No view is left to write it.
    if (!s.replyView) paste.fail();
    // A view's writes arrive before it leaves, so it never wrote a text not taken yet. One it still reads stays until it has it.
    else if (!paste.taken && !s.views.has(paste.view) && paste.text !== undefined) paste.deliver();
  }
  if (s.views.size && s.views.size < size) s.sizeAgain();
}

function detachTerminalViews(sessions, page) {
  for (const s of sessions.values()) if (!s.nativeStructured) detachViews(s, page);
}

// Independent of the snapshot, also after exit. A closed reader may still finish its read. Only the assigned view
// can clear a warning, and only a live reader can give up its place with a clipboard error.
function pasteReceipt(s, view, entry, page) {
  if (typeof view.pasteId !== 'string') return;
  const notice = s.pasteWarnings?.get(view.pasteId);
  if (typeof view.empty === 'boolean') {
    if (notice?.reading?.viewId !== view.viewId || notice.reading.page !== page) return;
    notice.reading = undefined;
    if (view.empty) s.pasteWarnings.delete(view.pasteId);
    else s.tellWarnings();
    return;
  }
  if (!entry) return;
  if (view.readError === undefined) {
    if (notice?.replyView === view.viewId) s.pasteWarnings.delete(view.pasteId);
    return;
  }
  const paste = livePaste(s, view.pasteId);
  if (paste?.view === view.viewId && !paste.taken && typeof view.readError === 'string') {
    paste.readError = view.readError;
    paste.fail();
  }
}

function registerTerminalViews({ handle, listen, findProject, getSession, connected, getPage, send }) {
  const snapshot = s => ({ sessionId: s.sessionId, seq: s.seq, data: s.chunks.join(''), sizes: historySizes(s), ...s.size,
    ...(s.status === 'exited' && { exited: true }) });
  handle('terminal:attach', (id, view) => {
    findProject(id);
    const s = getSession(id);
    // Without a view this only reads the session's output: it joins nothing, so it answers and holds nothing.
    if (view === undefined && s && !s.nativeStructured) {
      s.flush();
      return snapshot(s);
    }
    if (!matches(s, view) || (s.views?.has(view.viewId) && !connected(s, view))) return { sessionId: null, seq: 0, data: '' };
    s.flush();
    // The map survives the last detach. Creating it spends the session's only chance to answer startup output.
    const first = !s.views, read = snapshot(s);
    if (first) {
      s.views = new Map();
      keepPasteWarnings(s, id, send);
      // For the views that stay when one leaves: the terminal may have kept a size only that one had room for, so each asks for its own again.
      s.sizeAgain = () => { try { s.flush(); tellSize(s, id, send, { again: true }); } catch { } }; // A window that cannot be told changes nothing.
    }
    s.replyView ??= view.viewId;
    if (!s.views.has(view.viewId)) {
      const opening = first ? snapshotCursorDeadlines(read.data, s.chunks, s.startupDeadlines, until => s.gate.waitForCursor(s.seq, until)) : null;
      s.startupDeadlines = null;
      s.views.set(view.viewId, { page: getPage(), replyAfter: s.seq, opening });
      s.tellWarnings();
    }
    return { ...read, first };
  });
  listen('terminal:parsed', (id, view) => {
    const s = getSession(id), entry = connected(s, view);
    if (matches(s, view) && view.pasteId !== undefined) return pasteReceipt(s, view, entry, getPage());
    if (!entry?.opening) return;
    entry.opening = null;
    if (s.gate.open) s.gate.parsed(entry.replyAfter);
  });
  listen('terminal:detach', (id, view) => {
    const s = getSession(id);
    if (matches(s, view)) detachViews(s, getPage(), view.viewId, view.reading === true);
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

// What reaches the shell: keys, the texts main keeps a place for, and the window's answers.
function registerTerminalInput({ listen, getSession, nativeHost, scheduleState, sendReply }) {
  // Observe successful writes in shell order, including keys held behind a paste or a cursor query.
  function noteTyping(s, data, scheduled = false) {
    const wasReady = s.ready && !s.inputDirty;
    // shell-ready can precede the first prompt. Until then, keys wait in the shell's line just as they do at a prompt.
    // After the first prompt, keys typed while a command runs belong to that command.
    if (/[\r\n\x03\x15]$/.test(data)) s.lineOpen = false;
    else if (s.ready || !s.promptSeen) s.lineOpen = true;
    s.inputDirty = s.ownerTyped = true; if (data.includes('\r') || data.includes('\n')) s.ready = false;
    if (wasReady && !scheduled) scheduleState();
  }
  // The one write of a text takes it, so no other view can write it again; an empty one gives it up. false: its place has ended, or
  // the shell did not take it.
  function writePaste(s, data, pasteId) {
    const paste = livePaste(s, pasteId);
    if (!paste || paste.taken) return false;
    if (!acceptsInput(s)) { paste.fail(); return false; }
    if (!data) { paste.fail(); return true; }
    // The server counts UTF-8 bytes after xterm has folded line endings and added any paste markers (writeShell).
    if (s.terminal?.send && Buffer.byteLength(data) > MAX_TEXT) { paste.fail(new PasteTooLong(s)); return false; }
    paste.taken = true;
    // A failure to schedule the prompt update must still fail the paste before any bytes reach the shell.
    const typing = !isTerminalResponse(data), scheduled = typing && s.ready && !s.inputDirty && !s.gate.open && s.gate.held[0] === paste.place;
    try { if (scheduled) scheduleState(); }
    catch (error) { paste.fail(); throw error; }
    return s.gate.fill(paste.place, data, typing ? () => noteTyping(s, data, scheduled) : undefined);
  }
  // What the owner types in a shell reaches it as typed; whatever runs there is the owner's, never a tracked round. false: refused.
  listen('terminal:write', (id, data, reply, sessionId, pasteId) => {
    if (!validTerminalInput(data) || (sessionId !== undefined && typeof sessionId !== 'string')) return false;
    const s = getSession(id);
    // Protocol syntax validates replies and keeps focus reports off the prompt. Only reply metadata grants priority.
    const protocol = isTerminalResponse(data);
    if (reply !== undefined && (pasteId !== undefined || !reply || !data || !protocol)) return false;
    // A native takeover replaces the PTY's session id. Refuse its old view's keys before checking that id.
    // Views tag their keys (even Ctrl+F3) and focus reports. Older untagged replies still go by protocol syntax. A text has failed with
    // the PTY, and its own answer tells of that.
    if (s ? s.nativeStructured : nativeHost(id)) {
      if (pasteId !== undefined || !data || reply || data === '\x1b[I' || data === '\x1b[O' || (sessionId === undefined && protocol)) return false;
      throw new Error('请使用原生会话输入框。');
    }
    if (!s || (sessionId !== undefined && sessionId !== s.sessionId)) return false;
    if (pasteId !== undefined) return writePaste(s, data, pasteId);
    if (!acceptsInput(s)) return false;
    if (reply) { sendReply(s, reply, data); return true; }
    const onWritten = protocol ? undefined : () => noteTyping(s, data);
    const written = s.gate.input(data, undefined, undefined, onWritten);
    if (written) onWritten?.();
    return written !== false;
  });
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
  const clearHeld = id => { getSession?.(id)?.heldPastes?.clear(); };
  handle('terminal:close', async id => {
    if (!await confirmTerminalClose(id, '关闭')) return false;
    try { clearHeld(id); forgetRestorePlan(id); disposeTerminal(id); removeTerminal(id); clearStartupError(id); return true; }
    finally { broadcast(); } // A failed save can restore the pane record, but its shell has already stopped.
  });
  // One pane's restart, also each pane of 重启当前项目: its dispatched calls are kept.
  const restart = restartPane || (id => { clearHeld(id); forgetRestorePlan(id); disposeTerminal(id, { preserveCalls: true }); startTerminal(id); });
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
  const connected = (s, view) => {
    const entry = matches(s, view) && s.views?.get(view.viewId);
    if (entry && entry.page === getPage()) return entry;
  };
  const sendReply = registerTerminalViews({ handle, listen, findProject, getSession, connected, getPage, send });
  registerTerminalInput({ listen, getSession, nativeHost, scheduleState, sendReply });
  registerTerminalSync({ handle, getSession, send });
  registerPaste({ handle, getSession, send, connected });
  listen('terminal:focus', (id, focused) => {
    if (hasSession(id) && focused) { setActiveTerminal(id); setActiveFileTree(null); return; }
    const active = getActiveTerminal();
    if (!active) return;
    if (active === id) { setActiveTerminal(null); return; }
    if (focused) return;
    let project;
    try { project = findProject?.(id); } catch { return; }
    if (project?.id === id && project.terminals?.some(item => item.id === active)) setActiveTerminal(null);
  });
}

module.exports = { registerTerminalIpc, detachTerminalViews };
