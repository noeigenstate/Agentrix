import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Terminal, type IBuffer, type IDisposable, type IEvent } from '@xterm/xterm';
import { fitTerminal } from './terminal-fit';
import type { PasteId, Result, TerminalPacket, TerminalPaste, TerminalReply, TerminalResize, TerminalView } from '../../shared/types';
import { createTerminalLinkProvider } from './terminal-links';
import { styleTerminal } from './terminal-styling';
import { terminalOptions, terminalTheme } from './terminal-theme';
import { gpuRenderer, setTerminalWeight, terminalRenderer, useTerminalRenderer } from './terminal-renderer';
import { terminalFontFamily } from './terminal-font';
import { tellRoom } from './terminal-shown.ts';
import { setTerminalWidths } from './terminal-widths.ts';
import '@xterm/xterm/css/xterm.css';
import { t } from '../../shared/i18n';
import { commandShortcut, isMac, isWindows } from '../../shared/platform';
import { FILE_POSITION } from '../../shared/file-position.ts';
import { leftToColumn } from '../../shared/column-focus.ts';

// The terminal text weight chosen in Settings, which App writes on the document; 400 when none is chosen.
const chosenWeight = () => Number(document.documentElement.dataset.terminalWeight) || Number(terminalOptions.fontWeight);

// Private parts of xterm 6: its signal for the owner's input, its list of writes, empty once all of them are parsed, and its cursor.
type Internals = { _core?: { coreService?: { onUserInput?: IEvent<void> }; _writeBuffer?: { _writeBuffer?: unknown[] }; buffer?: { x: number; y: number } } };

// How long the history may keep its pane from being fitted: a program can print without a pause, and xterm can lose a callback.
const REPLAY_WAIT_MS = 2000;
// How long the clipboard may take to be read.
const CLIPBOARD_WAIT_MS = 1000;

// xterm sends the owner's input and its own replies through onData alike. start() tells them apart; before it, all is the owner's.
function listenInput(terminal: Terminal, direct: (data: string) => void, reply: (data: string) => void) {
  let userInput = false, focusEvent: FocusEvent | undefined, typed: IDisposable | undefined;
  // Capture the actual DOM event before xterm handles it. currentTarget is cleared when dispatch ends.
  const captureFocus = (event: FocusEvent) => { focusEvent = event; };
  const textarea = terminal.textarea;
  // Keep keys working before attach and if xterm no longer exposes its user input signal.
  let input = terminal.onData(direct);
  const route = (data: string) => {
    const own = userInput || (focusEvent && focusEvent.currentTarget === textarea && data === (focusEvent.type === 'focus' ? '\x1b[I' : '\x1b[O'));
    userInput = false;
    (own ? direct : reply)(data);
  };
  return {
    start() {
      // Subscribe before onData: xterm 6 signals keys, paste, IME and mouse input just before the data.
      const core = (terminal as unknown as Internals)._core?.coreService;
      if (typeof core?.onUserInput !== 'function') return;
      typed = core.onUserInput(() => { userInput = true; });
      input.dispose(); input = terminal.onData(route);
      textarea?.addEventListener('focus', captureFocus, true);
      textarea?.addEventListener('blur', captureFocus, true);
    },
    dispose() {
      input.dispose(); typed?.dispose();
      textarea?.removeEventListener('focus', captureFocus, true);
      textarea?.removeEventListener('blur', captureFocus, true);
    },
  };
}

