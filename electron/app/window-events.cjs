const DEFAULT_SHORTCUTS = require('../shortcuts.json');

// The same "Ctrl+Shift+F" form the window records (src/features/shortcuts/shortcuts.ts), from an Electron input event.
const SHORTCUT_KEYS = { Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backslash: '\\', Minus: '-', Equal: '=', Backquote: '`', Space: 'Space', Tab: 'Tab', Enter: 'Enter', NumpadEnter: 'Enter', ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down' };
function isAppShortcut(input, shortcuts) {
  const code = String(input.code || '');
  const key = /^Key[A-Z]$/.test(code) ? code.slice(3) : /^Digit\d$/.test(code) ? code.slice(5) : /^F([1-9]|1[0-2])$/.test(code) ? code : SHORTCUT_KEYS[code];
  if (!key) return false;
  const pressed = [input.control && 'Ctrl', input.alt && 'Alt', input.shift && 'Shift', key].filter(Boolean).join('+');
  return Object.values({ ...DEFAULT_SHORTCUTS, ...shortcuts }).includes(pressed);
}

// The windows whose settings page is recording a new shortcut: every key reaches the page, which records it.
// Main forgets it when the page says the recording ended and when the page reloads or its renderer goes.
const recording = new WeakSet();
function setShortcutRecording(contents, active) {
  if (!contents) return;
  if (active) recording.add(contents); else recording.delete(contents);
}

// Runs in the page. Chromium keeps one undo history and one selection for the whole page, so an edit command also changes a
// box without the focus and moves the focus there. Each command says so first: outside a text box it is stopped, and an undo
// or redo that turns out to belong to another box is put back.
function editOnlyWhereTyping() {
  const { document } = globalThis, steps = { historyUndo: ['undo', 'redo'], historyRedo: ['redo', 'undo'] };
  globalThis.addEventListener('beforeinput', event => {
    const box = document.activeElement, step = steps[event.inputType];
    if (!step && !['deleteByCut', 'insertFromPaste'].includes(event.inputType)) return;
    const typing = box?.matches(':read-write');
    if (step || !typing) event.preventDefault();
    if (!step || !typing) return;
    document.execCommand(step[0]);
    if (document.activeElement === box) return;
    document.execCommand(step[1]);
    box.focus();
  }, true);
}

function registerWindowContents({ window, Menu, clipboard, previewResources, pictureFrom, devUrl, t, getActiveTerminal, getActiveFileTree, getShortcuts,
  isRestarting = () => false }) {
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // A picture copies as an image every program pastes (a chat, a document, a paint program): its own bytes, from
  // where the page loaded it (a project's preview, a data URL, the web), decoded to a bitmap. Chromium's copy of what
  // is under the pointer is only the fallback: inside a web page's frame the menu's point is not the picture's.
  const copyPicture = async params => {
    try {
      const image = await pictureFrom(contents, params.srcURL);
      if (image && !image.isEmpty()) { clipboard.writeImage(image); return; }
    } catch { /* fall back to Chromium's copy */ }
    contents.copyImageAt(params.x, params.y);
  };
  contents.on('context-menu', (_event, params) => {
    // A picture (one enlarged in its popup, one in a reply) copies whole, as a browser's "Copy image" does.
    const picture = params.mediaType === 'image' && params.hasImageContents;
    if (!picture && (getActiveTerminal() || (!params.isEditable && !params.selectionText))) return;
    const items = picture ? [{ label: t('复制图片'), click: () => void copyPicture(params) }] : params.isEditable ? [
      { label: t('撤销'), role: 'undo' }, { label: t('重做'), role: 'redo' }, { type: 'separator' },
      { label: t('剪切'), role: 'cut' }, { label: t('复制'), role: 'copy' }, { label: t('粘贴'), role: 'paste' }, { type: 'separator' }, { label: t('全选'), role: 'selectAll' },
    ] : [{ label: t('复制'), role: 'copy' }];
    Menu.buildFromTemplate(items).popup({ window });
  });
  contents.on('dom-ready', () => contents.executeJavaScript(`(${editOnlyWhereTyping})()`).catch(error => console.error('Edit keys not guarded:', error)));
  // A frameless window has no Edit menu accelerators. Explicitly retain
  // standard editing shortcuts for inputs, including SSH password fields.
  for (const reset of ['did-navigate', 'render-process-gone']) contents.on(reset, () => recording.delete(contents));
  contents.on('before-input-event', (event, input) => {
    // The window gets no keys while the focus is inside a web page's frame. Its file popup closes on Escape, so it is told; the page has the key too.
    if (input.type === 'keyDown' && input.key === 'Escape' && contents.focusedFrame?.parent) contents.send('window:frame-escape');
    // While an update restarts the app every key goes to the page, whose cover stops it: an edit made here would change the words beneath the cover.
    if (isRestarting()) return;
    if (input.type !== 'keyDown' || recording.has(contents) || getActiveTerminal() || input.alt) return;
    // An app shortcut (Ctrl+Shift+N adds a project by default) reaches the window, which keeps the usual
    // editing meaning inside text boxes and runs the action elsewhere.
    if (isAppShortcut(input, getShortcuts())) return;
    const key = input.key.toLowerCase();
    if (getActiveFileTree() && (((input.control || input.meta) && ['a', 'c', 'v'].includes(key)) || ['delete', 'f2'].includes(key) || (key === 'insert' && (input.control || input.shift)))) return;
    let action;
    if (process.platform === 'darwin' ? input.meta : input.control || input.meta) action = { c: 'copy', x: 'cut', v: input.shift ? 'pasteAndMatchStyle' : 'paste', a: 'selectAll', z: input.shift ? 'redo' : 'undo', y: 'redo', insert: 'copy' }[key];
    else if (input.shift && key === 'insert') action = 'paste';
    if (action) { event.preventDefault(); contents[action](); }
  });
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-frame-navigate', event => {
    if (!event.isMainFrame && event.url !== 'about:blank' && !previewResources.hasUrl(event.url)) event.preventDefault();
  });
  const allowPlayerFullscreen = (source, permission, details) => permission === 'fullscreen' && source === contents && details.isMainFrame === true;
  const isAppFrame = (source, details) => source === contents && details.isMainFrame === true && (devUrl ? source.getURL().startsWith(devUrl + '/') : source.getURL().startsWith('agentrix://app/'));
  contents.session.setPermissionRequestHandler((source, permission, callback, details) => callback(allowPlayerFullscreen(source, permission, details) || permission === 'media' && isAppFrame(source, details) && details.mediaTypes?.length > 0 && details.mediaTypes.every(type => type === 'audio')));
  contents.session.setPermissionCheckHandler((source, permission, _origin, details) => allowPlayerFullscreen(source, permission, details) || permission === 'media' && isAppFrame(source, details) && details.mediaType === 'audio');
}

