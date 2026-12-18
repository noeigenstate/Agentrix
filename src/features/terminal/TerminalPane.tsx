import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Terminal, type IDisposable, type IEvent } from '@xterm/xterm';
import { fitTerminal } from './terminal-fit';
import type { TerminalPacket, TerminalReply } from '../../shared/types';
import { createTerminalLinkProvider } from './terminal-links';
import { styleTerminal } from './terminal-styling';
import { terminalOptions, terminalTheme } from './terminal-theme';
import { gpuRenderer, setTerminalWeight, terminalRenderer, useTerminalRenderer } from './terminal-renderer';
import { terminalFontFamily } from './terminal-font';
import '@xterm/xterm/css/xterm.css';
import { t } from '../../shared/i18n';
import { commandShortcut, isMac, isWindows } from '../../shared/platform';

// A file name with its line (and column), README.md:10, is a file and not a protocol; javascript:, data: and the like stay refused.
// The rule of src/features/reading/reading-paths.ts and electron/terminal-links.cjs, written alike.
const FILE_POSITION = /^(?!(?:javascript|vbscript|data|blob|about|file):)[\w.-]+:\d+(?::\d+)?$/i;

// The terminal text weight chosen in Settings, which App writes on the document; 400 when none is chosen.
const chosenWeight = () => Number(document.documentElement.dataset.terminalWeight) || Number(terminalOptions.fontWeight);

type InputEvents = { _core?: { coreService?: { onUserInput?: IEvent<void> } } };

function connectTerminal(terminal: Terminal, id: string, sessionId: string, report: (message: string) => void) {
  const view = { sessionId, viewId: crypto.randomUUID() };
  let disposed = false, userInput = false, lastSeq = 0;
  let typed: IDisposable | undefined, focusEvent: FocusEvent | undefined;
  let queued: TerminalPacket[] | null = [];
  const parsing: (TerminalReply | undefined)[] = [];
  // Capture the actual DOM event before xterm handles it. currentTarget is cleared when dispatch ends.
  const captureFocus = (event: FocusEvent) => { focusEvent = event; };
  const textarea = terminal.textarea;
  // Keep keys working before attach and if xterm no longer exposes its user input signal.
  const directInput = (data: string) => window.agentrix.writeTerminal(id, data);
  let input = terminal.onData(directInput);
  const routeInput = (data: string) => {
    const direct = userInput || (focusEvent && focusEvent.currentTarget === textarea && data === (focusEvent.type === 'focus' ? '\x1b[I' : '\x1b[O'));
    userInput = false;
    if (direct) directInput(data);
    else if (parsing[0]) window.agentrix.writeTerminal(id, data, parsing[0]);
  };
  // xterm invokes each callback after all that packet's replies and before parsing the next write.
  // A promoted view may still have silent writes queued from its predecessor.
  const write = (data: string, reply?: TerminalReply, opening = false) => {
    parsing.push(reply);
    terminal.write(data, () => {
      parsing.shift();
      if (disposed) return;
      if (opening) window.agentrix.terminalSnapshotParsed?.(id, view);
      else if (reply?.needsAck) window.agentrix.terminalPacketParsed(id, view, reply.seq);
    });
  };
  const apply = (packet: TerminalPacket) => {
    if (packet.seq <= lastSeq) return;
    lastSeq = packet.seq;
    write(packet.data, packet.replyView === view.viewId ? { ...view, seq: packet.seq, needsAck: packet.needsAck } : undefined);
  };
  // Subscribe before attach. Main can flush live packets into both this queue and the end of the snapshot.
  const unsubscribe = window.agentrix.onTerminalData(packet => {
    if (packet.id !== id || packet.sessionId !== sessionId || disposed) return;
    if (queued) queued.push(packet); else apply(packet);
  });
  const disconnect = () => {
    if (disposed) return;
    disposed = true; queued = null; unsubscribe();
    window.removeEventListener?.('pagehide', disconnect);
    input.dispose(); typed?.dispose();
    textarea?.removeEventListener('focus', captureFocus, true);
    textarea?.removeEventListener('blur', captureFocus, true);
    window.agentrix.detachTerminal?.(id, view);
  };
  // Reloading the window can discard the page without unmounting React.
  window.addEventListener?.('pagehide', disconnect);
  window.agentrix.attachTerminal(id, view).then(result => {
    if (!queued) return;
    if (!result.ok) { disconnect(); report(result.error); return; }
    if (result.value.sessionId !== sessionId) { disconnect(); return; }
    // Subscribe before onData: xterm 6 signals keys, paste, IME and mouse input just before the data.
    const core = (terminal as unknown as InputEvents)._core?.coreService;
    if (typeof core?.onUserInput === 'function') {
      typed = core.onUserInput(() => { userInput = true; });
      input.dispose(); input = terminal.onData(routeInput);
      textarea?.addEventListener('focus', captureFocus, true);
      textarea?.addEventListener('blur', captureFocus, true);
    }
    lastSeq = result.value.seq;
    write(result.value.data, result.value.first ? { ...view, seq: lastSeq } : undefined, result.value.first);
    for (const packet of queued) apply(packet);
    queued = null;
  }).catch(error => { if (!disposed) { disconnect(); report(String(error)); } });
  return disconnect;
}