// Output in the order it came, through xterm's own write queue, and behind it what waits for it: a paste, a size.
// xterm calls back after all of a write's replies and before it parses the next write, but it can lose a callback. So the write
// before is also over once an empty one after it is, and everything is once xterm has nothing left to parse.
// parsed runs whenever nothing is left.
function outputQueue(terminal: Terminal, parsed: () => void) {
  type Step = { data?: string; reply?: TerminalReply; done?: () => void };
  const steps: (Step & { index: number })[] = [];
  let closed = false, added = 0;
  // Everything up to this step is parsed. What waited right behind it has its turn.
  const finish = (index: number) => {
    while (!closed && steps.length && (steps[0].index <= index || steps[0].data === undefined)) steps.shift()!.done?.();
    if (!closed && !steps.length) parsed();
  };
  const emptied = () => {
    if (steps.length && (terminal as unknown as Internals)._core?._writeBuffer?._writeBuffer?.length === 0) finish(steps.at(-1)!.index);
  };
  // A terminal without this signal reports nothing, so nothing is added to its output either.
  const signal = terminal.onWriteParsed?.(emptied);
  const add = (step: Step) => {
    if (closed) return;
    emptied();
    const index = ++added;
    if (steps.length && signal) terminal.write('', () => finish(index - 1));
    steps.push({ ...step, index });
    if (step.data === undefined) finish(0); else terminal.write(step.data, () => finish(index));
  };
  return {
    write: (data: string, reply?: TerminalReply, done?: () => void) => add({ data, reply, done }),
    // Behind the output that came before, and ahead of all that comes later.
    afterOutput: (run: () => void) => add({ done: run }),
    allParsed: () => !steps.length,
    // Of the packet being parsed. A promoted view may still have silent writes queued from its predecessor.
    reply: () => steps[0]?.reply,
    close() { closed = true; signal?.dispose(); },
  };
}

// The cells of a row whose line goes on in the next one: the last stays empty when the wide character due there had no room.
function rowCells(buffer: IBuffer, row: number, cols: number) {
  const last = buffer.getLine(row)?.getCell(cols - 1), next = buffer.getLine(row + 1)?.getCell(0);
  return next?.getWidth() === 2 && last?.getWidth() === 1 && !last.getChars() ? cols - 1 : cols;
}

// xterm 6 wraps the cursor's line anew at another width but leaves the cursor in its old column. ConPTY prints nothing on a resize: it
// asks xterm for the cursor and goes on from there. So the cursor is put back behind the text it stood behind.
function resizeTerminal(terminal: Terminal, cols: number, rows: number) {
  const buffer = terminal.buffer.active, cursor = (terminal as unknown as Internals)._core?.buffer;
  // Only these lines are wrapped anew.
  if (!cursor || cols === terminal.cols || buffer.type !== 'normal' || !terminal.options.reflowCursorLine) return terminal.resize(cols, rows);
  const at = buffer.baseY + buffer.cursorY;
  let row = at, cells = buffer.cursorX;
  while (row > 0 && buffer.getLine(row)?.isWrapped) cells += rowCells(buffer, --row, terminal.cols);
  // xterm gives no marker for a line it cannot mark (outside the buffer): the size is taken and the cursor left where xterm put it.
  const start = terminal.registerMarker(row - at);
  terminal.resize(cols, rows);
  if (!start) return;
  row = start.line;
  start.dispose();
  if (row < 0) return; // The line's start has left the history.
  for (; cells >= rowCells(buffer, row, cols) && buffer.getLine(row + 1)?.isWrapped; row++) cells -= rowCells(buffer, row, cols);
  // Behind a full row the cursor waits past its last cell, as after printing it.
  cursor.x = cells > cols ? cols - 1 : cells;
  cursor.y = Math.max(0, Math.min(row - buffer.baseY, rows - 1));
}

// Each part of the history is drawn at the size it was printed at, so it wraps as it did in the view that saw it live. A size
// nothing was printed at is taken too: it can have cost that view rows.
function drawHistory(terminal: Terminal, output: ReturnType<typeof outputQueue>, history: {
  data: string; cols?: number; rows?: number; sizes?: { at: number; cols: number; rows: number }[];
}, reply: TerminalReply | undefined, drawn: () => void) {
  const { data, cols, rows, sizes } = history, parts = sizes?.length ? sizes : [{ at: 0, cols, rows }];
  parts.forEach(({ at, cols, rows }, index) => {
    const last = index === parts.length - 1, part = data.slice(at, parts[index + 1]?.at);
    if (cols && rows) output.afterOutput(() => resizeTerminal(terminal, cols, rows));
    if (part || last) output.write(part, reply, last ? drawn : undefined);
  });
}

