// The main process's nativeImage methods are synchronous. Keep one sandboxed, unattached renderer for a burst
// of thumbnails. Only validated pixels cross the port, never a filesystem path or a page supplied by a project.
// A renderer that crashes or is destroyed is dropped at once, a crashed one closed: the waiting request is retried once on a new one.
// After before-quit no renderer is created again.
function createDecoder({ app, WebContentsView, MessageChannelMain }) {
  let decoder, idle, quitting = false, queue = Promise.resolve();
  const gone = () => Object.assign(new Error('Thumbnail decoder gone'), { gone: true });
  function close() {
    clearTimeout(idle); idle = null;
    const contents = decoder?.view.webContents;
    decoder = null;
    if (contents && !contents.isDestroyed()) contents.close();
  }
  app?.once?.('before-quit', () => { quitting = true; close(); });
  function open() {
    const view = new WebContentsView({ webPreferences: {
      sandbox: true, nodeIntegration: false, contextIsolation: true, partition: 'picture-thumbnails',
      preload: require.resolve('./picture-thumbnail-preload.cjs'),
    } });
    let lose;
    const current = { view, lost: new Promise((_, reject) => { lose = reject; }) };
    current.lost.catch(() => {});
    const drop = () => {
      if (decoder === current) { clearTimeout(idle); idle = null; decoder = null; }
      lose(gone());
    };
    // A crashed renderer leaves its WebContents alive and emits no destroyed; once dropped, close() no longer sees it.
    view.webContents.once?.('render-process-gone', () => {
      drop();
      if (!view.webContents.isDestroyed()) view.webContents.close();
    });
    view.webContents.once?.('destroyed', drop);
    return current;
  }
  async function attempt(input) {
    if (!decoder || decoder.view.webContents.isDestroyed()) {
      close();
      decoder = open();
      await Promise.race([decoder.view.webContents.loadURL('about:blank'), decoder.lost]);
    }
    if (quitting) throw new Error('Thumbnail decoder quit');
    const { view, lost } = decoder;
    const { port1, port2 } = new MessageChannelMain();
    let deadline;
    try {
      return await Promise.race([lost, new Promise((resolve, reject) => {
        deadline = setTimeout(() => reject(new Error('Thumbnail decoder timed out')), 10000);
        port1.once('close', () => reject(gone()));
        port1.once('message', event => resolve(event.data));
        port1.start();
        view.webContents.postMessage('picture-thumbnail', input, [port2]);
      })]);
    } finally { clearTimeout(deadline); port1.close(); }
  }
  async function render(input) {
    clearTimeout(idle); idle = null;
    for (let tries = 0; tries < 2 && !quitting; tries++) {
      try {
        const result = await attempt(input);
        idle = setTimeout(close, 10000); idle.unref?.();
        return result;
      } catch (error) {
        close();
        if (!error?.gone) return null;
      }
    }
    return null;
  }
  return input => {
    const result = queue.then(() => render(input)).catch(() => null);
    queue = result.then(() => {});
    return result;
  };
}

module.exports = { createDecoder };
