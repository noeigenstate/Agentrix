const { resourceResponse } = require('../../preview-resources.cjs');
const OFFLINE_PARTITION = 'preview-offline';
const denyRequest = (_details, callback) => callback({ cancel: true });
function configureOfflineSession(contents, session, url, resources) {
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  const host = new URL(url).hostname;
  session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    const local = /^(?:data:|blob:|about:blank$)/.test(details.url);
    let samePage = false;
    try {
      const target = new URL(details.url);
      samePage = target.protocol === 'project-preview:' && target.hostname === host && resources.hasUrl(details.url);
    } catch {}
    callback({ cancel: !local && !samePage });
  });
  session.protocol.handle('project-preview', async request => {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
    try { return resourceResponse(await resources.resolve(request.url), request); } catch { return new Response(null, { status: 404 }); }
  });
}

// Captures are serialized by file cards. Reuse one non-persistent offline session, separate from the application.
function createPageCapture(BrowserWindow, { timeout = 10000, settle = 500, fontWait = 1200 } = {}) {
  return async function capturePage(url, resources) {
    const offline = resources?.isOutsideUrl(url) === true;
    const page = new BrowserWindow({
      show: false, width: 1280, height: 800,
      webPreferences: {
        offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
        ...(offline ? { partition: OFFLINE_PARTITION } : {}),
      },
    });
    const contents = page.webContents;
    const session = offline ? contents.session : null;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
    contents.on('will-redirect', event => event.preventDefault());
    contents.on('will-frame-navigate', event => { if (!resources?.hasUrl(event.url) && event.url !== 'about:blank') event.preventDefault(); });
    contents.setAudioMuted(true);
    const cancels = new Set();
    let deadline, aborted = false, handled = false;
    const alive = () => !aborted && !page.isDestroyed();
    const wait = ms => new Promise(resolve => {
      if (!alive()) return resolve();
      const done = () => { clearTimeout(timer); cancels.delete(done); resolve(); };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      cancels.add(done);
    });
    const gone = new Promise((_, reject) => {
      contents.once('render-process-gone', () => reject(new Error('Preview renderer exited')));
    });
    gone.catch(() => {});
    try {
      if (offline) {
        configureOfflineSession(contents, session, url, resources);
        handled = true;
      }
      const render = async () => {
        // DOM-ready lets local content render even if an external asset never finishes loading.
        await new Promise((resolve, reject) => {
          contents.once('dom-ready', resolve);
          void page.loadURL(url).catch(reject);
        });
        if (!alive()) return null;
        // Electron defers executeJavaScript until loading ends; bound the font wait in the main process.
        await Promise.race([contents.executeJavaScript('document.fonts.ready.then(() => true)').catch(() => {}), wait(fontWait)]);
        if (!alive()) return null;
        await wait(settle);
        if (!alive()) return null;
        contents.invalidate();
        for (let attempt = 0; attempt < 2; attempt++) {
          if (!alive()) return null;
          const image = await contents.capturePage(undefined, { stayHidden: true, stayAwake: true });
          if (!alive()) return null;
          if (!image.isEmpty()) return `data:image/jpeg;base64,${image.resize({ width: 480, quality: 'good' }).toJPEG(82).toString('base64')}`;
          await wait(100);
        }
        return null;
      };
      // Bound painting and capture too; a crash or stalled page must not block queued cards.
      const expired = new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('Preview capture timed out')), timeout);
        deadline.unref?.();
      });
      return await Promise.race([render(), gone, expired]);
    } finally {
      aborted = true;
      clearTimeout(deadline);
      for (const cancel of cancels) cancel();
      cancels.clear();
      if (!page.isDestroyed()) page.destroy();
      if (offline) {
        try { session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, denyRequest); } catch {}
        if (handled) try { session.protocol.unhandle('project-preview'); } catch {}
      }
    }
  };
}

module.exports = { createPageCapture };