// The size a pane asks main for. mine: the one it asked for last, whatever size the terminal has by now. The same one is not asked for
// again, unless main refused it. know forgets it: the next fit asks whatever fits.
function paneSize(terminal: Terminal, request: (cols: number, rows: number) => Promise<boolean>) {
  let mine: { cols?: number; rows?: number } = {};
  const resize = async (cols: number, rows: number) => {
    if (cols === mine.cols && rows === mine.rows) return;
    const asked = mine = { cols, rows };
    // fitTerminal has wiped the rows on screen. They are drawn again while the new size waits.
    terminal.refresh(0, terminal.rows - 1);
    if (!await request(cols, rows) && mine === asked) mine = {};
  };
  return {
    know() { mine = {}; },
    fit: () => fitTerminal(Object.create(terminal, { cols: { value: mine.cols }, rows: { value: mine.rows }, resize: { value: resize } })),
  };
}

// settled fits the pane, or leaves that to the end of a panel's motion.
type Pane = { remote: boolean; visible: () => boolean; settled: () => void; report: (message: string) => void };

const valueOf = <T,>(result: Result<T>) => { if (!result.ok) throw new Error(result.error); return result.value; };

// The clipboard's text. Another program can keep the clipboard to itself, so a read that takes too long fails.
async function clipboardText() {
  let limit: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    limit = setTimeout(() => reject(new Error(t('剪贴板暂时不可用，请重试。'))), CLIPBOARD_WAIT_MS);
  });
  try { return valueOf(await Promise.race([window.agentrix.readClipboard(), late])); } finally { clearTimeout(limit); }
}

// A view receipt with a paste number concerns just that paste: the read, or the warning the view showed.
function pasteReceipt(id: string, view: TerminalView, pasteId: PasteId, result?: { readError: string } | { empty: boolean }) {
  const receipt = { ...view, pasteId, ...result };
  window.agentrix.terminalSnapshotParsed(id, receipt);
}

// Main answers the reader and pushes to a successor. A warning is acknowledged as soon as it is shown.
function pasteWarnings(id: string, view: TerminalView, failed: (error: unknown) => void) {
  const shown = new Set<PasteId>();
  return (pasteId: PasteId, error: unknown) => {
    if (shown.has(pasteId)) return;
    shown.add(pasteId);
    failed(error);
    pasteReceipt(id, view, pasteId);
  };
}

// Pastes the clipboard in its place among the keys, which main keeps for every view of the session, behind the output main has
// once the clipboard is read. A view that closes meanwhile still hands its text to main, for another view to write.
function clipboardPaste({ id, view, remote, paste, inOrder, closed, failed, warn }: {
  id: string; view: TerminalView; remote: boolean; paste: (text: string, pasteId: PasteId) => void;
  inOrder: (run: () => void) => void; closed: () => boolean; failed: (error: unknown) => void;
  warn: ReturnType<typeof pasteWarnings>;
}) {
  let pastes = 0;
  // Gives the text pasted, '' when there is none, and nothing when the paste was over before it came. A failure is told once.
  const pasteInPlace = async (read: () => Promise<string>) => {
    const pasteId = `${view.viewId}:${++pastes}`;
    // told: main has this paste's receipt from this view already (its warning or its read error); the view gives one at most.
    let over = false, empty = false, told = false;
    const reader = { ...view, pasteErrors: true };
    const end = (written: boolean, error?: unknown) => {
      if (!written && !empty && !closed()) { warn(pasteId, error ?? t('终端已变化或尚未就绪，请复制文字后手动粘贴。')); told = true; }
      over = true;
    };
    window.agentrix.holdTerminal(id, reader, pasteId).then(written => end(written), error => end(false, error));
    const giveUp = () => { if (!over) window.agentrix.writeTerminal(id, '', undefined, view.sessionId, pasteId); };
    try {
      const text = await read();
      empty = text === '';
      if (over) return;
      if (empty) over = true; // Main hears so below and ends it without a word to anyone.
      if (await window.agentrix.syncTerminal(id, view.sessionId, pasteId, text)) inOrder(() => { if (!over) paste(text, pasteId); });
      else giveUp();
      return text;
    } catch (error) {
      if (over) return;
      if (closed()) return giveUp();
      told = true;
      pasteReceipt(id, view, pasteId, { readError: error instanceof Error ? error.message : String(error) });
    } finally {
      // A last view that closed during the read still tells main whether there was anything to paste, unless it told main already.
      if (closed() && !told) pasteReceipt(id, view, pasteId, { empty });
    }
  };
  return async () => {
    if (closed() || await pasteInPlace(clipboardText) !== '' || !remote || closed()) return;
    // Over SSH the CLI cannot reach this computer's clipboard for a picture: it goes over as a file on that computer, and its path is
    // pasted once it is there, which Codex and Claude Code both take as an attached picture. No key waits for the way there.
    try {
      const file = valueOf(await window.agentrix.clipboardImage(id));
      if (file && !closed()) await pasteInPlace(async () => file + ' ');
    } catch (error) { failed(error); }
  };
}