function registerRendererRecovery({ window, getSettings, isQuitting, showRendererFailure, onRendererReset = () => {}, log }) {
  let attempts = 0, lastCrash = 0, timer, stopped = false;
  // A new page starts without the old one's editor, terminal focus or file tree; main forgets what the old one told it.
  const contents = window.webContents;
  const reset = () => {
    clearTimeout(timer); timer = null;
    onRendererReset(contents);
  };
  const recover = () => {
    timer = null;
    if (window.isDestroyed()) return;
    // An install error can cancel quit. Keep the crash pending without keeping the app alive.
    if (isQuitting()) {
      timer = setTimeout(recover, 250);
      timer.unref();
    } else if (attempts === 3) {
      stopped = true;
      showRendererFailure();
    } else {
      attempts++;
      window.reload();
    }
  };
  contents.on('did-navigate', reset);
  contents.on('render-process-gone', (_event, details) => {
    onRendererReset(contents);
    console.error(`Window renderer gone: ${JSON.stringify({ reason: details.reason, exitCode: details.exitCode, terminalRenderer: getSettings().terminalRenderer })}`);
    // An installed app has no console: what the page died of stays in the diagnostic log.
    if (details.reason !== 'clean-exit') log?.({ event: 'page_gone', reason: details.reason, exitCode: details.exitCode });
    if (window.isDestroyed() || details.reason === 'clean-exit' || stopped || timer) return;
    const now = Date.now();
    if (now - lastCrash >= 60_000) attempts = 0;
    lastCrash = now;
    if (attempts === 3) recover();
    else timer = setTimeout(recover, 250 * 2 ** attempts);
  });
  const closed = () => {
    contents.off('destroyed', closed);
    window.off('closed', closed);
    reset();
  };
  contents.once('destroyed', closed);
  window.once('closed', closed);
}

// How the window stands, for a start that brings it back the same way.
function windowPlace(window) {
  if (!window || window.isDestroyed()) return null;
  return { place: !window.isVisible() ? 'hidden' : window.isMinimized() ? 'minimized' : 'behind', maximized: window.isMaximized(), fullScreen: window.isFullScreen() };
}

