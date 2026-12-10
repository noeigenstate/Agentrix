// `agentrix` in a terminal: the folder a launch asks for is the first argument that is an existing directory, resolved
// against where the launch came from; flags, files and the unpackaged app path are never it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launchFolder } = require('../electron/app/window-startup.cjs');

test('the folder a launch asks for is its first existing directory argument, resolved against the launch directory', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-launch-')), project = path.join(root, 'project'), file = path.join(root, 'notes.txt');
  fs.mkdirSync(project); fs.writeFileSync(file, 'x');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const exe = 'C:/Program Files/Agentrix/Agentrix.exe';
  assert.equal(launchFolder([exe, project]), project);
  assert.equal(launchFolder([exe, '--allow-file-access-from-files', 'project'], root), project, 'a relative folder and Chromium flags');
  assert.equal(launchFolder([exe, file, 'missing', project], root), project, 'files and missing paths are skipped');
  assert.equal(launchFolder([exe]), null, 'a plain launch opens nothing');
  assert.equal(launchFolder([exe, '.', project], root, { packaged: false }), project, 'unpackaged, the app path is not a folder to open');
  assert.equal(launchFolder([exe, '--inspect=0', '--remote-debugging-port=0', root], root, { packaged: false }), null,
    'unpackaged, flags before the app path do not make the app path a folder to open');
  assert.equal(launchFolder([exe, '--inspect=0', '.', 'project'], root, { packaged: false }), project);
});