// One view of a session, held together by three rules.
// Input: what the owner types, pastes and dictates goes to main at once, and main alone keeps it in the order it was made, for all
// views. A paste counts from its key on, so main hears of it before its text is read. A picture counts from when the server has it.
// Order: output, dictation and manual pastes take effect in the order they came, a manual paste once its text is read and main
// has sent the output it had by then. A paste sees the paste mode set by the output before it, never by later output.
// Size: output is parsed at the size the PTY had when it was printed. The terminal takes each size of the history before it
// draws that part, shown or hidden, and main hears nothing. Then only a shown pane is fitted, once the history is drawn or its
// time is up: it asks main for its size, and that is all. The terminal takes a size only when main tells it among the output,
// whichever view asked, shown or hidden. A pane shown again asks for its own anew, and so does each one left when another view
// leaves; no other size it is told makes it ask. A shell that has ended changes none of this.
function connectTerminal(terminal: Terminal, id: string, sessionId: string, pane: Pane) {
  const view = { sessionId, viewId: crypto.randomUUID() };
  // arrived: what comes while main reads the history, kept for after it. live: all of that is drawn, so the pane may be fitted.
  // hidden: the pane had no room when last asked to fit. pasting: the paste xterm is giving to onData.
  let disposed = false, live = false, hidden = false, lastSeq = 0, pasting: PasteId | undefined;
  let arrived: (() => void)[] | null = [], deadline: ReturnType<typeof setTimeout> | undefined, again: ReturnType<typeof setTimeout> | undefined;
  const goLive = () => { live = true; clearTimeout(deadline); pane.settled(); };
  const drained = () => { if (!live && !arrived && output.allParsed()) goLive(); };
  const failed = (error: unknown) => { if (!disposed) pane.report(error instanceof Error ? error.message : String(error)); };
  const output = outputQueue(terminal, drained), warn = pasteWarnings(id, view, failed);
  const size = paneSize(terminal, async (cols, rows) => {
    try { return await window.agentrix.resizeTerminal(id, cols, rows, sessionId); } catch (error) { failed(error); return false; }
  });
  const arrive = (run: () => void) => { if (arrived) arrived.push(run); else run(); };
  const inOrder = (run: () => void) => arrive(() => output.afterOutput(run));
  const type = (data: string) => window.agentrix.writeTerminal(id, data, undefined, sessionId, pasting);
  const pasteAs = (pasteId: PasteId, run: () => void) => { pasting = pasteId; try { run(); } finally { pasting = undefined; } };
  const input = listenInput(terminal, type, data => { const reply = output.reply(); if (reply) window.agentrix.writeTerminal(id, data, reply); });
  const apply = (packet: TerminalPacket) => {
    if (packet.seq <= lastSeq) return;
    lastSeq = packet.seq;
    const reply = packet.replyView === view.viewId ? { ...view, seq: packet.seq, needsAck: packet.needsAck } : undefined;
    output.write(packet.data, reply, () => { if (reply?.needsAck) window.agentrix.terminalPacketParsed(id, view, reply.seq); });
  };
  const takeSize = (packet: TerminalResize) => {
    if (packet.seq <= lastSeq) return;
    lastSeq = packet.seq;
    output.afterOutput(() => resizeTerminal(terminal, packet.cols, packet.rows));
    // While the history is still being drawn the pane asks once it is.
    if (packet.again) { size.know(); if (live) pane.settled(); }
  };
  const own = (packet: { id: string; sessionId: string | null }) => packet.id === id && packet.sessionId === sessionId;
  // The bridge hands this pane its own session's packets alone; own() still guards a bridge that does not filter.
  const only = { id, sessionId };
  // Subscribe before attach. Main can flush live packets into both this queue and the end of the snapshot.
  const unsubscribe = window.agentrix.onTerminalData(packet => { if (own(packet)) arrive(() => apply(packet)); }, only);
  const stopSizes = window.agentrix.onTerminalSize?.(packet => { if (own(packet)) arrive(() => takeSize(packet)); }, only);
  // Dictation, and a paste whose view has left, name the session's answering view, which can be this one as soon as main has attached it.
  const stopPastes = window.agentrix.onTerminalPaste((packet: TerminalPaste & { error?: string }) => {
    const { text, lineBreak, pasteId, error } = packet;
    if (disposed || !own(packet) || packet.replyView !== view.viewId) return;
    if (error) return warn(pasteId, t(error));
    if (text) inOrder(() => pasteAs(pasteId, () => {
      if (lineBreak) terminal.input(text.replace(/\r\n?|\n/g, lineBreak), true);
      else terminal.paste(text);
    }));
  }, only);
  const disconnect = (pageHide?: Event) => {
    if (disposed) return;
    disposed = true; live = false; clearTimeout(deadline); clearTimeout(again); output.close(); unsubscribe(); stopSizes?.(); stopPastes(); input.dispose();
    window.removeEventListener?.('pagehide', disconnect);
    const leaving = { ...view, reading: !pageHide };
    window.agentrix.detachTerminal?.(id, leaving);
  };
  const paste = clipboardPaste({ id, view, remote: pane.remote, inOrder, closed: () => disposed, failed, warn,
    paste: (text, pasteId) => pasteAs(pasteId, () => terminal.paste(text)) });
  // Fits the pane; false when the fit is still to come, which calls settled again.
  const fit = () => {
    if (!pane.visible()) { hidden = true; return true; }
    if (arrived) { fitTerminal(terminal); return true; } // Nothing is drawn yet.
    if (!live) return false;
    // Shown again, the pane is fitted a turn later, if it still shows by then.
    if (hidden) { hidden = false; size.know(); clearTimeout(again); again = setTimeout(pane.settled); return false; }
    size.fit();
    return true;
  };
  // Reloading the window can discard the page without unmounting React.
  window.addEventListener?.('pagehide', disconnect);
  window.agentrix.attachTerminal(id, view).then(result => {
    if (disposed) return;
    if (!result.ok) { disconnect(); pane.report(result.error); return; }
    if (result.value.sessionId !== sessionId) { disconnect(); return; }
    input.start();
    const { seq, first } = result.value;
    lastSeq = seq; size.know(); // The pane asks for its size as it joins, also the one the terminal has: main keeps that one from the PTY.
    drawHistory(terminal, output, result.value, first ? { ...view, seq } : undefined, () => { if (first) window.agentrix.terminalSnapshotParsed?.(id, view); });
    for (const run of arrived!) run();
    arrived = null; deadline = setTimeout(goLive, REPLAY_WAIT_MS); drained();
  }).catch(error => { if (!disposed) { disconnect(); pane.report(String(error)); } });
  return { fit, disconnect, paste };
}