// How long a window waits for its first picture, from when its page is in and from its start.
const LOADED_MS = 2000, START_MS = 10_000;

// openAs: how the window stood (windowPlace) before a restart nobody asked for. It comes back that way and never takes the focus.
function registerWindowLifecycle({ window, openAs = null, putBehind, getSettings, isQuitting, hasTray, requestQuit, report, send, updateIndicators, clearAttention,
  showRendererFailure, onRendererReset, log, onPreventUnload, platform = process.platform }) {
  // Throttled, a page that nobody sees draws nothing. On macOS and Linux that is only one hidden or minimized: native fullscreen can temporarily mark a
  // visible window as occluded, and its live terminals and zoom must keep painting. On Windows Chromium also finds a window that others cover completely, so
  // there every window without the focus is throttled. One with the focus never is: whatever Chromium takes for a cover by mistake (a second screen, a remote
  // desktop, waking from sleep, an overlay), the window the owner works in is drawn, and a click brings the picture back.
  const windows = platform === 'win32';
  let seen = true, throttled;
  const throttle = next => {
    // Asked again while the page is hidden, Electron would draw it.
    if (windows && next === throttled) return;
    throttled = next; window.webContents.setBackgroundThrottling(next);
  };
  // The page is told as well (src/shared/seen.ts): one minimized with the focus still counts itself as visible.
  const see = next => { seen = next; throttle(!seen); send('window:seen', seen); };
  for (const event of ['hide', 'minimize']) window.on(event, () => see(false));
  // On Windows a full-screen window minimized comes back with enter-full-screen in place of restore.
  window.on('enter-full-screen', () => { if (!seen) see(true); });
  for (const event of ['show', 'restore']) window.on(event, () => see(true));
  if (windows) for (const [event, paused] of [['focus', false], ['blur', true]]) window.on(event, () => throttle(paused));
  // A page loaded again while nobody sees the window starts without what the old one was told.
  window.webContents.on('dom-ready', () => { if (!seen) send('window:seen', false); });
  function reopen({ place, maximized, fullScreen }) {
    // The owner was faster.
    if (window.isVisible()) return;
    // Either would take the focus, so it waits for the owner's own look at the window.
    if (maximized || fullScreen) window.once('focus', () => { if (fullScreen) window.setFullScreen(true); else window.maximize(); });
    if (place === 'hidden' && hasTray()) return see(false);
    window.showInactive();
    if (place !== 'behind') return window.minimize();
    if (!windows) return;
    throttle(true);
    // Elsewhere looking at the other windows would ask for the right to record the screen.
    putBehind?.(window);
  }
  // Shown at its first picture. Chromium now and then never reports one (seen after an update): the app would run on with no window, so it appears without it.
  let appeared = false;
  function appear() {
    if (appeared || window.isDestroyed() || isQuitting()) return;
    appeared = true;
    if (openAs) reopen(openAs); else window.show();
  }
  window.once('ready-to-show', appear);
  const appearIn = ms => setTimeout(appear, ms).unref?.();
  window.webContents.once('did-finish-load', () => appearIn(LOADED_MS));
  appearIn(START_MS);
  window.on('focus', () => { clearAttention(); window.flashFrame(false); });
  // Renderer reloads must preserve the fullscreen and unread-count titles owned by main.
  window.on('page-title-updated', event => event.preventDefault());
  for (const [event, fullscreen] of [['enter-full-screen', true], ['leave-full-screen', false]]) window.on(event, () => {
    updateIndicators();
    send('window:fullscreen-changed', fullscreen);
  });
  registerRendererRecovery({ window, getSettings, isQuitting, showRendererFailure, onRendererReset, log });
  window.webContents.on('will-prevent-unload', () => onPreventUnload?.());
  window.on('close', event => {
    if (isQuitting()) return;
    event.preventDefault();
    if (!getSettings().closeToTray || !hasTray()) requestQuit().catch(report);
    // A window hidden in macOS full screen leaves its Space black until the Dock reopens it, so leave full screen first.
    else if (platform === 'darwin' && window.isFullScreen()) {
      window.once('leave-full-screen', () => { if (!window.isDestroyed()) window.hide(); });
      window.setFullScreen(false);
    } else {
      // Allowed only by the hide event, the pause comes too late: Chromium hides the page first, and a page kept awake ignores that and goes on ticking.
      // Elsewhere that event asks once more, which would draw the hidden page.
      if (windows) throttle(true);
      window.hide();
    }
  });
}

module.exports = { registerWindowContents, registerWindowLifecycle, windowPlace, setShortcutRecording };
