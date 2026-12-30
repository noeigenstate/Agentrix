const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { APP_NAME } = require('../electron/shared/app-name.cjs');
const pkg = require('../package.json');
const { build } = pkg;

test('Windows, macOS and Linux show the app name', () => {
  assert.equal(build.productName, APP_NAME);
  assert.equal(build.nsis.shortcutName, APP_NAME, 'Setup names its shortcuts as the startup repair does');
  assert.equal(build.dmg.title, `${APP_NAME} \${version}`);
  assert.equal(build.mac.extendInfo.NSMicrophoneUsageDescription.split(APP_NAME).length, 3);
  assert.doesNotMatch(build.mac.extendInfo.NSMicrophoneUsageDescription, /Agentrix/);
});

test('what an installed copy is found and updated by keeps its old name', () => {
  // Without executableName the program, its uninstaller and the install folder would follow productName, and an update would lose the shortcuts.
  assert.equal(build.executableName, 'Agentrix');
  assert.equal(build.win.executableName, undefined);
  assert.equal(build.mac.executableName, undefined);
  assert.equal(build.linux.executableName, 'agentrix');
  assert.equal(build.appId, 'local.projectgrid.desktop');
  assert.equal(build.nsis.guid, undefined);
  assert.equal(pkg.name, 'agentrix');
  assert.equal(pkg.productName, 'Agentrix');
  assert.equal(pkg.desktopName, 'agentrix.desktop');
  assert.deepEqual(build.publish, [{ provider: 'github', owner: 'noeigenstate', repo: 'Agentrix' }]);
  assert.deepEqual(Object.fromEntries(['nsis', 'win', 'mac', 'dmg', 'linux', 'appImage'].map(key => [key, build[key].artifactName])), {
    nsis: 'Agentrix-Setup-${version}-x64.${ext}', win: 'Agentrix-${version}-win-x64.${ext}', mac: 'Agentrix-${version}-mac-${arch}.${ext}',
    dmg: 'Agentrix-${version}-mac-${arch}.${ext}', linux: 'Agentrix-${version}-linux-${arch}.${ext}', appImage: 'Agentrix-${version}-${arch}.${ext}',
  });
});

test('no update can ask Windows for an administrator through a packed helper', () => {
  assert.equal(build.nsis.packElevateHelper, false);
  assert.equal(build.nsis.perMachine, false);
});

test('the release title says the app name', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/build-windows.yml'), 'utf8');
  assert.deepEqual(workflow.match(/--title "[^"]*"/g), Array(2).fill(`--title "${APP_NAME} $RELEASE_TAG"`));
});