const MENU_EDGE = 8;

// The open context menu: held inside the window at its own measured size, its first usable item focused. The arrows, Home and End move between its items;
// Escape and Tab close it and give the focus back (refocus), a press outside only closes it. The keys are taken on their way down, before xterm, so none reaches the program.
function useContextMenu(at: { x: number; y: number } | null, box: RefObject<HTMLDivElement | null>, close: (refocus: boolean) => void) {
  useLayoutEffect(() => {
    const menu = box.current;
    if (!at || !menu) return;
    // The layout size: the opening animation scales what getBoundingClientRect reads.
    menu.style.left = `${Math.max(MENU_EDGE, Math.min(at.x, window.innerWidth - menu.offsetWidth - MENU_EDGE))}px`;
    menu.style.top = `${Math.max(MENU_EDGE, Math.min(at.y, window.innerHeight - menu.offsetHeight - MENU_EDGE))}px`;
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [at]);
  useEffect(() => {
    if (!at) return;
    const dismiss = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) close(false); };
    const keys = (event: KeyboardEvent) => {
      const closes = event.key === 'Escape' || event.key === 'Tab';
      const items = [...box.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []], index = items.indexOf(document.activeElement as HTMLButtonElement);
      const target = ({ ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 } as Record<string, number>)[event.key];
      if (!closes && (target === undefined || !items.length)) return;
      event.preventDefault(); event.stopPropagation();
      if (closes) close(true); else items[(target + items.length) % items.length].focus();
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', keys, true);
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', keys, true); };
  }, [at]);
}

