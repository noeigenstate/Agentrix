// Electron's start file for a benchmark window. Passing this checkout's folder as the app path also reads as "open this
// folder as a project" (Playwright puts its own flags first, so the app's argument check reaches the folder), and the
// window would open and arm the checkout itself. A file is never taken for a project, so this file does what Electron's
// default loader does for an app folder (name, version and app path from package.json) and then loads the app's main file.
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const root = path.resolve(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if (manifest.version) app.setVersion(manifest.version);
if (manifest.productName || manifest.name) app.setName(manifest.productName || manifest.name);
app.setAppPath(root);
require(path.join(root, manifest.main));
