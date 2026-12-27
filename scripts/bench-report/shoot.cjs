// Electron's side of the report: draws the page in a hidden window and saves the asked pictures. Run by scripts/bench-report.mjs,
// which gives the page, the folder and the pictures in BENCH_REPORT_SHOTS: [{ width, selector, file, scale }].
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const { page, out, shots } = JSON.parse(process.env.BENCH_REPORT_SHOTS);
app.setPath('userData', process.env.AGENTRIX_DATA_DIR);
app.commandLine.appendSwitch('force-device-scale-factor', '1');

async function main() {
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 1200, height: 900, useContentSize: true, frame: false,
    webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false, sandbox: true } });
  await window.loadFile(page);
  const { debugger: tools } = window.webContents;
  tools.attach('1.3');
  // A capture beyond the viewport drops the scrollbar, which would shift the page after it was measured.
  await tools.sendCommand('Emulation.setScrollbarsHidden', { hidden: true });
  for (const { width, selector, file, scale } of shots) {
    await tools.sendCommand('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    const box = await window.webContents.executeJavaScript(`document.fonts.ready.then(() => { const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: box.x + scrollX, y: box.y + scrollY, width: box.width, height: box.height }; })`);
    const { data } = await tools.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { ...box, scale } });
    fs.writeFileSync(path.join(out, file), Buffer.from(data, 'base64'));
  }
  app.exit(0);
}

main().catch(error => { console.error(error.message); app.exit(1); });