export function TerminalPane({ id, sessionId, fontSize, onError, focused, onOpenLink, remote = false, shown = true }: {
  id: string; sessionId: string | null; fontSize: number; focused: boolean; onError: (message: string) => void;
  onOpenLink: (id: string, target: string) => void;
  remote?: boolean;
  // Whether the pane has room as it opens; it finds out by itself afterwards. One opened hidden takes no GPU context until it shows.
  shown?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const connection = useRef<ReturnType<typeof connectTerminal> | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; selection: string } | null>(null);
  const gpu = useRef<ReturnType<typeof gpuRenderer> | null>(null);
  const renderer = useTerminalRenderer();
  const menuRef = useRef<HTMLDivElement>(null);
  const report = useRef(onError);
  report.current = onError;
  const openLink = useRef(onOpenLink);
  openLink.current = onOpenLink;
  const copy = async (text: string) => { const result = await window.agentrix.copy(text); if (!result.ok) report.current(result.error); return result.ok; };
  const copyAll = () => {
    const terminal = term.current;
    if (!terminal) return;
    const buffer = terminal.buffer.active;
    const rows: string[] = [];
    for (let index = 0; index < buffer.length; index++) {
      const line = buffer.getLine(index);
      if (!line) continue;
      // Keep spaces at a soft wrap; trimming every visual row changes commands.
      const wraps = buffer.getLine(index + 1)?.isWrapped, text = line.translateToString(!wraps, 0, wraps ? rowCells(buffer, index, terminal.cols) : undefined);
      if (line.isWrapped && rows.length) rows[rows.length - 1] += text;
      else rows.push(text);
    }
    void copy(rows.join('\n').trimEnd());
  };
  useContextMenu(menu, menuRef, refocus => { setMenu(null); if (refocus) term.current?.focus(); });

  useEffect(() => {
    if (!host.current || !sessionId) return;
    const activateLink = (event: MouseEvent, target: string) => {
      if (!(isMac ? event.metaKey : event.ctrlKey) || event.button !== 0) return;
      // xterm activates links on mouseup. Let that event reach its document
      // selection listener so opening a preview cannot leave a drag running.
      event.preventDefault();
      openLink.current(id, target);
    };
    const hoverLink = (_event: MouseEvent, target: string) => { if (host.current) host.current.title = `${isMac ? t('⌘ + 点按打开链接') : t('Ctrl + 鼠标左键打开链接')}\n${target}`; };
    const leaveLink = () => { if (host.current) host.current.removeAttribute('title'); };
    const terminal = new Terminal({
      fontFamily: document.documentElement.dataset.terminalFontFamily || terminalFontFamily(),
      fontSize, lineHeight: 1.3, ...terminalOptions, scrollback: 3000,
      cursorBlink: true, cursorStyle: 'bar',
      // Decorations (the heading and bullet styling) are still an experimental part of xterm's API.
      allowProposedApi: true, allowTransparency: true,
      // Bundled ConPTY reflows the prompt on resize; the cursor line must follow
      // that reflow too, or later output can overwrite old prompt characters.
      // A shell over SSH clears the rows its prompt had and prints it again, so there they must stay as they were.
      reflowCursorLine: !remote,
      linkHandler: { activate: (event, target) => {
        const value = target.trim();
        if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^(?:(?:https?|file):\/\/|[a-z]:[\\/])/i.test(value) && !FILE_POSITION.test(value)) return;
        activateLink(event, target);
      },
        hover: hoverLink, leave: leaveLink, allowNonHttpProtocols: true },
      theme: terminalTheme(),
    });
    setTerminalWidths(terminal);
    setTerminalWeight(terminal, chosenWeight());
    // Before open(): with the GPU renderer chosen, open() starts on it. Opened first, xterm built the DOM renderer only to replace it, and its
    // letter measuring forced the window's layout four times, most of the first shell's 130 ms frame.
    gpu.current = gpuRenderer(terminal, shown); gpu.current.set(terminalRenderer() === 'gpu');
    terminal.open(host.current);
    // node-pty uses its bundled modern ConPTY, including on Windows 10.
    // 21376 is xterm's capability threshold for VT wrapping and reflow.
    if (!remote && isWindows) terminal.options.windowsPty = { backend: 'conpty', buildNumber: 21376 };
    const links = terminal.registerLinkProvider(createTerminalLinkProvider(terminal, activateLink, hoverLink, leaveLink));
    const styling = styleTerminal(terminal);
    let fontFrame = 0;
    const fontObserver = new MutationObserver(records => {
      if (records.some(record => record.attributeName === 'data-terminal-weight')) setTerminalWeight(terminal, chosenWeight());
      if (records.some(record => record.attributeName === 'data-terminal-font-family')) {
        terminal.options.fontFamily = document.documentElement.dataset.terminalFontFamily || terminal.options.fontFamily;
        cancelAnimationFrame(fontFrame); fontFrame = requestAnimationFrame(() => { view.fit(); });
      }
    });
    fontObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-terminal-weight', 'data-terminal-font-family'] });
    term.current = terminal;
    const contextMenu = (event: MouseEvent) => {
      event.preventDefault();
      setMenu({ x: event.clientX, y: event.clientY, selection: terminal.getSelection() });
    };
    terminal.element?.addEventListener('contextmenu', contextMenu);
    let disposed = false;
    // Asked before each fit: the renderer hears it first, as the pane is fitted to that renderer's cells.
    const visible = () => {
      if (disposed) return false;
      const room = !!host.current && host.current.clientWidth > 20 && host.current.clientHeight > 20;
      tellRoom(terminal, room);
      return room;
    };
    const view = connectTerminal(terminal, id, sessionId, { remote, visible, settled: () => settled(), report: message => report.current(message) });
    connection.current = view;
    const selection = terminal.onSelectionChange(() => { if (host.current) host.current.dataset.hasSelection = String(terminal.hasSelection()); });
    // Ctrl+C is still held after it copied: the selection may be gone, and its repeats must not interrupt the program.
    let copyHeld = false;
    terminal.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown') return true;
      if (event.repeat && copyHeld && event.code === 'KeyC') { event.preventDefault(); return false; }
      copyHeld = false;
      if (!event.isComposing && event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        // xterm's legacy Enter mapping drops Shift. ConPTY needs native key
        // records; Linux and macOS TUIs understand the modified Enter CSI-u sequence.
        terminal.input(remote || !isWindows ? '\x1b[13;2u' : '\x1b[13;28;13;1;16;1_\x1b[13;28;13;0;16;1_', true);
        return false;
      }
      // macOS: ⌘C copies, ⌘V pastes and ⌘A selects all; Control keys all go to the program (Control+C interrupts).
      const commandKey = isMac ? event.metaKey && !event.ctrlKey && !event.altKey : event.ctrlKey && !event.altKey;
      const copyKey = commandKey && event.code === 'KeyC' && (isMac || event.shiftKey || terminal.hasSelection());
      const pasteKey = (commandKey && event.code === 'KeyV') || (!isMac && event.shiftKey && event.code === 'Insert');
      const selectKey = event.code === 'KeyA' && (isMac ? commandKey : event.ctrlKey && event.shiftKey);
      // Ctrl+C without a selection still interrupts the command.
      if (!copyKey && !pasteKey && !selectKey) return true;
      event.preventDefault();
      if (copyKey) {
        const selection = terminal.getSelection();
        // Copied by plain Ctrl+C, the selection goes, so the next Ctrl+C interrupts; one made meanwhile stays.
        const clears = copyHeld = !isMac && !event.shiftKey;
        if (selection) void copy(selection).then(copied => { if (copied && clears && !disposed && terminal.getSelection() === selection) terminal.clearSelection?.(); });
      } else if (pasteKey) void view.paste();
      else terminal.selectAll();
      return false;
    });
    const focusIn = () => window.agentrix.terminalFocus(id, true);
    const focusOut = () => window.agentrix.terminalFocus(id, false);
    terminal.textarea?.addEventListener('focus', focusIn);
    terminal.textarea?.addEventListener('blur', focusOut);
    const resize = () => {
      try { return view.fit(); } catch { return true; /* A hidden panel will be fitted when shown. */ }
    };
    // Transitions change the size every frame. xterm and ConPTY each reflow long lines on resize, and
    // a shrink-then-grow that nets out to the same size leaves ConPTY untouched while xterm has
    // reflowed twice; later output then lands beside stale characters. Both sides therefore reflow
    // once, at the settled size. data-fit-pending marks the short window before that happens.
    let settle = 0;
    // Expanding or collapsing a project moves its panel at the final size while the shell carries data-focus-motion.
    // A fit in flight makes the CLI redraw mid-animation, so the pane fits once when the marker clears.
    let motion: MutationObserver | undefined;
    const settled = () => {
      const shell = host.current?.closest('[data-focus-motion]');
      if (!shell) { if (resize()) host.current?.removeAttribute('data-fit-pending'); return; }
      if (motion) return;
      motion = new MutationObserver(() => {
        if (shell.hasAttribute('data-focus-motion')) return;
        motion?.disconnect(); motion = undefined; settled();
      });
      motion.observe(shell, { attributes: true, attributeFilter: ['data-focus-motion'] });
    };
    const observer = new ResizeObserver(() => {
      clearTimeout(settle); host.current?.setAttribute('data-fit-pending', '');
      settle = window.setTimeout(settled, 80);
    });
    observer.observe(host.current);
    const frame = requestAnimationFrame(resize);
    return () => {
      disposed = true;
      view.disconnect(); connection.current = null; selection.dispose(); links.dispose(); styling.dispose();
      fontObserver.disconnect(); observer.disconnect(); motion?.disconnect(); cancelAnimationFrame(frame); cancelAnimationFrame(fontFrame); clearTimeout(settle);
      terminal.textarea?.removeEventListener('focus', focusIn); terminal.textarea?.removeEventListener('blur', focusOut); focusOut();
      terminal.element?.removeEventListener('contextmenu', contextMenu);
      // The terminal first: a GPU renderer released from an open one builds the DOM renderer in its place.
      terminal.dispose(); term.current = null;
      gpu.current?.dispose(); gpu.current = null;
    };
  }, [id, sessionId]);

  // The GPU renderer, unless the compatible one is chosen in Settings.
  useEffect(() => { gpu.current?.set(renderer === 'gpu'); }, [renderer]);

  useEffect(() => {
    const terminal = term.current;
    // A new terminal already has this size and is fitted on its first frame; reading the host's width here forced the window's layout.
    if (!terminal || terminal.options.fontSize === fontSize) return;
    terminal.options.fontSize = fontSize;
    connection.current?.fit();
  }, [fontSize]);
  const opened = useRef<boolean | null>(null);
  useEffect(() => {
    const before = opened.current;
    opened.current = focused;
    if (focused && sessionId) {
      const frame = requestAnimationFrame(() => {
        if (!term.current || leftToColumn(before)) return;
        // ResizeObserver fits after reveal settles; fitting while xterm is still paused can leave its viewport a row behind.
        // Selecting a split through its controls, or with the press that opened its menu, must leave the keyboard there.
        if (!menuRef.current && !host.current?.closest('.terminal-split')?.contains(document.activeElement)) term.current.focus();
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [focused, sessionId]);
  const action = (callback: () => void) => { callback(); setMenu(null); term.current?.focus(); };
  return <><div className="terminal-host" ref={host} aria-label={t('项目终端')} />
    {menu && createPortal(<div ref={menuRef} className="dropdown terminal-context-menu" role="menu" aria-label={t('终端操作')} style={{ left: menu.x, top: menu.y }}>
    <button role="menuitem" disabled={!menu.selection} onClick={() => action(() => { void copy(menu.selection); })}>{t('复制')}<span>{commandShortcut('C')}</span></button>
    <button role="menuitem" onClick={() => action(copyAll)}>{t('复制全部终端文字')}</button>
    <button role="menuitem" onClick={() => action(() => term.current?.selectAll())}>{t('全选')}<span>{commandShortcut(isMac ? 'A' : 'Shift+A')}</span></button>
    <div className="menu-divider" role="separator" />
    <button role="menuitem" onClick={() => action(() => { void connection.current?.paste(); })}>{t('粘贴')}<span>{commandShortcut('V')}</span></button>
  </div>, document.body)}</>;
}