export function TerminalPane({ id, sessionId, fontSize, onError, focused, onOpenLink, remote = false }: {
  id: string; sessionId: string | null; fontSize: number; focused: boolean; onError: (message: string) => void;
  onOpenLink: (id: string, target: string) => void;
  remote?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; selection: string } | null>(null);
  const gpu = useRef<ReturnType<typeof gpuRenderer> | null>(null);
  const renderer = useTerminalRenderer();
  const menuRef = useRef<HTMLDivElement>(null);
  const report = useRef(onError);
  report.current = onError;
  const openLink = useRef(onOpenLink);
  openLink.current = onOpenLink;
  const copy = async (text: string) => { const result = await window.agentrix.copy(text); if (!result.ok) report.current(result.error); };
  const paste = async () => {
    const terminal = term.current;
    const result = await window.agentrix.readClipboard();
    if (!result.ok) { report.current(result.error); return; }
    if (terminal && terminal === term.current && result.value) { terminal.paste(result.value); return; }
    // Over SSH the CLI cannot reach this computer's clipboard for a picture: it goes over as a file on that computer,
    // and its path is pasted instead, which Codex and Claude Code both take as an attached picture.
    if (!remote) return;
    const image = await window.agentrix.clipboardImage(id);
    if (!image.ok) { report.current(image.error); return; }
    if (terminal && terminal === term.current && image.value) terminal.paste(image.value + ' ');
  };
  const copyAll = () => {
    const terminal = term.current;
    if (!terminal) return;
    const buffer = terminal.buffer.active;
    const rows: string[] = [];
    for (let index = 0; index < buffer.length; index++) {
      const line = buffer.getLine(index);
      if (!line) continue;
      // Keep spaces at a soft wrap; trimming every visual row changes commands.
      const text = line.translateToString(!buffer.getLine(index + 1)?.isWrapped);
      if (line.isWrapped && rows.length) rows[rows.length - 1] += text;
      else rows.push(text);
    }
    void copy(rows.join('\n').trimEnd());
  };
  useEffect(() => {
    if (!menu) return;
    const dismiss = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenu(null); };
    // Escape closes the menu and is the menu's alone: taken on its way down, before xterm, which holds the focus, sends it to the program.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation(); setMenu(null); term.current?.focus();
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape, true);
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', escape, true); };
  }, [menu]);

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
      reflowCursorLine: !remote,
      linkHandler: { activate: (event, target) => {
        const value = target.trim();
        if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^(?:(?:https?|file):\/\/|[a-z]:[\\/])/i.test(value) && !FILE_POSITION.test(value)) return;
        activateLink(event, target);
      },
        hover: hoverLink, leave: leaveLink, allowNonHttpProtocols: true },
      theme: terminalTheme(),
    });
    setTerminalWeight(terminal, chosenWeight());
    // Before open(): with the GPU renderer chosen, open() starts on it. Opened first, xterm built the DOM renderer only to replace it, and its
    // letter measuring forced the window's layout four times, most of the first shell's 130 ms frame.
    gpu.current = gpuRenderer(terminal); gpu.current.set(terminalRenderer() === 'gpu');
    terminal.open(host.current);
    // node-pty uses its bundled modern ConPTY, including on Windows 10.
    // 21376 is xterm's capability threshold for VT wrapping and reflow.
    if (!remote && isWindows) terminal.options.windowsPty = { backend: 'conpty', buildNumber: 21376 };
    const links = terminal.registerLinkProvider(createTerminalLinkProvider(terminal, activateLink, hoverLink, leaveLink));
    const styling = styleTerminal(terminal);
    const fontObserver = new MutationObserver(records => {
      if (records.some(record => record.attributeName === 'data-terminal-weight')) setTerminalWeight(terminal, chosenWeight());
      if (records.some(record => record.attributeName === 'data-terminal-font-family')) {
        terminal.options.fontFamily = document.documentElement.dataset.terminalFontFamily || terminal.options.fontFamily;
        requestAnimationFrame(() => { if (term.current === terminal && host.current?.clientWidth) fitTerminal(terminal); });
      }
    });
    fontObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-terminal-weight', 'data-terminal-font-family'] });
    term.current = terminal;
    const contextMenu = (event: MouseEvent) => {
      event.preventDefault();
      setMenu({ x: Math.max(8, Math.min(event.clientX, window.innerWidth - 230)), y: Math.max(8, Math.min(event.clientY, window.innerHeight - 180)), selection: terminal.getSelection() });
    };
    terminal.element?.addEventListener('contextmenu', contextMenu);
    let disposed = false;
    const disconnect = connectTerminal(terminal, id, sessionId, message => report.current(message));
    // Dictation. Where the program would take a pasted line break as Enter, the
    // main process names the key that starts a new line instead, and the text is typed with it.
    const offPaste = window.agentrix.onTerminalPaste(packet => {
      if (disposed || packet.id !== id || packet.sessionId !== sessionId) return;
      if (packet.lineBreak) terminal.input(packet.text.replace(/\r\n?|\n/g, packet.lineBreak), true);
      else terminal.paste(packet.text);
    });
    const selection = terminal.onSelectionChange(() => { if (host.current) host.current.dataset.hasSelection = String(terminal.hasSelection()); });
    const resized = terminal.onResize(({ cols, rows }) => window.agentrix.resizeTerminal(id, cols, rows));
    terminal.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown') return true;
      if (!event.isComposing && event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        // xterm's legacy Enter mapping drops Shift. ConPTY needs native key
        // records; Linux and macOS TUIs understand the modified Enter CSI-u sequence.
        window.agentrix.writeTerminal(id, remote || !isWindows ? '\x1b[13;2u' : '\x1b[13;28;13;1;16;1_\x1b[13;28;13;0;16;1_');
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
        if (selection) void copy(selection);
      } else if (pasteKey) void paste();
      else terminal.selectAll();
      return false;
    });
    const focusIn = () => window.agentrix.terminalFocus(id, true);
    const focusOut = () => window.agentrix.terminalFocus(id, false);
    terminal.textarea?.addEventListener('focus', focusIn);
    terminal.textarea?.addEventListener('blur', focusOut);
    const resize = () => {
      if (!disposed && host.current && host.current.clientWidth > 20 && host.current.clientHeight > 20) {
        try { fitTerminal(terminal); } catch { /* A hidden panel will be fitted when shown. */ }
      }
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
      if (!shell) { host.current?.removeAttribute('data-fit-pending'); resize(); return; }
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
      disconnect(); offPaste(); selection.dispose(); resized.dispose(); links.dispose(); styling.dispose();
      fontObserver.disconnect(); observer.disconnect(); motion?.disconnect(); cancelAnimationFrame(frame); clearTimeout(settle);
      terminal.textarea?.removeEventListener('focus', focusIn); terminal.textarea?.removeEventListener('blur', focusOut); focusOut();
      terminal.element?.removeEventListener('contextmenu', contextMenu);
      gpu.current?.dispose(); gpu.current = null;
      terminal.dispose(); term.current = null;
    };
  }, [id, sessionId]);

  // The GPU renderer, unless the compatible one is chosen in Settings.
  useEffect(() => { gpu.current?.set(renderer === 'gpu'); }, [renderer]);

  useEffect(() => {
    const terminal = term.current;
    // A new terminal already has this size and is fitted on its first frame; reading the host's width here forced the window's layout.
    if (!terminal || terminal.options.fontSize === fontSize) return;
    terminal.options.fontSize = fontSize;
    if (host.current?.clientWidth) fitTerminal(terminal);
  }, [fontSize]);
  useEffect(() => {
    if (focused && sessionId) {
      const frame = requestAnimationFrame(() => {
        if (!term.current) return;
        // ResizeObserver fits after reveal settles; fitting while xterm is still paused can leave its viewport a row behind.
        // Selecting a split through its controls must leave the keyboard on that control.
        if (!host.current?.closest('.terminal-split')?.contains(document.activeElement)) term.current.focus();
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
    <div className="menu-divider" />
    <button role="menuitem" onClick={() => action(() => { void paste(); })}>{t('粘贴')}<span>{commandShortcut('V')}</span></button>
  </div>, document.body)}</>;
}
